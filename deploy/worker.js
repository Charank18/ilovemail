// src/core/template.js
var EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}
function isEmail(value) {
  return typeof value === "string" && value.trim().length <= 254 && EMAIL.test(value.trim());
}
function assertEmail(value, field = "email") {
  if (!isEmail(value))
    throw new ValidationError(`${field} must be a valid email address`);
  return value.trim();
}
function assertText(value, field, { min = 1, max = 20000 } = {}) {
  if (typeof value !== "string")
    throw new ValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length < min)
    throw new ValidationError(`${field} must not be empty`);
  if (trimmed.length > max)
    throw new ValidationError(`${field} must be at most ${max} characters`);
  return trimmed;
}
function assertSubject(value) {
  const subject = assertText(value, "subject", { max: 250 });
  if (/[\r\n]/.test(subject))
    throw new ValidationError("subject must be a single line");
  return subject;
}
function assertIsoDate(value) {
  if (value === undefined || value === null || value === "")
    return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime()))
    throw new ValidationError("scheduled_at must be an ISO date");
  return date.toISOString();
}
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}
function render(template, vars = {}) {
  return String(template ?? "").replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_match, key) => {
    const value = vars[key] ?? vars[key.toLowerCase()];
    if (value === undefined || value === null)
      return "";
    return Array.isArray(value) ? value.join(", ") : String(value);
  });
}
function textToHtml(text) {
  return String(text ?? "").trim().split(/\n{2,}/).map((para) => `<p>${escapeHtml(para).replace(/\n/g, "<br>")}</p>`).join(`
`);
}
function buildMessage({ subject, body, html, vars = {} }) {
  const renderedSubject = assertSubject(render(subject, vars));
  const text = assertText(render(body, vars), "body", { max: 200000 });
  const renderedHtml = html ? render(html, vars) : textToHtml(text);
  return { subject: renderedSubject, text, html: renderedHtml };
}

// src/store/schema.js
var SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  fields TEXT,
  unsubscribed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sends (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  to_name TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  html TEXT,
  template_id TEXT,
  status TEXT NOT NULL,
  provider TEXT,
  provider_id TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  scheduled_at TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sequences (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  steps TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS enrollments (
  id TEXT PRIMARY KEY,
  sequence_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  email TEXT NOT NULL,
  step INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (sequence_id, contact_id)
);
CREATE INDEX IF NOT EXISTS idx_sends_status ON sends (status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_enrollments_due ON enrollments (status, next_run_at);
`;

// src/store/pipeline.js
var MAX_ATTEMPTS = 3;
var HOUR = 60 * 60 * 1000;
function iso(date) {
  return date.toISOString();
}
function id(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}
function parseJson(value, fallback) {
  if (!value)
    return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

class Pipeline {
  constructor({ sql, senderFactory, now = () => new Date, dailyCap = 100, maxStoredSends = Infinity }) {
    this.sql = sql;
    this.senderFactory = senderFactory;
    this.now = now;
    this.dailyCap = dailyCap;
    this.maxStoredSends = maxStoredSends;
    this.schemaReady = null;
  }
  async ensure() {
    if (!this.schemaReady)
      this.schemaReady = this.sql.exec(SCHEMA);
    await this.schemaReady;
    return this;
  }
  async getSettings() {
    await this.ensure();
    const rows = await this.sql.all("SELECT key, value FROM settings");
    const out = {};
    for (const row of rows)
      out[row.key] = row.value;
    return out;
  }
  async saveSettings(patch = {}) {
    await this.ensure();
    const allowed = ["provider", "provider_key", "from_email", "from_name"];
    for (const key of allowed) {
      if (!(key in patch))
        continue;
      const value = patch[key];
      if (value === undefined)
        continue;
      if (value === null || value === "") {
        await this.sql.run("DELETE FROM settings WHERE key = ?", key);
        continue;
      }
      await this.sql.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, String(value));
    }
    return this.getSettings();
  }
  async resolveSender() {
    const settings = await this.getSettings();
    return this.senderFactory({ settings });
  }
  async sentToday() {
    const start = new Date(this.now());
    start.setUTCHours(0, 0, 0, 0);
    const row = await this.sql.first("SELECT COUNT(*) AS count FROM sends WHERE sent_at >= ?", iso(start));
    return Number(row?.count || 0);
  }
  async configSummary() {
    const settings = await this.getSettings();
    const sender = await this.resolveSender();
    return {
      provider: sender.provider,
      configured: Boolean(sender.configured),
      simulated: Boolean(sender.simulated),
      from: sender.from || null,
      stored_key: Boolean(settings.provider_key),
      key_hint: settings.provider_key ? `...${String(settings.provider_key).slice(-4)}` : null,
      daily_cap: this.dailyCap,
      sent_today: await this.sentToday()
    };
  }
  async stats() {
    await this.ensure();
    const rows = await this.sql.all("SELECT status, COUNT(*) AS count FROM sends GROUP BY status");
    const byStatus = {};
    let total = 0;
    for (const row of rows) {
      byStatus[row.status] = Number(row.count);
      total += Number(row.count);
    }
    const one = async (sql, ...params) => Number((await this.sql.first(sql, ...params))?.count || 0);
    return {
      sends: { total, by_status: byStatus, sent_today: await this.sentToday(), daily_cap: this.dailyCap },
      queued: (byStatus.queued || 0) + (byStatus.scheduled || 0) + (byStatus.failed || 0),
      contacts: await one("SELECT COUNT(*) AS count FROM contacts"),
      templates: await one("SELECT COUNT(*) AS count FROM templates"),
      sequences: await one("SELECT COUNT(*) AS count FROM sequences"),
      active_enrollments: await one("SELECT COUNT(*) AS count FROM enrollments WHERE status = 'active'")
    };
  }
  async createTemplate({ name, subject, body }) {
    await this.ensure();
    const row = {
      id: id("tpl"),
      name: assertText(name, "name", { max: 80 }),
      subject: assertSubject(subject),
      body: assertText(body, "body", { max: 200000 }),
      created_at: iso(this.now())
    };
    const existing = await this.findTemplate(row.name);
    if (existing)
      throw new ValidationError(`A template named "${row.name}" already exists`);
    await this.sql.run("INSERT INTO templates (id, name, subject, body, created_at) VALUES (?, ?, ?, ?, ?)", row.id, row.name, row.subject, row.body, row.created_at);
    return row;
  }
  async listTemplates() {
    await this.ensure();
    return this.sql.all("SELECT * FROM templates ORDER BY created_at DESC");
  }
  async findTemplate(ref) {
    await this.ensure();
    if (!ref)
      return null;
    return await this.sql.first("SELECT * FROM templates WHERE id = ?", String(ref)) || await this.sql.first("SELECT * FROM templates WHERE lower(name) = lower(?)", String(ref)) || null;
  }
  async addContact({ email, name, fields }) {
    await this.ensure();
    const row = {
      id: id("con"),
      email: assertEmail(email),
      name: name ? assertText(name, "name", { max: 120 }) : null,
      fields: JSON.stringify(fields && typeof fields === "object" ? fields : {}),
      created_at: iso(this.now())
    };
    await this.sql.run(`INSERT INTO contacts (id, email, name, fields, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET name = COALESCE(excluded.name, contacts.name),
         fields = CASE WHEN excluded.fields = '{}' THEN contacts.fields ELSE excluded.fields END`, row.id, row.email, row.name, row.fields, row.created_at);
    return this.sql.first("SELECT * FROM contacts WHERE email = ?", row.email);
  }
  async listContacts({ limit = 50, search } = {}) {
    await this.ensure();
    const capped = Math.min(Number(limit) || 50, 200);
    if (search) {
      return this.sql.all("SELECT * FROM contacts WHERE email LIKE ? OR lower(name) LIKE lower(?) ORDER BY created_at DESC LIMIT ?", `%${search}%`, `%${search}%`, capped);
    }
    return this.sql.all("SELECT * FROM contacts ORDER BY created_at DESC LIMIT ?", capped);
  }
  async unsubscribe(email) {
    await this.ensure();
    const address = assertEmail(email);
    await this.sql.run("UPDATE contacts SET unsubscribed = 1 WHERE email = ?", address);
    await this.sql.run("UPDATE enrollments SET status = 'stopped' WHERE email = ? AND status = 'active'", address);
    return this.sql.first("SELECT * FROM contacts WHERE email = ?", address);
  }
  async queueSend({ to_email, to_name, subject, body, html, template_id, scheduled_at }) {
    await this.ensure();
    const toEmail = assertEmail(to_email, "to");
    if (this.maxStoredSends !== Infinity) {
      const stored = Number((await this.sql.first("SELECT COUNT(*) AS count FROM sends"))?.count || 0);
      if (stored >= this.maxStoredSends) {
        throw new ValidationError(`This deployment stores at most ${this.maxStoredSends} sends. Run your own instance for more.`);
      }
    }
    const sendSubject = assertSubject(subject);
    const sendBody = assertText(body, "body", { max: 200000 });
    const when = assertIsoDate(scheduled_at);
    const contact = await this.sql.first("SELECT * FROM contacts WHERE email = ?", toEmail);
    if (contact && Number(contact.unsubscribed) === 1) {
      throw new ValidationError(`${toEmail} unsubscribed and will not receive mail`);
    }
    const row = {
      id: id("snd"),
      to_email: toEmail,
      to_name: to_name ? assertText(to_name, "name", { max: 120 }) : null,
      subject: sendSubject,
      body: sendBody,
      html: html || null,
      template_id: template_id || null,
      status: "queued",
      scheduled_at: when,
      created_at: iso(this.now())
    };
    await this.sql.run(`INSERT INTO sends (id, to_email, to_name, subject, body, html, template_id, status, scheduled_at, created_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`, row.id, row.to_email, row.to_name, row.subject, row.body, row.html, row.template_id, row.status, row.scheduled_at, row.created_at);
    const due = !when || new Date(when) <= this.now();
    if (due)
      return this.deliver(row.id);
    await this.sql.run("UPDATE sends SET status = 'scheduled' WHERE id = ?", row.id);
    return this.getSend(row.id);
  }
  async getSend(sendId) {
    await this.ensure();
    return this.sql.first("SELECT * FROM sends WHERE id = ?", sendId);
  }
  async listSends({ limit = 50, status } = {}) {
    await this.ensure();
    const capped = Math.min(Number(limit) || 50, 200);
    if (status) {
      return this.sql.all("SELECT * FROM sends WHERE status = ? ORDER BY created_at DESC LIMIT ?", status, capped);
    }
    return this.sql.all("SELECT * FROM sends ORDER BY created_at DESC LIMIT ?", capped);
  }
  async deliver(sendId) {
    await this.ensure();
    const send = await this.getSend(sendId);
    if (!send)
      throw new ValidationError("send not found");
    if (send.status === "sent" || send.status === "cancelled")
      return send;
    if (send.scheduled_at && new Date(send.scheduled_at) > this.now()) {
      await this.sql.run("UPDATE sends SET status = 'scheduled' WHERE id = ?", sendId);
      return this.getSend(sendId);
    }
    const sender = await this.resolveSender();
    if (!sender.configured) {
      const message = "No email provider configured: add a provider key in Connect, or set one in the environment.";
      await this.sql.run("UPDATE sends SET error = ? WHERE id = ?", message, sendId);
      return this.getSend(sendId);
    }
    if (await this.sentToday() >= this.dailyCap) {
      const message = `Daily cap of ${this.dailyCap} emails reached; this send stays queued.`;
      await this.sql.run("UPDATE sends SET error = ? WHERE id = ?", message, sendId);
      return this.getSend(sendId);
    }
    try {
      const result = await sender.send({
        to: { email: send.to_email, name: send.to_name },
        subject: send.subject,
        text: send.body,
        html: send.html || undefined
      });
      await this.sql.run(`UPDATE sends SET status = 'sent', provider = ?, provider_id = ?, sent_at = ?,
           error = NULL, attempts = attempts + 1 WHERE id = ?`, result.provider || sender.provider, result.id ?? null, iso(this.now()), sendId);
    } catch (error) {
      await this.sql.run("UPDATE sends SET status = 'failed', provider = ?, error = ?, attempts = attempts + 1 WHERE id = ?", sender.provider, String(error.message || error).slice(0, 500), sendId);
    }
    return this.getSend(sendId);
  }
  async retry(sendId) {
    await this.ensure();
    await this.sql.run("UPDATE sends SET status = 'queued', error = NULL WHERE id = ? AND status <> 'sent'", sendId);
    return this.deliver(sendId);
  }
  async createSequence({ name, steps }) {
    await this.ensure();
    const sequenceName = assertText(name, "name", { max: 80 });
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new ValidationError("steps must list at least one step");
    }
    if (steps.length > 20)
      throw new ValidationError("a sequence has at most 20 steps");
    const clean = [];
    for (const step of steps) {
      const templateRef = assertText(step?.template, "step.template", { max: 80 });
      const template = await this.findTemplate(templateRef);
      if (!template)
        throw new ValidationError(`unknown template in step: ${templateRef}`);
      const delay = Number(step.delay_hours ?? 0);
      if (!Number.isFinite(delay) || delay < 0)
        throw new ValidationError("delay_hours must be a positive number");
      clean.push({ template: template.name, delay_hours: delay, vars: step.vars || undefined });
    }
    if (await this.findSequence(sequenceName)) {
      throw new ValidationError(`A sequence named "${sequenceName}" already exists`);
    }
    const row = { id: id("seq"), name: sequenceName, steps: JSON.stringify(clean), created_at: iso(this.now()) };
    await this.sql.run("INSERT INTO sequences (id, name, steps, created_at) VALUES (?, ?, ?, ?)", row.id, row.name, row.steps, row.created_at);
    return { ...row, steps: clean };
  }
  async listSequences() {
    await this.ensure();
    return (await this.sql.all("SELECT * FROM sequences ORDER BY created_at DESC")).map((row) => ({
      ...row,
      steps: parseJson(row.steps, [])
    }));
  }
  async findSequence(ref) {
    await this.ensure();
    if (!ref)
      return null;
    const row = await this.sql.first("SELECT * FROM sequences WHERE id = ?", String(ref)) || await this.sql.first("SELECT * FROM sequences WHERE lower(name) = lower(?)", String(ref));
    return row ? { ...row, steps: parseJson(row.steps, []) } : null;
  }
  async enroll({ sequence, email }) {
    await this.ensure();
    const target = await this.findSequence(sequence);
    if (!target)
      throw new ValidationError(`unknown sequence: ${sequence}`);
    const contact = await this.addContact({ email });
    if (Number(contact.unsubscribed) === 1)
      throw new ValidationError(`${contact.email} unsubscribed`);
    const existing = await this.sql.first("SELECT * FROM enrollments WHERE sequence_id = ? AND contact_id = ?", target.id, contact.id);
    if (existing) {
      return { enrollment: existing, created: false, run: { enrollments: 0, attempted: 0, sent: 0, failed: 0 } };
    }
    const firstDelay = Number(target.steps[0]?.delay_hours || 0);
    const row = {
      id: id("enr"),
      sequence_id: target.id,
      contact_id: contact.id,
      email: contact.email,
      step: 0,
      status: "active",
      next_run_at: iso(new Date(this.now().getTime() + firstDelay * HOUR)),
      created_at: iso(this.now())
    };
    await this.sql.run(`INSERT INTO enrollments (id, sequence_id, contact_id, email, step, status, next_run_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, row.id, row.sequence_id, row.contact_id, row.email, row.step, row.status, row.next_run_at, row.created_at);
    const run = firstDelay === 0 ? await this.runDue({ limit: 20 }) : { enrollments: 0, attempted: 0, sent: 0, failed: 0 };
    return { enrollment: await this.sql.first("SELECT * FROM enrollments WHERE id = ?", row.id) || row, created: true, run };
  }
  async listEnrollments({ limit = 50 } = {}) {
    await this.ensure();
    return this.sql.all(`SELECT e.*, s.name AS sequence_name FROM enrollments e
       LEFT JOIN sequences s ON s.id = e.sequence_id
       ORDER BY e.created_at DESC LIMIT ?`, Math.min(Number(limit) || 50, 200));
  }
  async advanceEnrollment(enrollment) {
    const sequence = await this.findSequence(enrollment.sequence_id);
    if (!sequence) {
      await this.sql.run("UPDATE enrollments SET status = 'failed' WHERE id = ?", enrollment.id);
      return;
    }
    const step = sequence.steps[enrollment.step];
    if (!step) {
      await this.sql.run("UPDATE enrollments SET status = 'completed', next_run_at = NULL WHERE id = ?", enrollment.id);
      return;
    }
    const contact = await this.sql.first("SELECT * FROM contacts WHERE id = ?", enrollment.contact_id);
    if (contact && Number(contact.unsubscribed) === 1) {
      await this.sql.run("UPDATE enrollments SET status = 'stopped', next_run_at = NULL WHERE id = ?", enrollment.id);
      return;
    }
    const template = await this.findTemplate(step.template);
    if (!template) {
      await this.sql.run("UPDATE enrollments SET status = 'failed' WHERE id = ?", enrollment.id);
      return null;
    }
    let queued = null;
    try {
      const vars = {
        ...parseJson(contact?.fields, {}),
        ...step.vars || {},
        email: enrollment.email,
        name: contact?.name || ""
      };
      const message = buildMessage({ subject: template.subject, body: template.body, vars });
      queued = await this.queueSend({
        to_email: enrollment.email,
        to_name: contact?.name || null,
        subject: message.subject,
        body: message.text,
        html: message.html,
        template_id: template.id
      });
    } catch {}
    const nextStep = sequence.steps[enrollment.step + 1];
    if (nextStep) {
      await this.sql.run("UPDATE enrollments SET step = ?, next_run_at = ? WHERE id = ?", enrollment.step + 1, iso(new Date(this.now().getTime() + Number(nextStep.delay_hours || 0) * HOUR)), enrollment.id);
    } else {
      await this.sql.run("UPDATE enrollments SET step = ?, status = 'completed', next_run_at = NULL WHERE id = ?", enrollment.step + 1, enrollment.id);
    }
    return queued;
  }
  async runDue({ limit = 50 } = {}) {
    await this.ensure();
    const nowIso = iso(this.now());
    const dueEnrollments = await this.sql.all("SELECT * FROM enrollments WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at LIMIT ?", nowIso, Math.min(Number(limit) || 50, 200));
    let sent = 0;
    let failed = 0;
    for (const enrollment of dueEnrollments) {
      const result = await this.advanceEnrollment(enrollment);
      if (result?.status === "sent")
        sent += 1;
      if (result?.status === "failed")
        failed += 1;
    }
    const dueSends = await this.sql.all(`SELECT id FROM sends WHERE status IN ('queued', 'scheduled', 'failed')
         AND attempts < ${MAX_ATTEMPTS} AND (scheduled_at IS NULL OR scheduled_at <= ?)
       ORDER BY created_at LIMIT ?`, nowIso, Math.min(Number(limit) || 50, 200));
    for (const row of dueSends) {
      const result = await this.deliver(row.id);
      if (result?.status === "sent")
        sent += 1;
      if (result?.status === "failed")
        failed += 1;
    }
    return { enrollments: dueEnrollments.length, attempted: dueSends.length, sent, failed };
  }
}

// src/store/d1.js
function d1Adapter(db) {
  return {
    async all(sql, ...params) {
      const { results } = await db.prepare(sql).bind(...params).all();
      return results || [];
    },
    async first(sql, ...params) {
      return await db.prepare(sql).bind(...params).first() || null;
    },
    async run(sql, ...params) {
      const result = await db.prepare(sql).bind(...params).run();
      return { changes: result?.meta?.changes ?? 0 };
    },
    async exec(sql) {
      const statements = String(sql).split(";").map((statement) => statement.trim()).filter(Boolean);
      for (const statement of statements) {
        await db.prepare(statement).run();
      }
    }
  };
}

// src/core/providers.js
var RESEND = "https://api.resend.com/emails";
var BREVO = "https://api.brevo.com/v3/smtp/email";
var SENDGRID = "https://api.sendgrid.com/v3/mail/send";
var PROVIDERS = ["resend", "brevo", "sendgrid"];
function formatAddress({ email, name }) {
  if (!name)
    return email;
  const safe = String(name).replace(/["\\\r\n]/g, "");
  return `${safe} <${email}>`;
}
function failure(provider, status, body) {
  let detail = "";
  try {
    const parsed = JSON.parse(body);
    detail = parsed.message || parsed.error || parsed.errors?.[0]?.message || "";
  } catch {
    detail = String(body || "").slice(0, 200);
  }
  return new Error(`${provider} rejected the message (HTTP ${status})${detail ? `: ${detail}` : ""}`);
}
async function readError(response) {
  return response.text().catch(() => "");
}
async function sendWithProvider({ provider, apiKey, from, message, fetchImpl = fetch }) {
  if (!PROVIDERS.includes(provider))
    throw new Error(`Unknown provider: ${provider}`);
  if (!apiKey)
    throw new Error(`No API key configured for ${provider}`);
  const { to, subject, text, html } = message;
  let response;
  let payload;
  if (provider === "resend") {
    payload = {
      from: formatAddress(from),
      to: [formatAddress(to)],
      subject,
      text,
      html
    };
    response = await fetchImpl(RESEND, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!response.ok)
      throw failure(provider, response.status, await readError(response));
    const body = await response.json().catch(() => ({}));
    return { id: body.id ?? null, provider };
  }
  if (provider === "brevo") {
    payload = {
      sender: { email: from.email, name: from.name || undefined },
      to: [{ email: to.email, name: to.name || undefined }],
      subject,
      textContent: text,
      htmlContent: html
    };
    response = await fetchImpl(BREVO, {
      method: "POST",
      headers: { "api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload)
    });
    if (!response.ok)
      throw failure(provider, response.status, await readError(response));
    const body = await response.json().catch(() => ({}));
    return { id: body.messageId ?? null, provider };
  }
  payload = {
    personalizations: [{ to: [{ email: to.email, name: to.name || undefined }] }],
    from: { email: from.email, name: from.name || undefined },
    subject,
    content: [
      { type: "text/plain", value: text },
      { type: "text/html", value: html }
    ]
  };
  response = await fetchImpl(SENDGRID, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!response.ok)
    throw failure(provider, response.status, await readError(response));
  return { id: response.headers.get("x-message-id") ?? null, provider };
}
function mockProvider(message) {
  return {
    id: `mock_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
    provider: "mock",
    simulated: true,
    subject: message.subject
  };
}

// src/core/sender.js
function parseFrom(value) {
  if (!value)
    return null;
  const trimmed = String(value).trim();
  const match = trimmed.match(/^(.*)<([^>]+)>$/);
  if (match)
    return { name: match[1].trim() || null, email: match[2].trim() };
  return { email: trimmed, name: null };
}
function fromEnv(env = {}) {
  const provider = String(env.ILOVEMAIL_PROVIDER || "").toLowerCase();
  if (provider === "mock") {
    return { provider: "mock", apiKey: null, from: parseFrom(env.ILOVEMAIL_FROM) };
  }
  const keys = {
    resend: env.RESEND_API_KEY,
    brevo: env.BREVO_API_KEY,
    sendgrid: env.SENDGRID_API_KEY
  };
  const chosen = PROVIDERS.includes(provider) ? provider : PROVIDERS.find((name) => keys[name]);
  return {
    provider: chosen || null,
    apiKey: chosen ? keys[chosen] : null,
    from: parseFrom(env.ILOVEMAIL_FROM)
  };
}
function createSender({ provider, apiKey, from, fetchImpl }) {
  if (!provider || provider === "none") {
    return {
      provider: "none",
      configured: false,
      from,
      async send() {
        throw new Error("No email provider is configured. Add a provider key in Connect, or set one in the environment.");
      }
    };
  }
  if (provider === "mock") {
    return {
      provider: "mock",
      configured: true,
      simulated: true,
      from,
      async send(message) {
        return mockProvider(message);
      }
    };
  }
  if (!PROVIDERS.includes(provider)) {
    return {
      provider,
      configured: false,
      from,
      async send() {
        throw new Error(`Unknown provider "${provider}". Use one of: ${PROVIDERS.join(", ")}, mock.`);
      }
    };
  }
  if (!apiKey) {
    return {
      provider,
      configured: false,
      from,
      async send() {
        throw new Error(`No API key configured for ${provider}.`);
      }
    };
  }
  if (!from?.email) {
    return {
      provider,
      configured: false,
      from,
      async send() {
        throw new Error("No sender address configured. Set the from address in Connect.");
      }
    };
  }
  return {
    provider,
    configured: true,
    from,
    async send(message) {
      return sendWithProvider({ provider, apiKey, from, message, fetchImpl });
    }
  };
}

// src/core/tools.js
function text(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value, isError: false };
}
function failure2(message) {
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
    sent_at: row.sent_at
  };
}
var TOOLS = [
  {
    name: "send_email",
    title: "Send one email",
    description: "Send one email now or at a scheduled time. Give a template name plus variables, or a subject and body. Delivery uses the configured provider, or the local SMTP mailbox.",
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
        scheduled_at: { type: "string", description: "ISO 8601 date. Omit to send now" }
      },
      required: ["to"]
    }
  },
  {
    name: "send_bulk",
    title: "Send a template to many contacts",
    description: "Queue the same template for up to 200 recipients, each rendered with its own variables. Use for a campaign or a batch of transactional mail.",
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
              vars: { type: "object", additionalProperties: true }
            },
            required: ["to"]
          },
          maxItems: 200
        },
        template: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        vars: { type: "object", additionalProperties: true },
        scheduled_at: { type: "string" }
      },
      required: ["recipients"]
    }
  },
  {
    name: "list_templates",
    title: "List templates",
    description: "List every stored template with its subject and body.",
    inputSchema: { type: "object", properties: {} }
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
        body: { type: "string" }
      },
      required: ["name", "subject", "body"]
    }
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
        fields: { type: "object", additionalProperties: true, description: "Custom variables, for example {company: 'Acme'}" }
      },
      required: ["email"]
    }
  },
  {
    name: "list_contacts",
    title: "List contacts",
    description: "List stored contacts, newest first. Pass search to filter by email or name.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number" },
        search: { type: "string" }
      }
    }
  },
  {
    name: "create_sequence",
    title: "Create an automated sequence",
    description: "Create a multi-step sequence. Each step names a template and how many hours to wait before it is sent. The pipeline runner sends each step when it is due.",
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
              vars: { type: "object", additionalProperties: true }
            },
            required: ["template"]
          }
        }
      },
      required: ["name", "steps"]
    }
  },
  {
    name: "enroll_contact",
    title: "Enroll a contact in a sequence",
    description: "Add a contact to a sequence. Step one starts now when its delay is zero.",
    inputSchema: {
      type: "object",
      properties: {
        sequence: { type: "string", description: "Sequence name or id" },
        email: { type: "string" }
      },
      required: ["sequence", "email"]
    }
  },
  {
    name: "list_sends",
    title: "List sends",
    description: "Show recent sends with their status, provider and any error. Filter with status.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number" },
        status: { type: "string", description: "queued, scheduled, sent or failed" }
      }
    }
  },
  {
    name: "pipeline_status",
    title: "Pipeline status",
    description: "Report the provider, the sender address, the daily cap, and counts for sends, contacts and active enrollments.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "run_pipeline",
    title: "Run the pipeline",
    description: "Send every due sequence step and queued email, and retry failed sends (up to three attempts). Point a cron job at this or at POST /api/run.",
    inputSchema: { type: "object", properties: {} }
  }
];
var handlers = {
  async send_email(args, pipeline) {
    const vars = args.vars && typeof args.vars === "object" ? args.vars : {};
    let subject = args.subject;
    let body = args.body;
    let templateId = null;
    if (args.template) {
      const template = await pipeline.findTemplate(args.template);
      if (!template)
        throw new ValidationError(`unknown template: ${args.template}`);
      subject = template.subject;
      body = template.body;
      templateId = template.id;
    }
    if (!subject || !body)
      throw new ValidationError("give a template, or a subject and a body");
    const message = buildMessage({ subject, body, html: args.html, vars });
    const row = await pipeline.queueSend({
      to_email: args.to,
      to_name: args.name || null,
      subject: message.subject,
      body: message.text,
      html: message.html,
      template_id: templateId,
      scheduled_at: args.scheduled_at
    });
    return sendView(row);
  },
  async send_bulk(args, pipeline) {
    const recipients = Array.isArray(args.recipients) ? args.recipients : [];
    if (!recipients.length)
      throw new ValidationError("recipients must not be empty");
    if (recipients.length > 200)
      throw new ValidationError("send at most 200 recipients per call");
    let subject = args.subject;
    let body = args.body;
    let templateId = null;
    if (args.template) {
      const template = await pipeline.findTemplate(args.template);
      if (!template)
        throw new ValidationError(`unknown template: ${args.template}`);
      subject = template.subject;
      body = template.body;
      templateId = template.id;
    }
    if (!subject || !body)
      throw new ValidationError("give a template, or a subject and a body");
    const sends = [];
    for (const recipient of recipients) {
      const vars = { ...args.vars || {}, ...recipient.vars || {}, email: recipient.to, name: recipient.name || "" };
      const message = buildMessage({ subject, body, vars });
      const row = await pipeline.queueSend({
        to_email: recipient.to,
        to_name: recipient.name || null,
        subject: message.subject,
        body: message.text,
        html: message.html,
        template_id: templateId,
        scheduled_at: args.scheduled_at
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
      email: args.email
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
  }
};
async function callTool(name, args, pipeline) {
  const handler = handlers[name];
  if (!handler)
    return failure2(`Unknown tool: ${name}. Available tools: ${TOOLS.map((t) => t.name).join(", ")}`);
  try {
    return text(await handler(args || {}, pipeline));
  } catch (error) {
    return failure2(String(error?.message || error));
  }
}

// src/mcp/server.js
var VERSION = "0.1.0";
var SERVER_INFO = { name: "ilovemail", title: "IloveMail email pipeline", version: VERSION };
var PROTOCOLS = ["2025-06-18", "2025-11-25", "2026-07-28"];
function result(id, value) {
  return { jsonrpc: "2.0", id, result: value };
}
function error(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}
async function dispatchMcp(message, pipeline) {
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
      instructions: "IloveMail sends email through your own provider or mailbox. Use send_email for one message, create_sequence plus enroll_contact for automated follow-ups, and run_pipeline when a scheduled step is due."
    });
  }
  if (method === "server/discover") {
    return result(id, {
      protocolVersion: "2026-07-28",
      supportedProtocolVersions: PROTOCOLS,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO
    });
  }
  if (method.startsWith("notifications/"))
    return null;
  if (method === "ping")
    return result(id, {});
  if (method === "tools/list")
    return result(id, { tools: TOOLS });
  if (method === "tools/call") {
    const name = params?.name;
    if (!name)
      return error(id, -32602, "tools/call requires a tool name");
    const response = await callTool(name, params?.arguments || {}, pipeline);
    return result(id, response);
  }
  if (method === "resources/list")
    return result(id, { resources: [] });
  if (method === "prompts/list")
    return result(id, { prompts: [] });
  if (isNotification)
    return null;
  return error(id, -32601, `Method not found: ${method}`);
}

// src/worker.js
var CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-api-key, mcp-protocol-version, mcp-session-id",
  "access-control-expose-headers": "mcp-session-id"
};
var cached = { db: null, pipeline: null };
function getPipeline(env) {
  if (cached.db === env.DB && cached.pipeline)
    return cached.pipeline;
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
          from: parseFrom(settings.from_email || env.ILOVEMAIL_FROM) || envConfig.from
        });
      }
      return createSender({ provider: envConfig.provider, apiKey: envConfig.apiKey, from: envConfig.from });
    }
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
    headers: cors({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers })
  });
}
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length)
    return false;
  let diff = 0;
  for (let i = 0;i < a.length; i += 1)
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function requestKey(request) {
  const header = request.headers.get("authorization") || "";
  if (/^bearer\s+/i.test(header))
    return header.replace(/^bearer\s+/i, "").trim();
  return request.headers.get("x-api-key") || "";
}
function authorized(request, env) {
  if (!env.ILOVEMAIL_API_KEY)
    return true;
  return safeEqual(requestKey(request), env.ILOVEMAIL_API_KEY);
}
async function body(request) {
  try {
    return await request.json() || {};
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
    if (message?.method === "initialize")
      session = crypto.randomUUID();
    if (response)
      responses.push(response);
  }
  const headers = session ? { "mcp-session-id": session } : {};
  if (!responses.length)
    return new Response(null, { status: 202, headers: cors(headers) });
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
    if (patch.clear_key)
      patch.provider_key = null;
    if (patch.provider && !["resend", "brevo", "sendgrid", "mock"].includes(String(patch.provider))) {
      return json({ error: "provider must be resend, brevo, sendgrid or mock" }, 400);
    }
    await pipeline.saveSettings({
      provider: patch.provider,
      provider_key: patch.provider_key,
      from_email: patch.from_email,
      from_name: patch.from_name
    });
    return json({ config: await pipeline.configSummary(), settings: await publicSettings(pipeline) });
  }
  if (path === "/api/sends" && method === "GET") {
    return toolResult(await callTool("list_sends", {
      limit: url.searchParams.get("limit") || 50,
      status: url.searchParams.get("status") || undefined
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
      search: url.searchParams.get("search") || undefined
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
    key_hint: settings.provider_key ? `...${settings.provider_key.slice(-4)}` : null
  };
}
async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers: cors() });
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
        mcp: `${url.origin}/mcp`
      });
    }
    if (path === "/mcp")
      return handleMcp(request, env, pipeline);
    if (path.startsWith("/api/"))
      return await handleApi(request, env, url, pipeline);
    if (env.ASSETS)
      return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  } catch (error) {
    const status = error instanceof ValidationError ? 400 : 500;
    return json({ error: String(error?.message || error) }, status);
  }
}
var worker_default = {
  fetch: handle
};
export {
  worker_default as default,
  handle
};
