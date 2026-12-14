# IloveMail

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
2. Set the sender and a provider key as Worker secrets:

```bash
# pick one: a free provider tier, or simulated mode
wrangler secret put RESEND_API_KEY      # free plan: 100/day, 3,000/month
wrangler secret put ILOVEMAIL_FROM       # "You <you@yourdomain.com>"

# lock the API down (recommended for any instance that holds a real key)
wrangler secret put ILOVEMAIL_API_KEY
```

3. Deploy `deploy/worker.js` with `web/` as the assets directory (manifest in `deploy/manifest.json`), and add the D1 binding.

The dashboard is served at `/`. Enter the API key once in **Connect** → *Set API key*; it is kept in that browser only. The provider can also be set in the UI, in which case the key is stored in D1 and never returned by the API.

Environment variables:

| Variable | Purpose |
|---|---|
| `SMTP_URL` | `smtps://user:app-password@host:465` or `smtp://user:pass@host:587` (implicit TLS or STARTTLS) |
| `ILOVEMAIL_FROM` | Sender address, `Name <email>` or a bare address |
| `RESEND_API_KEY`, `BREVO_API_KEY`, `SENDGRID_API_KEY` | HTTPS providers |
| `ILOVEMAIL_PROVIDER` | Force `resend`, `brevo`, `sendgrid` or `mock` |
| `ILOVEMAIL_API_KEY` | Require `Authorization: Bearer <key>` on `/api` and `/mcp` |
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
src/store/pipeline.js    queue, delivery, retries, sequences, stats
src/store/schema.js      one SQL schema for D1 and SQLite
src/worker.js            Worker: assets, REST, /mcp, auth, CORS
src/cli.js               CLI + stdio MCP server, node:sqlite
```

A send moves through five states: `queued` → `scheduled` → `sent`, or `failed` (retried up to three times by the runner), with `suppressed` recipients refused before anything is stored. The runner (`run_pipeline`, `POST /api/run`, `ilovemail run`) advances sequence steps whose delay has passed, then delivers due sends through the current provider.

---

## Honest boundaries

- **Scheduling needs a runner.** The Worker has no cron trigger in this build. Point a free cron at `POST /api/run` with the API key, or call `run_pipeline` from your agent.
- **The dashboard is single-tenant.** `ILOVEMAIL_API_KEY` is one shared secret, not per-user login. Set it before storing a real provider key.
- **No tracking.** No open pixels, no click rewriting, no link shortener: plain messages keep deliverability and honesty.
- **No attachments**, no CC/BCC, no inbound parsing.
- **Provider keys in D1** are stored as plain text. Environment secrets are better; the UI path exists so a fresh deployment works without a shell.

---

## Development

```bash
node --test test/         # 21 tests: render, providers, pipeline, MCP, Worker, SMTP
node scripts/dev.mjs      # dashboard + API + MCP on http://127.0.0.1:4173, SQLite for D1
bun build src/worker.js --outfile deploy/worker.js --format=esm --target=browser
```

`docs/rea.md` records the public artifacts this design was reverse-engineered from, and what was deliberately not copied. MIT licensed.
