// OEM case emails → RMA updates (mixed into the Company Durable Object).
// Reads TSC case emails from two places: a folder of the Zoho mailbox connected for Zoho Books (e.g. sanjay@ "RMA Emails")
// and an IMAP mailbox (e.g. jagdish@). Subject "T6304_T6EV3422333130_Printhead - Case #: 00774634" gives model, printer serial,
// part and the case (OEM RMA) number; the body may say the part will be sent by the OEM's service provider (e.g. R-Logic)
// or give the courier and AWB. Matching RMAs are updated straight away; every email read is listed in the email log.
// Mailboxes are only read: nothing is marked, moved or deleted.
import { decryptSecret, encryptSecret } from './crypto.js';
import { htmlToText, imapFetch, parseMime } from './imap.js';
import { useZohoDev } from './zoho.js';
import { parseProviderTable } from './shipread.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const snNorm = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
const COURIERS = [['FedEx', /fed\s*-?ex/i], ['DHL', /\bdhl\b/i], ['UPS', /\bups\b/i], ['Blue Dart', /blue\s*dart/i], ['DTDC', /\bdtdc\b/i], ['Aramex', /aramex/i], ['Delhivery', /delhivery/i], ['TNT', /\btnt\b/i]];
const SYSTEM_USER = { name: 'Email reader', email: null, role: 'Admin' };
const DEFAULT_SENDERS = ['sfcustomeremail.com', 'tscprinters.com'];

export function migrateOemMail(sql) {
  const has = (t) => sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", t).toArray().length;
  if (has('tickets')) {
    const cols = sql.exec('PRAGMA table_info(tickets)').toArray().map((c) => c.name);
    for (const c of ['oem_ship_via', 'oem_awb', 'oem_ship_date', 'oem_ship_note', 'oem_ship_from', 'oem_eta']) if (!cols.includes(c)) sql.exec(`ALTER TABLE tickets ADD COLUMN ${c} TEXT`);
  }
  if (has('oems')) {
    const cols = sql.exec('PRAGMA table_info(oems)').toArray().map((c) => c.name);
    if (!cols.includes('rma_provider')) sql.exec('ALTER TABLE oems ADD COLUMN rma_provider TEXT');
  }
  sql.exec(`CREATE TABLE IF NOT EXISTS oem_mail_log (key TEXT PRIMARY KEY, at INTEGER NOT NULL, source TEXT, received_at INTEGER, subject TEXT,
    case_no TEXT, serial TEXT, ticket_id INTEGER, ticket_no TEXT, result TEXT, detail TEXT)`);
  sql.exec('CREATE INDEX IF NOT EXISTS oem_mail_log_at ON oem_mail_log(at)');
  const lc = sql.exec('PRAGMA table_info(oem_mail_log)').toArray().map((c) => c.name);
  for (const c of ['candidates', 'parsed']) if (!lc.includes(c)) sql.exec(`ALTER TABLE oem_mail_log ADD COLUMN ${c} TEXT`);
}

// ---------- Reading the words ----------
// Model, serial, part and case number from the subject ("Fwd: 00774634: T6304_T6EV3422333130_Printhead - Case #: 00774634").
export function parseSubject(subject) {
  const s = String(subject || '').replace(/^\s*((re|fwd?|fw)\s*:\s*)+/i, '').replace(/^\d{6,}\s*:\s*/, '');
  const m = s.match(/([A-Za-z0-9-]+)_([A-Za-z0-9]+)_([^-]+?)\s*-\s*Case\s*#?\s*:?\s*(\d{5,})/i);
  if (!m) {
    const c = String(subject || '').match(/Case\s*#?\s*:?\s*(\d{5,})/i);
    return c ? { caseNo: c[1] } : null;
  }
  return { model: m[1], serial: snNorm(m[2]), part: m[3].trim(), caseNo: m[4] };
}
// The newest part of the email (above the quoted older messages).
function newestPart(text, subject) {
  const t = String(text || '').replace(/\r/g, '');
  const marks = [...t.matchAll(/(-{2,}\s*Original Message\s*-{2,}|-{2,}\s*Forwarded message\s*-{2,}|^\s*-\s*Original Message\s*-|^From:\s.*$|^On .+ wrote:$)/gim)].map((m) => m.index);
  if (!marks.length) return t;
  // A forward from our own staff: the useful text is the forwarded message.
  if (/^\s*(fwd?|fw)\s*:/i.test(subject)) return t.slice(marks[0], marks[1] ?? undefined);
  return t.slice(0, marks[0]);
}
function dateFrom(text, receivedMs) {
  const m = String(text).match(/(?:dispatched|shipped|sent)\s+(?:out\s+)?on\s+(\d{1,2})(?:st|nd|rd|th)?[\s-]*([A-Za-z]{3,9})/i)
    || String(text).match(/(?:dispatched|shipped|sent)[^.\n]{0,20}?(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/i);
  if (!m) return null;
  const rec = new Date((receivedMs || Date.now()) + 5.5 * 3600e3);
  let y = rec.getUTCFullYear(); let mo; let d;
  if (m.length === 3) { mo = MON[m[2].slice(0, 4).toLowerCase()] ?? MON[m[2].slice(0, 3).toLowerCase()]; d = Number(m[1]); } else { d = Number(m[1]); mo = Number(m[2]) - 1; y = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]); }
  if (mo === undefined || !(d >= 1 && d <= 31)) return null;
  let dt = Date.UTC(y, mo, d);
  if (m.length === 3 && dt > Date.UTC(rec.getUTCFullYear(), rec.getUTCMonth(), rec.getUTCDate()) + 86400000) dt = Date.UTC(y - 1, mo, d);
  return new Date(dt).toISOString().slice(0, 10);
}
// What the email says: closed case, service provider will send, courier + AWB, or just a note.
export function readBody(text, subject, receivedMs, providers = []) {
  const top = newestPart(text, subject);
  const all = String(text || '');
  const out = { notes: [] };
  const closed = all.match(/case number:?\s*(\d{5,})\s*,?\s*it has been closed/i);
  if (closed) out.closedCase = closed[1];
  const prov = providers.find((p) => p && new RegExp(`\\b${p.replace(/[^A-Za-z0-9]+/g, '[\\s-]*')}\\b`, 'i').test(top));
  const arrange = top.match(/(?:arrange|send|ship|dispatch)\w*\s+(?:it\s+|the\s+part\s+)?(?:by|via|through)\s+([A-Z][A-Za-z-]+(?:\s[A-Z][A-Za-z-]+)?)/);
  const courier = COURIERS.find(([, re]) => re.test(top));
  const awb = top.match(/(?:AWB|airway\s*bill|tracking|docket)\s*(?:no\.?|number|#)?\s*(?:is|:)?\s*(?:below\.?|as\s+below\.?)?[\s:#.]*((?:\d[\s-]?){8,14}\d)/i)
    || (courier ? top.match(/\b((?:\d{4}\s?){2,3}\d{0,4})\b/) : null);
  if (courier || (awb && /dispatch|ship|sent/i.test(top))) {
    out.via = courier ? courier[0] : (prov || null);
    out.awb = awb ? awb[1].replace(/[\s-]/g, '') : null;
    out.shipDate = dateFrom(top, receivedMs);
    out.kind = 'dispatched';
  } else if (prov || (arrange && !/china/i.test(arrange[1]))) {
    out.via = prov || arrange[1].trim();
    out.kind = 'provider';
  }
  out.from = /\b(china|taiwan|singapore|hong\s*kong|malaysia|abroad|overseas)\b/i.test(all) ? 'Abroad' : 'India';
  if (/from\s+china/i.test(top)) out.notes.push('OEM: part will come from China');
  if (/give us some time|prepare/i.test(top) && !out.kind) out.notes.push('OEM: preparing the part');
  return out;
}

export const oemMailMethods = {
  oemMailCfg() {
    migrateOemMail(this.sql);
    const g = (k, d = '') => this.one('SELECT value FROM meta WHERE key = ?', `oemmail:${k}`)?.value ?? d;
    let imap = {};
    try { imap = JSON.parse(g('imap', '{}')); } catch { imap = {}; }
    return {
      on: g('on') === '1', zohoOn: g('zoho_on', '1') === '1', zohoFolder: g('zoho_folder', 'RMA Emails'),
      imapOn: g('imap_on') === '1', imap: { host: imap.host || 'imappro.zoho.com', port: imap.port || 993, user: imap.user || '', folder: imap.folder || 'INBOX' },
      imapUseSender: g('imap_use_sender') === '1', senderUser: (() => { const m = this.mailCfg?.() || {}; return m.mode === 'own' && this.one("SELECT 1 AS x FROM meta WHERE key = 'mail:pass'") ? String(m.username || '').toLowerCase() : ''; })(),
      imapHasPass: !!g('imap_pass'), senders: g('senders', DEFAULT_SENDERS.join(', ')),
      daysIndia: Number(g('days_india', '6')) || 6, daysAbroad: g('days_abroad', '') === '' ? null : Number(g('days_abroad')), notifyCustomer: g('notify_customer') === '1',
      last: (() => { try { return JSON.parse(g('last', 'null')); } catch { return null; } })(),
    };
  },
  oemMailSettings() {
    const c = this.oemMailCfg();
    const oems = this.all('SELECT id, code, name, rma_provider FROM oems WHERE active = 1 ORDER BY code');
    return { ...c, oems };
  },
  async oemMailSave(user, b = {}) {
    migrateOemMail(this.sql);
    const set = (k, v) => this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `oemmail:${k}`, String(v ?? ''));
    set('on', b.on ? '1' : '0');
    set('zoho_on', b.zohoOn === false ? '0' : '1');
    set('zoho_folder', String(b.zohoFolder || 'RMA Emails').slice(0, 80));
    set('senders', String(b.senders || DEFAULT_SENDERS.join(', ')).slice(0, 300));
    const di = Math.round(Number(b.daysIndia)); const da = b.daysAbroad === '' || b.daysAbroad === null || b.daysAbroad === undefined ? '' : Math.round(Number(b.daysAbroad));
    if (!(di >= 0 && di <= 90) || (da !== '' && !(da >= 0 && da <= 120))) throw err(422, 'Days to arrive must be between 0 and 90 (India) and 0 and 120 (abroad).');
    set('days_india', di); set('days_abroad', da); set('notify_customer', b.notifyCustomer ? '1' : '0');
    const im = b.imap || {};
    const host = String(im.host || 'imappro.zoho.com').trim().toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) throw err(422, 'Enter the IMAP server, e.g. imappro.zoho.com');
    const user2 = String(im.user || '').trim().toLowerCase();
    if (b.imapOn && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user2)) throw err(422, 'Enter the mailbox address, e.g. jagdish@yourcompany.com');
    set('imap', JSON.stringify({ host, port: Math.round(Number(im.port) || 993), user: user2, folder: String(im.folder || 'INBOX').slice(0, 80) }));
    set('imap_on', b.imapOn ? '1' : '0');
    set('imap_use_sender', b.imapUseSender ? '1' : '0');
    // App passwords have no spaces; Zoho shows them in groups, so spaces copied with them are removed.
    if (im.pass) set('imap_pass', await encryptSecret(String(im.pass).replace(/\s+/g, ''), this.env.ENC_KEY));
    // RMA service provider per OEM (e.g. TSC → R-Logic).
    if (b.providers && typeof b.providers === 'object') {
      for (const [oid, name] of Object.entries(b.providers)) this.sql.exec('UPDATE oems SET rma_provider = ? WHERE id = ?', String(name || '').trim().slice(0, 60) || null, Number(oid) || 0);
    }
    this.audit(user, 'oem_mail_settings', 'settings', null, { on: !!b.on, zoho: b.zohoOn !== false, imap: !!b.imapOn, imapUser: user2 || null });
    return this.oemMailSettings();
  },
  oemMailLog(user, { limit = 100 } = {}) {
    migrateOemMail(this.sql);
    try { this.oemMailRecheck(); } catch { /* the log still shows */ }
    const rows = this.all('SELECT key, at, source, received_at, subject, case_no, serial, ticket_id, ticket_no, result, detail, candidates FROM oem_mail_log ORDER BY at DESC LIMIT ?', Math.min(500, Number(limit) || 100));
    // RMAs a person can choose from, for emails that could not be placed.
    for (const r of rows) {
      let ids = []; try { ids = JSON.parse(r.candidates || '[]'); } catch { ids = []; }
      if (r.result === 'check' && r.serial && !ids.length) ids = this.all("SELECT id FROM tickets WHERE printer_sn_norm = ? AND status NOT IN ('CLOSED','CLOSED_RETURNED','DISPATCHED_TO_CUSTOMER')", r.serial).map((x) => x.id);
      r.choices = r.result === 'check' ? ids.map((id) => this.one('SELECT id, ticket_no, faulty_part, status, oem_rma_number, created_at FROM tickets WHERE id = ?', id)).filter(Boolean) : [];
      delete r.candidates;
    }
    return { rows };
  },

  // Collects emails from the Zoho folder and the IMAP mailbox (newer than the last run, with a day of overlap).
  async oemMailCollect(cfg, sinceMs) {
    const mails = []; const problems = [];
    const senders = String(cfg.senders || '').split(/[,\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    const okSender = (from, subject) => senders.some((s) => String(from).toLowerCase().includes(s)) || /case\s*#?\s*:?\s*\d{5,}/i.test(subject || '');
    if (cfg.zohoOn) {
      try {
        if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
        const z = await this.zoho();
        for (const m of await z.mailRecent({ folderName: cfg.zohoFolder, sinceMs })) {
          if (!okSender(m.from, m.subject)) continue;
          mails.push({ key: `zoho:${m.id}`, source: 'Zoho mailbox', subject: m.subject, from: m.from, receivedAt: m.receivedAt, text: m.text });
        }
      } catch (e) { problems.push(`Zoho mailbox: ${e.message}`); }
    }
    if (cfg.imapOn && cfg.imap.user) {
      try {
        // Either its own app password, or the one already saved for the Sending mailbox (same address).
        let blob = this.one("SELECT value FROM meta WHERE key = 'oemmail:imap_pass'")?.value;
        if (cfg.imapUseSender) {
          if (cfg.senderUser !== String(cfg.imap.user).toLowerCase()) throw err(422, `the Sending mailbox login is ${cfg.senderUser || 'not set'}, not ${cfg.imap.user}`);
          blob = this.one("SELECT value FROM meta WHERE key = 'mail:pass'")?.value;
        }
        if (!blob) throw err(422, 'the app password is not saved');
        const pass = await decryptSecret(blob, this.env.ENC_KEY);
        const port = this.env.IMAP_DEV_PORT ? Number(this.env.IMAP_DEV_PORT) : cfg.imap.port;
        const host = this.env.IMAP_DEV_PORT ? 'localhost' : cfg.imap.host;
        for (const r of await imapFetch({ ...cfg.imap, host, port, pass, plain: !!this.env.IMAP_DEV_PORT }, { sinceMs, fromFilter: senders })) {
          const p = parseMime(r.raw);
          if (!okSender(p.from, p.subject)) continue;
          mails.push({ key: `imap:${cfg.imap.user}:${p.messageId || r.uid}`, source: cfg.imap.user, subject: p.subject, from: p.from, receivedAt: p.date, text: p.text });
        }
      } catch (e) { problems.push(`${cfg.imap.user}: ${e.message}`); }
    }
    return { mails, problems };
  },

  // Applies one email. Returns { result, detail, ticket, candidates?, parsed }.
  oemMailApply(mail) {
    const sub = parseSubject(mail.subject);
    if (!sub?.caseNo) return { result: 'skipped', detail: 'No case number in the subject' };
    const providers = this.all("SELECT rma_provider FROM oems WHERE rma_provider IS NOT NULL AND rma_provider != ''").map((o) => o.rma_provider);
    const body = readBody(mail.text, mail.subject, mail.receivedAt, providers);
    // What was read, kept in the log so a person can apply it to the right RMA later (no email text is kept).
    const parsed = { caseNo: sub.caseNo, serial: sub.serial || null, part: sub.part || null, kind: body.kind || null, via: body.via || null, awb: body.awb || null,
      shipDate: body.shipDate || null, from: body.from, notes: body.notes, receivedAt: mail.receivedAt || null, subject: String(mail.subject).slice(0, 200) };
    return this.oemMailMatch(parsed);
  },

  // Finds the RMA for what an email said (case number first, then the printer serial in the subject) and applies it.
  oemMailMatch(parsed) {
    const sub = parsed;
    const open = "status NOT IN ('CLOSED','CLOSED_RETURNED','DISPATCHED_TO_CUSTOMER')";
    // Case numbers match with or without leading zeros (00772880 = 772880).
    let t = this.one(`SELECT * FROM tickets WHERE (oem_rma_number = ? COLLATE NOCASE OR (ltrim(oem_rma_number, '0') = ? AND ? != '')) AND ${open} ORDER BY created_at DESC LIMIT 1`,
      sub.caseNo, caseKey(sub.caseNo), caseKey(sub.caseNo));
    if (!t && sub.serial) {
      const cands = this.all(`SELECT * FROM tickets WHERE printer_sn_norm = ? AND ${open} ORDER BY created_at DESC`, sub.serial);
      const isHead = (p) => /head|tph/i.test(String(p || ''));
      const free = cands.filter((c) => !c.oem_rma_number);
      const byPart = free.filter((c) => (isHead(sub.part) ? isHead(c.faulty_part) : String(c.faulty_part || '').toLowerCase().includes(String(sub.part || '').toLowerCase().slice(0, 5))));
      t = byPart.length === 1 ? byPart[0] : (!byPart.length && free.length === 1 ? free[0] : null);
      if (!t && cands.length) {
        const other = cands.find((c) => c.oem_rma_number && !sameCase(c.oem_rma_number, sub.caseNo));
        if (other && cands.length === 1) return { result: 'check', detail: `${other.ticket_no} already has OEM RMA ${other.oem_rma_number}; the email says case ${sub.caseNo}. Not changed.`, ticket: other, parsed };
        const pool = (byPart.length > 1 ? byPart : free.length ? free : cands);
        return { result: 'check', detail: `${pool.length} open RMAs for ${sub.serial}: choose the one for case ${sub.caseNo}. Not changed yet.`, candidates: pool.map((c) => c.id), parsed };
      }
    }
    if (!t) return { result: 'no match', detail: `No open RMA for ${sub.serial || `case ${sub.caseNo}`}`, parsed };
    return { ...this.oemMailApplyTo(t, parsed), parsed };
  },

  // Puts what an email said onto one RMA (case number, shipping, notes).
  oemMailApplyTo(t, p, who = SYSTEM_USER) {
    const done = [];
    if (!t.oem_rma_number) {
      if (this.nextActions(t).includes('oem_rma')) {
        this.ticketAction(who, { id: t.id, action: 'oem_rma', data: { oem_rma_number: p.caseNo, allowSame: true } });
      } else {
        this.sql.exec('UPDATE tickets SET oem_rma_number = ?, oem_rma_assign_date = COALESCE(oem_rma_assign_date, ?), updated_at = ?, updated_by = ? WHERE id = ?',
          p.caseNo, new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10), Date.now(), who.name, t.id);
        this.event(t.id, who, 'OEM RMA # from email', p.caseNo);
      }
      done.push(`OEM RMA ${p.caseNo}`);
      t = this.one('SELECT * FROM tickets WHERE id = ?', t.id);
    } else if (!sameCase(t.oem_rma_number, p.caseNo)) {
      if (!who.replaceCase) return { result: 'check', detail: `${t.ticket_no} already has OEM RMA ${t.oem_rma_number}; the email says case ${p.caseNo}. Not changed.`, ticket: t };
      // A person chose this RMA for the email: the email's case number replaces the old one (kept in the history).
      const old = t.oem_rma_number;
      this.sql.exec('UPDATE tickets SET oem_rma_number = ?, updated_at = ?, updated_by = ? WHERE id = ?', p.caseNo, Date.now(), who.name, t.id);
      this.event(t.id, who, 'OEM RMA # changed from email', `${old} → ${p.caseNo}`);
      done.push(`OEM RMA ${old} → ${p.caseNo}`);
      t = this.one('SELECT * FROM tickets WHERE id = ?', t.id);
    }
    if (p.kind && t.status !== 'GOODS_RECEIVED_FROM_OEM') {
      // Expected arrival: ship date (or the email date) + days for India / abroad from Company settings.
      const cfg = this.oemMailCfg();
      const days = p.from === 'Abroad' ? cfg.daysAbroad : cfg.daysIndia;
      const base = p.shipDate || (p.kind === 'dispatched' && p.receivedAt ? new Date(p.receivedAt + 5.5 * 3600e3).toISOString().slice(0, 10) : null);
      const eta = base && days !== null && days !== undefined ? new Date(Date.parse(`${base}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10) : null;
      const data = { oem_ship_via: p.via || '', oem_awb: p.awb || '', oem_ship_date: p.shipDate || '', oem_ship_from: p.from, oem_eta: eta || '',
        oem_ship_note: p.kind === 'provider' ? `OEM will send by ${p.via}` : '' };
      const changed = p.kind !== (t.status === 'OEM_PART_SHIPPED' ? (t.oem_awb ? 'dispatched' : 'provider') : '') || (p.awb && p.awb !== t.oem_awb);
      if (changed && this.nextActions(t).includes('oem_shipped')) {
        this.ticketAction(who, { id: t.id, action: 'oem_shipped', data });
        done.push(p.kind === 'provider' ? `part on the way, sent by ${p.via}` : `part on the way: ${[p.via, p.awb && `AWB ${p.awb}`, p.shipDate, eta && `expected ${eta}`].filter(Boolean).join(' · ')}`);
      } else if (changed) {
        done.push(`shipping info not applied (RMA is "${t.status}")`);
      }
    }
    for (const n of p.notes || []) { this.event(t.id, who, 'Note from OEM email', n); done.push(n); }
    if (!done.length) return { result: 'no change', detail: 'Already up to date', ticket: t };
    this.event(t.id, who, 'Read from OEM email', String(p.subject || '').slice(0, 200));
    return { result: 'updated', detail: done.join('; '), ticket: t };
  },

  // A person picks the RMA for an email TrackMyRMA could not place, and applies it.
  oemMailAssign(user, { key, ticketId }) {
    migrateOemMail(this.sql);
    const row = this.one('SELECT * FROM oem_mail_log WHERE key = ?', String(key || ''));
    if (!row) throw err(404, 'That email is not in the log.');
    if (row.result === 'updated') throw err(409, 'This email was already applied.');
    let p; try { p = JSON.parse(row.parsed || 'null'); } catch { p = null; }
    if (!p && row.case_no) p = { caseNo: row.case_no, serial: row.serial, subject: row.subject, notes: [] };
    if (!p?.caseNo) throw err(422, 'This email has no case number to apply.');
    const t = this.one('SELECT * FROM tickets WHERE id = ?', Number(ticketId) || 0);
    if (!t) throw err(404, 'Choose an RMA.');
    if (['CLOSED', 'CLOSED_RETURNED', 'DISPATCHED_TO_CUSTOMER'].includes(t.status)) throw err(422, `${t.ticket_no} is already finished.`);
    if (p.serial && t.printer_sn_norm !== p.serial) throw err(422, `${t.ticket_no} is for printer ${t.printer_sn}, not ${p.serial}.`);
    const r = this.oemMailApplyTo(t, p, { name: user.name, email: user.email, role: user.role, replaceCase: true });
    this.sql.exec('UPDATE oem_mail_log SET result = ?, detail = ?, ticket_id = ?, ticket_no = ? WHERE key = ?',
      r.result, `${r.detail} (RMA chosen by ${user.name})`.slice(0, 500), t.id, t.ticket_no, row.key);
    // Other emails of the same case waiting for a choice go to the same RMA.
    const same = this.all("SELECT * FROM oem_mail_log WHERE case_no = ? AND result = 'check' AND key != ?", p.caseNo, row.key);
    for (const o of same) {
      let q; try { q = JSON.parse(o.parsed || 'null'); } catch { q = null; }
      if (!q) continue;
      const r2 = this.oemMailApplyTo(this.one('SELECT * FROM tickets WHERE id = ?', t.id), q, { name: user.name, email: user.email, role: user.role, replaceCase: true });
      this.sql.exec('UPDATE oem_mail_log SET result = ?, detail = ?, ticket_id = ?, ticket_no = ? WHERE key = ?', r2.result, `${r2.detail} (same case, RMA chosen by ${user.name})`.slice(0, 500), t.id, t.ticket_no, o.key);
    }
    this.audit(user, 'oem_mail_assign', 'ticket', t.id, { case: p.caseNo, ticket_no: t.ticket_no });
    return this.oemMailLog(user, {});
  },

  // Hourly run (and "Check now"). force=true ignores the time window.
  async oemMailRun({ force = false, user = null } = {}) {
    const cfg = this.oemMailCfg();
    if (!cfg.on && !force) return { skipped: 'off' };
    if (!force) {
      const ist = new Date(Date.now() + 5.5 * 3600e3);
      const h = ist.getUTCHours(); const day = ist.getUTCDay();
      if (day === 0 || h < 10 || h > 18) return { skipped: 'outside 10 am–6 pm Mon–Sat' };
    }
    this.oemMailRecheck();
    // First run with shipment tables: look back 30 days so provider mails read earlier get their rows applied too.
    const backfill = !this.one("SELECT 1 AS x FROM meta WHERE key = 'shipread:backfilled'");
    const since = backfill ? Date.now() - 30 * 86400000 : Math.max(Date.now() - 7 * 86400000, (cfg.last?.at || 0) - 86400000);
    const { mails, problems } = await this.oemMailCollect(cfg, since);
    const counts = { read: 0, updated: 0, check: 0, skipped: 0 };
    for (const m of mails.sort((a, b) => (a.receivedAt || 0) - (b.receivedAt || 0))) {
      // Provider shipment table (e.g. R-Logic): one row per RMA, each logged on its own (rows already applied are skipped).
      const rows = parseProviderTable(m.text);
      if (rows.length) {
        let c;
        try { c = this.providerMailApply(m, rows); } catch (e) { c = { updated: 0, check: 1, skipped: 0 }; problems.push(`${m.subject}: ${e.message}`); }
        counts.read++; counts.updated += c.updated; counts.check += c.check; counts.skipped += c.skipped;
        continue;
      }
      // Read once — except emails logged as "check" before the details were kept, which are read again so a person can choose the RMA.
      if (this.one("SELECT 1 AS x FROM oem_mail_log WHERE key = ? AND NOT (result = 'check' AND parsed IS NULL)", m.key)) continue;
      counts.read++;
      let r;
      try { r = this.oemMailApply(m); } catch (e) { r = { result: 'error', detail: e.message }; }
      if (r.result === 'updated') counts.updated++; else if (r.result === 'check' || r.result === 'no match' || r.result === 'error') counts.check++; else counts.skipped++;
      const sub = parseSubject(m.subject) || {};
      this.sql.exec(`INSERT OR REPLACE INTO oem_mail_log (key, at, source, received_at, subject, case_no, serial, ticket_id, ticket_no, result, detail, candidates, parsed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, m.key, Date.now(), m.source, m.receivedAt || null, String(m.subject).slice(0, 300), sub.caseNo || null, sub.serial || null,
      r.ticket?.id || null, r.ticket?.ticket_no || null, r.result, String(r.detail || '').slice(0, 500), r.candidates ? JSON.stringify(r.candidates) : null, r.parsed ? JSON.stringify(r.parsed) : null);
    }
    if (backfill) this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('shipread:backfilled', ?)", String(Date.now()));
    const last = { at: Date.now(), ...counts, problems, by: user?.name || 'schedule' };
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('oemmail:last', ?)", JSON.stringify(last));
    return last;
  },
  // Emails still waiting ("check" / "no match") are tried again from what was read, so a fixed RMA or a new RMA is picked up.
  oemMailRecheck() {
    migrateOemMail(this.sql);
    const rows = this.all("SELECT key, parsed, result, detail FROM oem_mail_log WHERE result IN ('check','no match') AND parsed IS NOT NULL ORDER BY received_at");
    let fixed = 0;
    for (const row of rows) {
      let p; try { p = JSON.parse(row.parsed); } catch { continue; }
      if (!p?.caseNo) continue;
      let r; try { r = this.oemMailMatch(p); } catch (e) { continue; }
      if (r.result === row.result && String(r.detail || '') === String(row.detail || '')) continue;
      this.sql.exec('UPDATE oem_mail_log SET result = ?, detail = ?, ticket_id = ?, ticket_no = ?, candidates = ? WHERE key = ?',
        r.result, String(r.detail || '').slice(0, 500), r.ticket?.id || null, r.ticket?.ticket_no || null, r.candidates ? JSON.stringify(r.candidates) : null, row.key);
      if (r.result !== 'check' && r.result !== 'no match') fixed++;
    }
    return fixed;
  },
  oemMailStatus() { const c = this.oemMailCfg(); return { on: c.on, last: c.last }; },
  async oemMailCheckNow(user) { return this.oemMailRun({ force: true, user }); },
};

// Case numbers compare without leading zeros or spaces: "00772880" and "772880" are the same case.
function caseKey(v) { return String(v || '').trim().replace(/^0+/, '').toUpperCase(); }
function sameCase(a, b) { return caseKey(a) !== '' && caseKey(a) === caseKey(b); }

export { htmlToText };
