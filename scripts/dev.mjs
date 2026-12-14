// Local dev server: the real Worker code, a SQLite stand-in for D1, and the
// dashboard from web/. Usage: node scripts/dev.mjs [port]

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { handle } from "../src/worker.js";

const root = fileURLToPath(new URL("../web/", import.meta.url));
const port = Number(process.argv[2] || process.env.PORT || 4173);
const db = new DatabaseSync(process.env.ILOVEMAIL_DB || "ilovemail-dev.db");

const statement = (sql, params) => ({
  all: async () => ({ results: db.prepare(sql).all(...params) }),
  first: async () => db.prepare(sql).get(...params) || null,
  run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...params).changes || 0) } }),
});

const D1 = {
  prepare: (sql) => ({ bind: (...params) => statement(sql, params), ...statement(sql, []) }),
  exec: async (sql) => db.exec(sql),
};

const env = {
  ...process.env,
  DB: D1,
  ILOVEMAIL_OWNER_PASSWORD: process.env.ILOVEMAIL_OWNER_PASSWORD || "dev-owner-password",
  ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
};

console.log(`owner login: http://127.0.0.1:${port}/login (password: ${env.ILOVEMAIL_OWNER_PASSWORD})`);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

async function serveStatic(request, response) {
  const url = new URL(request.url, "http://localhost");
  const relative = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
  const file = path.join(root, relative);
  if (!file.startsWith(root)) {
    response.writeHead(403).end("Forbidden");
    return;
  }
  try {
    const body = await fs.readFile(file);
    response.writeHead(200, {
      "content-type": TYPES[path.extname(file)] || "application/octet-stream",
      "cache-control": "no-store",
    }).end(body);
  } catch {
    response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  }
}

const server = http.createServer(async (request, response) => {
  const isWorker =
    request.url === "/mcp" ||
    request.url.startsWith("/mcp?") ||
    request.url.startsWith("/api/") ||
    request.url.startsWith("/oauth/") ||
    request.url.startsWith("/.well-known/") ||
    request.url === "/login" ||
    request.url.startsWith("/login?") ||
    request.url === "/logout";
  if (!isWorker) return serveStatic(request, response);

  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;

  const workerResponse = await handle(
    new Request(`http://127.0.0.1:${port}${request.url}`, {
      method: request.method,
      headers: request.headers,
      body,
    }),
    env,
  );

  response.writeHead(workerResponse.status, Object.fromEntries(workerResponse.headers));
  response.end(Buffer.from(await workerResponse.arrayBuffer()));
});

server.listen(port, "127.0.0.1", () => {
  console.log(`ilovemail dev server on http://127.0.0.1:${port}`);
});
