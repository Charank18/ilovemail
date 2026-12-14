// A small SMTP client: implicit TLS (smtps, 465) and STARTTLS (smtp, 587).
// It exists so that "free" means your own mailbox, with no SDK or provider.

import net from "node:net";
import tls from "node:tls";
import { randomUUID } from "node:crypto";

const CRLF = "\r\n";

export function parseSmtpUrl(url) {
  if (!url) throw new Error("SMTP_URL is not set");
  const parsed = new URL(url);
  if (!["smtp:", "smtps:"].includes(parsed.protocol)) {
    throw new Error("SMTP_URL must start with smtp:// or smtps://");
  }
  const secure = parsed.protocol === "smtps:";
  const port = Number(parsed.port || (secure ? 465 : 587));
  return {
    host: parsed.hostname,
    port,
    secure,
    user: parsed.username ? decodeURIComponent(parsed.username) : null,
    pass: parsed.password ? decodeURIComponent(parsed.password) : null,
    rejectUnauthorized: parsed.searchParams.get("tls") !== "insecure",
    from: parsed.searchParams.get("from") || null,
  };
}

class LineSocket {
  constructor(socket) {
    this.buffer = "";
    this.waiter = null;
    this.attach(socket);
  }

  attach(socket) {
    this.socket = socket;
    this.onData = (chunk) => {
      this.buffer += chunk.toString("utf8");
      this.flush();
    };
    socket.on("data", this.onData);
    socket.setTimeout(25000, () => socket.destroy(new Error("SMTP timed out")));
  }

  detach() {
    if (this.socket && this.onData) this.socket.off("data", this.onData);
    this.onData = null;
    this.buffer = "";
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.reject(new Error("SMTP connection closed"));
    }
  }

  flush() {
    if (!this.waiter) return;
    const index = this.buffer.indexOf("\n");
    if (index === -1) return;
    const line = this.buffer.slice(0, index).replace(/\r$/, "");
    this.buffer = this.buffer.slice(index + 1);
    const waiter = this.waiter;
    this.waiter = null;
    waiter.resolve(line);
  }

  read() {
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.flush();
    });
  }

  async reply() {
    const lines = [];
    let line = await this.read();
    if (!line) throw new Error("SMTP server closed the connection");
    lines.push(line);
    while (/^\d{3}-/.test(line)) {
      line = await this.read();
      lines.push(line);
    }
    return lines;
  }

  write(data) {
    this.socket.write(data);
  }

  async command(line, expected) {
    this.write(line + CRLF);
    const lines = await this.reply();
    const code = Number(lines.at(-1).slice(0, 3));
    if (!expected.includes(code)) {
      throw new Error(`SMTP ${line.split(" ")[0]} failed: ${lines.at(-1)}`);
    }
    return lines;
  }
}

function encodeHeader(value) {
  const clean = String(value ?? "").replace(/[\r\n]+/g, " ").trim();
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function formatAddress(address) {
  const email = String(address.email || address).replace(/[\r\n<>]/g, "");
  const name = address.name ? encodeHeader(address.name).replace(/["\\]/g, "") : "";
  return name ? `"${name}" <${email}>` : `<${email}>`;
}

export function buildMime({ from, to, subject, text, html, date = new Date(), messageId, host = "ilovemail.local" }) {
  const boundary = `mp_${randomUUID().replace(/-/g, "")}`;
  const crlf = (value) => String(value ?? "").replace(/\r\n|\r|\n/g, CRLF);
  const headers = [
    `From: ${formatAddress(from)}`,
    `To: ${formatAddress(to)}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${messageId || `${randomUUID()}@${host}`}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const parts = [
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    crlf(text),
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    crlf(html || text),
    `--${boundary}--`,
    "",
  ];
  return headers.join(CRLF) + CRLF + CRLF + parts.join(CRLF);
}

function stuff(mime) {
  return mime
    .split(CRLF)
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join(CRLF);
}

async function connectSocket({ host, port, secure, rejectUnauthorized }) {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized }, () => resolve(socket))
      : net.connect({ host, port }, () => resolve(socket));
    socket.once("error", reject);
  });
}

async function upgradeTls(reader, host, rejectUnauthorized) {
  const socket = reader.socket;
  const secured = await new Promise((resolve, reject) => {
    const upgrade = tls.connect({ socket, servername: host, rejectUnauthorized }, () => resolve(upgrade));
    upgrade.once("error", reject);
  });
  reader.detach();
  reader.attach(secured);
}

// Sends one message and returns the server's queue id.
export async function sendSmtp({ url, from, to, message }) {
  const config = parseSmtpUrl(url);
  const sender = from?.email ? from : config.from ? { email: config.from } : null;
  if (!sender?.email) throw new Error("No from address: set ILOVEMAIL_FROM");

  const reader = new LineSocket(await connectSocket(config));
  try {
    const greeting = await reader.reply();
    if (!greeting.at(-1).startsWith("220")) throw new Error(`SMTP greeting failed: ${greeting.at(-1)}`);

    const hostname = "ilovemail.local";
    let ehlo = await reader.command(`EHLO ${hostname}`, [250]);
    if (!config.secure) {
      const hasStartTls = ehlo.some((line) => /STARTTLS/i.test(line));
      if (hasStartTls) {
        await reader.command("STARTTLS", [220]);
        await upgradeTls(reader, config.host, config.rejectUnauthorized);
        ehlo = await reader.command(`EHLO ${hostname}`, [250]);
      }
    }

    if (config.user && config.pass) {
      const mechanisms = (ehlo.join(" ").match(/AUTH[ =]([A-Z0-9 -]+)/i)?.[1] || "").toUpperCase();
      if (mechanisms.includes("PLAIN")) {
        const token = Buffer.from(`\0${config.user}\0${config.pass}`, "utf8").toString("base64");
        await reader.command(`AUTH PLAIN ${token}`, [235]);
      } else {
        await reader.command("AUTH LOGIN", [334]);
        await reader.command(Buffer.from(config.user, "utf8").toString("base64"), [334]);
        await reader.command(Buffer.from(config.pass, "utf8").toString("base64"), [235]);
      }
    } else if (mechanismsRequireAuth(ehlo)) {
      throw new Error("This SMTP server requires a username and password");
    }

    await reader.command(`MAIL FROM:<${sender.email}>`, [250]);
    await reader.command(`RCPT TO:<${to.email}>`, [250, 251]);
    await reader.command("DATA", [354]);
    const mime = buildMime({ from: sender, to, subject: message.subject, text: message.text, html: message.html, host: config.host });
    reader.write(`${stuff(mime)}${CRLF}.${CRLF}`);
    const accepted = await reader.reply();
    if (!accepted.at(-1).startsWith("250")) throw new Error(`SMTP delivery refused: ${accepted.at(-1)}`);
    await reader.command("QUIT", [221]).catch(() => {});
    const queueId = (mime.match(/Message-ID: <([^>]+)>/)?.[1]) || null;
    return { id: queueId, provider: "smtp" };
  } finally {
    reader.detach();
    reader.socket?.destroy();
  }
}

function mechanismsRequireAuth(ehlo) {
  return ehlo.some((line) => /^250[- ]AUTH\b/i.test(line));
}

export function smtpSender({ url, from }) {
  return {
    provider: "smtp",
    configured: Boolean(url && from?.email),
    from,
    async send(message) {
      return sendSmtp({ url, from, to: message.to, message });
    },
  };
}
