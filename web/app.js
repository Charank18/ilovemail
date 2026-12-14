// iLoveMail dashboard. No framework, no build step: hash routes, fetch, innerHTML.

// Auth is OAuth: the browser holds an owner session cookie, and MCP clients
// get access tokens from this server. There is no key stored in the browser.
const state = { status: null, page: "", templates: [] };
const $ = (selector, root = document) => root.querySelector(selector);
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[char]));

const fmt = (iso, fallback = "—") =>
  iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : fallback;

const ICONS = {
  send: '<path d="M3 8l10-5-4.4 10-1.4-4.2L3 8z"/>',
  layers: '<path d="M8 2.5l5.5 2.8L8 8.1 2.5 5.3 8 2.5z"/><path d="M2.5 8.4L8 11.2l5.5-2.8"/>',
  route: '<circle cx="3.5" cy="12.5" r="1.5"/><circle cx="12.5" cy="3.5" r="1.5"/><path d="M5 12.5h4.2a3 3 0 0 0 3-3V5"/>',
  users: '<circle cx="6" cy="6" r="2.3"/><path d="M2.8 13c0-1.9 1.4-3.2 3.2-3.2s3.2 1.3 3.2 3.2"/><path d="M10.4 4.3a2.2 2.2 0 0 1 0 4.2"/><path d="M11.4 9.9c1.2.4 1.9 1.6 1.9 3.1"/>',
  activity: '<path d="M2.5 8h2.3l1.6-4 2.4 8 1.6-3.6h3.1"/>',
  play: '<circle cx="8" cy="8" r="5.5"/><path d="M6.6 5.7l4 2.3-4 2.3z"/>',
  code: '<path d="M6 4.5L2.5 8 6 11.5"/><path d="M10 4.5L13.5 8 10 11.5"/>',
  plug: '<path d="M6 2.5v3M10 2.5v3"/><path d="M4.5 5.5h7v2.1a3.5 3.5 0 0 1-7 0V5.5z"/><path d="M8 11.2v2.3"/>',
  mail: '<rect x="2.5" y="4" width="11" height="8" rx="2"/><path d="M3 5.5l5 3.6 5-3.6"/>',
  copy: '⧉',
};

const icon = (name) =>
  `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

const TABS = [
  ["overview", "Overview"], ["compose", "Compose"], ["templates", "Templates"],
  ["sequences", "Sequences"], ["contacts", "Contacts"], ["activity", "Activity"], ["connect", "Connect"],
];

const TOOL_CARDS = [
  { cat: "send", route: "#/compose", icon: "send", title: "Compose an email", desc: "Write once, fill {{variables}}, then send now or schedule it for later." },
  { cat: "manage", route: "#/templates", icon: "layers", title: "Templates", desc: "One reusable subject and body for every message the pipeline sends." },
  { cat: "automate", route: "#/sequences", icon: "route", title: "Sequences", desc: "Timed follow-ups. The runner sends each step when its delay is due." },
  { cat: "manage", route: "#/contacts", icon: "users", title: "Contacts", desc: "Recipients with custom fields and a one-click unsubscribe that sticks." },
  { cat: "monitor", route: "#/activity", icon: "activity", title: "Activity", desc: "Every send with its status, provider id and the exact error text." },
  { cat: "automate", route: "#/overview", icon: "play", title: "Run the pipeline", desc: "Flush due steps and retry failures in one call, by hand or from a cron." },
  { cat: "connect", route: "#/connect", icon: "code", title: "MCP server", desc: "Eleven tools over stdio or HTTPS, so an agent can send the mail.", badge: "MCP" },
  { cat: "connect", route: "#/connect", icon: "plug", title: "Provider setup", desc: "Your own mailbox over SMTP, or a free HTTPS provider tier." },
];

const TOOL_TABS = [["all", "All"], ["send", "Send"], ["automate", "Automate"], ["manage", "Manage"], ["monitor", "Monitor"], ["connect", "Connect"]];

// ------------------------------------------------------------------- data

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(path, {
    method: options.method || (options.body !== undefined ? "POST" : "GET"),
    headers,
    credentials: "same-origin",
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (response.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
    throw new Error("Sign in to continue");
  }
  if (!response.ok) throw new Error(data?.error_description || data?.error || `HTTP ${response.status}`);
  return data;
}

async function loadStatus() {
  state.status = await api("/api/status");
  paintConn();
  return state.status;
}

function paintConn() {
  const config = state.status?.config;
  const pill = $("#provider-pill");
  const name = $("#provider-name");
  if (!config) {
    pill.className = "conn";
    name.textContent = "offline";
    return;
  }
  pill.className = `conn ${config.configured ? "live" : "warn"}`;
  name.textContent = config.configured
    ? config.simulated ? "simulated" : `ready · ${config.provider}`
    : "no provider yet";
}

// ----------------------------------------------------------------- helpers

function toast(message, kind = "", sub = "") {
  const node = document.createElement("div");
  node.className = `toast ${kind}`;
  node.innerHTML = `<div>${esc(message)}</div>${sub ? `<div class="t-sub">${esc(sub)}</div>` : ""}`;
  $("#toasts").appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

const STATUS_KIND = {
  sent: "sent", queued: "queued", scheduled: "scheduled", failed: "failed",
  completed: "completed", active: "active", mock: "mock",
};
const statusPill = (status) =>
  `<span class="pill ${STATUS_KIND[status] || ""}"><span class="dot"></span>${esc(status)}</span>`;

function appShell(id, title, sub, body) {
  return `
    <div class="wrap app-head">
      <div class="inner">
        <div><h1>${esc(title)}</h1><p class="sub">${esc(sub)}</p></div>
        <div class="actions">
          <button class="btn ghost" id="run-btn" type="button">Run pipeline</button>
          <a class="btn primary" href="#/compose">Compose</a>
        </div>
      </div>
      <nav class="app-tabs">${TABS.map(([key, label]) =>
        `<a class="${key === id ? "on" : ""}" href="#/${key}">${label}</a>`).join("")}</nav>
    </div>
    <div class="wrap app-body">${body}</div>`;
}

function sendsTable(sends, { retry = false } = {}) {
  if (!sends.length) {
    return `<div class="empty">No sends yet. <a class="btn small ghost" href="#/compose">Compose the first one</a></div>`;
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

// ---------------------------------------------------------------- landing

function landing() {
  const config = state.status?.config;
  const remote = JSON.stringify({
    mcpServers: { ilovemail: { type: "http", url: `${location.origin}/mcp` } },
  }, null, 2);
  const notice = config && !config.configured
    ? `<div class="banner" style="margin-bottom:18px">No sender is connected yet. The app still queues and logs every message, with the reason recorded. <a href="#/connect">Connect a provider →</a></div>`
    : "";

  return `
    <section class="wrap hero">
      <span class="eyebrow">Open source · MIT · no sign-up</span>
      <h1>Every email tool you need to run a pipeline, in one place</h1>
      <p class="lead">Templates, contacts, timed sequences, a queue and a log. Send one message, or let an <strong>MCP agent</strong> run the whole thing. Delivery is free through your own mailbox, or through a provider's free tier.</p>
      <div class="hero-actions">
        <a class="btn primary" href="#/compose">Write an email</a>
        <a class="btn ghost" href="#/connect">Connect an agent</a>
      </div>
      <p class="trust">No tracking pixels · No link rewriting · Your keys stay in your deployment</p>
    </section>

    <section class="wrap tools">
      ${notice}
      <div class="tabs" id="tool-tabs">
        ${TOOL_TABS.map(([key, label], index) =>
          `<button class="tab ${index === 0 ? "on" : ""}" data-action="filter-tools" data-cat="${key}">${label}</button>`).join("")}
      </div>
      <div class="tool-grid" id="tool-grid">
        ${TOOL_CARDS.map((tool) => `
          <a class="tool-card" href="${tool.route}" data-cat="${tool.cat}">
            <span class="icon">${icon(tool.icon)}</span>
            ${tool.badge ? `<span class="badge">${tool.badge}</span>` : ""}
            <h3>${tool.title}</h3>
            <p>${tool.desc}</p>
            <span class="open">Open →</span>
          </a>`).join("")}
      </div>
    </section>

    <section class="wrap section">
      <div class="section-head">
        <h2>Work your way</h2>
        <p>One pipeline, three front doors. They call the same code.</p>
      </div>
      <div class="columns">
        <div class="feature">
          <span class="tag">Browser</span>
          <h3>Dashboard</h3>
          <p>Compose, read the queue, enroll a contact, retry a failure. No build step, no account screen.</p>
          <a class="more" href="#/overview">Open the dashboard →</a>
        </div>
        <div class="feature">
          <span class="tag">Agent</span>
          <h3>MCP server</h3>
          <p>Eleven tools over stdio or HTTPS. Ask for a template, a batch or a sequence and it happens.</p>
          <a class="more" href="#/connect">Read the setup →</a>
        </div>
        <div class="feature">
          <span class="tag">Terminal</span>
          <h3>Command line</h3>
          <p><code>ilovemail send</code>, <code>run</code>, <code>init</code>. A local SQLite queue, no server needed.</p>
          <a class="more" href="https://github.com/charank-dotcom/ilovemail#readme" target="_blank" rel="noreferrer">See the commands →</a>
        </div>
      </div>
    </section>

    <section class="wrap section">
      <div class="section-head">
        <h2>Free, and honest about it</h2>
        <p>Two real paths to zero cost. Neither one is unlimited, and this page says so.</p>
      </div>
      <div class="free">
        <div class="card">
          <h3>Your own mailbox</h3>
          <p>Run the MCP server or the CLI on your machine. It speaks SMTP to the mailbox you already pay for, so there is no provider, no per-email fee and no middleman reading the message.</p>
          <ul>
            <li>Works with Gmail, Outlook and Fastmail app passwords.</li>
            <li>Your password stays in an environment variable.</li>
            <li>Your provider's daily sending limit still applies.</li>
          </ul>
        </div>
        <div class="card">
          <h3>Free provider tier, on the edge</h3>
          <p>This deployment runs on Cloudflare Workers, which cannot open SMTP port 25. Sending uses an HTTPS API instead, with your own free key.</p>
          <table class="caps">
            <tr><td>Resend free plan</td><td>100/day · 3,000/month</td></tr>
            <tr><td>Brevo and SendGrid</td><td>own free tiers</td></tr>
            <tr><td>Built-in pipeline cap</td><td>100/day</td></tr>
            <tr><td>Stored sends on this demo</td><td>2,000</td></tr>
          </table>
          <p class="hint" style="margin-top:10px">The cap is set by <code>ILOVEMAIL_DAILY_CAP</code>. A send that reaches the cap stays queued; it is not dropped.</p>
        </div>
      </div>
    </section>

    <section class="wrap section">
      <div class="section-head">
        <h2>How a message moves</h2>
        <p>Five steps, each one a row you can inspect.</p>
      </div>
      <div class="steps">
        <div class="step"><span class="n">01</span><h4>Trigger</h4><p>MCP tool, REST call or the dashboard.</p></div>
        <div class="step"><span class="n">02</span><h4>Render</h4><p>{{variables}} fill the subject and body.</p></div>
        <div class="step"><span class="n">03</span><h4>Queue</h4><p>Now, or scheduled until it is due.</p></div>
        <div class="step"><span class="n">04</span><h4>Deliver</h4><p>SMTP or an HTTPS provider, under the cap.</p></div>
        <div class="step"><span class="n">05</span><h4>Log</h4><p>Status, provider id and the error text.</p></div>
      </div>
    </section>

    <section class="wrap section">
      <div class="mcp-band">
        <div>
          <h2>Point an agent at this deployment</h2>
          <p>This endpoint speaks the MCP Streamable HTTP transport. It answers the current specification and older clients that still open with <code>initialize</code>. Eleven tools, no SDK.</p>
          <p style="margin-top:14px"><a class="btn" href="#/connect">Full setup, both modes</a></p>
        </div>
        <div>
          <div class="code-head"><span class="label">mcp config</span>
            <button class="copy" data-action="copy" data-copy="${esc(remote)}" title="Copy">${ICONS.copy}</button></div>
          <pre class="code">${esc(remote)}</pre>
        </div>
      </div>
    </section>`;
}

// ------------------------------------------------------------------- views

const views = {
  async overview() {
    const [status, { sends }] = await Promise.all([loadStatus(), api("/api/sends?limit=6")]);
    const config = status.config;
    const stats = status.stats;
    const banner = config.configured
      ? config.simulated
        ? `<div class="banner">Simulated mode: sends are recorded but nothing leaves the server. Pick a provider in <a href="#/connect">Connect</a> to deliver real mail.</div>`
        : ""
      : `<div class="banner">No provider configured yet. Add a free Resend or Brevo key, or run the local MCP server against your own mailbox. <a href="#/connect">Open Connect →</a></div>`;

    return appShell("overview", "Overview", "One pipeline: trigger, render, queue, deliver, log.", `
      ${banner}
      <div class="grid four">
        <div class="card stat accent"><div class="label">Sent today</div>
          <div class="value">${stats.sends.sent_today}<small>/ ${stats.sends.daily_cap}</small></div>
          <div class="hint">${stats.sends.total} all time</div></div>
        <div class="card stat"><div class="label">In the queue</div>
          <div class="value">${stats.queued}</div><div class="hint">queued, scheduled or failed</div></div>
        <div class="card stat"><div class="label">Active enrollments</div>
          <div class="value">${stats.active_enrollments}</div><div class="hint">${stats.sequences} sequence${stats.sequences === 1 ? "" : "s"}</div></div>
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
          <div class="card-head" style="padding:15px 18px 12px;margin:0"><h2>Recent sends</h2><a class="more" href="#/activity">All activity →</a></div>
          ${sendsTable(sends)}
        </div>
        <div class="card">
          <div class="card-head"><h2>Start here</h2></div>
          <div class="list">
            <div class="list-item"><div><div class="name">1 · Connect a sender</div><div class="detail">Your mailbox over SMTP, or a free API tier.</div></div><a class="btn small ghost" href="#/connect">Connect</a></div>
            <div class="list-item"><div><div class="name">2 · Write a template</div><div class="detail">Subject and body with {{variables}}.</div></div><a class="btn small ghost" href="#/templates">Templates</a></div>
            <div class="list-item"><div><div class="name">3 · Automate follow-ups</div><div class="detail">A sequence with delays between steps.</div></div><a class="btn small ghost" href="#/sequences">Sequences</a></div>
            <div class="list-item"><div><div class="name">4 · Drive it from an agent</div><div class="detail">Point any MCP client at this deployment.</div></div><a class="btn small ghost" href="#/connect">MCP</a></div>
          </div>
        </div>
      </div>`);
  },

  async compose() {
    const [{ templates }, status] = await Promise.all([api("/api/templates"), loadStatus()]);
    const options = templates.map((t) => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join("");
    return appShell("compose", "Compose", "Render a template and send it now, or schedule it.", `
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
              <div class="field" style="margin-top:10px"><label for="body">Body</label><textarea id="body" name="body" placeholder="Hi {{first_name}},\n\nPlain text. {{variables}} fill at send time."></textarea></div>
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
      </div>`);
  },

  async templates() {
    const { templates } = await api("/api/templates");
    return appShell("templates", "Templates", "Reusable subject and body, with {{variables}}.", `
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
            </div><button class="copy" data-action="copy" data-copy="${esc(t.name)}" title="Copy name" style="color:var(--muted)">${ICONS.copy}</button></div>`).join("")}</div>`
            : `<div class="empty">No templates yet. Save one on the left.</div>`}
        </div>
      </div>`);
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
    return appShell("sequences", "Sequences", "Timed steps. The runner sends each one when it is due.", `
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
          <div style="border-top:1px solid var(--line-soft);margin:16px -20px 0;padding:14px 20px 0">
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
      </div>`);
  },

  async contacts() {
    const { contacts } = await api("/api/contacts?limit=100");
    return appShell("contacts", "Contacts", "Recipients, custom fields and suppression.", `
      <form class="card" data-form="contact" style="margin-bottom:14px">
        <div class="card-head"><h2>Add contact</h2><span class="more">add_contact</span></div>
        <div class="row three">
          <input name="email" type="email" placeholder="ada@example.com" required>
          <input name="name" placeholder="Ada Lovelace">
          <button class="btn primary" type="submit">Add</button>
        </div>
      </form>
      <div class="card pad-none">
        <div class="card-head" style="padding:15px 18px 12px;margin:0"><h2>Contacts <span>${contacts.length}</span></h2></div>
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
      </div>`);
  },

  async activity() {
    const filter = new URLSearchParams(location.hash.split("?")[1] || "").get("status") || "";
    const [status, { sends }] = await Promise.all([
      loadStatus(),
      api(`/api/sends?limit=100${filter ? `&status=${encodeURIComponent(filter)}` : ""}`),
    ]);
    const counts = status.stats.sends.by_status || {};
    const chips = [["", "All", status.stats.sends.total], ...["sent", "queued", "scheduled", "failed"].map((key) => [key, key, counts[key] || 0])];
    return appShell("activity", "Activity", "Every send, its provider id and its error.", `
      <div class="chips">${chips.map(([key, label, count]) => `
        <button class="chip ${filter === key ? "on" : ""}" data-action="filter" data-status="${key}">${label}<span class="n">${count}</span></button>`).join("")}</div>
      <div class="card pad-none">${sendsTable(sends, { retry: true })}</div>`);
  },

  async connect() {
    const status = await loadStatus();
    const config = status.config;
    const origin = location.origin;
    const settings = await api("/api/config");
    const remoteConfig = JSON.stringify({
      mcpServers: {
        ilovemail: {
          type: "http",
          url: `${origin}/mcp`,
          // The client registers with /oauth/register and signs in with OAuth 2.1.
        },
      },
    }, null, 2);
    const stdioConfig = JSON.stringify({
      mcpServers: {
        ilovemail: {
          command: "node",
          args: ["/absolute/path/to/ilovemail/bin/ilovemail.js", "mcp"],
          env: {
            SMTP_URL: "smtps://you@gmail.com:your-app-password@smtp.gmail.com:465",
            ILOVEMAIL_FROM: "You <you@gmail.com>",
          },
        },
      },
    }, null, 2);
    const curl = `# 1. get an access token (register a client at /oauth/register first)
TOKEN=$(curl -s ${origin}/oauth/token \\
  -d grant_type=client_credentials \\
  -d client_id=imc_... -d client_secret=... | jq -r .access_token)

# 2. call the API with the token
curl -s ${origin}/api/sends \\
  -H 'content-type: application/json' \\
  -H "authorization: Bearer $TOKEN" \\
  -d '{"to":"ada@example.com","template":"welcome","vars":{"first_name":"Ada"}}'`;

    return appShell("connect", "Connect", "Delivery, MCP clients and the REST surface.", `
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
            <p class="hint">Keys are stored in this deployment's database and never returned by the API. Only the signed-in owner can change them: the API and <code>/mcp</code> use OAuth 2.1 access tokens, not API keys.</p>
          </div>
        </form>

        <div class="card">
          <div class="card-head"><h2>Local MCP server — free, any mailbox</h2><span class="more">stdio</span></div>
          <p class="hint">The zero-cost path: the server talks SMTP to your own mailbox, so there is no provider, no per-email fee and no signup.</p>
          <div class="code-head" style="margin-top:10px"><span class="label">mcp config</span><button class="copy" data-action="copy" data-copy="${esc(stdioConfig)}" title="Copy" style="color:var(--muted)">${ICONS.copy}</button></div>
          <pre class="code">${esc(stdioConfig)}</pre>
        </div>
      </div>

      <div class="grid two" style="margin-top:14px">
        <div class="card">
          <div class="card-head"><h2>Remote MCP — this deployment</h2><span class="more">${esc(origin)}/mcp</span></div>
          <p class="hint">The same tools over Streamable HTTP, so a hosted agent sends without a local process.</p>
          <div class="code-head" style="margin-top:10px"><span class="label">mcp config</span><button class="copy" data-action="copy" data-copy="${esc(remoteConfig)}" title="Copy" style="color:var(--muted)">${ICONS.copy}</button></div>
          <pre class="code">${esc(remoteConfig)}</pre>
        </div>
        <div class="card">
          <div class="card-head"><h2>REST</h2><span class="more">any language</span></div>
          <p class="hint">The API and the MCP tools share one implementation, so they cannot drift.</p>
          <div class="code-head" style="margin-top:10px"><span class="label">send one email</span><button class="copy" data-action="copy" data-copy="${esc(curl)}" title="Copy" style="color:var(--muted)">${ICONS.copy}</button></div>
          <pre class="code">${esc(curl)}</pre>
          <div class="form-actions" style="margin-top:10px">
            <button class="btn ghost small" type="button" data-action="sign-out">Sign out</button>
            <a class="btn ghost small" href="/api/health" target="_blank" rel="noreferrer">Health</a>
          </div>
        </div>
      </div>`);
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
  let subject = $("#subject")?.value || "";
  let body = $("#body")?.value || "";
  let vars = {};
  try {
    vars = varsFrom($("#vars")?.value);
  } catch {
    vars = {};
  }
  const data = state.templates?.find((item) => item.name === $("#template")?.value);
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

  if (action === "filter-tools") {
    $("#tool-tabs").querySelectorAll(".tab").forEach((tab) => tab.classList.toggle("on", tab === target));
    const cat = target.dataset.cat;
    $("#tool-grid").querySelectorAll(".tool-card").forEach((card) => {
      card.style.display = cat === "all" || card.dataset.cat === cat ? "" : "none";
    });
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

  if (action === "sign-out") {
    await fetch("/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
    location.href = "/";
    return;
  }
}

async function runPipeline() {
  try {
    const result = await api("/api/run", { method: "POST" });
    await loadStatus();
    toast("Pipeline run", "", `${result.enrollments} steps · ${result.sent} sent · ${result.failed} failed`);
    if (state.page === "activity") route();
  } catch (error) {
    toast(error.message, "error");
  }
}

// ------------------------------------------------------------------- route

async function route() {
  const [page] = location.hash.replace(/^#\/?/, "").split("?");
  const isApp = Boolean(views[page]);
  state.page = isApp ? page : "home";
  document.title = isApp
    ? `${page[0].toUpperCase()}${page.slice(1)} — iLoveMail`
    : "iLoveMail — every email tool you need, in one place";

  const view = $("#view");
  view.innerHTML = `<div class="wrap" style="padding:60px 0"><p class="hint">Loading…</p></div>`;

  try {
    if (isApp) {
      view.innerHTML = await views[page]();
      document.addEventListener("click", () => {});
      $("#run-btn")?.addEventListener("click", runPipeline);
      if (page === "compose") {
        state.templates = (await api("/api/templates")).templates;
        updatePreview();
        ["#template", "#subject", "#body", "#vars", "#to", "#name"].forEach((selector) => {
          const field = $(selector);
          field?.addEventListener("input", updatePreview);
          field?.addEventListener("change", updatePreview);
        });
      }
    } else {
      await loadStatus().catch(() => {});
      view.innerHTML = landing();
    }
  } catch (error) {
    view.innerHTML = `<div class="wrap" style="padding:40px 0"><div class="banner error">${esc(error.message)}</div></div>`;
  }
}

// -------------------------------------------------------------------- boot

document.addEventListener("submit", handleSubmit);
document.addEventListener("click", handleClick);
window.addEventListener("hashchange", route);
route();
