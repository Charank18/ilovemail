// MCP JSON-RPC dispatch, shared by the stdio server and the Worker's /mcp.
// Implements the tool surface with hand-written JSON-RPC: no SDK.

import { TOOLS, callTool } from "../core/tools.js";

export const VERSION = "0.1.0";
export const SERVER_INFO = { name: "ilovemail", title: "iLoveMail email pipeline", version: VERSION };
export const PROTOCOLS = ["2025-06-18", "2025-11-25", "2026-07-28"];

function result(id, value) {
  return { jsonrpc: "2.0", id, result: value };
}

function error(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

// Returns a response object, or null for a notification (HTTP 202, no body).
export async function dispatchMcp(message, pipeline) {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return error(message?.id, -32600, "Invalid JSON-RPC request");
  }
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  if (method === "initialize") {
    return result(id, {
      protocolVersion: params?.protocolVersion || "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions:
        "iLoveMail sends email through your own provider or mailbox. Use send_email for one message, create_sequence plus enroll_contact for automated follow-ups, and run_pipeline when a scheduled step is due.",
    });
  }

  if (method === "server/discover") {
    return result(id, {
      protocolVersion: "2026-07-28",
      supportedProtocolVersions: PROTOCOLS,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
    });
  }

  if (method.startsWith("notifications/")) return null;

  if (method === "ping") return result(id, {});

  if (method === "tools/list") return result(id, { tools: TOOLS });

  if (method === "tools/call") {
    const name = params?.name;
    if (!name) return error(id, -32602, "tools/call requires a tool name");
    const response = await callTool(name, params?.arguments || {}, pipeline);
    return result(id, response);
  }

  if (method === "resources/list") return result(id, { resources: [] });
  if (method === "prompts/list") return result(id, { prompts: [] });

  if (isNotification) return null;
  return error(id, -32601, `Method not found: ${method}`);
}
