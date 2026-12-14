// Send email through a company's own mailbox (Gmail, Zoho, Outlook, any provider) over SMTP.
// Uses Cloudflare's TCP sockets: port 465 (TLS from the start) or 587 (STARTTLS). Port 25 is not allowed on Workers.
import { connect } from 'cloudflare:sockets';

const enc = new TextEncoder();
const dec = new TextDecoder();
const oneLine = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();

function b64Bytes(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const b64Text = (s) => b64Bytes(enc.encode(String(s ?? '')));
const wrap76 = (s) => s.replace(/.{1,76}/g, '$&\r\n');

// RFC 2047 encoded-word for headers, only when the text is not plain ASCII.
function encWord(s) {
  const t = oneLine(s);
  if (/^[\x20-\x7e]*$/.test(t)) return t;
  const out = [];
  let chunk = '';
  for (const ch of t) { // keep each encoded word short and never split a character
    if (enc.encode(chunk + ch).length > 42) { out.push(chunk); chunk = ''; }
    chunk += ch;
  }
  if (chunk) out.push(chunk);
  return out.map((c) => `=?UTF-8?B?${b64Text(c)}?=`).join('\r\n ');
}
function addr(email, name) {
  const e = oneLine(email).replace(/[<>"]/g, '');
  const n = oneLine(name).replace(/["\\]/g, '');
  if (!n) return `<${e}>`;
  return /^[\x20-\x7e]*$/.test(n) ? `"${n}" <${e}>` : `${encWord(n)} <${e}>`;
}

const TYPES = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', pdf: 'application/pdf',
  zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', csv: 'text/csv', txt: 'text/plain', eml: 'message/rfc822',
};
const typeOf = (name) => TYPES[String(name).split('.').pop().toLowerCase()] || 'application/octet-stream';
const safeFileName = (n) => oneLine(n).replace(/["\\/]/g, '_').replace(/[^\x20-\x7e]/g, '_').slice(0, 150) || 'attachment';

// Builds the full email (headers + MIME body). Bcc addresses are never written into the headers.
export function buildMime({ fromEmail, fromName, to = [], cc = [], replyTo, subject, html, text, attachments = [] }) {
  const domain = (fromEmail.split('@')[1] || 'trackmyrma.com').replace(/[^a-z0-9.-]/gi, '');
  const id = crypto.randomUUID();
  const mixed = `mix_${id}`;
  const alt = `alt_${id}`;
  const h = [
    `From: ${addr(fromEmail, fromName)}`,
    `To: ${to.map((e) => addr(e)).join(', ')}`,
    cc.length ? `Cc: ${cc.map((e) => addr(e)).join(', ')}` : null,
    replyTo ? `Reply-To: ${addr(replyTo)}` : null,
    `Subject: ${encWord(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${id}@${domain}>`,
    'MIME-Version: 1.0',
    'X-Mailer: TrackMyRMA',
  ].filter(Boolean);
  const altPart = [
    `--${alt}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64Text(text || '')),
    `--${alt}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap76(b64Text(html || '')),
    `--${alt}--`, '',
  ].join('\r\n');
  if (!attachments.length) return `${h.join('\r\n')}\r\nContent-Type: multipart/alternative; boundary="${alt}"\r\n\r\n${altPart}`;
  const parts = [`--${mixed}`, `Content-Type: multipart/alternative; boundary="${alt}"`, '', altPart];
  for (const a of attachments) {
    const name = safeFileName(a.filename);
    parts.push(`--${mixed}`, `Content-Type: ${typeOf(name)}; name="${name}"`, 'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${name}"`, '', wrap76(String(a.content || '').replace(/\s+/g, '')));
  }
  parts.push(`--${mixed}--`, '');
  return `${h.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${mixed}"\r\n\r\n${parts.join('\r\n')}`;
}

// Turns server replies into words an office user can act on.
function friendly(code, line, host) {
  const gmail = /gmail|google/i.test(host);
  if (code === 535 || code === 534 || /auth/i.test(line) && code >= 500) {
    return gmail
      ? 'Gmail did not accept the login. Use an app password (Google Account > Security > 2-Step Verification > App passwords), not your normal password.'
      : 'The email account did not accept the login. Check the email address and app password (many providers need an app password, not your normal password).';
  }
  if (code === 550 || code === 553 || code === 554) return `The email account refused this email: ${line}`;
  if (code === 421 || code === 450 || code === 451 || code === 452) return `The email account is busy or has hit its sending limit. Try again later. (${line})`;
  return `The email account said: ${line}`;
}

class Conn {
  constructor(socket, timeoutMs) { this.attach(socket); this.timeoutMs = timeoutMs; this.buf = ''; }
  attach(socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }
  async read() {
    // A reply may span several lines ("250-..." then "250 ..."); return when the last line arrives.
    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      const lines = this.buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i]) || /^\d{3}$/.test(lines[i])) {
          const reply = lines.slice(0, i + 1);
          this.buf = lines.slice(i + 1).join('\r\n');
          return { code: Number(reply[i].slice(0, 3)), text: reply.map((l) => l.slice(4)).join('\n'), last: reply[i] };
        }
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('The email server took too long to answer.');
      const r = await Promise.race([this.reader.read(), new Promise((_, no) => setTimeout(() => no(new Error('The email server took too long to answer.')), left))]);
      if (r.done) throw new Error('The email server closed the connection.');
      this.buf += dec.decode(r.value, { stream: true });
      if (this.buf.length > 100000) throw new Error('The email server sent an unexpected answer.');
    }
  }
  async write(s) {
    const bytes = enc.encode(s);
    for (let i = 0; i < bytes.length; i += 65536) await this.writer.write(bytes.subarray(i, i + 65536));
  }
  async cmd(line, expect) {
    await this.write(`${line}\r\n`);
    const r = await this.read();
    if (!expect.includes(r.code)) throw Object.assign(new Error(r.last), { smtpCode: r.code });
    return r;
  }
  release() { try { this.reader.releaseLock(); } catch { /* */ } try { this.writer.releaseLock(); } catch { /* */ } }
}

/**
 * cfg: { host, port, security: 'ssl' | 'starttls' | 'none', user, pass, fromEmail, fromName }
 * msg: { to[], cc[], bcc[], replyTo, subject, html, text, attachments[{ filename, content(base64) }] }
 */
export async function smtpSend(cfg, msg, { timeoutMs = 25000 } = {}) {
  const to = msg.to || []; const cc = msg.cc || []; const bcc = msg.bcc || [];
  const all = [...new Set([...to, ...cc, ...bcc].map((e) => oneLine(e).toLowerCase()).filter(Boolean))];
  if (!all.length) return { ok: false, error: 'No recipients.' };
  let socket; let c;
  try {
    const mode = cfg.security === 'ssl' ? 'on' : cfg.security === 'starttls' ? 'starttls' : 'off';
    socket = connect({ hostname: cfg.host, port: Number(cfg.port) }, { secureTransport: mode, allowHalfOpen: false });
    c = new Conn(socket, timeoutMs);
    const hello = await c.read();
    if (hello.code !== 220) throw Object.assign(new Error(hello.last), { smtpCode: hello.code });
    const me = 'trackmyrma.com';
    let ehlo = await c.cmd(`EHLO ${me}`, [250]);
    if (cfg.security === 'starttls') {
      await c.cmd('STARTTLS', [220]);
      c.release();
      socket = socket.startTls();
      c.attach(socket);
      ehlo = await c.cmd(`EHLO ${me}`, [250]);
    }
    if (cfg.user) {
      const authLine = (ehlo.text.split('\n').find((l) => /^AUTH[ =]/i.test(l)) || '').toUpperCase();
      if (authLine.includes('PLAIN') || !authLine.includes('LOGIN')) {
        await c.cmd(`AUTH PLAIN ${b64Text(`\0${cfg.user}\0${cfg.pass}`)}`, [235]);
      } else {
        await c.cmd('AUTH LOGIN', [334]);
        await c.cmd(b64Text(cfg.user), [334]);
        await c.cmd(b64Text(cfg.pass), [235]);
      }
    }
    await c.cmd(`MAIL FROM:<${oneLine(cfg.fromEmail)}>`, [250]);
    for (const r of all) await c.cmd(`RCPT TO:<${r}>`, [250, 251]);
    await c.cmd('DATA', [354]);
    const mime = buildMime({ ...msg, to, cc, fromEmail: cfg.fromEmail, fromName: cfg.fromName });
    const body = mime.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..'); // dot-stuffing
    await c.write(`${body.endsWith('\r\n') ? body : `${body}\r\n`}.\r\n`);
    const done = await c.read();
    if (done.code !== 250) throw Object.assign(new Error(done.last), { smtpCode: done.code });
    try { await c.write('QUIT\r\n'); } catch { /* the email is already sent */ }
    return { ok: true, id: (done.text.match(/[\w.<>@-]{6,}/) || [null])[0] };
  } catch (e) {
    const code = e.smtpCode;
    const raw = oneLine(e.message).slice(0, 300);
    let error;
    if (code) error = friendly(code, raw, cfg.host);
    else if (/took too long|timed? ?out/i.test(raw)) error = `No answer from ${cfg.host}. Check the server name and port.`;
    else if (/closed|reset|refused|connect|dns|lookup|proxy|network/i.test(raw)) error = `Could not connect to ${cfg.host}:${cfg.port}. Check the server name, port and security setting.`;
    else error = raw || 'Could not send through your email account.';
    return { ok: false, error };
  } finally {
    try { await socket?.close(); } catch { /* */ }
  }
}
