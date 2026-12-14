// Message rendering and validation. Pure functions: no runtime APIs, so the
// same code runs in the Worker, the CLI and the tests.

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}

export function isEmail(value) {
  return typeof value === "string" && value.trim().length <= 254 && EMAIL.test(value.trim());
}

export function assertEmail(value, field = "email") {
  if (!isEmail(value)) throw new ValidationError(`${field} must be a valid email address`);
  return value.trim();
}

export function assertText(value, field, { min = 1, max = 20000 } = {}) {
  if (typeof value !== "string") throw new ValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new ValidationError(`${field} must not be empty`);
  if (trimmed.length > max) throw new ValidationError(`${field} must be at most ${max} characters`);
  return trimmed;
}

export function assertSubject(value) {
  const subject = assertText(value, "subject", { max: 250 });
  if (/[\r\n]/.test(subject)) throw new ValidationError("subject must be a single line");
  return subject;
}

export function assertIsoDate(value) {
  if (value === undefined || value === null || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new ValidationError("scheduled_at must be an ISO date");
  return date.toISOString();
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });
}

// {{name}} and {{ contact.name }} both resolve. Missing values become "".
export function render(template, vars = {}) {
  return String(template ?? "").replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_match, key) => {
    const value = vars[key] ?? vars[key.toLowerCase()];
    if (value === undefined || value === null) return "";
    return Array.isArray(value) ? value.join(", ") : String(value);
  });
}

export function textToHtml(text) {
  return String(text ?? "")
    .trim()
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtml(para).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

// Turns subject + plain body (+ optional HTML) into the three parts every
// provider adapter and the SMTP client understand.
export function buildMessage({ subject, body, html, vars = {} }) {
  const renderedSubject = assertSubject(render(subject, vars));
  const text = assertText(render(body, vars), "body", { max: 200000 });
  const renderedHtml = html ? render(html, vars) : textToHtml(text);
  return { subject: renderedSubject, text, html: renderedHtml };
}
