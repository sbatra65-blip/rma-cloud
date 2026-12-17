// Minimal read-only IMAP client (TLS, port 993) and MIME reader, for picking up OEM case emails.
// It only logs in, opens a folder read-only (EXAMINE), searches and fetches with BODY.PEEK —
// so emails are never marked read, moved or deleted.
import { connect } from 'cloudflare:sockets';

const enc = new TextEncoder();
const dec = new TextDecoder();
const q = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

class ImapConn {
  constructor(socket, timeoutMs) {
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
    this.buf = new Uint8Array(0);
    this.timeoutMs = timeoutMs;
    this.tag = 0;
  }
  push(bytes) {
    const n = new Uint8Array(this.buf.length + bytes.length);
    n.set(this.buf); n.set(bytes, this.buf.length);
    this.buf = n;
    if (this.buf.length > 8 * 1024 * 1024) throw new Error('The mail server sent too much data.');
  }
  async more(deadline) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('The mail server took too long to answer.');
    const r = await Promise.race([this.reader.read(), new Promise((_, no) => setTimeout(() => no(new Error('The mail server took too long to answer.')), left))]);
    if (r.done) throw new Error('The mail server closed the connection.');
    this.push(r.value);
  }
  // Reads one full response line, including any {n} literals inside it. Returns { text, literals[] }.
  async line(deadline) {
    let text = ''; const literals = [];
    for (;;) {
      let i = -1;
      for (let k = 0; k < this.buf.length - 1; k++) if (this.buf[k] === 13 && this.buf[k + 1] === 10) { i = k; break; }
      if (i < 0) { await this.more(deadline); continue; }
      const part = dec.decode(this.buf.subarray(0, i));
      this.buf = this.buf.subarray(i + 2);
      const m = part.match(/\{(\d+)\}$/);
      if (!m) return { text: text + part, literals };
      text += part;
      const n = Number(m[1]);
      while (this.buf.length < n) await this.more(deadline);
      literals.push(this.buf.slice(0, n));
      this.buf = this.buf.subarray(n);
    }
  }
  async cmd(command) {
    const tag = `A${++this.tag}`;
    await this.writer.write(enc.encode(`${tag} ${command}\r\n`));
    const deadline = Date.now() + this.timeoutMs;
    const untagged = [];
    for (;;) {
      const l = await this.line(deadline);
      if (l.text.startsWith(`${tag} `)) {
        if (!/^\S+ OK/i.test(l.text)) throw Object.assign(new Error(l.text.slice(tag.length + 1)), { imap: true });
        return untagged;
      }
      untagged.push(l);
    }
  }
}

// cfg: { host, port, user, pass, folder }. sinceMs: only emails from that day on. Returns [{ uid, raw (Uint8Array) }].
export async function imapFetch(cfg, { sinceMs, fromFilter = [], max = 40, timeoutMs = 25000 } = {}) {
  let socket;
  try {
    socket = connect({ hostname: cfg.host, port: Number(cfg.port || 993) }, { secureTransport: cfg.plain ? 'off' : 'on', allowHalfOpen: false });
    const c = new ImapConn(socket, timeoutMs);
    const hello = await c.line(Date.now() + timeoutMs);
    if (!/^\* (OK|PREAUTH)/i.test(hello.text)) throw new Error(hello.text);
    await c.cmd(`LOGIN ${q(cfg.user)} ${q(cfg.pass)}`);
    await c.cmd(`EXAMINE ${q(cfg.folder || 'INBOX')}`);
    const d = new Date((sinceMs || Date.now() - 3 * 86400000) + 5.5 * 3600e3);
    const since = `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
    let crit = `SINCE ${since}`;
    if (fromFilter.length) crit += ` ${fromFilter.slice(0, -1).map(() => 'OR ').join('')}${fromFilter.map((f) => `FROM ${q(f)}`).join(' ')}`;
    const found = await c.cmd(`UID SEARCH ${crit}`);
    const uids = found.flatMap((l) => (l.text.match(/^\* SEARCH(.*)$/i)?.[1] || '').trim().split(/\s+/)).filter(Boolean).map(Number).sort((a, b) => a - b).slice(-max);
    const out = [];
    for (const uid of uids) {
      const r = await c.cmd(`UID FETCH ${uid} (UID BODY.PEEK[])`);
      const lit = r.find((l) => l.literals.length)?.literals[0];
      if (lit) out.push({ uid, raw: lit });
    }
    try { await c.cmd('LOGOUT'); } catch { /* ignore */ }
    return out;
  } catch (e) {
    const m = String(e.message || e);
    const said = m.replace(/^\s*(NO|BAD)\s*/i, '').slice(0, 160);
    if (/AUTHENTICATIONFAILED|LOGIN|Invalid credentials|authentication/i.test(m)) throw Object.assign(new Error(`The mailbox did not accept the login (the mail server said: "${said}"). Check the app password, that IMAP is on for this mailbox, and the IMAP server (imappro.zoho.com for your own domain).`), { status: 422 });
    throw Object.assign(new Error(`Could not read the mailbox: ${m}`), { status: 502 });
  } finally { try { socket?.close(); } catch { /* ignore */ } }
}

// ---------- MIME reading ----------
const latin = (bytes) => Array.from(bytes, (b) => String.fromCharCode(b)).join('');
function decodeBytes(bytes, charset = 'utf-8') {
  try { return new TextDecoder(/^(utf-?8|us-ascii|ascii)$/i.test(charset) ? 'utf-8' : charset, { fatal: false }).decode(bytes); } catch { return dec.decode(bytes); }
}
function qpToBytes(s) {
  const str = s.replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '=' && /^[0-9A-F]{2}$/i.test(str.substr(i + 1, 2))) { out.push(parseInt(str.substr(i + 1, 2), 16)); i += 2; } else out.push(str.charCodeAt(i) & 255);
  }
  return new Uint8Array(out);
}
function b64ToBytes(s) {
  try { const bin = atob(s.replace(/[^A-Za-z0-9+/=]/g, '')); return Uint8Array.from(bin, (ch) => ch.charCodeAt(0)); } catch { return new Uint8Array(0); }
}
export function decodeWords(s) {
  return String(s || '').replace(/\?=\s+=\?/g, '?==?').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, cs, kind, txt) => {
    const bytes = kind.toUpperCase() === 'B' ? b64ToBytes(txt) : qpToBytes(txt.replace(/_/g, ' '));
    return decodeBytes(bytes, cs);
  });
}
function splitHead(text) {
  const i = text.search(/\r?\n\r?\n/);
  const head = i < 0 ? text : text.slice(0, i);
  const body = i < 0 ? '' : text.slice(i).replace(/^\r?\n\r?\n/, '');
  const headers = {};
  for (const l of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const m = l.match(/^([\w-]+):\s*(.*)$/);
    if (m) headers[m[1].toLowerCase()] = headers[m[1].toLowerCase()] ? `${headers[m[1].toLowerCase()]}, ${m[2]}` : m[2];
  }
  return { headers, body };
}
const param = (h, name) => (String(h || '').match(new RegExp(`${name}\\s*=\\s*"?([^";]+)"?`, 'i')) || [])[1];
export const htmlToText = (h) => String(h || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

// Text of a MIME part (latin-1 string of the raw bytes). Prefers text/plain, else text/html as text.
function partText(raw, depth = 0) {
  const { headers, body } = splitHead(raw);
  const type = (headers['content-type'] || 'text/plain').toLowerCase();
  if (type.startsWith('multipart/') && depth < 6) {
    const boundary = param(headers['content-type'], 'boundary');
    if (!boundary) return { plain: '', html: '' };
    const parts = body.split(`--${boundary}`).slice(1).filter((p) => !p.startsWith('--'));
    let plain = ''; let html = '';
    for (const p of parts) { const r = partText(p.replace(/^\r?\n/, ''), depth + 1); plain ||= r.plain; html ||= r.html; }
    return { plain, html };
  }
  if (/attachment/i.test(headers['content-disposition'] || '')) return { plain: '', html: '' };
  const te = (headers['content-transfer-encoding'] || '').toLowerCase();
  const bytes = te === 'base64' ? b64ToBytes(body) : te === 'quoted-printable' ? qpToBytes(body) : Uint8Array.from(body, (ch) => ch.charCodeAt(0) & 255);
  const text = decodeBytes(bytes, param(headers['content-type'], 'charset') || 'utf-8');
  if (type.startsWith('text/html')) return { plain: '', html: text };
  if (type.startsWith('text/')) return { plain: text, html: '' };
  return { plain: '', html: '' };
}

export function parseMime(bytes) {
  const raw = latin(bytes);
  const { headers } = splitHead(raw);
  const t = partText(raw);
  return {
    subject: decodeWords(headers.subject || '').trim(),
    from: decodeWords(headers.from || ''),
    date: headers.date ? Date.parse(headers.date) || null : null,
    messageId: (headers['message-id'] || '').trim(),
    text: (t.plain || htmlToText(t.html)).replace(/\r/g, ''),
  };
}
