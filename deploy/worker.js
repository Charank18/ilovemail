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
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  secret_hash TEXT,
  name TEXT,
  redirect_uris TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL,
  resource TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_kind ON oauth_tokens (kind, expires_at);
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
    if (this.schemaReady === true)
      return this;
    await this.sql.exec(SCHEMA);
    this.schemaReady = true;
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
var READ_ONLY_TOOLS = new Set(["list_templates", "list_contacts", "list_sends", "pipeline_status"]);
var TOOL_SCOPES = Object.fromEntries(TOOLS.map((tool) => [tool.name, READ_ONLY_TOOLS.has(tool.name) ? "email:read" : "email:send"]));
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
var SERVER_INFO = { name: "ilovemail", title: "iLoveMail email pipeline", version: VERSION };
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
      instructions: "iLoveMail sends email through your own provider or mailbox. Use send_email for one message, create_sequence plus enroll_contact for automated follow-ups, and run_pipeline when a scheduled step is due."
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

// src/oauth/crypto.js
var encoder = new TextEncoder;
function b64url(bytes) {
  let binary = "";
  for (const byte of bytes)
    binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function randomToken(bytes = 32) {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return b64url(buffer);
}
function hex(bytes) {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(value)));
  return hex(digest);
}
async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(verifier)));
  return b64url(new Uint8Array(digest));
}
async function hmacHex(key, value) {
  const imported = await crypto.subtle.importKey("raw", encoder.encode(String(key)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", imported, encoder.encode(String(value))));
}
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length)
    return false;
  let diff = 0;
  for (let index = 0;index < a.length; index += 1)
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}
async function passwordMatches(given, expected) {
  if (!given || !expected)
    return false;
  return safeEqual(await sha256Hex(`password:${given}`), await sha256Hex(`password:${expected}`));
}

// src/oauth/server.js
var KNOWN_SCOPES = ["email:read", "email:send", "admin"];
var DEFAULT_SCOPE = "email:read email:send";
var ACCESS_TTL = 3600;
var REFRESH_TTL = 60 * 60 * 24 * 30;
var CODE_TTL = 600;
var COOKIE_NAME = "ilovemail_owner";
var SESSION_TTL = 60 * 60 * 8;
var iso2 = (offsetSeconds = 0) => new Date(Date.now() + offsetSeconds * 1000).toISOString();
var split = (value) => String(value || "").split(/\s+/).filter(Boolean);
function normalizeScope(value, fallback = DEFAULT_SCOPE) {
  const asked = split(value).filter((scope) => KNOWN_SCOPES.includes(scope));
  return (asked.length ? asked : split(fallback)).join(" ");
}
function scopeAllows(granted, required) {
  if (!required)
    return true;
  const held = split(granted);
  return held.includes("admin") || held.includes(required);
}
function resourceMetadata(origin) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: KNOWN_SCOPES,
    bearer_methods_supported: ["header"],
    resource_documentation: `${origin}/#/connect`
  };
}
function serverMetadata(origin) {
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
    service_documentation: `${origin}/#/connect`
  };
}
function validRedirect(uri) {
  try {
    const parsed = new URL(uri);
    if (parsed.hash)
      return false;
    if (parsed.protocol === "https:")
      return true;
    return parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
  } catch {
    return false;
  }
}
async function createClient(sql, input = {}) {
  const redirectUris = Array.isArray(input.redirect_uris) ? input.redirect_uris.map(String) : [];
  if (!redirectUris.length || !redirectUris.every(validRedirect)) {
    return { error: "invalid_redirect_uri", error_description: "redirect_uris needs at least one https URL (http is allowed for localhost)" };
  }
  const authMethod = ["none", "client_secret_basic", "client_secret_post"].includes(input.token_endpoint_auth_method) ? input.token_endpoint_auth_method : "none";
  const scope = normalizeScope(input.scope);
  const id = `imc_${randomToken(16)}`;
  const secret = authMethod === "none" ? null : randomToken(32);
  const name = String(input.client_name || "MCP client").slice(0, 120);
  await sql.run("INSERT INTO oauth_clients (id, secret_hash, name, redirect_uris, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, secret ? await sha256Hex(`secret:${secret}`) : null, name, JSON.stringify(redirectUris), scope, iso2());
  return {
    client_id: id,
    ...secret ? { client_secret: secret } : {},
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod,
    grant_types: authMethod === "none" ? ["authorization_code", "refresh_token"] : ["authorization_code", "refresh_token", "client_credentials"],
    response_types: ["code"],
    scope
  };
}
async function findClient(sql, clientId) {
  if (!clientId || !String(clientId).startsWith("imc_"))
    return null;
  const row = await sql.first("SELECT * FROM oauth_clients WHERE id = ?", String(clientId));
  if (!row)
    return null;
  return { ...row, redirect_uris: JSON.parse(row.redirect_uris || "[]") };
}
async function clientMatches(sql, clientId, secret) {
  const client = await findClient(sql, clientId);
  if (!client)
    return null;
  if (!client.secret_hash)
    return client;
  if (!secret)
    return null;
  const hash = await sha256Hex(`secret:${secret}`);
  return safeEqual(hash, client.secret_hash) ? client : null;
}
async function readAuthorizeRequest(sql, url) {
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
    resource: params.get("resource") || ""
  };
}
async function issueCode(sql, { clientId, redirectUri, scope, codeChallenge, resource }) {
  const code = randomToken(32);
  const codeHash = await sha256Hex(code);
  await sql.run("INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, scope, code_challenge, code_challenge_method, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", codeHash, clientId, redirectUri, scope, codeChallenge, "S256", resource || null, iso2(CODE_TTL));
  return code;
}
async function issueTokens(sql, clientId, scope) {
  const access = randomToken(32);
  const refresh = randomToken(32);
  await sql.run("INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)", await sha256Hex(access), "access", clientId, scope, iso2(ACCESS_TTL), iso2());
  await sql.run("INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)", await sha256Hex(refresh), "refresh", clientId, scope, iso2(REFRESH_TTL), iso2());
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: refresh,
    scope
  };
}
async function verifyAccessToken(sql, token, requiredScope) {
  if (!token)
    return { ok: false, reason: "missing token" };
  const row = await sql.first("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'", await sha256Hex(token));
  if (!row)
    return { ok: false, reason: "unknown token" };
  if (row.revoked_at)
    return { ok: false, reason: "token revoked" };
  if (row.expires_at <= new Date().toISOString())
    return { ok: false, reason: "token expired" };
  if (!scopeAllows(row.scope, requiredScope))
    return { ok: false, reason: "scope", scope: row.scope };
  return { ok: true, clientId: row.client_id, scope: row.scope };
}
function formValue(form, name) {
  const value = form.get(name);
  return value === null ? undefined : String(value);
}
function basicAuth(request) {
  const header = request.headers.get("authorization") || "";
  const match = header.match(/^Basic\s+(.+)$/i);
  if (!match)
    return null;
  try {
    const [id, ...rest] = atob(match[1]).split(":");
    return { id: decodeURIComponent(id), secret: decodeURIComponent(rest.join(":")) };
  } catch {
    return null;
  }
}
var failure3 = (status, error, description) => ({ status, body: { error, error_description: description } });
async function handleToken(sql, request) {
  let form;
  try {
    form = new URLSearchParams(await request.text());
  } catch {
    return failure3(400, "invalid_request", "The token endpoint needs form encoding");
  }
  const basic = basicAuth(request);
  const clientId = formValue(form, "client_id") || basic?.id;
  const clientSecret = formValue(form, "client_secret") || basic?.secret;
  const grant = formValue(form, "grant_type");
  if (!clientId)
    return failure3(400, "invalid_request", "client_id is required. Register at /oauth/register.");
  if (grant === "authorization_code") {
    const code = formValue(form, "code");
    if (!code)
      return failure3(400, "invalid_request", "code is required");
    const codeHash = await sha256Hex(code);
    const row = await sql.first("SELECT * FROM oauth_codes WHERE code_hash = ?", codeHash);
    if (!row)
      return failure3(400, "invalid_grant", "unknown code");
    if (row.used_at)
      return failure3(400, "invalid_grant", "code already used");
    if (row.expires_at <= new Date().toISOString())
      return failure3(400, "invalid_grant", "code expired");
    if (row.client_id !== clientId)
      return failure3(400, "invalid_grant", "code was issued to another client");
    const client = await clientMatches(sql, clientId, clientSecret);
    if (!client)
      return failure3(401, "invalid_client", "client authentication failed");
    const verifier = formValue(form, "code_verifier");
    if (!verifier)
      return failure3(400, "invalid_grant", "code_verifier is required (PKCE)");
    const challenge = await pkceChallenge(verifier);
    if (!safeEqual(challenge, row.code_challenge))
      return failure3(400, "invalid_grant", "PKCE verification failed");
    const redirectUri = formValue(form, "redirect_uri");
    if (redirectUri && redirectUri !== row.redirect_uri)
      return failure3(400, "invalid_grant", "redirect_uri does not match the code");
    const burned = await sql.run("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL", iso2(), codeHash);
    if (!burned.changes)
      return failure3(400, "invalid_grant", "code already used");
    await sql.run("DELETE FROM oauth_codes WHERE expires_at < ?", iso2());
    return { status: 200, body: await issueTokens(sql, clientId, row.scope) };
  }
  if (grant === "refresh_token") {
    const refresh = formValue(form, "refresh_token");
    if (!refresh)
      return failure3(400, "invalid_request", "refresh_token is required");
    const hash = await sha256Hex(refresh);
    const row = await sql.first("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'", hash);
    if (!row)
      return failure3(400, "invalid_grant", "unknown refresh token");
    if (row.revoked_at)
      return failure3(400, "invalid_grant", "refresh token revoked");
    if (row.expires_at <= new Date().toISOString())
      return failure3(400, "invalid_grant", "refresh token expired");
    if (row.client_id !== clientId)
      return failure3(400, "invalid_grant", "refresh token was issued to another client");
    const client = await clientMatches(sql, clientId, clientSecret);
    if (!client)
      return failure3(401, "invalid_client", "client authentication failed");
    const scope = normalizeScope(formValue(form, "scope"), row.scope);
    const burned = await sql.run("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL", iso2(), hash);
    if (!burned.changes)
      return failure3(400, "invalid_grant", "refresh token already used");
    return { status: 200, body: await issueTokens(sql, clientId, scope) };
  }
  if (grant === "client_credentials") {
    const client = await clientMatches(sql, clientId, clientSecret);
    if (!client || !client.secret_hash)
      return failure3(401, "invalid_client", "client_credentials needs a registered secret");
    const scope = normalizeScope(formValue(form, "scope"), client.scopes);
    const allowed = split(scope).filter((entry) => split(client.scopes).includes(entry));
    if (!allowed.length)
      return failure3(400, "invalid_scope", "no registered scope matches the request");
    const access = randomToken(32);
    await sql.run("INSERT INTO oauth_tokens (token_hash, kind, client_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)", await sha256Hex(access), "access", clientId, allowed.join(" "), iso2(ACCESS_TTL), iso2());
    return { status: 200, body: { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, scope: allowed.join(" ") } };
  }
  return failure3(400, "unsupported_grant_type", `Unsupported grant_type: ${grant || "(missing)"}`);
}
function readCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name)
      return decodeURIComponent(rest.join("="));
  }
  return "";
}
async function sessionKey(env) {
  return sha256Hex(`ilovemail-session:${env.ILOVEMAIL_OWNER_PASSWORD}:${env.ILOVEMAIL_SESSION_SECRET || "v1"}`);
}
async function sessionValue(env) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_TTL;
  return `${expires}.${await hmacHex(await sessionKey(env), String(expires))}`;
}
async function ownerRequest(request, env) {
  if (!env.ILOVEMAIL_OWNER_PASSWORD)
    return false;
  const raw = readCookie(request, COOKIE_NAME);
  if (!raw)
    return false;
  const [expires, mac] = raw.split(".");
  if (!expires || !mac)
    return false;
  if (Number(expires) * 1000 <= Date.now())
    return false;
  return safeEqual(mac, await hmacHex(await sessionKey(env), String(expires)));
}
function sessionCookie(value, { maxAge = SESSION_TTL, secure = true } = {}) {
  return `${COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly;${secure ? " Secure;" : ""} SameSite=Lax; Max-Age=${maxAge}`;
}
function clearedCookie({ secure = true } = {}) {
  return `${COOKIE_NAME}=; Path=/; HttpOnly;${secure ? " Secure;" : ""} SameSite=Lax; Max-Age=0`;
}
async function csrfToken(env) {
  return hmacHex(await sessionKey(env), "consent");
}
var PAGE_CSS = `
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
var SCOPE_TEXT = {
  "email:read": "Read templates, contacts, sends and status",
  "email:send": "Send email, create templates and sequences, run the pipeline",
  admin: "Change delivery settings and unsubscribe contacts"
};
function renderConsentPage({ clientName, redirectUri, scope, fields, csrf, signedIn, error }) {
  const scopes = split(scope).map((entry) => `<li>${SCOPE_TEXT[entry] || entry}</li>`).join("");
  const hidden = Object.entries({ ...fields, csrf }).map(([key, value]) => `<input type="hidden" name="${key}" value="${String(value || "").replace(/"/g, "&quot;")}">`).join("");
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
function renderErrorPage(title, message, status = 400) {
  return { status, html: page(title, `<h1>${title}</h1><p>${message}</p><p class="fine"><a href="/">Back to iLoveMail</a></p>`) };
}
function renderLoginPage({ next, error }) {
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
function redirect(location, headers = {}) {
  return new Response(null, { status: 302, headers: { location, "cache-control": "no-store", ...headers } });
}
function safeNext(next) {
  const value = String(next || "/");
  if (!value.startsWith("/") || value.startsWith("//"))
    return "/";
  return value;
}

// src/worker.js
var CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "access-control-expose-headers": "mcp-session-id, www-authenticate"
};
var RESOURCE_METADATA = "/.well-known/oauth-protected-resource";
var cached = { db: null, pipeline: null, sql: null };
function getSql(env) {
  if (cached.db !== env.DB)
    cached = { db: env.DB, pipeline: null, sql: d1Adapter(env.DB) };
  return cached.sql;
}
function getPipeline(env) {
  if (cached.db === env.DB && cached.pipeline)
    return cached.pipeline;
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
          from: parseFrom(settings.from_email || env.ILOVEMAIL_FROM) || envConfig.from
        });
      }
      return createSender({ provider: envConfig.provider, apiKey: envConfig.apiKey, from: envConfig.from });
    }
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
    headers: cors({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers })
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
      ...headers
    }
  });
}
function page2(result) {
  return html(result.html, result.status);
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
function unauthorized(origin, scope, reason = "no token") {
  const details = scope ? `, scope="${scope}"` : "";
  return json({
    error: "unauthorized",
    error_description: `${reason}. Discover the OAuth server at ${origin}${RESOURCE_METADATA}`,
    resource_metadata: `${origin}${RESOURCE_METADATA}`,
    scope: scope || undefined
  }, 401, { "www-authenticate": `Bearer resource_metadata="${origin}${RESOURCE_METADATA}"${details}` });
}
function forbidden(origin, scope) {
  return json({
    error: "insufficient_scope",
    error_description: `This token does not hold the ${scope} scope`,
    scope,
    resource_metadata: `${origin}${RESOURCE_METADATA}`
  }, 403, { "www-authenticate": `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${origin}${RESOURCE_METADATA}"` });
}
function notConfigured(origin) {
  return json({
    error: "oauth_not_configured",
    error_description: "This deployment has no owner password, so it cannot issue tokens. Set ILOVEMAIL_OWNER_PASSWORD and deploy again.",
    authorization_server: `${origin}/.well-known/oauth-authorization-server`
  }, 503);
}
async function authenticate(request, env, url, scope) {
  const header = request.headers.get("authorization") || "";
  const bearer = header.match(/^bearer\s+(.+)$/i)?.[1]?.trim();
  if (bearer) {
    const result = await verifyAccessToken(getSql(env), bearer, scope);
    if (result.ok)
      return { kind: "token", scope: result.scope };
    if (result.reason === "scope")
      return { error: forbidden(url.origin, scope) };
    return { error: unauthorized(url.origin, scope, result.reason) };
  }
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin)
    return { error: unauthorized(url.origin, scope, "cross-origin request") };
  if (await ownerRequest(request, env))
    return { kind: "owner", scope: "email:read email:send admin" };
  return { error: unauthorized(url.origin, scope) };
}
var REST_SCOPES = [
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
  [/^\/api\/run$/, "POST", "email:send"]
];
function restScope(path, method) {
  for (const [pattern, verb, scope] of REST_SCOPES) {
    if (verb === method && pattern.test(path))
      return scope;
  }
  return "admin";
}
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
  const needed = new Set;
  for (const message of messages) {
    if (message?.method !== "tools/call")
      continue;
    needed.add(TOOL_SCOPES[message?.params?.name] || "email:send");
  }
  const scope = needed.has("email:send") ? "email:send" : "email:read";
  const auth = await authenticate(request, env, url, scope);
  if (auth.error)
    return auth.error;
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
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;
  const auth = await authenticate(request, env, url, restScope(path, method));
  if (auth.error)
    return auth.error;
  if (path === "/api/status" && method === "GET") {
    const total = await pipeline.stats();
    return json({ auth: auth.kind, scope: auth.scope, config: await pipeline.configSummary(), stats: total });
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
async function handleAuthorizeGet(request, env, url) {
  const sql = getSql(env);
  const request_ = await readAuthorizeRequest(sql, url);
  if (request_.error === "invalid_client" || !request_.redirectUri) {
    return page2(renderErrorPage("Cannot authorize", request_.message, 400));
  }
  if (request_.error) {
    const target = new URL(request_.redirectUri);
    target.searchParams.set("error", request_.error);
    target.searchParams.set("error_description", request_.message);
    if (request_.state)
      target.searchParams.set("state", request_.state);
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
    resource: request_.resource
  };
  return html(renderConsentPage({
    clientName: request_.client.name,
    redirectUri: request_.redirectUri,
    scope: request_.scope,
    fields,
    csrf: await csrfToken(env),
    signedIn
  }));
}
async function handleAuthorizePost(request, env, url) {
  const form = new URLSearchParams(await request.text());
  const sql = getSql(env);
  const target = new URL(`${url.origin}/oauth/authorize`);
  for (const [key, value] of form) {
    if (["password", "decision", "csrf"].includes(key))
      continue;
    if (value)
      target.searchParams.set(key, value);
  }
  const request_ = await readAuthorizeRequest(sql, target);
  if (request_.error) {
    if (request_.error === "invalid_client" || !request_.redirectUri) {
      return page2(renderErrorPage("Cannot authorize", request_.message, 400));
    }
    const back = new URL(request_.redirectUri);
    back.searchParams.set("error", request_.error);
    back.searchParams.set("error_description", request_.message);
    if (request_.state)
      back.searchParams.set("state", request_.state);
    return redirect(back.toString());
  }
  const fields = {
    client_id: request_.clientId,
    redirect_uri: request_.redirectUri,
    state: request_.state,
    scope: request_.scope,
    code_challenge: request_.codeChallenge,
    code_challenge_method: "S256",
    resource: request_.resource
  };
  const csrf = form.get("csrf") || "";
  if (csrf !== await csrfToken(env)) {
    return page2(renderErrorPage("Cannot authorize", "The form token does not match. Open the authorize URL again.", 400));
  }
  let signedIn = await ownerRequest(request, env);
  const headers = {};
  if (!signedIn) {
    if (!env.ILOVEMAIL_OWNER_PASSWORD)
      return notConfigured(url.origin);
    if (!await passwordMatches(form.get("password") || "", env.ILOVEMAIL_OWNER_PASSWORD)) {
      return html(renderConsentPage({
        clientName: request_.client.name,
        redirectUri: request_.redirectUri,
        scope: request_.scope,
        fields,
        csrf: await csrfToken(env),
        signedIn: false,
        error: "Wrong password. Try again."
      }), 401);
    }
    headers["set-cookie"] = sessionCookie(await sessionValue(env), { secure: url.protocol === "https:" });
    signedIn = true;
  }
  if (form.get("decision") === "deny") {
    const denied = new URL(request_.redirectUri);
    denied.searchParams.set("error", "access_denied");
    denied.searchParams.set("error_description", "The owner denied this request.");
    if (request_.state)
      denied.searchParams.set("state", request_.state);
    return redirect(denied.toString(), headers);
  }
  const code = await issueCode(sql, {
    clientId: request_.clientId,
    redirectUri: request_.redirectUri,
    scope: request_.scope,
    codeChallenge: request_.codeChallenge,
    resource: request_.resource
  });
  const back = new URL(request_.redirectUri);
  back.searchParams.set("code", code);
  if (request_.state)
    back.searchParams.set("state", request_.state);
  return redirect(back.toString(), headers);
}
async function handleLoginGet(request, env, url) {
  if (await ownerRequest(request, env))
    return redirect(safeNext(url.searchParams.get("next")));
  return html(renderLoginPage({ next: safeNext(url.searchParams.get("next")) }));
}
async function handleLoginPost(request, env, url) {
  const form = new URLSearchParams(await request.text());
  if (!env.ILOVEMAIL_OWNER_PASSWORD)
    return notConfigured(url.origin);
  if (!await passwordMatches(form.get("password") || "", env.ILOVEMAIL_OWNER_PASSWORD)) {
    return html(renderLoginPage({ next: safeNext(form.get("next")), error: "Wrong password. Try again." }), 401);
  }
  return redirect(safeNext(form.get("next")), {
    "set-cookie": sessionCookie(await sessionValue(env), { secure: url.protocol === "https:" })
  });
}
async function handleRegister(request, env, url) {
  let input;
  try {
    input = await request.json() || {};
  } catch {
    return json({ error: "invalid_client_metadata", error_description: "The registration body must be JSON" }, 400);
  }
  const result = await createClient(getSql(env), input);
  if (result.error)
    return json(result, 400);
  return json(result, 201);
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
    if (path === "/login" && request.method === "GET")
      return await handleLoginGet(request, env, url);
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
        mcp: `${url.origin}/mcp`
      });
    }
    if (path === "/mcp")
      return await handleMcp(request, env, url, pipeline);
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
  COOKIE_NAME,
  worker_default as default,
  handle
};
