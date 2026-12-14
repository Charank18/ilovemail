// The MCP tool surface. Definitions and handlers live here so the remote
// (HTTP) server and the local (stdio) server cannot drift apart.

import { buildMessage, ValidationError } from "./template.js";

function text(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value, isError: false };
}

function failure(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

function sendView(row) {
  return {
    id: row.id,
    to: row.to_email,
    subject: row.subject,
    status: row.status,
    provider: row.provider,
    provider_id: row.provider_id,
    error: row.error,
    scheduled_at: row.scheduled_at,
    sent_at: row.sent_at,
  };
}

export const TOOLS = [
  {
    name: "send_email",
    title: "Send one email",
    description:
      "Send one email now or at a scheduled time. Give a template name plus variables, or a subject and body. Delivery uses the configured provider, or the local SMTP mailbox.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient email address" },
        name: { type: "string", description: "Recipient display name" },
        template: { type: "string", description: "Template name or id" },
        subject: { type: "string", description: "Subject line when no template is used" },
        body: { type: "string", description: "Plain-text body when no template is used" },
        html: { type: "string", description: "Optional HTML body" },
        vars: { type: "object", description: "Template variables, for example {first_name: 'Ada'}", additionalProperties: true },
        scheduled_at: { type: "string", description: "ISO 8601 date. Omit to send now" },
      },
      required: ["to"],
    },
  },
  {
    name: "send_bulk",
    title: "Send a template to many contacts",
    description:
      "Queue the same template for up to 200 recipients, each rendered with its own variables. Use for a campaign or a batch of transactional mail.",
    inputSchema: {
      type: "object",
      properties: {
        recipients: {
          type: "array",
          description: "Recipients. Each can override vars",
          items: {
            type: "object",
            properties: {
              to: { type: "string" },
              name: { type: "string" },
              vars: { type: "object", additionalProperties: true },
            },
            required: ["to"],
          },
          maxItems: 200,
        },
        template: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        vars: { type: "object", additionalProperties: true },
        scheduled_at: { type: "string" },
      },
      required: ["recipients"],
    },
  },
  {
    name: "list_templates",
    title: "List templates",
    description: "List every stored template with its subject and body.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_template",
    title: "Create a template",
    description: "Store a reusable email template. Use {{variable}} placeholders in the subject and the body.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["name", "subject", "body"],
    },
  },
  {
    name: "add_contact",
    title: "Add or update a contact",
    description: "Store a contact so sequences and bulk sends can use it. Adding an existing email updates it.",
    inputSchema: {
      type: "object",
      properties: {
        email: { type: "string" },
        name: { type: "string" },
        fields: { type: "object", additionalProperties: true, description: "Custom variables, for example {company: 'Acme'}" },
      },
      required: ["email"],
    },
  },
  {
    name: "list_contacts",
    title: "List contacts",
    description: "List stored contacts, newest first. Pass search to filter by email or name.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number" },
        search: { type: "string" },
      },
    },
  },
  {
    name: "create_sequence",
    title: "Create an automated sequence",
    description:
      "Create a multi-step sequence. Each step names a template and how many hours to wait before it is sent. The pipeline runner sends each step when it is due.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              template: { type: "string" },
              delay_hours: { type: "number", description: "Wait before this step, in hours" },
              vars: { type: "object", additionalProperties: true },
            },
            required: ["template"],
          },
        },
      },
      required: ["name", "steps"],
    },
  },
  {
    name: "enroll_contact",
    title: "Enroll a contact in a sequence",
    description: "Add a contact to a sequence. Step one starts now when its delay is zero.",
    inputSchema: {
      type: "object",
      properties: {
        sequence: { type: "string", description: "Sequence name or id" },
        email: { type: "string" },
      },
      required: ["sequence", "email"],
    },
  },
  {
    name: "list_sends",
    title: "List sends",
    description: "Show recent sends with their status, provider and any error. Filter with status.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number" },
        status: { type: "string", description: "queued, scheduled, sent or failed" },
      },
    },
  },
  {
    name: "pipeline_status",
    title: "Pipeline status",
    description: "Report the provider, the sender address, the daily cap, and counts for sends, contacts and active enrollments.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "run_pipeline",
    title: "Run the pipeline",
    description:
      "Send every due sequence step and queued email, and retry failed sends (up to three attempts). Point a cron job at this or at POST /api/run.",
    inputSchema: { type: "object", properties: {} },
  },
];

// Which OAuth scope a tool needs. Reads are cheap; everything that sends or
// changes stored data needs email:send.
const READ_ONLY_TOOLS = new Set(["list_templates", "list_contacts", "list_sends", "pipeline_status"]);
export const TOOL_SCOPES = Object.fromEntries(
  TOOLS.map((tool) => [tool.name, READ_ONLY_TOOLS.has(tool.name) ? "email:read" : "email:send"]),
);

const handlers = {
  async send_email(args, pipeline) {
    const vars = args.vars && typeof args.vars === "object" ? args.vars : {};
    let subject = args.subject;
    let body = args.body;
    let templateId = null;

    if (args.template) {
      const template = await pipeline.findTemplate(args.template);
      if (!template) throw new ValidationError(`unknown template: ${args.template}`);
      subject = template.subject;
      body = template.body;
      templateId = template.id;
    }
    if (!subject || !body) throw new ValidationError("give a template, or a subject and a body");

    const message = buildMessage({ subject, body, html: args.html, vars });
    const row = await pipeline.queueSend({
      to_email: args.to,
      to_name: args.name || null,
      subject: message.subject,
      body: message.text,
      html: message.html,
      template_id: templateId,
      scheduled_at: args.scheduled_at,
    });
    return sendView(row);
  },

  async send_bulk(args, pipeline) {
    const recipients = Array.isArray(args.recipients) ? args.recipients : [];
    if (!recipients.length) throw new ValidationError("recipients must not be empty");
    if (recipients.length > 200) throw new ValidationError("send at most 200 recipients per call");

    let subject = args.subject;
    let body = args.body;
    let templateId = null;
    if (args.template) {
      const template = await pipeline.findTemplate(args.template);
      if (!template) throw new ValidationError(`unknown template: ${args.template}`);
      subject = template.subject;
      body = template.body;
      templateId = template.id;
    }
    if (!subject || !body) throw new ValidationError("give a template, or a subject and a body");

    const sends = [];
    for (const recipient of recipients) {
      const vars = { ...(args.vars || {}), ...(recipient.vars || {}), email: recipient.to, name: recipient.name || "" };
      const message = buildMessage({ subject, body, vars });
      const row = await pipeline.queueSend({
        to_email: recipient.to,
        to_name: recipient.name || null,
        subject: message.subject,
        body: message.text,
        html: message.html,
        template_id: templateId,
        scheduled_at: args.scheduled_at,
      });
      sends.push(sendView(row));
    }
    return { queued: sends.length, sends };
  },

  async list_templates(_args, pipeline) {
    const templates = await pipeline.listTemplates();
    return { count: templates.length, templates };
  },

  async create_template(args, pipeline) {
    return pipeline.createTemplate({ name: args.name, subject: args.subject, body: args.body });
  },

  async add_contact(args, pipeline) {
    return pipeline.addContact({ email: args.email, name: args.name, fields: args.fields });
  },

  async list_contacts(args, pipeline) {
    const contacts = await pipeline.listContacts({ limit: args.limit, search: args.search });
    return { count: contacts.length, contacts };
  },

  async create_sequence(args, pipeline) {
    return pipeline.createSequence({ name: args.name, steps: args.steps });
  },

  async enroll_contact(args, pipeline) {
    const enrollment = await pipeline.enroll({ sequence: args.sequence, email: args.email });
    return {
      ...enrollment,
      enrollment: enrollment.enrollment,
      sequence: args.sequence,
      email: args.email,
    };
  },

  async list_sends(args, pipeline) {
    const sends = await pipeline.listSends({ limit: args.limit, status: args.status });
    return { count: sends.length, sends: sends.map(sendView) };
  },

  async pipeline_status(_args, pipeline) {
    return { config: await pipeline.configSummary(), stats: await pipeline.stats() };
  },

  async run_pipeline(_args, pipeline) {
    return pipeline.runDue();
  },
};

export async function callTool(name, args, pipeline) {
  const handler = handlers[name];
  if (!handler) return failure(`Unknown tool: ${name}. Available tools: ${TOOLS.map((t) => t.name).join(", ")}`);
  try {
    return text(await handler(args || {}, pipeline));
  } catch (error) {
    return failure(String(error?.message || error));
  }
}
