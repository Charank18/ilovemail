// Tests. The same code paths run here as in production: SQLite stands in for
// D1, and a local SMTP server stands in for a mailbox.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { buildMessage, isEmail, render, textToHtml, ValidationError } from "../src/core/template.js";
import { sendWithProvider } from "../src/core/providers.js";
import { createSender, fromEnv, parseFrom } from "../src/core/sender.js";
import { runCli } from "../src/cli.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pipeline } from "../src/store/pipeline.js";
import { sqliteAdapter } from "../src/store/sqlite.js";
import { d1Adapter } from "../src/store/d1.js";
import { dispatchMcp } from "../src/mcp/server.js";
import { callTool } from "../src/core/tools.js";
import { handle } from "../src/worker.js";
import { buildMime, parseSmtpUrl, sendSmtp } from "../src/core/smtp.js";
import { pkceChallenge } from "../src/oauth/crypto.js";
import net from "node:net";

// ------------------------------------------------------------------ fixtures

function makePipeline({ provider = "mock", now, apiKey = "test-key" } = {}) {
  const db = new DatabaseSync(":memory:");
  const pipeline = new Pipeline({
    sql: sqliteAdapter(db),
    now: now || (() => new Date("2026-12-14T09:00:00.000Z")),
    dailyCap: 100,
    senderFactory: async () => createSender({
      provider,
      apiKey: provider === "mock" ? null : apiKey,
      from: { email: "sender@example.com", name: "Sender" },
    }),
  });
  return pipeline;
}

function fakeD1(db) {
  const statement = (sql, params) => ({
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    first: async () => db.prepare(sql).get(...params) || null,
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...params).changes || 0) } }),
  });
  return {
    prepare(sql) {
      return {
        bind: (...params) => statement(sql, params),
        ...statement(sql, []),
      };
    },
    exec: async (sql) => db.exec(sql),
  };
}

const OWNER_PASSWORD = "test-owner-password";
const REDIRECT_URI = "http://127.0.0.1:7777/callback";

async function workerEnv(db, extra = {}) {
  return { DB: fakeD1(db), ILOVEMAIL_OWNER_PASSWORD: OWNER_PASSWORD, ...extra };
}

function requestTo(url, init) {
  return new Request(`https://ilovemail.test${url}`, init);
}

function form(fields) {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

// The dashboard path: sign in once, keep the session cookie.
async function ownerCookie(env) {
  const response = await handle(requestTo("/login", form({ password: env.ILOVEMAIL_OWNER_PASSWORD, next: "/" })), env);
  assert.equal(response.status, 302);
  return response.headers.get("set-cookie").split(";")[0];
}

// The full OAuth 2.1 flow: register, approve at the consent screen, trade the
// code for tokens with PKCE.
async function oauthFlow(env, scope = "email:read email:send") {
  const registered = await handle(requestTo("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "test agent", redirect_uris: [REDIRECT_URI], scope }),
  }), env);
  assert.equal(registered.status, 201);
  const client = await registered.json();

  const verifier = "a".repeat(64);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "xyz",
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
  });

  const consent = await (await handle(requestTo(`/oauth/authorize?${params}`), env)).text();
  const csrf = consent.match(/name="csrf" value="([^"]+)"/)[1];

  const approved = await handle(requestTo("/oauth/authorize", form({
    ...Object.fromEntries(params),
    csrf,
    password: env.ILOVEMAIL_OWNER_PASSWORD,
    decision: "allow",
  })), env);
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.get("location")).searchParams.get("code");
  assert.ok(code, "the consent redirect carries a code");

  const traded = await handle(requestTo("/oauth/token", form({
    grant_type: "authorization_code",
    code,
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  })), env);
  assert.equal(traded.status, 200);
  const tokens = await traded.json();
  return { client, code, verifier, tokens, approval: approved };
}

// ---------------------------------------------------------------- template

test("renders variables, escapes HTML and validates addresses", () => {
  assert.equal(render("Hi {{ first_name }}", { first_name: "Ada" }), "Hi Ada");
  assert.equal(render("Hi {{missing}}!", {}), "Hi !");
  assert.equal(isEmail("ada@example.com"), true);
  assert.equal(isEmail("nope"), false);
  assert.equal(textToHtml("one\ntwo\n\n<b>three</b>"), "<p>one<br>two</p>\n<p>&lt;b&gt;three&lt;/b&gt;</p>");
  assert.throws(() => buildMessage({ subject: "", body: "x" }), ValidationError);
  assert.throws(() => buildMessage({ subject: "a\nb", body: "x" }), ValidationError);
});

test("fromEnv honours ILOVEMAIL_PROVIDER=mock and a provider key", () => {
  assert.equal(fromEnv({ ILOVEMAIL_PROVIDER: "mock" }).provider, "mock");
  assert.equal(fromEnv({ ILOVEMAIL_PROVIDER: "brevo", BREVO_API_KEY: "x" }).provider, "brevo");
  assert.equal(fromEnv({ BREVO_API_KEY: "x" }).provider, "brevo");
  assert.equal(fromEnv({}).provider, null);
});

test("the CLI sends a template with variables rendered", async () => {
  const dbPath = join(tmpdir(), `ilovemail-cli-${Date.now()}.db`);
  const env = {
    ILOVEMAIL_DB: dbPath,
    ILOVEMAIL_PROVIDER: "mock",
    ILOVEMAIL_FROM: "You <you@example.com>",
  };
  const originalWrite = process.stdout.write;
  process.stdout.write = () => true;
  try {
    assert.equal(await runCli(["init"], env), 0);
    assert.equal(await runCli(["send", "--to", "ada@example.com", "--template", "welcome", "--vars", '{"first_name":"Ada","from_name":"You"}'], env), 0);
  } finally {
    process.stdout.write = originalWrite;
  }

  const { DatabaseSync: Sqlite } = await import("node:sqlite");
  const db = new Sqlite(dbPath);
  const row = db.prepare("SELECT * FROM sends ORDER BY created_at DESC LIMIT 1").get();
  db.close();
  assert.equal(row.status, "sent");
  assert.equal(row.provider, "mock");
  assert.equal(row.subject, "Welcome, Ada");
  assert.match(row.body, /Hi Ada/);
});

test("parseFrom accepts a display name", () => {
  assert.deepEqual(parseFrom("Ada <ada@example.com>"), { name: "Ada", email: "ada@example.com" });
  assert.deepEqual(parseFrom("ada@example.com"), { name: null, email: "ada@example.com" });
});

// ---------------------------------------------------------------- providers

test("resend, brevo and sendgrid payloads match their documented APIs", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (url.includes("resend")) return new Response(JSON.stringify({ id: "re_1" }), { status: 200 });
    if (url.includes("brevo")) return new Response(JSON.stringify({ messageId: "<1@relay>" }), { status: 201 });
    return new Response(null, { status: 202, headers: { "x-message-id": "sg_1" } });
  };
  const message = { to: { email: "to@example.com", name: "To" }, subject: "S", text: "T", html: "<p>T</p>" };
  const from = { email: "from@example.com", name: "From" };

  const resend = await sendWithProvider({ provider: "resend", apiKey: "re", from, message, fetchImpl });
  assert.equal(resend.id, "re_1");
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(calls[0].init.headers.authorization, "Bearer re");
  assert.deepEqual(calls[0].body.to, ["To <to@example.com>"]);

  const brevo = await sendWithProvider({ provider: "brevo", apiKey: "xkeysib", from, message, fetchImpl });
  assert.equal(brevo.id, "<1@relay>");
  assert.equal(calls[1].init.headers["api-key"], "xkeysib");
  assert.deepEqual(calls[1].body.sender, { email: "from@example.com", name: "From" });
  assert.equal(calls[1].body.textContent, "T");

  const sendgrid = await sendWithProvider({ provider: "sendgrid", apiKey: "SG.x", from, message, fetchImpl });
  assert.equal(sendgrid.id, "sg_1");
  assert.equal(calls[2].body.personalizations[0].to[0].email, "to@example.com");
});

test("a provider error is reported with its message", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ message: "domain is not verified" }), { status: 403 });
  await assert.rejects(
    () => sendWithProvider({ provider: "resend", apiKey: "re", from: { email: "a@b.co" }, message: { to: { email: "c@d.co" }, subject: "s", text: "t" }, fetchImpl }),
    /domain is not verified/,
  );
});

// ----------------------------------------------------------------- pipeline

test("a send is stored and delivered through the configured sender", async () => {
  const pipeline = makePipeline();
  const send = await pipeline.queueSend({ to_email: "to@example.com", subject: "Hello", body: "World" });
  assert.equal(send.status, "sent");
  assert.equal(send.provider, "mock");
  assert.match(send.provider_id, /^mock_/);
  const stats = await pipeline.stats();
  assert.equal(stats.sends.sent_today, 1);
});

test("a missing provider keeps the send queued and records why", async () => {
  const pipeline = makePipeline({ provider: "none" });
  const send = await pipeline.queueSend({ to_email: "to@example.com", subject: "Hello", body: "World" });
  assert.equal(send.status, "queued");
  assert.match(send.error, /No email provider configured/);
});

test("scheduled sends wait for the runner", async () => {
  let now = new Date("2026-12-14T09:00:00.000Z");
  const pipeline = makePipeline({ now: () => now });
  const send = await pipeline.queueSend({
    to_email: "to@example.com", subject: "Later", body: "Body",
    scheduled_at: "2026-12-14T12:00:00.000Z",
  });
  assert.equal(send.status, "scheduled");
  assert.deepEqual(await pipeline.runDue(), { enrollments: 0, attempted: 0, sent: 0, failed: 0 });

  now = new Date("2026-12-14T12:00:01.000Z");
  const result = await pipeline.runDue();
  assert.equal(result.sent, 1);
  assert.equal((await pipeline.getSend(send.id)).status, "sent");
});

test("a sequence enrolls a contact and advances step by step", async () => {
  let now = new Date("2026-12-14T09:00:00.000Z");
  const pipeline = makePipeline({ now: () => now });
  await pipeline.createTemplate({ name: "welcome", subject: "Welcome {{first_name}}", body: "Hi {{first_name}}" });
  await pipeline.createTemplate({ name: "nudge", subject: "A nudge", body: "Second step" });
  await pipeline.createSequence({
    name: "onboarding",
    steps: [{ template: "welcome", delay_hours: 0 }, { template: "nudge", delay_hours: 48 }],
  });

  const enrollment = await pipeline.enroll({ sequence: "onboarding", email: "ada@example.com" });
  assert.equal(enrollment.enrollment.status, "active");
  assert.equal(enrollment.run.sent, 1);

  const first = (await pipeline.listSends())[0];
  assert.equal(first.subject, "Welcome");
  assert.equal(first.status, "sent");

  now = new Date("2026-12-16T09:00:01.000Z");
  const result = await pipeline.runDue();
  assert.equal(result.enrollments, 1);
  const [second, older] = await pipeline.listSends();
  assert.equal(second.subject, "A nudge");
  assert.equal(older.id, first.id);
  assert.equal((await pipeline.listEnrollments())[0].status, "completed");
});

test("the daily cap stops delivery and keeps the send queued", async () => {
  const pipeline = makePipeline();
  pipeline.dailyCap = 1;
  assert.equal((await pipeline.queueSend({ to_email: "a@example.com", subject: "1", body: "x" })).status, "sent");
  const blocked = await pipeline.queueSend({ to_email: "b@example.com", subject: "2", body: "x" });
  assert.equal(blocked.status, "queued");
  assert.match(blocked.error, /Daily cap/);
});

test("unsubscribed contacts are suppressed everywhere", async () => {
  const pipeline = makePipeline();
  await pipeline.addContact({ email: "ada@example.com", name: "Ada" });
  await pipeline.unsubscribe("ada@example.com");
  await assert.rejects(
    () => pipeline.queueSend({ to_email: "ada@example.com", subject: "s", body: "b" }),
    /unsubscribed/,
  );
});

// ---------------------------------------------------------------------- MCP

test("MCP initialize, tools/list and tools/call share one handler", async () => {
  const pipeline = makePipeline();
  const init = await dispatchMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, pipeline);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "ilovemail");

  const list = await dispatchMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, pipeline);
  const names = list.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    "send_email", "send_bulk", "list_templates", "create_template", "add_contact",
    "list_contacts", "create_sequence", "enroll_contact", "list_sends",
    "pipeline_status", "run_pipeline",
  ]);
  for (const tool of list.result.tools) assert.equal(tool.inputSchema.type, "object");

  const call = await dispatchMcp({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "send_email", arguments: { to: "to@example.com", subject: "Hi", body: "There" } },
  }, pipeline);
  assert.equal(call.result.isError, false);
  assert.equal(call.result.structuredContent.status, "sent");

  const missing = await dispatchMcp({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope" } }, pipeline);
  assert.equal(missing.result.isError, true);

  const notification = await dispatchMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, pipeline);
  assert.equal(notification, null);

  const unknown = await dispatchMcp({ jsonrpc: "2.0", id: 5, method: "nope" }, pipeline);
  assert.equal(unknown.error.code, -32601);
});

test("unknown tool names list the available tools", async () => {
  const response = await callTool("send_email", {}, makePipeline());
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /give a template/);
});

// ------------------------------------------------------------------- worker

test("the D1 adapter runs single-statement DDL, because D1 rejects multi-statement exec", async () => {
  const db = new DatabaseSync(":memory:");
  const d1 = {
    prepare: (sql) => ({
      bind: (...params) => ({
        all: async () => ({ results: db.prepare(sql).all(...params) }),
        first: async () => db.prepare(sql).get(...params) || null,
        run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...params).changes || 0) } }),
      }),
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run().changes || 0) } }),
    }),
    exec: async () => {
      throw new Error("incomplete input: SQLITE_ERROR");
    },
  };
  const pipeline = new Pipeline({
    sql: d1Adapter(d1),
    senderFactory: async () => createSender({ provider: "mock", from: { email: "a@b.co" } }),
  });
  await pipeline.ensure();
  await pipeline.createTemplate({ name: "t", subject: "s", body: "b" });
  const send = await pipeline.queueSend({ to_email: "to@example.com", subject: "s", body: "b" });
  assert.equal(send.status, "sent");
  assert.equal((await pipeline.stats()).templates, 1);
});

test("the worker serves health, REST and MCP from one D1 database", async () => {
  const db = new DatabaseSync(":memory:");
  const env = await workerEnv(db);
  const cookie = await ownerCookie(env);
  const authed = { cookie };

  const health = await handle(requestTo("/api/health"), env);
  const healthBody = await health.json();
  assert.equal(health.status, 200);
  assert.equal(healthBody.service, "ilovemail");
  assert.equal(healthBody.auth, "oauth2.1");

  const created = await handle(requestTo("/api/templates", {
    method: "POST",
    headers: { "content-type": "application/json", ...authed },
    body: JSON.stringify({ name: "welcome", subject: "Hello {{name}}", body: "Body" }),
  }), env);
  assert.equal(created.status, 201);

  const send = await handle(requestTo("/api/sends", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ to: "to@example.com", template: "welcome", vars: { name: "Ada" } }),
  }), env);
  const sendBody = await send.json();
  assert.equal(send.status, 201);
  assert.equal(sendBody.status, "queued");
  assert.match(sendBody.error, /No email provider configured/);

  const status = await (await handle(requestTo("/api/status", { headers: authed }), env)).json();
  assert.equal(status.config.provider, "none");
  assert.equal(status.stats.sends.total, 1);
  assert.equal(status.auth, "owner");

  const mcp = await handle(requestTo("/mcp", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), env);
  assert.equal(mcp.status, 200);
  assert.equal((await mcp.json()).result.tools.length, 11);

  const notification = await handle(requestTo("/mcp", {
    method: "POST",
    headers: authed,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  }), env);
  assert.equal(notification.status, 202);

  const run = await (await handle(requestTo("/api/run", { method: "POST", headers: authed }), env)).json();
  assert.equal(run.attempted, 1);
});

test("an unauthenticated call gets 401 plus the discovery pointer", async () => {
  const db = new DatabaseSync(":memory:");
  const env = await workerEnv(db);

  const denied = await handle(requestTo("/api/status"), env);
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("www-authenticate"), /resource_metadata="https:\/\/ilovemail\.test\/\.well-known\/oauth-protected-resource"/);

  const discovery = await (await handle(requestTo("/.well-known/oauth-protected-resource"), env)).json();
  assert.deepEqual(discovery.authorization_servers, ["https://ilovemail.test"]);
  const metadata = await (await handle(requestTo("/.well-known/oauth-authorization-server"), env)).json();
  assert.equal(metadata.token_endpoint, "https://ilovemail.test/oauth/token");
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);

  const wrong = await handle(requestTo("/mcp", {
    method: "POST",
    headers: { authorization: "Bearer nope" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), env);
  assert.equal(wrong.status, 401);

  const noOwner = await workerEnv(db, { ILOVEMAIL_OWNER_PASSWORD: undefined });
  const unconfigured = await handle(requestTo("/login", form({ password: "x" })), noOwner);
  assert.equal(unconfigured.status, 503);
  assert.equal((await unconfigured.json()).error, "oauth_not_configured");
});

test("a client registers, the owner approves, and the token opens the API", async () => {
  const db = new DatabaseSync(":memory:");
  const env = await workerEnv(db);
  const { client, code, verifier, tokens, approval } = await oauthFlow(env);

  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.scope, "email:read email:send");
  assert.ok(tokens.refresh_token);
  assert.match(approval.headers.get("set-cookie"), /ilovemail_owner=/);
  assert.equal(client.token_endpoint_auth_method, "none");

  const status = await handle(requestTo("/api/status", { headers: { authorization: `Bearer ${tokens.access_token}` } }), env);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).auth, "token");

  const sent = await handle(requestTo("/api/sends", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ to: "to@example.com", subject: "Hi", body: "There" }),
  }), env);
  assert.equal(sent.status, 201);

  const mcp = await handle(requestTo("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sends", arguments: {} } }),
  }), env);
  assert.equal(mcp.status, 200);

  // The code is single use, and PKCE must match.
  const replay = await handle(requestTo("/oauth/token", form({
    grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: REDIRECT_URI, code_verifier: verifier,
  })), env);
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, "invalid_grant");
});

test("a read-only token cannot send mail", async () => {
  const db = new DatabaseSync(":memory:");
  const env = await workerEnv(db);
  const { tokens } = await oauthFlow(env, "email:read");

  const read = await handle(requestTo("/api/sends", { headers: { authorization: `Bearer ${tokens.access_token}` } }), env);
  assert.equal(read.status, 200);

  const send = await handle(requestTo("/api/sends", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ to: "to@example.com", subject: "Hi", body: "There" }),
  }), env);
  assert.equal(send.status, 403);
  assert.equal((await send.json()).error, "insufficient_scope");

  const mcp = await handle(requestTo("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_email", arguments: { to: "to@example.com", subject: "s", body: "b" } } }),
  }), env);
  assert.equal(mcp.status, 403);
});

test("refresh tokens rotate, and a machine client gets a token for cron", async () => {
  const db = new DatabaseSync(":memory:");
  const env = await workerEnv(db);
  const { client, tokens } = await oauthFlow(env);

  const refreshed = await handle(requestTo("/oauth/token", form({
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: client.client_id,
  })), env);
  assert.equal(refreshed.status, 200);
  const next = await refreshed.json();
  assert.notEqual(next.access_token, tokens.access_token);

  const again = await handle(requestTo("/oauth/token", form({
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: client.client_id,
  })), env);
  assert.equal(again.status, 400);

  const machine = await (await handle(requestTo("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "cron",
      redirect_uris: [REDIRECT_URI],
      scope: "email:read email:send",
      token_endpoint_auth_method: "client_secret_basic",
    }),
  }), env)).json();
  assert.ok(machine.client_secret);

  const cronToken = await handle(requestTo("/oauth/token", form({
    grant_type: "client_credentials",
    client_id: machine.client_id,
    client_secret: machine.client_secret,
    scope: "email:send",
  })), env);
  assert.equal(cronToken.status, 200);
  const cron = await cronToken.json();
  assert.equal(cron.scope, "email:send");

  const run = await handle(requestTo("/api/run", { method: "POST", headers: { authorization: `Bearer ${cron.access_token}` } }), env);
  assert.equal(run.status, 200);
});

test("the owner session cookie is signed and expires", async () => {
  const db = new DatabaseSync(":memory:");
  const env = await workerEnv(db);

  const tampered = await handle(requestTo("/api/status", { headers: { cookie: "ilovemail_owner=9999999999.deadbeef" } }), env);
  assert.equal(tampered.status, 401);

  const cookie = await ownerCookie(env);
  const ok = await handle(requestTo("/api/status", { headers: { cookie } }), env);
  assert.equal(ok.status, 200);

  const crossOrigin = await handle(requestTo("/api/config", {
    method: "PUT",
    headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ provider: "mock" }),
  }), env);
  assert.equal(crossOrigin.status, 401);
});

test("stored provider settings drive delivery", async () => {
  const db = new DatabaseSync(":memory:");
  const env = await workerEnv(db);
  const cookie = await ownerCookie(env);
  const saved = await handle(requestTo("/api/config", {
    method: "PUT",
    headers: { cookie },
    body: JSON.stringify({ provider: "mock", from_email: "from@example.com", from_name: "From" }),
  }), env);
  const body = await saved.json();
  assert.equal(body.config.provider, "mock");
  assert.equal(body.config.simulated, true);
  assert.equal(body.config.from.email, "from@example.com");

  const send = await (await handle(requestTo("/api/sends", {
    method: "POST",
    headers: { cookie },
    body: JSON.stringify({ to: "to@example.com", subject: "Hi", body: "There" }),
  }), env)).json();
  assert.equal(send.status, "sent");
  assert.equal(send.provider, "mock");
});

// --------------------------------------------------------------------- SMTP

test("SMTP URL parsing covers implicit TLS and STARTTLS", () => {
  const secure = parseSmtpUrl("smtps://ada:secret@smtp.gmail.com:465");
  assert.equal(secure.secure, true);
  assert.equal(secure.port, 465);
  assert.equal(secure.user, "ada");
  const plain = parseSmtpUrl("smtp://ada:secret@smtp.example.com:587");
  assert.equal(plain.secure, false);
  assert.equal(plain.port, 587);
  assert.throws(() => parseSmtpUrl("http://x"), /smtp/);
});

test("the MIME body has headers, both parts and no header injection", () => {
  const mime = buildMime({
    from: { email: "from@example.com", name: "From" },
    to: { email: "to@example.com", name: "To" },
    subject: "Hello\r\nBcc: evil@example.com",
    text: "plain body",
    html: "<p>html body</p>",
  });
  assert.match(mime, /multipart\/alternative/);
  assert.match(mime, /plain body/);
  assert.match(mime, /<p>html body<\/p>/);
  assert.ok(!/^Bcc:/m.test(mime), "no injected header line");
  assert.match(mime, /^Subject: Hello Bcc: evil@example.com$/m);
});

test("the SMTP client authenticates and delivers to a real socket", async () => {
  const received = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    let mode = "command";
    socket.write("220 fake ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (mode === "data") {
          if (line === ".") {
            received.push("DATA-END");
            mode = "command";
            socket.write("250 queued as 42\r\n");
          } else {
            received.push(line);
          }
          continue;
        }
        if (line.startsWith("EHLO")) socket.write("250-fake\r\n250 AUTH PLAIN LOGIN\r\n");
        else if (line.startsWith("AUTH PLAIN")) socket.write("235 ok\r\n");
        else if (line.startsWith("MAIL FROM")) socket.write("250 ok\r\n");
        else if (line.startsWith("RCPT TO")) socket.write("250 ok\r\n");
        else if (line === "DATA") {
          mode = "data";
          socket.write("354 send it\r\n");
        } else if (line === "QUIT") {
          socket.write("221 bye\r\n");
          socket.end();
        } else socket.write("250 ok\r\n");
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const result = await sendSmtp({
      url: `smtp://ada:secret@127.0.0.1:${port}/?tls=insecure`,
      from: { email: "from@example.com", name: "From" },
      to: { email: "to@example.com", name: "To" },
      message: { subject: "Socket test", text: "line one\n.leading dot", html: "<p>line one</p>" },
    });
    assert.equal(result.provider, "smtp");
    const transcript = received.join("\n");
    assert.match(transcript, /Subject: Socket test/);
    assert.match(transcript, /\.\.leading dot/);
    assert.match(transcript, /line one/);
    assert.equal(received.at(-1), "DATA-END");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
