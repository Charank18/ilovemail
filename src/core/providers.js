// HTTP email provider adapters. Every request is one fetch call with the
// provider's documented payload, so this file runs in Workers and in Node.

const RESEND = "https://api.resend.com/emails";
const BREVO = "https://api.brevo.com/v3/smtp/email";
const SENDGRID = "https://api.sendgrid.com/v3/mail/send";

export const PROVIDERS = ["resend", "brevo", "sendgrid"];

export function formatAddress({ email, name }) {
  if (!name) return email;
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

// Sends one message. Throws on any non-2xx answer with the provider's own text.
export async function sendWithProvider({ provider, apiKey, from, message, fetchImpl = fetch }) {
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${provider}`);
  if (!apiKey) throw new Error(`No API key configured for ${provider}`);

  const { to, subject, text, html } = message;
  let response;
  let payload;

  if (provider === "resend") {
    payload = {
      from: formatAddress(from),
      to: [formatAddress(to)],
      subject,
      text,
      html,
    };
    response = await fetchImpl(RESEND, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw failure(provider, response.status, await readError(response));
    const body = await response.json().catch(() => ({}));
    return { id: body.id ?? null, provider };
  }

  if (provider === "brevo") {
    payload = {
      sender: { email: from.email, name: from.name || undefined },
      to: [{ email: to.email, name: to.name || undefined }],
      subject,
      textContent: text,
      htmlContent: html,
    };
    response = await fetchImpl(BREVO, {
      method: "POST",
      headers: { "api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw failure(provider, response.status, await readError(response));
    const body = await response.json().catch(() => ({}));
    return { id: body.messageId ?? null, provider };
  }

  payload = {
    personalizations: [{ to: [{ email: to.email, name: to.name || undefined }] }],
    from: { email: from.email, name: from.name || undefined },
    subject,
    content: [
      { type: "text/plain", value: text },
      { type: "text/html", value: html },
    ],
  };
  response = await fetchImpl(SENDGRID, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw failure(provider, response.status, await readError(response));
  return { id: response.headers.get("x-message-id") ?? null, provider };
}

export function mockProvider(message) {
  return {
    id: `mock_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
    provider: "mock",
    simulated: true,
    subject: message.subject,
  };
}
