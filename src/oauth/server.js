// OAuth 2.1 authorization server for iLoveMail.
//
// What it implements, and why:
// - Authorization Code + PKCE (S256 only). This is what MCP clients use.
// - Dynamic client registration (RFC 7591). An MCP client can register itself,
//   so there is no dashboard step before connecting.
// - Discovery documents: RFC 9728 (protected resource) and RFC 8414
//   (authorization server), so a client finds the endpoints from a 401.
// - Refresh tokens with rotation, so a client keeps working for 30 days.
// - Client credentials for machines (a cron calling POST /api/run).
//
// One owner per deployment. The owner signs in with ILOVEMAIL_OWNER_PASSWORD at
// /login or on the consent screen. There is no shared API key.

import { b64url, hmacHex, passwordMatches, pkceChallenge, randomToken, safeEqual, sha256Hex } from "./crypto.js";

export const KNOWN_SCOPES = ["email:read", "email:send", "admin"];
export const DEFAULT_SCOPE = "email:read email:send";
export const ACCESS_TTL = 3600;
export const REFRESH_TTL = 60 * 60 * 24 * 30;
export const CODE_TTL = 600;
export const COOKIE_NAME = "ilovemail_owner";
export const SESSION_TTL = 60 * 60 * 8;

const iso = (offsetSeconds = 0) => new Date(Date.now() + offsetSeconds * 1000).toISOString();
const split = (value) => String(value || "").split(/\s+/).filter(Boolean);

export function normalizeScope(value, fallback = DEFAULT_SCOPE) {
  const asked = split(value).filter((scope) => KNOWN_SCOPES.includes(scope));
  return (asked.length ? asked : split(fallback)).join(" ");
}

export function scopeAllows(granted, required) {
  if (!required) return true;
  const held = split(granted);
  return held.includes("admin") || held.includes(required);
}

// ------------------------------------------------------------- discovery

export function resourceMetadata(origin) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: KNOWN_SCOPES,
    bearer_methods_supported: ["header"],
    resource_documentation: `${origin}/#/connect`,
  };
}

export function serverMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    scopes_supported: KNOWN_SCOPES,
    service_documentation: `${origin}/#/connect`,
  };
}

// ---------------------------------------------------------------- clients

export function validRedirect(uri) {
  try {
    const parsed = new URL(uri);
    if (parsed.hash) return false;
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

export async function createClient(sql, input = {}) {
  const redirectUris = Array.isArray(input.redirect_uris) ? input.redirect_uris.map(String) : [];
  if (!redirectUris.length || !redirectUris.every(validRedirect)) {
    return { error: "invalid_redirect_uri", error_description: "redirect_uris needs at least one https URL (http is allowed for localhost)" };
  }
  const authMethod = ["none", "client_secret_basic", "client_secret_post"].includes(input.token_endpoint_auth_method)
    ? input.token_endpoint_auth_method
    : "none";
  const scope = normalizeScope(input.scope);
  const id = `imc_${randomToken(16)}`;
  const secret = authMethod === "none" ? null : randomToken(32);
  const name = String(input.client_name || "MCP client").slice(0, 120);

  await sql.run(
    "INSERT INTO oauth_clients (id, secret_hash, name, redirect_uris, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id,
    secret ? await sha256Hex(`secret:${secret}`) : null,
    name,
    JSON.stringify(redirectUris),
    scope,
    iso(),
  );

  return {
    client_id: id,
    ...(secret ? { client_secret: secret } : {}),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod,
    grant_types: authMethod === "none" ? ["authorization_code", "refresh_token"] : ["authorization_code", "refresh_token", "client_credentials"],
    response_types: ["code"],
    scope,
  };
}

export async function findClient(sql, clientId) {
  if (!clientId || !String(clientId).startsWith("imc_")) return null;
  const row = await sql.first("SELECT * FROM oauth_clients WHERE id = ?", String(clientId));
  if (!row) return null;
  return { ...row, redirect_uris: JSON.parse(row.redirect_uris || "[]") };
}

async function clientMatches(sql, clientId, secret) {
  const client = await findClient(sql, clientId);
  if (!client) return null;
  if (!client.secret_hash) return client;
  if (!secret) return null;
  const hash = await sha256Hex(`secret:${secret}`);
  return safeEqual(hash, client.secret_hash) ? client : null;
}

// -------------------------------------------------------------- authorize

export async function readAuthorizeRequest(sql, url) {
  const params = url.searchParams;
  const clientId = params.get("client_id") || "";
  const client = await findClient(sql, clientId);
  if (!client) {
    return { error: "invalid_client", message: "Unknown client_id. Register the client at /oauth/register first." };
  }

  const redirectUri = params.get("redirect_uri") || client.redirect_uris[0];
  if (!client.redirect_uris.includes(redirectUri)) {
    return { error: "invalid_request", message: `redirect_uri is not registered for ${client.name}.` };
  }

  const state = params.get("state") || "";
  const requested = normalizeScope(params.get("scope"), "");
  const allowed = split(requested || client.scopes).filter((scope) => split(client.scopes).includes(scope));
  if (!allowed.length) {
    return { error: "invalid_scope", redirectUri, state, message: "None of the requested scopes are registered for this client." };
  }

  if (params.get("response_type") !== "code") {
    return { error: "unsupported_response_type", redirectUri, state, message: "Only response_type=code is supported." };
  }
  if (params.get("code_challenge_method") !== "S256" || !params.get("code_challenge")) {
    return { error: "invalid_request", redirectUri, state, message: "PKCE with code_challenge_method=S256 is required." };
  }

  return {
    client,
    clientId: client.id,
    redirectUri,
    state,
    scope: allowed.join(" "),
    codeChallenge: params.get("code_challenge"),
    resource: params.get("resource") || "",
  };
}

export async function issueCode(sql, { clientId, redirectUri, scope, codeChallenge, resource }) {
  const code = randomToken(32);
  const codeHash = await sha256Hex(code);
  await sql.run(
    "INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, scope, code_challenge, code_challenge_method, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    codeHash,
    clientId,
    redirectUri,
    scope,
    codeChallenge,
    "S256",
    resource || null,
    iso(CODE_TTL),
  );
  return code;
}

// ------------------------------------------------------------------ tokens

export async function issueTokens(sql, clientId, scope) {
  const access = randomToken(32);
  const refresh = randomToken(32);
  await sql.run(
    "INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    await sha256Hex(access),
    "access",
    clientId,
    scope,
    iso(ACCESS_TTL),
    iso(),
  );
  await sql.run(
    "INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    await sha256Hex(refresh),
    "refresh",
    clientId,
    scope,
    iso(REFRESH_TTL),
    iso(),
  );
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: refresh,
    scope,
  };
}

export async function verifyAccessToken(sql, token, requiredScope) {
  if (!token) return { ok: false, reason: "missing token" };
  const row = await sql.first("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'", await sha256Hex(token));
  if (!row) return { ok: false, reason: "unknown token" };
  if (row.revoked_at) return { ok: false, reason: "token revoked" };
  if (row.expires_at <= new Date().toISOString()) return { ok: false, reason: "token expired" };
  if (!scopeAllows(row.scope, requiredScope)) return { ok: false, reason: "scope", scope: row.scope };
  return { ok: true, clientId: row.client_id, scope: row.scope };
}

function formValue(form, name) {
  const value = form.get(name);
  return value === null ? undefined : String(value);
}

function basicAuth(request) {
  const header = request.headers.get("authorization") || "";
  const match = header.match(/^Basic\s+(.+)$/i);
  if (!match) return null;
  try {
    const [id, ...rest] = atob(match[1]).split(":");
    return { id: decodeURIComponent(id), secret: decodeURIComponent(rest.join(":")) };
  } catch {
    return null;
  }
}

const failure = (status, error, description) => ({ status, body: { error, error_description: description } });

export async function handleToken(sql, request) {
  let form;
  try {
    form = new URLSearchParams(await request.text());
  } catch {
    return failure(400, "invalid_request", "The token endpoint needs form encoding");
  }

  const basic = basicAuth(request);
  const clientId = formValue(form, "client_id") || basic?.id;
  const clientSecret = formValue(form, "client_secret") || basic?.secret;
  const grant = formValue(form, "grant_type");

  if (!clientId) return failure(400, "invalid_request", "client_id is required. Register at /oauth/register.");

  if (grant === "authorization_code") {
    const code = formValue(form, "code");
    if (!code) return failure(400, "invalid_request", "code is required");
    const codeHash = await sha256Hex(code);
    const row = await sql.first("SELECT * FROM oauth_codes WHERE code_hash = ?", codeHash);
    if (!row) return failure(400, "invalid_grant", "unknown code");
    if (row.used_at) return failure(400, "invalid_grant", "code already used");
    if (row.expires_at <= new Date().toISOString()) return failure(400, "invalid_grant", "code expired");
    if (row.client_id !== clientId) return failure(400, "invalid_grant", "code was issued to another client");

    const client = await clientMatches(sql, clientId, clientSecret);
    if (!client) return failure(401, "invalid_client", "client authentication failed");

    const verifier = formValue(form, "code_verifier");
    if (!verifier) return failure(400, "invalid_grant", "code_verifier is required (PKCE)");
    const challenge = await pkceChallenge(verifier);
    if (!safeEqual(challenge, row.code_challenge)) return failure(400, "invalid_grant", "PKCE verification failed");

    const redirectUri = formValue(form, "redirect_uri");
    if (redirectUri && redirectUri !== row.redirect_uri) return failure(400, "invalid_grant", "redirect_uri does not match the code");

    const burned = await sql.run("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL", iso(), codeHash);
    if (!burned.changes) return failure(400, "invalid_grant", "code already used");

    await sql.run("DELETE FROM oauth_codes WHERE expires_at < ?", iso());
    return { status: 200, body: await issueTokens(sql, clientId, row.scope) };
  }

  if (grant === "refresh_token") {
    const refresh = formValue(form, "refresh_token");
    if (!refresh) return failure(400, "invalid_request", "refresh_token is required");
    const hash = await sha256Hex(refresh);
    const row = await sql.first("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'", hash);
    if (!row) return failure(400, "invalid_grant", "unknown refresh token");
    if (row.revoked_at) return failure(400, "invalid_grant", "refresh token revoked");
    if (row.expires_at <= new Date().toISOString()) return failure(400, "invalid_grant", "refresh token expired");
    if (row.client_id !== clientId) return failure(400, "invalid_grant", "refresh token was issued to another client");

    const client = await clientMatches(sql, clientId, clientSecret);
    if (!client) return failure(401, "invalid_client", "client authentication failed");

    const scope = normalizeScope(formValue(form, "scope"), row.scope);
    const burned = await sql.run("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL", iso(), hash);
    if (!burned.changes) return failure(400, "invalid_grant", "refresh token already used");
    return { status: 200, body: await issueTokens(sql, clientId, scope) };
  }

  if (grant === "client_credentials") {
    const client = await clientMatches(sql, clientId, clientSecret);
    if (!client || !client.secret_hash) return failure(401, "invalid_client", "client_credentials needs a registered secret");
    const scope = normalizeScope(formValue(form, "scope"), client.scopes);
    const allowed = split(scope).filter((entry) => split(client.scopes).includes(entry));
    if (!allowed.length) return failure(400, "invalid_scope", "no registered scope matches the request");
    const access = randomToken(32);
    await sql.run(
      "INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      await sha256Hex(access),
      "access",
      clientId,
      allowed.join(" "),
      iso(ACCESS_TTL),
      iso(),
    );
    return { status: 200, body: { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, scope: allowed.join(" ") } };
  }

  return failure(400, "unsupported_grant_type", `Unsupported grant_type: ${grant || "(missing)"}`);
}

// ----------------------------------------------------------------- session

export function readCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

export async function sessionKey(env) {
  return sha256Hex(`ilovemail-session:${env.ILOVEMAIL_OWNER_PASSWORD}:${env.ILOVEMAIL_SESSION_SECRET || "v1"}`);
}

export async function sessionValue(env) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_TTL;
  return `${expires}.${await hmacHex(await sessionKey(env), String(expires))}`;
}

export async function ownerRequest(request, env) {
  if (!env.ILOVEMAIL_OWNER_PASSWORD) return false;
  const raw = readCookie(request, COOKIE_NAME);
  if (!raw) return false;
  const [expires, mac] = raw.split(".");
  if (!expires || !mac) return false;
  if (Number(expires) * 1000 <= Date.now()) return false;
  return safeEqual(mac, await hmacHex(await sessionKey(env), String(expires)));
}

// Secure is dropped only for a plain-http local server, where browsers would
// reject the cookie. Any deployed origin is https and keeps the flag.
export function sessionCookie(value, { maxAge = SESSION_TTL, secure = true } = {}) {
  return `${COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly;${secure ? " Secure;" : ""} SameSite=Lax; Max-Age=${maxAge}`;
}

export function clearedCookie({ secure = true } = {}) {
  return `${COOKIE_NAME}=; Path=/; HttpOnly;${secure ? " Secure;" : ""} SameSite=Lax; Max-Age=0`;
}

export async function csrfToken(env) {
  return hmacHex(await sessionKey(env), "consent");
}

// ------------------------------------------------------------------- pages

const PAGE_CSS = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.55 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    color: #1b1c20; background: #f7f7fa; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 24px; }
  .card { width: 100%; max-width: 420px; background: #fff; border: 1px solid #e6e6ec; border-radius: 14px;
    padding: 26px; box-shadow: 0 10px 30px rgba(20, 20, 40, .06); }
  .logo { font-size: 19px; font-weight: 650; letter-spacing: -.03em; margin-bottom: 18px; }
  .logo span { color: #e5322d; }
  h1 { font-size: 19px; margin: 0 0 6px; letter-spacing: -.02em; }
  p { margin: 0 0 14px; color: #5b5d68; font-size: 14px; }
  code { font: 12.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; color: #1b1c20; background: #f4f4f7;
    border: 1px solid #e6e6ec; border-radius: 5px; padding: 1px 5px; word-break: break-all; }
  label { display: block; font-size: 11px; font-weight: 650; letter-spacing: .07em; text-transform: uppercase;
    color: #8b8d99; margin-bottom: 6px; }
  input[type=password] { width: 100%; padding: 10px 11px; border: 1px solid #dcdde4; border-radius: 8px; font: 14px/1.4 inherit; }
  input[type=password]:focus { outline: none; border-color: #e5322d; box-shadow: 0 0 0 3px rgba(229, 50, 45, .12); }
  .scope { list-style: none; margin: 0 0 16px; padding: 0; display: grid; gap: 6px; }
  .scope li { font-size: 13px; color: #3d3f48; background: #f7f7fa; border: 1px solid #ececf1;
    border-radius: 7px; padding: 7px 10px; }
  .actions { display: flex; gap: 9px; margin-top: 18px; }
  button { flex: 1; padding: 10px 14px; border-radius: 8px; font: 600 14px/1.2 inherit; cursor: pointer; border: 1px solid transparent; }
  .allow { background: #e5322d; color: #fff; }
  .allow:hover { background: #cf2a25; }
  .deny { background: #fff; color: #4a4c57; border-color: #dcdde4; }
  .error { background: #fdeceb; border: 1px solid #f6c9c6; color: #8e1f1b; border-radius: 8px;
    padding: 9px 11px; font-size: 13px; margin-bottom: 14px; }
  .fine { font-size: 12px; color: #8b8d99; margin: 14px 0 0; }
`;

function page(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} — iLoveMail</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<div class="card">
  <div class="logo">iLove<span>Mail</span></div>
  ${body}
</div>
</body>
</html>`;
}

const SCOPE_TEXT = {
  "email:read": "Read templates, contacts, sends and status",
  "email:send": "Send email, create templates and sequences, run the pipeline",
  admin: "Change delivery settings and unsubscribe contacts",
};

export function renderConsentPage({ clientName, redirectUri, scope, fields, csrf, signedIn, error }) {
  const scopes = split(scope).map((entry) => `<li>${SCOPE_TEXT[entry] || entry}</li>`).join("");
  const hidden = Object.entries({ ...fields, csrf })
    .map(([key, value]) => `<input type="hidden" name="${key}" value="${String(value || "").replace(/"/g, "&quot;")}">`)
    .join("");
  return page("Authorize", `
  <h1>Allow ${clientName || "this app"} to use iLoveMail?</h1>
  <p>It will connect to <code>${redirectUri}</code> and get these permissions:</p>
  <ul class="scope">${scopes}</ul>
  ${error ? `<div class="error">${error}</div>` : ""}
  <form method="post" action="/oauth/authorize">
    ${hidden}
    ${signedIn ? "" : `<label for="password">Owner password</label>
    <input id="password" type="password" name="password" autocomplete="current-password" required autofocus>`}
    <div class="actions">
      <button class="deny" type="submit" name="decision" value="deny">Deny</button>
      <button class="allow" type="submit" name="decision" value="allow">Allow</button>
    </div>
  </form>
  <p class="fine">Only the deployment owner can allow this. The password is ILOVEMAIL_OWNER_PASSWORD.</p>`);
}

export function renderErrorPage(title, message, status = 400) {
  return { status, html: page(title, `<h1>${title}</h1><p>${message}</p><p class="fine"><a href="/">Back to iLoveMail</a></p>`) };
}

export function renderLoginPage({ next, error }) {
  return page("Sign in", `
  <h1>Sign in</h1>
  <p>This iLoveMail deployment belongs to one owner. Sign in to open the dashboard and to approve MCP clients.</p>
  ${error ? `<div class="error">${error}</div>` : ""}
  <form method="post" action="/login">
    <input type="hidden" name="next" value="${String(next || "/").replace(/"/g, "&quot;")}">
    <label for="password">Owner password</label>
    <input id="password" type="password" name="password" autocomplete="current-password" required autofocus>
    <div class="actions"><button class="allow" type="submit">Sign in</button></div>
  </form>
  <p class="fine">Set it with <code>wrangler secret put ILOVEMAIL_OWNER_PASSWORD</code>, or in Sites → Secrets.</p>`);
}

export function redirect(location, headers = {}) {
  return new Response(null, { status: 302, headers: { location, "cache-control": "no-store", ...headers } });
}

// A safe post-login target: a path on this site, never another host.
export function safeNext(next) {
  const value = String(next || "/");
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  return value;
}

export { b64url, hmacHex, passwordMatches, pkceChallenge, randomToken, safeEqual, sha256Hex };
