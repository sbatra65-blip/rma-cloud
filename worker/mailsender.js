// Company setting: how emails to OEMs and customers are sent.
//   'app' - through TrackMyRMA's own sender (the default)
//   'own' - through the company's own mailbox (Gmail, Zoho, Outlook, ...) with an app password
// Stored in the meta table: 'mail:cfg' (JSON, no secrets), 'mail:pass' (encrypted), 'mail:last' and 'mail:test' (results).
import { decryptSecret, encryptSecret } from './crypto.js';
import { ValidationError } from './validate.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
const HOST_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;
export const SMTP_PORTS = [465, 587, 2525];

export const mailSenderMethods = {
  mailCfg() {
    try { return JSON.parse(this.one("SELECT value FROM meta WHERE key = 'mail:cfg'")?.value || '{}'); } catch { return {}; }
  },
  mailMeta(key) {
    try { return JSON.parse(this.one('SELECT value FROM meta WHERE key = ?', key)?.value || 'null'); } catch { return null; }
  },

  mailSenderGet() {
    const c = this.mailCfg();
    return {
      mode: c.mode === 'own' ? 'own' : 'app',
      provider: c.provider || '', host: c.host || '', port: c.port || 465, security: c.security || 'ssl',
      username: c.username || '', fromEmail: c.fromEmail || '', fromName: c.fromName || '',
      fallback: c.fallback !== false,
      hasPassword: !!this.one("SELECT 1 AS x FROM meta WHERE key = 'mail:pass'"),
      lastTest: this.mailMeta('mail:test'), lastSend: this.mailMeta('mail:last'),
      updatedAt: c.updatedAt || null, updatedBy: c.updatedBy || null,
    };
  },

  async mailSenderSave(user, b = {}) {
    const mode = b.mode === 'own' ? 'own' : 'app';
    const old = this.mailCfg();
    if (mode === 'app') {
      this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('mail:cfg', ?)", JSON.stringify({ ...old, mode: 'app', updatedAt: Date.now(), updatedBy: user.name }));
      this.audit(user, 'mail_sender', 'settings', null, { mode: 'app' });
      return this.mailSenderGet();
    }
    const dev = this.env.DEV_SMTP_PLAIN === '1'; // local tests only: lets the stand-in mail server on localhost be used
    const f = {};
    const host = String(b.host || '').trim().toLowerCase();
    const port = Number(b.port);
    const security = ['ssl', 'starttls', 'none'].includes(b.security) ? b.security : '';
    const username = String(b.username || '').trim();
    const fromEmail = String(b.fromEmail || username).trim().toLowerCase();
    const fromName = String(b.fromName || '').replace(/[\r\n<>"]/g, ' ').trim().slice(0, 80);
    if (!(HOST_RE.test(host) || (dev && /^(localhost|127\.0\.0\.1)$/.test(host)))) f.host = 'Enter the server name, e.g. smtp.gmail.com';
    if (!(SMTP_PORTS.includes(port) || (dev && port > 1024 && port < 65536))) f.port = 'Use port 465 or 587 (2525 for some providers)';
    if (!security || (security === 'none' && !dev)) f.security = 'Choose SSL (port 465) or STARTTLS (port 587)';
    if (!username || username.length > 200) f.username = 'Enter the email account login (usually the email address)';
    if (!EMAIL_RE.test(fromEmail)) f.fromEmail = 'Enter the email address emails are sent from';
    // Gmail shows app passwords in groups of four ("abcd efgh ijkl mnop"); the spaces are not part of it.
    const pass = typeof b.password === 'string' ? (b.provider === 'gmail' ? b.password.replace(/\s+/g, '') : b.password.trim()) : '';
    const hasOld = !!this.one("SELECT 1 AS x FROM meta WHERE key = 'mail:pass'");
    if (!pass && !hasOld) f.password = 'Enter the app password';
    if (!pass && hasOld && old.username && old.username.toLowerCase() !== username.toLowerCase()) f.password = `Enter the app password of ${username} (the saved one belongs to ${old.username})`;
    if (pass.length > 200) f.password = 'That password is too long';
    if (Object.keys(f).length) throw new ValidationError(f);
    const cfg = {
      mode: 'own', provider: String(b.provider || 'other').slice(0, 30), host, port, security, username, fromEmail, fromName,
      fallback: b.fallback !== false, updatedAt: Date.now(), updatedBy: user.name,
    };
    // A new server or login makes the old test result meaningless.
    if (old.host !== host || old.username !== username || pass) this.sql.exec("DELETE FROM meta WHERE key = 'mail:test'");
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('mail:cfg', ?)", JSON.stringify(cfg));
    if (pass) this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('mail:pass', ?)", await encryptSecret(pass, this.env.ENC_KEY));
    this.audit(user, 'mail_sender', 'settings', null, { mode: 'own', host, username, password: pass ? 'changed' : 'kept' });
    return this.mailSenderGet();
  },

  // Forget the saved login and go back to TrackMyRMA's sender.
  mailSenderRemove(user) {
    this.sql.exec("DELETE FROM meta WHERE key IN ('mail:cfg', 'mail:pass', 'mail:test', 'mail:last')");
    this.audit(user, 'mail_sender_removed', 'settings', null, null);
    return this.mailSenderGet();
  },

  // Worker-only (internalCall): the login needed to send. Never returned to a browser.
  async mailSenderSecret() {
    const c = this.mailCfg();
    if (c.mode !== 'own') return { mode: 'app' };
    const blob = this.one("SELECT value FROM meta WHERE key = 'mail:pass'")?.value;
    if (!blob) return { mode: 'app', problem: 'The sending mailbox has no saved password. Enter it again in Company settings → Email sending.' };
    let pass;
    try { pass = await decryptSecret(blob, this.env.ENC_KEY); } catch { return { mode: 'app', problem: 'The saved email password could not be read. Enter it again in Company settings.' }; }
    return { mode: 'own', host: c.host, port: c.port, security: c.security, user: c.username, pass, fromEmail: c.fromEmail, fromName: c.fromName, fallback: c.fallback !== false };
  },

  // Worker-only: remember how the last email (or test) went, for the settings page.
  mailSenderResult({ test, ok, error, via, to }) {
    const v = JSON.stringify({ at: Date.now(), ok: !!ok, error: error ? String(error).slice(0, 300) : null, via: via || null, to: to ? String(to).slice(0, 200) : null });
    this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', test ? 'mail:test' : 'mail:last', v);
    // Failed sends are kept (last 200) for the daily automation report.
    if (!ok && !test) {
      this.sql.exec('CREATE TABLE IF NOT EXISTS mail_fail_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, error TEXT, recipient TEXT)');
      this.sql.exec('INSERT INTO mail_fail_log (at, error, recipient) VALUES (?, ?, ?)', Date.now(), error ? String(error).slice(0, 300) : null, to ? String(to).slice(0, 200) : null);
      this.sql.exec('DELETE FROM mail_fail_log WHERE id NOT IN (SELECT id FROM mail_fail_log ORDER BY id DESC LIMIT 200)');
    }
    return true;
  },

  mailSenderGuard(user) {
    if (user?.role !== 'Admin') throw err(403, 'Only an Admin can do this.');
  },
};
