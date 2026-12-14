# REA: what was reverse-engineered, and what was built

**Method.** Public artifacts only: vendor API references, the MCP specification and Cloudflare's
runtime documentation. The goal was to extract *constraints and payload shapes*, not to copy a
product. No proprietary source was read, and no undocumented behaviour is assumed.

## 1. Artifacts examined

| Artifact | What it establishes | Adopted as |
|---|---|---|
| [Resend — account quotas and limits](https://resend.com/docs/knowledge-base/account-quotas-and-limits) | The free plan is 100 emails per day and 3,000 per month; every `to`, `cc` and `bcc` address counts as one email against a UTC-day quota. | A default daily cap of 100 in the pipeline, checked before delivery, not after a provider rejects the message. |
| [Resend — send email](https://resend.com/docs/api-reference/emails/send-email) and [send batch](https://resend.com/docs/api-reference/emails/send-batch-emails) | One `POST /emails` per message; `from`, `to`, `subject`, `text`, `html`; an `Idempotency-Key` header; batch is capped at 100 messages. | The Resend adapter sends one message per call and keeps the payload to the documented fields. Batch is our own loop, capped at 200 recipients, so a partial failure never loses the rest. |
| [Brevo — send a transactional email](https://developers.brevo.com/reference/send-transac-email) | `POST https://api.brevo.com/v3/smtp/email`, `api-key` header, `sender` object, `textContent` and `htmlContent`, `201` with a `messageId`. | Second adapter, same internal message shape. Provider quirks stay inside `providers.js`. |
| [SendGrid — v3 Mail Send](https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send) | `personalizations[].to`, `from`, `content[]` with explicit `text/plain` and `text/html` parts, `202` with `x-message-id`. | Third adapter; its 202-with-empty-body response is why the adapters return `{id, provider}` instead of assuming a JSON body. |
| [MCP — Tools](https://modelcontextprotocol.io/specification/latest/server/tools) | `tools/list` returns `name`, `description`, `inputSchema`; `tools/call` takes `name` and `arguments` and returns `content[]`; tool failures are results with `isError`, not protocol errors. | `src/core/tools.js` defines all eleven tools once. Validation failures come back as `isError: true` with the reason, so an agent can correct itself. |
| [MCP — Key changes, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog) | The newest revision removes the `initialize` handshake and protocol sessions, adds `server/discover`, and makes every request carry its protocol version. | The server answers **both** generations: `initialize` for shipping clients, `server/discover` for the new one. It is stateless, so an edge Worker needs no session store. |
| [MCP — Streamable HTTP](https://modelcontextprotocol.io/specification/latest/basic/transports) | A single POST endpoint; the client must accept `application/json` or `text/event-stream`; notifications are answered `202` with no body. | `POST /mcp` returns one JSON object per request, `202` for notifications, and accepts batches. |
| [MCP — stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio) | Newline-delimited JSON-RPC on stdin/stdout; stdout carries protocol messages only, logs go to stderr. | `ilovemail mcp` uses a line buffer and a sequential queue, and writes every log line to stderr. |
| [Cloudflare Workers — TCP sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets) | Outbound port 25 is prohibited; sockets can reach other ports, but Node SMTP libraries do not run on workerd. | The deployed Worker calls an HTTPS email API. The free-mailbox path is the local MCP server, not the Worker. |
| [Cloudflare Email Service — SMTP](https://developers.cloudflare.com/email-service/api/send-emails/smtp) | SMTP submission is implicit TLS on 465 only; port 25 is reserved for inbound routing. | The SMTP client supports `smtps://` (465, implicit TLS) and `smtp://` (587, STARTTLS). |
| [RFC 9728 — OAuth 2.0 Protected Resource Metadata](https://www.rfc-editor.org/rfc/rfc9728) | A protected endpoint can publish its own metadata: resource identifier, authorization servers, scopes. | `GET /.well-known/oauth-protected-resource` names this origin as the authorization server, and every `401` sends `WWW-Authenticate: Bearer resource_metadata="…"`. |
| [RFC 8414 — Authorization Server Metadata](https://www.rfc-editor.org/rfc/rfc8414) | The well-known document lists the endpoints and the supported PKCE methods. | `GET /.well-known/oauth-authorization-server` publishes authorize, token and registration endpoints with `S256` only. |
| [RFC 7591 — Dynamic Client Registration](https://www.rfc-editor.org/rfc/rfc7591) | A client can register itself and receives a `client_id` (and a secret when it is confidential). | `POST /oauth/register`. Public clients get no secret and must use PKCE; confidential clients get a secret for `client_credentials`. |
| [RFC 6749 — OAuth 2.0](https://www.rfc-editor.org/rfc/rfc6749) and [RFC 7636 — PKCE](https://www.rfc-editor.org/rfc/rfc7636) | Authorization codes are single use and short lived; PKCE binds the code to the client that started the flow. | Codes last 10 minutes, are stored hashed, and are burned with a conditional `UPDATE` so a replay fails. Access tokens last 1 hour; refresh tokens 30 days and rotate on use. |
| [MCP — Authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization) | A remote MCP server must be an OAuth 2.1 resource server, and must not invent its own key scheme. | The Worker is both the resource server (`/mcp`) and the authorization server. There is no API key anywhere in the product. |
| [Sending email from a Cloudflare Worker over SMTP](https://thenextbeacon.com/insights/smtp-email-from-cloudflare-worker) and [Send email from Cloudflare Workers](https://mailcandor.com/guides/send-email-cloudflare-workers) | Two independent write-ups reach the same conclusion: hand-rolled SMTP on Workers is possible but pays a fresh handshake per request and needs workerd-specific TLS code; the HTTPS API is the portable path. | Confirms the split: Worker → HTTPS provider; local process → SMTP. |

## 2. Decisions that came from the artifacts

1. **The queue is the product, not the provider.** Every provider is one `fetch` call, so the value is in rendering, scheduling, retrying and logging — the parts a vendor does not do for you.
2. **A daily cap is a feature, not a guardrail bolted on later.** Resend's free quota is per UTC day and counts each recipient; the pipeline stops at the cap and leaves the send queued with a reason instead of discovering the limit through a 429.
3. **One tool surface, two runtimes.** The MCP handlers and the REST routes call the same functions. A bug fixed for Claude is fixed for `curl`.
4. **Protocol compatibility beats protocol purity.** The 2026-07-28 revision is stateless and drops `initialize`, but most clients in use still handshake. Serving both costs one `if`.
5. **Free means your mailbox first.** A Worker cannot deliver over port 25, so "free" on the edge depends on a provider's free tier. The local server has no such constraint and no middleman.
6. **Plain text is the default.** No tracking pixel, no rewritten links: the deliverability notes from the outreach work in this project hold here too.

## 3. What was deliberately not copied

- No vendor SDK, no Resend/Brevo/SendGrid client library: the payloads are written against the documented reference.
- No MCP SDK: the handshake, `tools/list` and `tools/call` are implemented in `src/mcp/server.js` so the project has no runtime dependencies and runs on workerd.
- No template language: `{{variable}}` only, because an email body is not the place for a sandbox.
- No UI kit or framework: the dashboard is one HTML file, one stylesheet and one script, matching the dependency-light stance of the rest of the repo.

## 4. Known gaps the artifacts made visible

| Gap | Why it is open |
|---|---|
| Cron | Sites deployments in this setup have no cron trigger. The runner is exposed as `POST /api/run` for an external scheduler. |
| Per-user auth | The MCP endpoint is machine-facing; a bearer key is the honest minimum. Multi-user accounts need a real identity provider, which is out of scope for v1. |
| Attachments, CC/BCC, inbound | Not implemented. Adding them would mean a larger message model and storage for files, which the Worker build deliberately avoids. |
| Bounces and complaints | Providers report these through separate APIs and webhooks. The pipeline records only the send result it receives synchronously. |
