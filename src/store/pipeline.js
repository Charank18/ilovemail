// The pipeline: one implementation over a tiny SQL adapter, so D1 and SQLite
// behave the same. No runtime-specific imports.

import {
  ValidationError,
  assertEmail,
  assertIsoDate,
  assertSubject,
  assertText,
  buildMessage,
} from "../core/template.js";
import { SCHEMA } from "./schema.js";

const MAX_ATTEMPTS = 3;
const HOUR = 60 * 60 * 1000;

function iso(date) {
  return date.toISOString();
}

function id(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export class Pipeline {
  constructor({ sql, senderFactory, now = () => new Date(), dailyCap = 100, maxStoredSends = Infinity }) {
    this.sql = sql;
    this.senderFactory = senderFactory;
    this.now = now;
    this.dailyCap = dailyCap;
    this.maxStoredSends = maxStoredSends;
    this.schemaReady = null;
  }

  async ensure() {
    if (this.schemaReady === true) return this;
    await this.sql.exec(SCHEMA);
    this.schemaReady = true;
    return this;
  }

  // ---------------------------------------------------------------- settings

  async getSettings() {
    await this.ensure();
    const rows = await this.sql.all("SELECT key, value FROM settings");
    const out = {};
    for (const row of rows) out[row.key] = row.value;
    return out;
  }

  async saveSettings(patch = {}) {
    await this.ensure();
    const allowed = ["provider", "provider_key", "from_email", "from_name"];
    for (const key of allowed) {
      if (!(key in patch)) continue;
      const value = patch[key];
      if (value === undefined) continue;
      if (value === null || value === "") {
        await this.sql.run("DELETE FROM settings WHERE key = ?", key);
        continue;
      }
      await this.sql.run(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        key,
        String(value),
      );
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
      sent_today: await this.sentToday(),
    };
  }

  // ------------------------------------------------------------------ stats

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
      active_enrollments: await one("SELECT COUNT(*) AS count FROM enrollments WHERE status = 'active'"),
    };
  }

  // -------------------------------------------------------------- templates

  async createTemplate({ name, subject, body }) {
    await this.ensure();
    const row = {
      id: id("tpl"),
      name: assertText(name, "name", { max: 80 }),
      subject: assertSubject(subject),
      body: assertText(body, "body", { max: 200000 }),
      created_at: iso(this.now()),
    };
    const existing = await this.findTemplate(row.name);
    if (existing) throw new ValidationError(`A template named "${row.name}" already exists`);
    await this.sql.run(
      "INSERT INTO templates (id, name, subject, body, created_at) VALUES (?, ?, ?, ?, ?)",
      row.id, row.name, row.subject, row.body, row.created_at,
    );
    return row;
  }

  async listTemplates() {
    await this.ensure();
    return this.sql.all("SELECT * FROM templates ORDER BY created_at DESC");
  }

  async findTemplate(ref) {
    await this.ensure();
    if (!ref) return null;
    return (
      (await this.sql.first("SELECT * FROM templates WHERE id = ?", String(ref))) ||
      (await this.sql.first("SELECT * FROM templates WHERE lower(name) = lower(?)", String(ref))) ||
      null
    );
  }

  // --------------------------------------------------------------- contacts

  async addContact({ email, name, fields }) {
    await this.ensure();
    const row = {
      id: id("con"),
      email: assertEmail(email),
      name: name ? assertText(name, "name", { max: 120 }) : null,
      fields: JSON.stringify(fields && typeof fields === "object" ? fields : {}),
      created_at: iso(this.now()),
    };
    await this.sql.run(
      `INSERT INTO contacts (id, email, name, fields, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET name = COALESCE(excluded.name, contacts.name),
         fields = CASE WHEN excluded.fields = '{}' THEN contacts.fields ELSE excluded.fields END`,
      row.id, row.email, row.name, row.fields, row.created_at,
    );
    return this.sql.first("SELECT * FROM contacts WHERE email = ?", row.email);
  }

  async listContacts({ limit = 50, search } = {}) {
    await this.ensure();
    const capped = Math.min(Number(limit) || 50, 200);
    if (search) {
      return this.sql.all(
        "SELECT * FROM contacts WHERE email LIKE ? OR lower(name) LIKE lower(?) ORDER BY created_at DESC LIMIT ?",
        `%${search}%`, `%${search}%`, capped,
      );
    }
    return this.sql.all("SELECT * FROM contacts ORDER BY created_at DESC LIMIT ?", capped);
  }

  async unsubscribe(email) {
    await this.ensure();
    const address = assertEmail(email);
    await this.sql.run("UPDATE contacts SET unsubscribed = 1 WHERE email = ?", address);
    await this.sql.run(
      "UPDATE enrollments SET status = 'stopped' WHERE email = ? AND status = 'active'",
      address,
    );
    return this.sql.first("SELECT * FROM contacts WHERE email = ?", address);
  }

  // ------------------------------------------------------------------ sends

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
      created_at: iso(this.now()),
    };
    await this.sql.run(
      `INSERT INTO sends (id, to_email, to_name, subject, body, html, template_id, status, scheduled_at, created_at, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      row.id, row.to_email, row.to_name, row.subject, row.body, row.html,
      row.template_id, row.status, row.scheduled_at, row.created_at,
    );
    const due = !when || new Date(when) <= this.now();
    if (due) return this.deliver(row.id);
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
    if (!send) throw new ValidationError("send not found");
    if (send.status === "sent" || send.status === "cancelled") return send;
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

    if ((await this.sentToday()) >= this.dailyCap) {
      const message = `Daily cap of ${this.dailyCap} emails reached; this send stays queued.`;
      await this.sql.run("UPDATE sends SET error = ? WHERE id = ?", message, sendId);
      return this.getSend(sendId);
    }

    try {
      const result = await sender.send({
        to: { email: send.to_email, name: send.to_name },
        subject: send.subject,
        text: send.body,
        html: send.html || undefined,
      });
      await this.sql.run(
        `UPDATE sends SET status = 'sent', provider = ?, provider_id = ?, sent_at = ?,
           error = NULL, attempts = attempts + 1 WHERE id = ?`,
        result.provider || sender.provider, result.id ?? null, iso(this.now()), sendId,
      );
    } catch (error) {
      await this.sql.run(
        "UPDATE sends SET status = 'failed', provider = ?, error = ?, attempts = attempts + 1 WHERE id = ?",
        sender.provider, String(error.message || error).slice(0, 500), sendId,
      );
    }
    return this.getSend(sendId);
  }

  async retry(sendId) {
    await this.ensure();
    await this.sql.run("UPDATE sends SET status = 'queued', error = NULL WHERE id = ? AND status <> 'sent'", sendId);
    return this.deliver(sendId);
  }

  // -------------------------------------------------------------- sequences

  async createSequence({ name, steps }) {
    await this.ensure();
    const sequenceName = assertText(name, "name", { max: 80 });
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new ValidationError("steps must list at least one step");
    }
    if (steps.length > 20) throw new ValidationError("a sequence has at most 20 steps");
    const clean = [];
    for (const step of steps) {
      const templateRef = assertText(step?.template, "step.template", { max: 80 });
      const template = await this.findTemplate(templateRef);
      if (!template) throw new ValidationError(`unknown template in step: ${templateRef}`);
      const delay = Number(step.delay_hours ?? 0);
      if (!Number.isFinite(delay) || delay < 0) throw new ValidationError("delay_hours must be a positive number");
      clean.push({ template: template.name, delay_hours: delay, vars: step.vars || undefined });
    }
    if (await this.findSequence(sequenceName)) {
      throw new ValidationError(`A sequence named "${sequenceName}" already exists`);
    }
    const row = { id: id("seq"), name: sequenceName, steps: JSON.stringify(clean), created_at: iso(this.now()) };
    await this.sql.run(
      "INSERT INTO sequences (id, name, steps, created_at) VALUES (?, ?, ?, ?)",
      row.id, row.name, row.steps, row.created_at,
    );
    return { ...row, steps: clean };
  }

  async listSequences() {
    await this.ensure();
    return (await this.sql.all("SELECT * FROM sequences ORDER BY created_at DESC")).map((row) => ({
      ...row,
      steps: parseJson(row.steps, []),
    }));
  }

  async findSequence(ref) {
    await this.ensure();
    if (!ref) return null;
    const row =
      (await this.sql.first("SELECT * FROM sequences WHERE id = ?", String(ref))) ||
      (await this.sql.first("SELECT * FROM sequences WHERE lower(name) = lower(?)", String(ref)));
    return row ? { ...row, steps: parseJson(row.steps, []) } : null;
  }

  async enroll({ sequence, email }) {
    await this.ensure();
    const target = await this.findSequence(sequence);
    if (!target) throw new ValidationError(`unknown sequence: ${sequence}`);
    const contact = await this.addContact({ email });
    if (Number(contact.unsubscribed) === 1) throw new ValidationError(`${contact.email} unsubscribed`);
    const existing = await this.sql.first(
      "SELECT * FROM enrollments WHERE sequence_id = ? AND contact_id = ?",
      target.id, contact.id,
    );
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
      created_at: iso(this.now()),
    };
    await this.sql.run(
      `INSERT INTO enrollments (id, sequence_id, contact_id, email, step, status, next_run_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id, row.sequence_id, row.contact_id, row.email, row.step, row.status, row.next_run_at, row.created_at,
    );
    const run = firstDelay === 0 ? await this.runDue({ limit: 20 }) : { enrollments: 0, attempted: 0, sent: 0, failed: 0 };
    return { enrollment: (await this.sql.first("SELECT * FROM enrollments WHERE id = ?", row.id)) || row, created: true, run };
  }

  async listEnrollments({ limit = 50 } = {}) {
    await this.ensure();
    return this.sql.all(
      `SELECT e.*, s.name AS sequence_name FROM enrollments e
       LEFT JOIN sequences s ON s.id = e.sequence_id
       ORDER BY e.created_at DESC LIMIT ?`,
      Math.min(Number(limit) || 50, 200),
    );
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
        ...(step.vars || {}),
        email: enrollment.email,
        name: contact?.name || "",
      };
      const message = buildMessage({ subject: template.subject, body: template.body, vars });
      queued = await this.queueSend({
        to_email: enrollment.email,
        to_name: contact?.name || null,
        subject: message.subject,
        body: message.text,
        html: message.html,
        template_id: template.id,
      });
    } catch {
      // queueSend already recorded validation failures as a failed send; the
      // enrollment keeps moving so one bad step cannot stall the sequence.
    }

    const nextStep = sequence.steps[enrollment.step + 1];
    if (nextStep) {
      await this.sql.run(
        "UPDATE enrollments SET step = ?, next_run_at = ? WHERE id = ?",
        enrollment.step + 1,
        iso(new Date(this.now().getTime() + Number(nextStep.delay_hours || 0) * HOUR)),
        enrollment.id,
      );
    } else {
      await this.sql.run(
        "UPDATE enrollments SET step = ?, status = 'completed', next_run_at = NULL WHERE id = ?",
        enrollment.step + 1,
        enrollment.id,
      );
    }
    return queued;
  }

  // ----------------------------------------------------------------- runner

  async runDue({ limit = 50 } = {}) {
    await this.ensure();
    const nowIso = iso(this.now());
    const dueEnrollments = await this.sql.all(
      "SELECT * FROM enrollments WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at LIMIT ?",
      nowIso, Math.min(Number(limit) || 50, 200),
    );
    let sent = 0;
    let failed = 0;
    for (const enrollment of dueEnrollments) {
      const result = await this.advanceEnrollment(enrollment);
      if (result?.status === "sent") sent += 1;
      if (result?.status === "failed") failed += 1;
    }

    const dueSends = await this.sql.all(
      `SELECT id FROM sends WHERE status IN ('queued', 'scheduled', 'failed')
         AND attempts < ${MAX_ATTEMPTS} AND (scheduled_at IS NULL OR scheduled_at <= ?)
       ORDER BY created_at LIMIT ?`,
      nowIso, Math.min(Number(limit) || 50, 200),
    );

    for (const row of dueSends) {
      const result = await this.deliver(row.id);
      if (result?.status === "sent") sent += 1;
      if (result?.status === "failed") failed += 1;
    }
    return { enrollments: dueEnrollments.length, attempted: dueSends.length, sent, failed };
  }
}
