// Dashboard. No framework, no build step: hash routes, fetch, innerHTML.

const KEY_STORE = "mailpipe.key";
const state = { key: localStorage.getItem(KEY_STORE) || "", status: null, page: "" };
const $ = (selector, root = document) => root.querySelector(selector);
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[char]));

const fmt = (iso, fallback = "—") =>
  iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : fallback;

const ICONS = {
  grid: '<rect x="2.5" y="2.5" width="4.6" height="4.6" rx="1"/><rect x="8.9" y="2.5" width="4.6" height="4.6" rx="1"/><rect x="2.5" y="8.9" width="4.6" height="4.6" rx="1"/><rect x="8.9" y="8.9" width="4.6" height="4.6" rx="1"/>',
  send: '<path d="M2.5 8l11-5-5 11-1.6-4.4L2.5 8z"/>',
  layers: '<path d="M8 2.5l5.5 3L8 8.5 2.5 5.5 8 2.5z"/><path d="M2.5 8.5L8 11.5l5.5-3"/>',
  route: '<circle cx="3.5" cy="12.5" r="1.6"/><circle cx="12.5" cy="3.5" r="1.6"/><path d="M5 12.5h4a3 3 0 0 0 3-3v-2"/>',
  users: '<circle cx="6" cy="6" r="2.4"/><path d="M2.5 13c0-2 1.6-3.4 3.5-3.4S9.5 11 9.5 13"/><path d="M10.5 4.2a2.3 2.3 0 0 1 0 4.4"/><path d="M11.5 9.8c1.3.4 2 1.7 2 3.2"/>',
  activity: '<path d="M2.5 8h2.6l1.7-4 2.4 8 1.7-4h2.6"/>',
  plug: '<path d="M6 2.5v3M10 2.5v3"/><path d="M4.5 5.5h7v2.2a3.5 3.5 0 0 1-3.5 3.5A3.5 3.5 0 0 1 4.5 7.7V5.5z"/><path d="M8 11.2v2.3"/>',
};

const NAV = [
  ["overview", "Overview", "grid"],
  ["compose", "Compose", "send"],
  ["templates", "Templates", "layers"],
  ["sequences", "Sequences", "route"],
  ["contacts", "Contacts", "users"],
  ["activity", "Activity", "activity"],
  ["connect", "Connect", "plug"],
];

const icon = (name) =>
  `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

// ------------------------------------------------------------------- data

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (state.key) headers.authorization = `Bearer ${state.key}`;
  const response = await fetch(path, {
    method: options.method || (options.body !== undefined ? "POST" : "GET"),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (response.status === 401) {
    openKeyDialog();
    throw new Error("This deployment needs an API key");
  }
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

async function loadStatus() {
  state.status = await api("/api/status");
  paintProvider();
  return state.status;
}

function paintProvider() {
  const config = state.status?.config;
  const pill = $("#provider-pill");
  const name = $("#provider-name");
  if (!config) {
    pill.className = "provider-pill";
    name.textContent = "offline";
    return;
  }
  pill.className = `provider-pill ${config.configured ? (config.simulated ? "warn" : "live") : "warn"}`;
  name.textContent = config.configured
    ? config.simulated ? "simulated" : config.provider
    : "no provider";
}

// ------------------------------------------------------------------ chrome

function toast(message, kind = "", sub = "") {
  const node = document.createElement("div");
  node.className = `toast ${kind}`;
  node.innerHTML = `<div>${esc(message)}</div>${sub ? `<div class="t-sub">${esc(sub)}</div>` : ""}`;
  $("#toasts").appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

function openKeyDialog() {
  const dialog = $("#key-dialog");
  if (!dialog.open) dialog.showModal();
}

function renderNav() {
  $("#nav").innerHTML = NAV.map(([id, label, glyph]) => `
    <a class="nav-item ${state.page === id ? "active" : ""}" href="#/${id}">
      ${icon(glyph)}<span class="label">${label}</span>
    </a>`).join("");
}

const STATUS_KIND = {
  sent: "sent", queued: "queued", scheduled: "scheduled", failed: "failed",
  completed: "completed", active: "active", simulated: "mock", mock: "mock",
};

const statusPill = (status) =>
  `<span class="pill ${STATUS_KIND[status] || ""}"><span class="dot"></span>${esc(status)}</span>`;

// ------------------------------------------------------------------- views

function sendsTable(sends, { retry = false } = {}) {
  if (!sends.length) {
    return `<div class="empty">No sends yet.
      <a class="btn small ghost" href="#/compose">Compose the first one</a></div>`;
  }
  return `<div class="table-wrap"><table>
    <thead><tr><th>Recipient</th><th>Subject</th><th>Status</th><th>Provider</th><th>When</th>${retry ? "<th></th>" : ""}</tr></thead>
    <tbody>${sends.map((send) => `
      <tr>
        <td class="mono">${esc(send.to || send.to_email)}</td>
        <td><span class="subject">${esc(send.subject)}</span>${send.error ? `<span class="err">${esc(send.error)}</span>` : ""}</td>
        <td>${statusPill(send.status)}</td>
        <td class="mono">${esc(send.provider || "—")}</td>
        <td class="meta">${fmt(send.sent_at || send.scheduled_at || send.created_at)}</td>
        ${retry ? `<td class="right">${send.status === "sent" ? "" : `<button class="btn small ghost" data-action="retry" data-id="${send.id}">Retry</button>`}</td>` : ""}
      </tr>`).join("")}</tbody></table></div>`;
}

const views = {
  async overview() {
    const [status, { sends }] = await Promise.all([loadStatus(), api("/api/sends?limit=6")]);
    const config = status.config;
    const stats = status.stats;
    const sentToday = stats.sends.sent_today;
    const banner = config.configured
      ? config.simulated
        ? `<div class="banner">Simulated mode: sends are recorded but nothing leaves the server. Pick a provider in <a href="#/connect">Connect</a> to deliver real mail.</div>`
        : ""
      : `<div class="banner">No provider configured yet. Add a free Resend or Brevo key, or run the local MCP server against your own mailbox. <a href="#/connect">Open Connect →</a></div>`;

    return `
      ${banner}
      <div class="grid four">
        <div class="card stat accent"><div class="label">Sent today</div>
          <div class="value">${sentToday}<small>/ ${stats.sends.daily_cap}</small></div>
          <div class="hint">${stats.sends.total} all time</div></div>
        <div class="card stat"><div class="label">In the queue</div>
          <div class="value">${stats.queued}</div><div class="hint">queued, scheduled or failed</div></div>
        <div class="card stat"><div class="label">Active enrollments</div>
          <div class="value">${stats.active_enrollments}</div><div class="hint">${stats.sequences} sequences</div></div>
        <div class="card stat"><div class="label">Contacts</div>
          <div class="value">${stats.contacts}</div><div class="hint">${stats.templates} templates</div></div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="card-head"><h2>How a message moves</h2><span class="more">Every step is one row in D1</span></div>
        <div class="flow">
          <div class="flow-node on"><div class="k">01 trigger</div><div class="v">MCP tool, REST or the dashboard</div></div>
          <div class="flow-node"><div class="k">02 render</div><div class="v">{{variables}} into subject and body</div></div>
          <div class="flow-node"><div class="k">03 queue</div><div class="v">queued or scheduled until due</div></div>
          <div class="flow-node"><div class="k">04 deliver</div><div class="v">${esc(config.provider === "none" ? "no provider yet" : config.provider)} · cap ${config.daily_cap}/day</div></div>
          <div class="flow-node"><div class="k">05 log</div><div class="v">status, provider id, error</div></div>
        </div>
      </div>

      <div class="grid split" style="margin-top:14px">
        <div class="card pad-none">
          <div class="card-head" style="padding:14px 16px 12px;margin:0"><h2>Recent sends</h2><a class="more" href="#/activity">All activity →</a></div>
          ${sendsTable(sends)}
        </div>
        <div class="card">
          <div class="card-head"><h2>Start here</h2></div>
          <div class="list">
            <div class="list-item"><div><div class="name">1 · Connect a sender</div><div class="detail">Your mailbox over SMTP, or a free API tier.</div></div><a class="btn small ghost" href="#/connect">Connect</a></div>
            <div class="list-item"><div><div class="name">2 · Write a template</div><div class="detail">Subject and body with {{variables}}.</div></div><a class="btn small ghost" href="#/templates">Templates</a></div>
            <div class="list-item"><div><div class="name">3 · Automate follow-ups</div><div class="detail">A sequence with delays between steps.</div></div><a class="btn small ghost" href="#/sequences">Sequences</a></div>
            <div class="list-item"><div><div class="name">4 · Drive it from an agent</div><div class="detail">Point any MCP client at this deployment.</div></div><a class="btn small ghost" href="#/connect">MCP setup</a></div>
          </div>
        </div>
      </div>`;
  },

  async compose() {
    const [{ templates }, status] = await Promise.all([api("/api/templates"), loadStatus()]);
    const options = templates.map((t) => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join("");
    return `
      ${status.config.configured ? "" : `<div class="banner">No provider yet. You can still queue a send; it stays queued with the reason recorded. <a href="#/connect">Connect →</a></div>`}
      <div class="grid split">
        <form class="card" data-form="compose">
          <div class="card-head"><h2>New message</h2><span class="more">POST /api/sends</span></div>
          <div class="stack">
            <div class="row">
              <div class="field"><label for="to">To</label><input id="to" name="to" type="email" placeholder="ada@example.com" required></div>
              <div class="field"><label for="name">Name</label><input id="name" name="name" placeholder="Ada"></div>
            </div>
            <div class="field"><label for="template">Template</label>
              <select id="template" name="template"><option value="">No template — write below</option>${options}</select></div>
            <div id="manual">
              <div class="field"><label for="subject">Subject</label><input id="subject" name="subject" placeholder="Hello from your pipeline"></div>
              <div class="field" style="margin-top:10px"><label for="body">Body</label><textarea id="body" name="body" placeholder="Hi {{first_name}},\n\nPlain text. {{variables}} are filled at send time."></textarea></div>
            </div>
            <div class="field"><label for="vars">Variables (JSON)</label><input id="vars" name="vars" placeholder='{"first_name":"Ada"}'></div>
            <div class="field"><label for="schedule">Schedule (optional, your local time)</label><input id="schedule" name="schedule" type="datetime-local"></div>
            <div class="form-actions">
              <button class="btn primary" type="submit">Send message</button>
              <button class="btn ghost" type="button" data-action="preview">Refresh preview</button>
            </div>
          </div>
        </form>
        <div class="card">
          <div class="card-head"><h2>Preview</h2><span class="more" id="preview-meta"></span></div>
          <div class="preview" id="preview"><p class="hint">Fill the form to see the rendered message.</p></div>
        </div>
      </div>`;
  },

  async templates() {
    const { templates } = await api("/api/templates");
    return `
      <div class="grid split">
        <form class="card" data-form="template">
          <div class="card-head"><h2>New template</h2><span class="more">create_template</span></div>
          <div class="stack">
            <div class="field"><label for="tpl-name">Name</label><input id="tpl-name" name="name" placeholder="welcome" required></div>
            <div class="field"><label for="tpl-subject">Subject</label><input id="tpl-subject" name="subject" placeholder="Welcome, {{first_name}}" required></div>
            <div class="field"><label for="tpl-body">Body</label><textarea id="tpl-body" name="body" placeholder="Hi {{first_name}},&#10;&#10;You are on the list." required></textarea></div>
            <div class="form-actions"><button class="btn primary" type="submit">Save template</button></div>
          </div>
        </form>
        <div class="card">
          <div class="card-head"><h2>Stored templates <span>${templates.length}</span></h2></div>
          ${templates.length ? `<div class="list">${templates.map((t) => `
            <div class="list-item"><div style="min-width:0">
              <div class="name">${esc(t.name)}</div>
              <div class="detail">${esc(t.subject)}</div>
              <div class="steps"><span class="step-tag">${esc((t.body || "").slice(0, 90))}${t.body.length > 90 ? "…" : ""}</span></div>
            </div><button class="copy" data-action="copy" data-copy="${esc(t.name)}" title="Copy name">⧉</button></div>`).join("")}</div>`
            : `<div class="empty">No templates yet. Save one on the left.</div>`}
        </div>
      </div>`;
  },

  async sequences() {
    const [{ sequences }, { templates }] = await Promise.all([api("/api/sequences"), api("/api/templates")]);
    const options = templates.map((t) => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join("");
    const stepRow = (index) => `
      <div class="step-row" data-step>
        <select data-step-template>${options}</select>
        <input data-step-delay type="number" min="0" step="1" value="${index === 0 ? 0 : 48}" title="Hours to wait">
        <button class="btn small ghost" type="button" data-action="remove-step">Remove</button>
      </div>`;
    return `
      <div class="grid split">
        <form class="card" data-form="sequence">
          <div class="card-head"><h2>New sequence</h2><span class="more">create_sequence</span></div>
          <div class="stack">
            <div class="field"><label for="seq-name">Name</label><input id="seq-name" name="name" placeholder="onboarding" required></div>
            <div class="field"><label>Steps — template and hours to wait</label>
              <div class="list" id="steps">${stepRow(0)}</div>
              <button class="btn ghost small" type="button" data-action="add-step">Add step</button>
            </div>
            <div class="form-actions"><button class="btn primary" type="submit">Create sequence</button></div>
          </div>
        </form>
        <div class="card">
          <div class="card-head"><h2>Sequences <span>${sequences.length}</span></h2></div>
          ${sequences.length ? `<div class="list">${sequences.map((sequence) => `
            <div class="list-item"><div>
              <div class="name">${esc(sequence.name)}</div>
              <div class="steps">${sequence.steps.map((step) => `<span class="step-tag">${esc(step.template)} · +${step.delay_hours}h</span>`).join("")}</div>
            </div></div>`).join("")}</div>` : `<div class="empty">No sequences yet.</div>`}
          <div style="border-top:1px solid var(--line-soft);margin:14px -18px 0;padding:14px 18px 0">
            <form class="stack" data-form="enroll">
              <div class="card-head" style="margin:0"><h2>Enroll a contact</h2></div>
              <div class="row">
                <select name="sequence" required>${sequences.map((s) => `<option value="${esc(s.name)}">${esc(s.name)}</option>`).join("")}</select>
                <input name="email" type="email" placeholder="ada@example.com" required>
              </div>
              <div class="form-actions"><button class="btn ghost" type="submit">Enroll</button></div>
            </form>
          </div>
        </div>
      </div>`;
  },

  async contacts() {
    const { contacts } = await api("/api/contacts?limit=100");
    return `
      <form class="card" data-form="contact" style="margin-bottom:14px">
        <div class="card-head"><h2>Add contact</h2><span class="more">add_contact</span></div>
        <div class="row three">
          <input name="email" type="email" placeholder="ada@example.com" required>
          <input name="name" placeholder="Ada Lovelace">
          <button class="btn primary" type="submit">Add</button>
        </div>
      </form>
      <div class="card pad-none">
        <div class="card-head" style="padding:14px 16px 12px;margin:0"><h2>Contacts <span>${contacts.length}</span></h2></div>
        ${contacts.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Email</th><th>Name</th><th>Status</th><th>Added</th><th></th></tr></thead>
          <tbody>${contacts.map((contact) => `
            <tr>
              <td class="mono">${esc(contact.email)}</td>
              <td>${esc(contact.name || "—")}</td>
              <td>${Number(contact.unsubscribed) ? `<span class="pill failed"><span class="dot"></span>unsubscribed</span>` : `<span class="pill sent"><span class="dot"></span>subscribed</span>`}</td>
              <td class="meta">${fmt(contact.created_at)}</td>
              <td class="right">${Number(contact.unsubscribed) ? "" : `<button class="btn small ghost" data-action="unsubscribe" data-email="${esc(contact.email)}">Unsubscribe</button>`}</td>
            </tr>`).join("")}</tbody></table></div>`
          : `<div class="empty">No contacts yet.</div>`}
      </div>`;
  },

  async activity() {
    const filter = new URLSearchParams(location.hash.split("?")[1] || "").get("status") || "";
    const [status, { sends }] = await Promise.all([
      loadStatus(),
      api(`/api/sends?limit=100${filter ? `&status=${encodeURIComponent(filter)}` : ""}`),
    ]);
    const counts = status.stats.sends.by_status || {};
    const chips = [["", "All", status.stats.sends.total], ...["sent", "queued", "scheduled", "failed"].map((key) => [key, key, counts[key] || 0])];
    return `
      <div class="chips">${chips.map(([key, label, count]) => `
        <button class="chip ${filter === key ? "on" : ""}" data-action="filter" data-status="${key}">${label}<span class="n">${count}</span></button>`).join("")}</div>
      <div class="card pad-none">${sendsTable(sends, { retry: true })}</div>`;
  },

  async connect() {
    const status = await loadStatus();
    const config = status.config;
    const origin = location.origin;
    const settings = await api("/api/config");
    const stdioConfig = JSON.stringify({
      mcpServers: {
        mailpipe: {
          command: "node",
          args: ["/absolute/path/to/mailpipe/bin/mailpipe.js", "mcp"],
          env: {
            SMTP_URL: "smtps://you@gmail.com:your-app-password@smtp.gmail.com:465",
            MAILPIPE_FROM: "You <you@gmail.com>",
          },
        },
      },
    }, null, 2);
    const remoteConfig = JSON.stringify({
      mcpServers: {
        mailpipe: {
          type: "http",
          url: `${origin}/mcp`,
          headers: { Authorization: `Bearer ${state.key || "<MAILPIPE_API_KEY>"}` },
        },
      },
    }, null, 2);
    const curl = `curl -s ${origin}/api/sends \\
  -H 'content-type: application/json' \\
  -H 'authorization: Bearer ${state.key || "<MAILPIPE_API_KEY>"}' \\
  -d '{"to":"ada@example.com","template":"welcome","vars":{"first_name":"Ada"}}'`;

    return `
      <div class="grid two">
        <form class="card" data-form="config">
          <div class="card-head"><h2>Delivery provider</h2><span class="more">${config.configured ? (config.simulated ? "simulated" : "live") : "not configured"}</span></div>
          <div class="stack">
            <div class="field"><label for="provider">Provider</label>
              <select id="provider" name="provider">
                ${["resend", "brevo", "sendgrid", "mock"].map((name) => `<option value="${name}" ${settings.settings.provider === name ? "selected" : ""}>${name}${name === "mock" ? " — simulate, no delivery" : ""}</option>`).join("")}
              </select></div>
            <div class="field"><label for="provider-key">Provider API key ${settings.settings.key_hint ? `(stored ${esc(settings.settings.key_hint)})` : ""}</label>
              <input id="provider-key" name="provider_key" type="password" placeholder="re_… / xkeysib-… / SG.…"></div>
            <div class="row">
              <div class="field"><label for="from-email">From email</label><input id="from-email" name="from_email" type="email" value="${esc(settings.settings.from_email || "")}" placeholder="you@yourdomain.com"></div>
              <div class="field"><label for="from-name">From name</label><input id="from-name" name="from_name" value="${esc(settings.settings.from_name || "")}" placeholder="You"></div>
            </div>
            <div class="form-actions">
              <button class="btn primary" type="submit">Save provider</button>
              <button class="btn ghost" type="button" data-action="mock">Use simulated mode</button>
              ${settings.settings.has_stored_key ? `<button class="btn ghost danger" type="button" data-action="clear-key">Clear key</button>` : ""}
            </div>
            <p class="hint">Keys are stored in this deployment's database and never returned by the API. Anyone who can reach this URL can change them, so set <strong>MAILPIPE_API_KEY</strong> on any instance that holds a real key.</p>
          </div>
        </form>

        <div class="card">
          <div class="card-head"><h2>Local MCP server — free, any mailbox</h2><span class="more">stdio</span></div>
          <p class="hint">This is the zero-cost path: the server talks SMTP to your own mailbox, so there is no provider, no per-email fee and no signup.</p>
          <div class="code-head"><span class="label">mcp config</span><button class="copy" data-action="copy" data-copy="${esc(stdioConfig)}" title="Copy">⧉</button></div>
          <pre class="code">${esc(stdioConfig)}</pre>
        </div>
      </div>

      <div class="grid two" style="margin-top:14px">
        <div class="card">
          <div class="card-head"><h2>Remote MCP — this deployment</h2><span class="more">${esc(origin)}/mcp</span></div>
          <p class="hint">Same tools over Streamable HTTP, so a hosted agent can send without a local process.</p>
          <div class="code-head"><span class="label">mcp config</span><button class="copy" data-action="copy" data-copy="${esc(remoteConfig)}" title="Copy">⧉</button></div>
          <pre class="code">${esc(remoteConfig)}</pre>
        </div>
        <div class="card">
          <div class="card-head"><h2>REST</h2><span class="more">any language</span></div>
          <p class="hint">The API and the MCP tools share one implementation, so they cannot drift.</p>
          <div class="code-head"><span class="label">send one email</span><button class="copy" data-action="copy" data-copy="${esc(curl)}" title="Copy">⧉</button></div>
          <pre class="code">${esc(curl)}</pre>
          <div class="form-actions" style="margin-top:10px">
            <button class="btn ghost small" data-action="set-key">Set API key</button>
            <a class="btn ghost small" href="/api/health" target="_blank" rel="noreferrer">Health</a>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="card-head"><h2>What "free" means here</h2></div>
        <div class="grid two">
          <p class="hint"><strong>Free with your mailbox:</strong> run <code>mailpipe mcp</code> with <code>SMTP_URL</code> and <code>MAILPIPE_FROM</code>. Every send goes through your own SMTP account. Google, Outlook and Fastmail all provide app passwords for this.</p>
          <p class="hint"><strong>Free on the edge:</strong> Workers cannot open SMTP port 25, so this deployment uses an HTTPS provider. Resend's free plan is 100 emails per day and 3,000 per month; Brevo and SendGrid have their own free tiers.</p>
        </div>
        <p class="hint" style="margin-top:10px">The pipeline adds a cap of <strong>${config.daily_cap}</strong> emails per UTC day so a loop cannot burn a free quota. Change it with <code>MAILPIPE_DAILY_CAP</code>.</p>
      </div>`;
  },
};

// ------------------------------------------------------------------ events

function varsFrom(value) {
  if (!value || !value.trim()) return {};
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("Variables must be valid JSON");
  }
}

function updatePreview() {
  const root = $("#preview");
  if (!root) return;
  const select = $("#template");
  const template = select?.value;
  let subject = $("#subject")?.value || "";
  let body = $("#body")?.value || "";
  let vars = {};
  try {
    vars = varsFrom($("#vars")?.value);
  } catch {
    vars = {};
  }
  const data = state.templates?.find((item) => item.name === template);
  if (data) {
    subject = data.subject;
    body = data.body;
  }
  if (!subject && !body) {
    root.innerHTML = `<p class="hint">Fill the form to see the rendered message.</p>`;
    return;
  }
  const render = (text) =>
    String(text || "").replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, key) => (vars[key] === undefined ? "" : String(vars[key])));
  root.innerHTML = `
    <div class="p-subject">${esc(render(subject) || "(no subject)")}</div>
    ${render(body).split(/\n{2,}/).map((part) => `<p>${esc(part).replace(/\n/g, "<br>")}</p>`).join("")}`;
  const meta = $("#preview-meta");
  if (meta) meta.textContent = data ? `template · ${data.name}` : "manual";
}

async function submitCompose(form) {
  const data = new FormData(form);
  const payload = {
    to: data.get("to"),
    name: data.get("name") || undefined,
    vars: varsFrom(data.get("vars")),
  };
  if (data.get("template")) payload.template = data.get("template");
  else {
    payload.subject = data.get("subject");
    payload.body = data.get("body");
  }
  const schedule = data.get("schedule");
  if (schedule) payload.scheduled_at = new Date(schedule).toISOString();

  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const send = await api("/api/sends", { body: payload });
    await loadStatus();
    const kind = send.status === "sent" ? "" : "warn";
    toast(`${send.status === "sent" ? "Sent" : send.status} to ${send.to}`, kind, send.error || (send.provider ? `provider: ${send.provider}` : ""));
    form.reset();
    updatePreview();
  } catch (error) {
    toast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function handleSubmit(event) {
  const form = event.target.closest("form[data-form]");
  if (!form) return;
  event.preventDefault();
  const kind = form.dataset.form;
  const data = new FormData(form);

  try {
    if (kind === "compose") return await submitCompose(form);

    if (kind === "template") {
      await api("/api/templates", { body: { name: data.get("name"), subject: data.get("subject"), body: data.get("body") } });
      toast("Template saved");
      return route();
    }
    if (kind === "contact") {
      await api("/api/contacts", { body: { email: data.get("email"), name: data.get("name") || undefined } });
      toast("Contact added");
      return route();
    }
    if (kind === "sequence") {
      const steps = [...form.querySelectorAll("[data-step]")].map((row) => ({
        template: row.querySelector("[data-step-template]").value,
        delay_hours: Number(row.querySelector("[data-step-delay]").value || 0),
      }));
      if (!steps.length) throw new Error("Add at least one step");
      await api("/api/sequences", { body: { name: data.get("name"), steps } });
      toast("Sequence created");
      return route();
    }
    if (kind === "enroll") {
      const sequence = data.get("sequence");
      await api(`/api/sequences/${encodeURIComponent(sequence)}/enroll`, { body: { email: data.get("email") } });
      toast("Contact enrolled", "", `sequence: ${sequence}`);
      form.reset();
      return;
    }
    if (kind === "config") {
      await api("/api/config", {
        method: "PUT",
        body: {
          provider: data.get("provider"),
          provider_key: data.get("provider_key") || undefined,
          from_email: data.get("from_email") || undefined,
          from_name: data.get("from_name") || undefined,
        },
      });
      await loadStatus();
      toast("Provider saved");
      return route();
    }
  } catch (error) {
    toast(error.message, "error");
  }
}

async function handleClick(event) {
  const target = event.target.closest("[data-action]");
  if (!target) return;
  const action = target.dataset.action;

  if (action === "copy") {
    try {
      await navigator.clipboard.writeText(target.dataset.copy);
      toast("Copied to clipboard");
    } catch {
      toast("Copy failed", "error");
    }
    return;
  }

  if (action === "filter") {
    const status = target.dataset.status;
    location.hash = `#/activity${status ? `?status=${status}` : ""}`;
    return;
  }

  if (action === "retry") {
    target.disabled = true;
    try {
      const { send } = await api(`/api/sends/${target.dataset.id}/retry`, { method: "POST" });
      toast(`Retried: ${send.status}`, send.status === "sent" ? "" : "warn", send.error || "");
    } catch (error) {
      toast(error.message, "error");
    } finally {
      route();
    }
    return;
  }

  if (action === "unsubscribe") {
    if (!confirm(`Stop all mail to ${target.dataset.email}?`)) return;
    try {
      await api("/api/contacts/unsubscribe", { body: { email: target.dataset.email } });
      toast("Contact unsubscribed");
      route();
    } catch (error) {
      toast(error.message, "error");
    }
    return;
  }

  if (action === "preview") return updatePreview();

  if (action === "add-step") {
    const steps = $("#steps");
    const row = steps.firstElementChild.cloneNode(true);
    row.querySelector("[data-step-delay]").value = 48;
    steps.appendChild(row);
    return;
  }

  if (action === "remove-step") {
    const row = target.closest("[data-step]");
    if (row.parentElement.children.length > 1) row.remove();
    return;
  }

  if (action === "mock") {
    try {
      await api("/api/config", { method: "PUT", body: { provider: "mock" } });
      await loadStatus();
      toast("Simulated mode on: sends are recorded, not delivered");
      route();
    } catch (error) {
      toast(error.message, "error");
    }
    return;
  }

  if (action === "clear-key") {
    try {
      await api("/api/config", { method: "PUT", body: { clear_key: true } });
      await loadStatus();
      toast("Stored provider key removed");
      route();
    } catch (error) {
      toast(error.message, "error");
    }
    return;
  }

  if (action === "set-key") return openKeyDialog();
}

async function runPipeline() {
  try {
    const result = await api("/api/run", { method: "POST" });
    await loadStatus();
    toast("Pipeline run", "", `${result.enrollments} steps · ${result.sent} sent · ${result.failed} failed`);
    if (state.page === "activity" || state.page === "overview") route();
  } catch (error) {
    toast(error.message, "error");
  }
}

// ------------------------------------------------------------------- route

async function route() {
  const [page] = location.hash.replace(/^#\/?/, "").split("?");
  const id = views[page] ? page : "overview";
  state.page = id;
  renderNav();

  const titles = {
    overview: ["Overview", "One pipeline: guide, queue, deliver, log."],
    compose: ["Compose", "Render a template and send it now, or schedule it."],
    templates: ["Templates", "Reusable subject and body, with {{variables}}."],
    sequences: ["Sequences", "Timed steps. The runner sends each one when it is due."],
    contacts: ["Contacts", "Recipients, custom fields and suppression."],
    activity: ["Activity", "Every send, its provider id and its error."],
    connect: ["Connect", "Delivery, MCP clients and the REST surface."],
  };
  $("#page-title").textContent = titles[id][0];
  $("#page-sub").textContent = titles[id][1];

  const view = $("#view");
  view.innerHTML = `<div class="empty">Loading…</div>`;
  try {
    view.innerHTML = await views[id]();
    if (id === "compose") {
      state.templates = (await api("/api/templates")).templates;
      updatePreview();
      ["#template", "#subject", "#body", "#vars", "#to", "#name"].forEach((selector) => {
        const field = $(selector);
        field?.addEventListener("input", updatePreview);
        field?.addEventListener("change", updatePreview);
      });
    }
  } catch (error) {
    view.innerHTML = `<div class="banner error">${esc(error.message)}</div>`;
  }
}

// -------------------------------------------------------------------- boot

$("#key-dialog").addEventListener("close", (event) => {
  if (event.target.returnValue !== "save") return;
  const value = $("#key-input").value.trim();
  if (value) {
    state.key = value;
    localStorage.setItem(KEY_STORE, value);
    loadStatus().catch(() => {});
    route();
  }
});

$("#run-btn").addEventListener("click", runPipeline);
document.addEventListener("submit", handleSubmit);
document.addEventListener("click", handleClick);
window.addEventListener("hashchange", route);
route();
