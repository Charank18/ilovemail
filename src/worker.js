// Cloudflare Worker: static dashboard, REST API, and the remote MCP endpoint.
// One Pipeline instance per isolate, one SQL schema for the D1 database.

import { Pipeline } from "./store/pipeline.js";
import { d1Adapter } from "./store/d1.js";
import { createSender, fromEnv, parseFrom } from "./core/sender.js";
import { callTool } from "./core/tools.js";
import { dispatchMcp, SERVER_INFO } from "./mcp/server.js";
import { ValidationError } from "./core/template.js";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-api-key, mcp-protocol-version, mcp-session-id",
  "access-control-expose-headers": "mcp-session-id",
};

let cached = { db: null, pipeline: null };

function getPipeline(env) {
  if (cached.db === env.DB && cached.pipeline) return cached.pipeline;
  const sql = d1Adapter(env.DB);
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
  cached = { db: env.DB, pipeline };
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

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function requestKey(request) {
  const header = request.headers.get("authorization") || "";
  if (/^bearer\s+/i.test(header)) return header.replace(/^bearer\s+/i, "").trim();
  return request.headers.get("x-api-key") || "";
}

function authorized(request, env) {
  if (!env.ILOVEMAIL_API_KEY) return true;
  return safeEqual(requestKey(request), env.ILOVEMAIL_API_KEY);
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

async function handleMcp(request, env, pipeline) {
  if (request.method === "GET") {
    return json({ error: "The MCP endpoint accepts POST only" }, 405, { allow: "POST" });
  }
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405, { allow: "POST" });
  }
  if (!authorized(request, env)) {
    return json({ error: "Unauthorized. Send Authorization: Bearer <ILOVEMAIL_API_KEY>." }, 401);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const batch = Array.isArray(payload);
  const messages = batch ? payload : [payload];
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

async function handleApi(request, env, url, pipeline) {
  if (!authorized(request, env)) {
    return json({ error: "Unauthorized. Send Authorization: Bearer <ilovemail_API_KEY>." }, 401);
  }

  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;

  if (path === "/api/status" && method === "GET") {
    const total = await pipeline.stats();
    return json({ config: await pipeline.configSummary(), stats: total });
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

export async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });

  if (!env.DB) {
    return json({ error: "The DB binding is missing. Deploy with D1 attached." }, 500);
  }

  try {
    const pipeline = getPipeline(env);

    if (path === "/api/health") {
      const config = await pipeline.configSummary();
      return json({
        ok: true,
        service: SERVER_INFO.name,
        version: SERVER_INFO.version,
        provider: config.provider,
        configured: config.configured,
        simulated: config.simulated,
        auth: env.ILOVEMAIL_API_KEY ? "api key" : "open",
        mcp: `${url.origin}/mcp`,
      });
    }

    if (path === "/mcp") return handleMcp(request, env, pipeline);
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
