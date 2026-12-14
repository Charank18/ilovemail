// Local runtime: node:sqlite database, SMTP mailbox or HTTP provider, CLI and
// the stdio MCP server. No dependencies.

import { Pipeline } from "./store/pipeline.js";
import { openSqlite, sqliteAdapter } from "./store/sqlite.js";
import { createSender, fromEnv, parseFrom } from "./core/sender.js";
import { buildMessage } from "./core/template.js";
import { parseSmtpUrl, smtpSender } from "./core/smtp.js";
import { dispatchMcp } from "./mcp/server.js";

export function localSender(env = process.env) {
  if (env.SMTP_URL) {
    const parsed = parseSmtpUrl(env.SMTP_URL);
    return smtpSender({ url: env.SMTP_URL, from: parseFrom(env.ILOVEMAIL_FROM || parsed.from) });
  }
  const config = fromEnv(env);
  return createSender({ provider: config.provider, apiKey: config.apiKey, from: config.from });
}

export function localPipeline(env = process.env) {
  const db = openSqlite(env.ILOVEMAIL_DB || "ilovemail.db");
  const sql = sqliteAdapter(db);
  return new Pipeline({
    sql,
    dailyCap: Number(env.ILOVEMAIL_DAILY_CAP || 100),
    senderFactory: async () => localSender(env),
  });
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { positional, flags };
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function flag(flags, name) {
  const value = flags[name];
  return value === true ? undefined : value;
}

function vars(flags) {
  if (!flags.vars) return {};
  try {
    return JSON.parse(flags.vars);
  } catch {
    throw new Error("--vars must be JSON, for example '{\"first_name\":\"Ada\"}'");
  }
}

const HELP = `ilovemail — email pipeline with an MCP server

Usage: ilovemail <command> [options]

  mcp                              start the stdio MCP server
  status                           provider, sender and counts
  send --to <email> [--name <name>] [--template <name>] [--subject <s> --body <b>]
       [--html <html>] [--vars '<json>'] [--at <iso date>]
  run                              send every due sequence step and queued email
  sends [--limit 20] [--status sent|queued|failed]

  contact list [--search <text>]    list contacts
  contact add --email <email> [--name <name>] [--fields '<json>']
  contact unsubscribe --email <email>

  template list
  template create --name <name> --subject <s> --body <b>

  sequence list
  sequence create --name <name> --steps "welcome:0,follow-up:48"
  enroll --sequence <name> --email <email>

  init                              add a sample template and sequence

Environment:
  SMTP_URL=smtps://user:app-password@smtp.gmail.com:465   free delivery from your mailbox
  ILOVEMAIL_FROM="You <you@gmail.com>"                     sender address
  RESEND_API_KEY | BREVO_API_KEY | SENDGRID_API_KEY       or an HTTP provider
  ILOVEMAIL_PROVIDER                                       force resend, brevo, sendgrid, mock
  ILOVEMAIL_DB=ilovemail.db                                 database file
  ILOVEMAIL_DAILY_CAP=100                                  safety cap per UTC day
`;

async function cmdSend() {}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const command = argv[0];
  const { positional, flags } = parseArgs(argv.slice(1));

  if (!command || command === "help" || command === "--help") {
    process.stdout.write(HELP);
    return 0;
  }

  const pipeline = localPipeline(env);
  await pipeline.ensure();

  switch (command) {
    case "status": {
      print({ config: await pipeline.configSummary(), stats: await pipeline.stats() });
      return 0;
    }
    case "init": {
      await pipeline.createTemplate({
        name: "welcome",
        subject: "Welcome, {{first_name}}",
        body: "Hi {{first_name}},\n\nYou are on the list. Reply to this email and a human answers.\n\n— {{from_name}}",
      });
      await pipeline.createTemplate({
        name: "follow-up",
        subject: "One question, {{first_name}}",
        body: "Hi {{first_name}},\n\nDid the first note make sense? If not, tell me what is missing.\n\n— {{from_name}}",
      });
      await pipeline.createSequence({
        name: "onboarding",
        steps: [
          { template: "welcome", delay_hours: 0 },
          { template: "follow-up", delay_hours: 48 },
        ],
      });
      print({ ok: true, created: ["welcome", "follow-up", "onboarding"] });
      return 0;
    }
    case "send": {
      let subject = flags.subject || "";
      let body = flags.body || "";
      let templateId = null;
      if (flags.template) {
        const template = await pipeline.findTemplate(flags.template);
        if (!template) throw new Error(`unknown template: ${flags.template}`);
        subject = template.subject;
        body = template.body;
        templateId = template.id;
      }
      const to = flag(flags, "to");
      if (!to) throw new Error("--to is required");
      const message = buildMessage({ subject, body, html: flags.html, vars: vars(flags) });
      const result = await pipeline.queueSend({
        to_email: to,
        to_name: flag(flags, "name") || null,
        subject: message.subject,
        body: message.text,
        html: message.html,
        template_id: templateId,
        scheduled_at: flags.at || null,
      });
      print(result);
      return result.status === "failed" ? 1 : 0;
    }
    case "run": {
      print(await pipeline.runDue());
      return 0;
    }
    case "sends": {
      print({ sends: await pipeline.listSends({ limit: flag(flags, "limit") || 20, status: flags.status || undefined }) });
      return 0;
    }
    case "contact": {
      const action = positional[0] || "list";
      if (action === "add") {
        print(await pipeline.addContact({
          email: flags.email,
          name: flag(flags, "name"),
          fields: vars(flags),
        }));
        return 0;
      }
      if (action === "unsubscribe") {
        print(await pipeline.unsubscribe(flags.email));
        return 0;
      }
      print({ contacts: await pipeline.listContacts({ limit: 100, search: flag(flags, "search") }) });
      return 0;
    }
    case "template": {
      const action = positional[0] || "list";
      if (action === "create") {
        print(await pipeline.createTemplate({
          name: flags.name,
          subject: flags.subject,
          body: flags.body,
        }));
        return 0;
      }
      print({ templates: await pipeline.listTemplates() });
      return 0;
    }
    case "sequence": {
      const action = positional[0] || "list";
      if (action === "create") {
        const steps = String(flags.steps || "")
          .split(",")
          .map((pair) => pair.trim())
          .filter(Boolean)
          .map((pair) => {
            const [template, delay] = pair.split(":");
            return { template: template.trim(), delay_hours: Number(delay || 0) };
          });
        print(await pipeline.createSequence({ name: flags.name, steps }));
        return 0;
      }
      print({ sequences: await pipeline.listSequences() });
      return 0;
    }
    case "enroll": {
      print(await pipeline.enroll({ sequence: flags.sequence, email: flags.email }));
      return 0;
    }
    case "mcp": {
      await startStdioMcp(pipeline);
      return null;
    }
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
      return 1;
  }
}

// Newline-delimited JSON-RPC on stdin/stdout, as the MCP stdio transport
// specifies. Logs go to stderr so they cannot corrupt the stream.
export async function startStdioMcp(pipeline, { input = process.stdin, output = process.stdout } = {}) {
  process.stderr.write("ilovemail MCP server ready on stdio\n");
  let buffer = "";
  let queue = Promise.resolve();

  const handleLine = (line) => {
    queue = queue.then(async () => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
        return;
      }
      try {
        const response = await dispatchMcp(message, pipeline);
        if (response) output.write(`${JSON.stringify(response)}\n`);
      } catch (error) {
        output.write(`${JSON.stringify({ jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32603, message: String(error?.message || error) } })}\n`);
      }
    });
  };

  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) handleLine(line);
      index = buffer.indexOf("\n");
    }
  });

  await new Promise((resolve) => input.on("end", resolve));
  await queue;
}
