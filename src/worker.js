// Cloudflare Worker: static dashboard, REST API, remote MCP endpoint, and the
// OAuth 2.1 authorization server that protects both. There is no API key: a
// client registers, the owner approves it once, and it works with tokens.

import { Pipeline } from "./store/pipeline.js";
import { d1Adapter } from "./store/d1.js";
import { createSender, fromEnv, parseFrom } from "./core/sender.js";
import { callTool, TOOL_SCOPES } from "./core/tools.js";
import { dispatchMcp, SERVER_INFO } from "./mcp/server.js";
import { ValidationError } from "./core/template.js";
import {
  COOKIE_NAME,
  clearedCookie,
  createClient,
  csrfToken,
  handleToken,
  issueCode,
  ownerRequest,
  passwordMatches,
  readAuthorizeRequest,
  renderConsentPage,
  renderErrorPage,
  renderLoginPage,
  resourceMetadata,
  redirect,
  safeNext,
  serverMetadata,
  sessionCookie,
  sessionValue,
  verifyAccessToken,
} from "./oauth/server.js";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "access-control-expose-headers": "mcp-session-id, www-authenticate",
};

const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";

let cached = { db: null, pipeline: null, sql: null };

function getSql(env) {
  if (cached.db !== env.DB) cached = { db: env.DB, pipeline: null, sql: d1Adapter(env.DB) };
  return cached.sql;
}

function getPipeline(env) {
  if (cached.db === env.DB && cached.pipeline) return cached.pipeline;
  const sql = getSql(env);
  const pipeline = new Pipeline({
    sql,
    dailyCap: Number(env.ILOVEMAIL_DAILY_CAP || 100),
    maxStoredSends: Number(env.ILOVEMAIL_MAX_STORED_SENDS || 2000),
    senderFactory: async ({ settings }) => {
      const envConfig = fromEnv(env);
      if (settings.provider) {
        const apiKey = settings.provider_key || (envConfig.provider === settings.provider ? envConfig.apiKey : null);
        return createSender({
          provider: settings.provider,
          apiKey,
          from: parseFrom(settings.from_email || env.ILOVEMAIL_FROM) || envConfig.from,
        });
      }
      return createSender({ provider: envConfig.provider, apiKey: envConfig.apiKey, from: envConfig.from });
    },
  });
  cached = { db: env.DB, sql, pipeline };
  return pipeline;
}

function cors(headers = {}) {
  return { ...CORS, ...headers };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: cors({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }),
  });
}

function html(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      ...headers,
    },
  });
}

function page(result) {
  return html(result.html, result.status);
}

async function body(request) {
  try {
    return (await request.json()) || {};
  } catch {
    throw new ValidationError("request body must be JSON");
  }
}

function toolResult(response, successStatus = 200) {
  if (response.isError) {
    const message = response.content?.[0]?.text || "request failed";
    return json({ error: message }, 400);
  }
  return json(response.structuredContent ?? {}, successStatus);
}

// ------------------------------------------------------------------- auth
//
// Two ways in, both OAuth:
// - Authorization: Bearer <access token> for MCP clients and scripts.
// - The owner session cookie, set at /login, for the dashboard in a browser.

function unauthorized(origin, scope, reason = "no token") {
  const details = scope ? `, scope="${scope}"` : "";
  return json(
    {
      error: "unauthorized",
      error_description: `${reason}. Discover the OAuth server at ${origin}${RESOURCE_METADATA}`,
      resource_metadata: `${origin}${RESOURCE_METADATA}`,
      scope: scope || undefined,
    },
    401,
    { "www-authenticate": `Bearer resource_metadata="${origin}${RESOURCE_METADATA}"${details}` },
  );
}

function forbidden(origin, scope) {
  return json(
    {
      error: "insufficient_scope",
      error_description: `This token does not hold the ${scope} scope`,
      scope,
      resource_metadata: `${origin}${RESOURCE_METADATA}`,
    },
    403,
    { "www-authenticate": `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${origin}${RESOURCE_METADATA}"` },
  );
}

function notConfigured(origin) {
  return json(
    {
      error: "oauth_not_configured",
      error_description:
        "This deployment has no owner password, so it cannot issue tokens. Set ILOVEMAIL_OWNER_PASSWORD and deploy again.",
      authorization_server: `${origin}/.well-known/oauth-authorization-server`,
    },
    503,
  );
}

async function authenticate(request, env, url, scope) {
  const header = request.headers.get("authorization") || "";
  const bearer = header.match(/^bearer\s+(.+)$/i)?.[1]?.trim();

  if (bearer) {
    const result = await verifyAccessToken(getSql(env), bearer, scope);
    if (result.ok) return { kind: "token", scope: result.scope };
    if (result.reason === "scope") return { error: forbidden(url.origin, scope) };
    return { error: unauthorized(url.origin, scope, result.reason) };
  }

  // The cookie is for the browser on this origin only.
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return { error: unauthorized(url.origin, scope, "cross-origin request") };
  if (await ownerRequest(request, env)) return { kind: "owner", scope: "email:read email:send admin" };

  return { error: unauthorized(url.origin, scope) };
}

// REST scope table. First match wins.
const REST_SCOPES = [
  [/^\/api\/status$/, "GET", "email:read"],
  [/^\/api\/config$/, "GET", "admin"],
  [/^\/api\/config$/, "PUT", "admin"],
  [/^\/api\/sends$/, "GET", "email:read"],
  [/^\/api\/sends$/, "POST", "email:send"],
  [/^\/api\/sends\/bulk$/, "POST", "email:send"],
  [/^\/api\/sends\/[\w-]+\/retry$/, "POST", "email:send"],
  [/^\/api\/templates$/, "GET", "email:read"],
  [/^\/api\/templates$/, "POST", "email:send"],
  [/^\/api\/contacts$/, "GET", "email:read"],
  [/^\/api\/contacts$/, "POST", "email:send"],
  [/^\/api\/contacts\/unsubscribe$/, "POST", "admin"],
  [/^\/api\/sequences$/, "GET", "email:read"],
  [/^\/api\/sequences$/, "POST", "email:send"],
  [/^\/api\/sequences\/[\w-]+\/enroll$/, "POST", "email:send"],
  [/^\/api\/enrollments$/, "GET", "email:read"],
  [/^\/api\/run$/, "POST", "email:send"],
];

function restScope(path, method) {
  for (const [pattern, verb, scope] of REST_SCOPES) {
    if (verb === method && pattern.test(path)) return scope;
  }
  return "admin";
}

// -------------------------------------------------------------------- MCP

async function handleMcp(request, env, url, pipeline) {
  if (request.method === "GET") {
    return json({ error: "The MCP endpoint accepts POST only" }, 405, { allow: "POST" });
  }
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405, { allow: "POST" });
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const batch = Array.isArray(payload);
  const messages = batch ? payload : [payload];

  // One token, but a read-only call does not need the send scope.
  const needed = new Set();
  for (const message of messages) {
    if (message?.method !== "tools/call") continue;
    needed.add(TOOL_SCOPES[message?.params?.name] || "email:send");
  }
  const scope = needed.has("email:send") ? "email:send" : "email:read";

  const auth = await authenticate(request, env, url, scope);
  if (auth.error) return auth.error;

  const responses = [];
  let session = null;
  for (const message of messages) {
    const response = await dispatchMcp(message, pipeline);
    if (message?.method === "initialize") session = crypto.randomUUID();
    if (response) responses.push(response);
  }

  const headers = session ? { "mcp-session-id": session } : {};
  if (!responses.length) return new Response(null, { status: 202, headers: cors(headers) });
  return json(batch ? responses : responses[0], 200, headers);
}

// -------------------------------------------------------------------- REST

async function handleApi(request, env, url, pipeline) {
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;

  const auth = await authenticate(request, env, url, restScope(path, method));
  if (auth.error) return auth.error;

  if (path === "/api/status" && method === "GET") {
    const total = await pipeline.stats();
    return json({ auth: auth.kind, scope: auth.scope, config: await pipeline.configSummary(), stats: total });
  }

  if (path === "/api/config" && method === "GET") {
    return json({ config: await pipeline.configSummary(), settings: await publicSettings(pipeline) });
  }

  if (path === "/api/config" && method === "PUT") {
    const patch = await body(request);
    if (patch.clear_key) patch.provider_key = null;
    if (patch.provider && !["resend", "brevo", "sendgrid", "mock"].includes(String(patch.provider))) {
      return json({ error: "provider must be resend, brevo, sendgrid or mock" }, 400);
    }
    await pipeline.saveSettings({
      provider: patch.provider,
      provider_key: patch.provider_key,
      from_email: patch.from_email,
      from_name: patch.from_name,
    });
    return json({ config: await pipeline.configSummary(), settings: await publicSettings(pipeline) });
  }

  if (path === "/api/sends" && method === "GET") {
    return toolResult(await callTool("list_sends", {
      limit: url.searchParams.get("limit") || 50,
      status: url.searchParams.get("status") || undefined,
    }, pipeline));
  }

  if (path === "/api/sends" && method === "POST") {
    return toolResult(await callTool("send_email", await body(request), pipeline), 201);
  }

  if (path === "/api/sends/bulk" && method === "POST") {
    return toolResult(await callTool("send_bulk", await body(request), pipeline), 201);
  }

  const retry = path.match(/^\/api\/sends\/([\w-]+)\/retry$/);
  if (retry && method === "POST") {
    return json({ send: await pipeline.retry(retry[1]) });
  }

  if (path === "/api/templates" && method === "GET") {
    return toolResult(await callTool("list_templates", {}, pipeline));
  }
  if (path === "/api/templates" && method === "POST") {
    return toolResult(await callTool("create_template", await body(request), pipeline), 201);
  }

  if (path === "/api/contacts" && method === "GET") {
    return toolResult(await callTool("list_contacts", {
      limit: url.searchParams.get("limit") || 50,
      search: url.searchParams.get("search") || undefined,
    }, pipeline));
  }
  if (path === "/api/contacts" && method === "POST") {
    return toolResult(await callTool("add_contact", await body(request), pipeline), 201);
  }
  if (path === "/api/contacts/unsubscribe" && method === "POST") {
    const { email } = await body(request);
    return json({ contact: await pipeline.unsubscribe(email) });
  }

  if (path === "/api/sequences" && method === "GET") {
    const sequences = await pipeline.listSequences();
    return json({ count: sequences.length, sequences });
  }
  if (path === "/api/sequences" && method === "POST") {
    return toolResult(await callTool("create_sequence", await body(request), pipeline), 201);
  }

  const enroll = path.match(/^\/api\/sequences\/([\w-]+)\/enroll$/);
  if (enroll && method === "POST") {
    const { email } = await body(request);
    return toolResult(await callTool("enroll_contact", { sequence: enroll[1], email }, pipeline), 201);
  }

  if (path === "/api/enrollments" && method === "GET") {
    return json({ enrollments: await pipeline.listEnrollments({ limit: 100 }) });
  }

  if (path === "/api/run" && method === "POST") {
    return json(await pipeline.runDue());
  }

  return json({ error: `No route for ${method} ${path}` }, 404);
}

async function publicSettings(pipeline) {
  const settings = await pipeline.getSettings();
  return {
    provider: settings.provider || null,
    from_email: settings.from_email || null,
    from_name: settings.from_name || null,
    has_stored_key: Boolean(settings.provider_key),
    key_hint: settings.provider_key ? `...${settings.provider_key.slice(-4)}` : null,
  };
}

// ------------------------------------------------------------------ OAuth

async function handleAuthorizeGet(request, env, url) {
  const sql = getSql(env);
  const request_ = await readAuthorizeRequest(sql, url);

  if (request_.error === "invalid_client" || !request_.redirectUri) {
    return page(renderErrorPage("Cannot authorize", request_.message, 400));
  }
  if (request_.error) {
    const target = new URL(request_.redirectUri);
    target.searchParams.set("error", request_.error);
    target.searchParams.set("error_description", request_.message);
    if (request_.state) target.searchParams.set("state", request_.state);
    return redirect(target.toString());
  }

  const signedIn = await ownerRequest(request, env);
  const fields = {
    client_id: request_.clientId,
    redirect_uri: request_.redirectUri,
    state: request_.state,
    scope: request_.scope,
    code_challenge: request_.codeChallenge,
    code_challenge_method: "S256",
    resource: request_.resource,
  };

  return html(renderConsentPage({
    clientName: request_.client.name,
    redirectUri: request_.redirectUri,
    scope: request_.scope,
    fields,
    csrf: await csrfToken(env),
    signedIn,
  }));
}

async function handleAuthorizePost(request, env, url) {
  const form = new URLSearchParams(await request.text());
  const sql = getSql(env);
  const target = new URL(`${url.origin}/oauth/authorize`);
  for (const [key, value] of form) {
    if (["password", "decision", "csrf"].includes(key)) continue;
    if (value) target.searchParams.set(key, value);
  }

  const request_ = await readAuthorizeRequest(sql, target);
  if (request_.error) {
    if (request_.error === "invalid_client" || !request_.redirectUri) {
      return page(renderErrorPage("Cannot authorize", request_.message, 400));
    }
    const back = new URL(request_.redirectUri);
    back.searchParams.set("error", request_.error);
    back.searchParams.set("error_description", request_.message);
    if (request_.state) back.searchParams.set("state", request_.state);
    return redirect(back.toString());
  }

  const fields = {
    client_id: request_.clientId,
    redirect_uri: request_.redirectUri,
    state: request_.state,
    scope: request_.scope,
    code_challenge: request_.codeChallenge,
    code_challenge_method: "S256",
    resource: request_.resource,
  };

  const csrf = form.get("csrf") || "";
  if (csrf !== (await csrfToken(env))) {
    return page(renderErrorPage("Cannot authorize", "The form token does not match. Open the authorize URL again.", 400));
  }

  let signedIn = await ownerRequest(request, env);
  const headers = {};
  if (!signedIn) {
    if (!env.ILOVEMAIL_OWNER_PASSWORD) return notConfigured(url.origin);
    if (!(await passwordMatches(form.get("password") || "", env.ILOVEMAIL_OWNER_PASSWORD))) {
      return html(renderConsentPage({
        clientName: request_.client.name,
        redirectUri: request_.redirectUri,
        scope: request_.scope,
        fields,
        csrf: await csrfToken(env),
        signedIn: false,
        error: "Wrong password. Try again.",
      }), 401);
    }
    headers["set-cookie"] = sessionCookie(await sessionValue(env), { secure: url.protocol === "https:" });
    signedIn = true;
  }

  if (form.get("decision") === "deny") {
    const denied = new URL(request_.redirectUri);
    denied.searchParams.set("error", "access_denied");
    denied.searchParams.set("error_description", "The owner denied this request.");
    if (request_.state) denied.searchParams.set("state", request_.state);
    return redirect(denied.toString(), headers);
  }

  const code = await issueCode(sql, {
    clientId: request_.clientId,
    redirectUri: request_.redirectUri,
    scope: request_.scope,
    codeChallenge: request_.codeChallenge,
    resource: request_.resource,
  });

  const back = new URL(request_.redirectUri);
  back.searchParams.set("code", code);
  if (request_.state) back.searchParams.set("state", request_.state);
  return redirect(back.toString(), headers);
}

async function handleLoginGet(request, env, url) {
  if (await ownerRequest(request, env)) return redirect(safeNext(url.searchParams.get("next")));
  return html(renderLoginPage({ next: safeNext(url.searchParams.get("next")) }));
}

async function handleLoginPost(request, env, url) {
  const form = new URLSearchParams(await request.text());
  if (!env.ILOVEMAIL_OWNER_PASSWORD) return notConfigured(url.origin);
  if (!(await passwordMatches(form.get("password") || "", env.ILOVEMAIL_OWNER_PASSWORD))) {
    return html(renderLoginPage({ next: safeNext(form.get("next")), error: "Wrong password. Try again." }), 401);
  }
  return redirect(safeNext(form.get("next")), {
    "set-cookie": sessionCookie(await sessionValue(env), { secure: url.protocol === "https:" }),
  });
}

async function handleRegister(request, env, url) {
  let input;
  try {
    input = (await request.json()) || {};
  } catch {
    return json({ error: "invalid_client_metadata", error_description: "The registration body must be JSON" }, 400);
  }
  const result = await createClient(getSql(env), input);
  if (result.error) return json(result, 400);
  return json(result, 201);
}

// ----------------------------------------------------------------- router

export async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });

  if (!env.DB) {
    return json({ error: "The DB binding is missing. Deploy with D1 attached." }, 500);
  }

  try {
    const pipeline = getPipeline(env);

    // OAuth discovery is public: a client needs it to find the endpoints.
    if (path === RESOURCE_METADATA || path === `${RESOURCE_METADATA}/mcp`) {
      return json(resourceMetadata(url.origin));
    }
    if (path === "/.well-known/oauth-authorization-server") {
      return json(serverMetadata(url.origin));
    }

    if (path === "/oauth/register" && request.method === "POST") {
      await pipeline.ensure();
      return await handleRegister(request, env, url);
    }
    if (path === "/oauth/token" && request.method === "POST") {
      await pipeline.ensure();
      const result = await handleToken(getSql(env), request);
      return json(result.body, result.status, result.status === 401 ? { "www-authenticate": 'Basic realm="ilovemail"' } : {});
    }
    if (path === "/oauth/authorize" && request.method === "GET") {
      await pipeline.ensure();
      return await handleAuthorizeGet(request, env, url);
    }
    if (path === "/oauth/authorize" && request.method === "POST") {
      await pipeline.ensure();
      return await handleAuthorizePost(request, env, url);
    }

    if (path === "/login" && request.method === "GET") return await handleLoginGet(request, env, url);
    if (path === "/login" && request.method === "POST") {
      await pipeline.ensure();
      return await handleLoginPost(request, env, url);
    }
    if (path === "/logout") {
      return redirect("/", { "set-cookie": clearedCookie({ secure: url.protocol === "https:" }) });
    }

    await pipeline.ensure();

    if (path === "/api/health") {
      const config = await pipeline.configSummary();
      return json({
        ok: true,
        service: SERVER_INFO.name,
        version: SERVER_INFO.version,
        provider: config.provider,
        configured: config.configured,
        simulated: config.simulated,
        auth: "oauth2.1",
        oauth_configured: Boolean(env.ILOVEMAIL_OWNER_PASSWORD),
        authorization_server: `${url.origin}/.well-known/oauth-authorization-server`,
        resource_metadata: `${url.origin}${RESOURCE_METADATA}`,
        mcp: `${url.origin}/mcp`,
      });
    }

    if (path === "/mcp") return await handleMcp(request, env, url, pipeline);
    if (path.startsWith("/api/")) return await handleApi(request, env, url, pipeline);

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  } catch (error) {
    const status = error instanceof ValidationError ? 400 : 500;
    return json({ error: String(error?.message || error) }, status);
  }
}

export default {
  fetch: handle,
};

export { COOKIE_NAME };
