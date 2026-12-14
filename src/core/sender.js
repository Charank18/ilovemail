// Builds a sender from stored settings or environment variables.
// A sender is { provider, configured, from, send(message) }.

import { PROVIDERS, mockProvider, sendWithProvider } from "./providers.js";

export function parseFrom(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  const match = trimmed.match(/^(.*)<([^>]+)>$/);
  if (match) return { name: match[1].trim() || null, email: match[2].trim() };
  return { email: trimmed, name: null };
}

export function fromEnv(env = {}) {
  const provider = String(env.ILOVEMAIL_PROVIDER || "").toLowerCase();
  if (provider === "mock") {
    return { provider: "mock", apiKey: null, from: parseFrom(env.ILOVEMAIL_FROM) };
  }
  const keys = {
    resend: env.RESEND_API_KEY,
    brevo: env.BREVO_API_KEY,
    sendgrid: env.SENDGRID_API_KEY,
  };
  const chosen = PROVIDERS.includes(provider)
    ? provider
    : PROVIDERS.find((name) => keys[name]);
  return {
    provider: chosen || null,
    apiKey: chosen ? keys[chosen] : null,
    from: parseFrom(env.ILOVEMAIL_FROM),
  };
}

export function createSender({ provider, apiKey, from, fetchImpl }) {
  if (!provider || provider === "none") {
    return {
      provider: "none",
      configured: false,
      from,
      async send() {
        throw new Error("No email provider is configured. Add a provider key in Connect, or set one in the environment.");
      },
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
      },
    };
  }

  if (!PROVIDERS.includes(provider)) {
    return {
      provider,
      configured: false,
      from,
      async send() {
        throw new Error(`Unknown provider "${provider}". Use one of: ${PROVIDERS.join(", ")}, mock.`);
      },
    };
  }

  if (!apiKey) {
    return {
      provider,
      configured: false,
      from,
      async send() {
        throw new Error(`No API key configured for ${provider}.`);
      },
    };
  }

  if (!from?.email) {
    return {
      provider,
      configured: false,
      from,
      async send() {
        throw new Error("No sender address configured. Set the from address in Connect.");
      },
    };
  }

  return {
    provider,
    configured: true,
    from,
    async send(message) {
      return sendWithProvider({ provider, apiKey, from, message, fetchImpl });
    },
  };
}
