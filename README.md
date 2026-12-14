# iLoveMail

**An open-source email pipeline with an MCP server.** Write a template, add a contact, and let an agent — or a cron job — send and follow up. Delivery goes through your own mailbox over SMTP, or a free provider tier over HTTPS.

[**Live demo →**](https://ilovemail-d80ump.freebuff.site) · [**Source →**](https://github.com/charank-dotcom/ilovemail) · the demo runs in simulated mode, so sends are logged, not delivered.

- **MCP server, two ways:** `ilovemail mcp` on stdio for Claude Desktop, Cursor or any local client, and `POST /mcp` on the deployed Worker for hosted agents.
- **A real pipeline:** templates with `{{variables}}`, contacts, multi-step sequences with delays, a queue, retries, a daily cap and suppression.
- **Free by default:** your own SMTP account is the default path. No vendor SDK, no per-email fee on the local server.
- **One implementation:** the REST API and the MCP tools call the same handlers, so they cannot drift.
- **Small:** zero runtime dependencies. The Worker bundle is one ES module.

---

## Quickstart — free, from your own mailbox

You need Node 22.5+ and an app password from your mail provider (Google, Outlook and Fastmail all issue them for SMTP).

```bash
git clone https://github.com/charank-dotcom/ilovemail.git
cd ilovemail
chmod +x bin/ilovemail.js

export SMTP_URL="smtps://you@gmail.com:your-app-password@smtp.gmail.com:465"
export ILOVEMAIL_FROM="You <you@gmail.com>"

node bin/ilovemail.js init        # one template, one sequence, no sends
node bin/ilovemail.js status
node bin/ilovemail.js send --to you@gmail.com --template welcome --vars '{"first_name":"Ada","from_name":"You"}'
node bin/ilovemail.js sends
```

The database is `ilovemail.db` in the current directory. Your password stays in the environment; nothing is written to the database.

### Connect an MCP client

Claude Desktop / Cursor / any stdio client:

```json
{
  "mcpServers": {
    "ilovemail": {
      "command": "node",
      "args": ["/absolute/path/to/ilovemail/bin/ilovemail.js", "mcp"],
      "env": {
        "SMTP_URL": "smtps://you@gmail.com:your-app-password@smtp.gmail.com:465",
        "ILOVEMAIL_FROM": "You <you@gmail.com>"
      }
    }
  }
}
```

Then ask the agent to *"create a template called welcome, add ada@example.com, and enroll her in the onboarding sequence"*. It uses the tools below.

### Drive it from the terminal

```bash
node bin/ilovemail.js sequence create --name onboarding --steps "welcome:0,follow-up:48"
node bin/ilovemail.js enroll --sequence onboarding --email ada@example.com
node bin/ilovemail.js send --to ada@example.com --subject "Hello" --body "Plain text." --at 2026-12-16T09:00:00Z
node bin/ilovemail.js run        # send everything that is due
```

---

## What the agent can call

| Tool | What it does |
|---|---|
| `send_email` | One email now or scheduled, from a template or from subject and body |
| `send_bulk` | One template to up to 200 recipients, each with its own variables |
| `create_template` / `list_templates` | Store and read reusable messages |
| `add_contact` / `list_contacts` | Recipients with custom fields |
| `create_sequence` / `enroll_contact` | Timed multi-step follow-ups |
| `list_sends` | Status, provider id and error for recent sends |
| `pipeline_status` | Provider, sender, daily cap, counts |
| `run_pipeline` | Send every due step, queue item and retry |

REST mirrors it: `GET /api/status`, `POST /api/sends`, `POST /api/sends/bulk`, `GET|POST /api/templates`, `GET|POST /api/contacts`, `POST /api/contacts/unsubscribe`, `GET|POST /api/sequences`, `POST /api/sequences/:id/enroll`, `GET /api/enrollments`, `POST /api/sends/:id/retry`, `GET|PUT /api/config`, `POST /api/run`, `GET /api/health` and `POST /mcp`.

---

## Deploy the dashboard and remote MCP server

The deployed app runs on Cloudflare Workers with D1, because a Worker cannot open SMTP port 25; the local MCP server is the free-mailbox path.

1. Create a D1 database named `DB` and bind it to the Worker.
2. Set the sender, a provider key and the owner password as Worker secrets:

```bash
# pick one: a free provider tier, or simulated mode
wrangler secret put RESEND_API_KEY      # free plan: 100/day, 3,000/month
wrangler secret put ILOVEMAIL_FROM       # "You <you@yourdomain.com>"

# the one login for the deployment: dashboard and OAuth consent
wrangler secret put ILOVEMAIL_OWNER_PASSWORD
```

3. Deploy `deploy/worker.js` with `web/` as the assets directory (manifest in `deploy/manifest.json`), and add the D1 binding.

The dashboard is served at `/`. Sign in once at `/login` with the owner password; the browser keeps a signed session cookie. The provider can also be set in the UI, in which case its key is stored in D1 and never returned by the API.

### Authentication is OAuth 2.1, with no API key

`/api` and `/mcp` accept only OAuth access tokens. The Worker is its own authorization server:

| Endpoint | Purpose |
|---|---|
| `GET /.well-known/oauth-protected-resource` | Tells a client which server authorizes `/mcp` (RFC 9728) |
| `GET /.well-known/oauth-authorization-server` | Lists the endpoints and `S256` PKCE support (RFC 8414) |
| `POST /oauth/register` | Dynamic client registration (RFC 7591): a client registers itself |
| `GET|POST /oauth/authorize` | Consent screen. The owner password is entered here once. |
| `POST /oauth/token` | `authorization_code` with PKCE, `refresh_token`, or `client_credentials` |

A client that gets `401` on `/mcp` reads the `WWW-Authenticate` header, registers, opens the consent screen, and exchanges the code for an access token (1 hour) and a refresh token (30 days, rotated on use). Scopes are `email:read`, `email:send` and `admin`; a read-only token cannot send. For a cron, register a client with `token_endpoint_auth_method: client_secret_basic` and use the `client_credentials` grant.

Environment variables:

| Variable | Purpose |
|---|---|
| `SMTP_URL` | `smtps://user:app-password@host:465` or `smtp://user:pass@host:587` (implicit TLS or STARTTLS) |
| `ILOVEMAIL_FROM` | Sender address, `Name <email>` or a bare address |
| `RESEND_API_KEY`, `BREVO_API_KEY`, `SENDGRID_API_KEY` | HTTPS providers |
| `ILOVEMAIL_PROVIDER` | Force `resend`, `brevo`, `sendgrid` or `mock` |
| `ILOVEMAIL_OWNER_PASSWORD` | The owner login. Required: without it the server cannot issue tokens. |
| `ILOVEMAIL_SESSION_SECRET` | Extra key material for the session cookie, optional |
| `ILOVEMAIL_DAILY_CAP` | Sends per UTC day, default `100` |
| `ILOVEMAIL_DB` | Local SQLite file, default `ilovemail.db` |

---

## Architecture

```text
web/                     dashboard: static HTML, CSS, JS (no build step)
src/core/template.js     render {{vars}}, validate, build text + html
src/core/providers.js    resend · brevo · sendgrid (fetch) + mock
src/core/sender.js       pick a sender from settings or the environment
src/core/smtp.js         SMTP client: 465 implicit TLS, 587 STARTTLS, AUTH, MIME
src/core/tools.js        the MCP tool definitions and handlers
src/mcp/server.js        JSON-RPC dispatch, shared by stdio and HTTP
src/oauth/server.js      OAuth 2.1: discovery, registration, consent, tokens
src/oauth/crypto.js      PKCE, HMAC sessions, hashing (Web Crypto)
src/store/pipeline.js    queue, delivery, retries, sequences, stats
src/store/schema.js      one SQL schema for D1 and SQLite
src/worker.js            Worker: assets, REST, /mcp, auth, CORS
src/cli.js               CLI + stdio MCP server, node:sqlite
```

A send moves through five states: `queued` → `scheduled` → `sent`, or `failed` (retried up to three times by the runner), with `suppressed` recipients refused before anything is stored. The runner (`run_pipeline`, `POST /api/run`, `ilovemail run`) advances sequence steps whose delay has passed, then delivers due sends through the current provider.

---

## Honest boundaries

- **Scheduling needs a runner.** The Worker has no cron trigger in this build. Point a free cron at `POST /api/run` with a client-credentials token, or call `run_pipeline` from your agent.
- **The deployment is single-tenant.** One owner password, one owner session. Every OAuth client the owner approves acts as that owner. This is a personal or team pipeline, not a multi-tenant SaaS.
- **No tracking.** No open pixels, no click rewriting, no link shortener: plain messages keep deliverability and honesty.
- **No attachments**, no CC/BCC, no inbound parsing.
- **Provider keys in D1** are stored as plain text. Environment secrets are better; the UI path exists so a fresh deployment works without a shell.

---

## Development

```bash
node --test test/         # 25 tests: render, providers, pipeline, MCP, OAuth, Worker, SMTP
node scripts/dev.mjs      # dashboard + API + MCP on http://127.0.0.1:4173, SQLite for D1
                          # owner login: /login, password dev-owner-password unless you set one
bun build src/worker.js --outfile deploy/worker.js --format=esm --target=browser
```

`docs/rea.md` records the public artifacts this design was reverse-engineered from, and what was deliberately not copied. MIT licensed.
