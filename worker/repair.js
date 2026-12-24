// Customer repair page (mixed into the Company Durable Object): customers send photos / one ZIP per printer
// without a login. They confirm their email with a 6-digit code, the serials are read from the photos, checked
// against the care pack register and the Zoho sales register, and each printer becomes a DRAFT RMA for staff to
// review. Nothing here creates an RMA, and the page never shows who bought a printer (only "bought from us" etc.).
//
// Two switches: the operator allows the add-on per company (Console → module "repair"), and the company's Admin
// opens or pauses the page (meta repair:on). Both are off by default.
import { ValidationError } from './validate.js';
import { standardCover } from './warranty.js';
import { DRAFT_MAX_PHOTOS } from './drafts.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const MIN = 60000; const HOUR = 60 * MIN; const DAY = 24 * HOUR;
// Serial numbers: letters, digits and - / . only (4-40 long). Anything else (scripts, HTML, quotes, SQL) is refused.
const SERIAL_RE = /^[A-Z0-9][A-Z0-9\-\/.]{3,39}$/;
const cleanSerialIn = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, '');
const serialOk = (s) => SERIAL_RE.test(cleanSerialIn(s));
// Free text from the public page: no control characters or angle brackets, trimmed and capped.
const plain = (s, n) => String(s || '').replace(/[\u0000-\u0008\u000B-\u001F\u007F<>]/g, '').trim().slice(0, n);
const snNorm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const REPAIR_MAX_GROUPS = 50; // printers per request
export const REPAIR_MAX_FILES = 400; // photos per request
const SESSION_MS = 3 * HOUR;
const istToday = () => new Date(Date.now() + 5.5 * HOUR).toISOString().slice(0, 10);
const dmy = (iso) => (iso ? `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}` : '');

async function sha(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function sixDigits() { return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0'); }
// The faulty part a customer most likely means, from their own words (staff change it on the draft).
export function partFromWords(t) {
  const s = String(t || '');
  if (/head|white\s*line|line|faded|dot|print\s*quality|blank/i.test(s)) return 'Print head';
  if (/power|not\s*(switch|turn)|dead|no\s*display/i.test(s)) return 'Power supply';
  if (/board|not\s*detect|usb|ethernet|lan|error/i.test(s)) return 'Main board';
  if (/panel|button|display|screen/i.test(s)) return 'Front panel';
  return 'Other';
}

const PUBLIC_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'yahoo.in', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com',
  'rediffmail.com', 'rediff.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'zoho.com', 'zohomail.in', 'ymail.com', 'mail.com', 'gmx.com']);

const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const GST_STATE = { '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi',
  '08': 'Rajasthan', '09': 'Uttar Pradesh', 10: 'Bihar', 11: 'Sikkim', 12: 'Arunachal Pradesh', 13: 'Nagaland', 14: 'Manipur', 15: 'Mizoram', 16: 'Tripura',
  17: 'Meghalaya', 18: 'Assam', 19: 'West Bengal', 20: 'Jharkhand', 21: 'Odisha', 22: 'Chhattisgarh', 23: 'Madhya Pradesh', 24: 'Gujarat',
  26: 'Dadra and Nagar Haveli and Daman and Diu', 27: 'Maharashtra', 29: 'Karnataka', 30: 'Goa', 31: 'Lakshadweep', 32: 'Kerala', 33: 'Tamil Nadu',
  34: 'Puducherry', 35: 'Andaman and Nicobar Islands', 36: 'Telangana', 37: 'Andhra Pradesh', 38: 'Ladakh' };
function youtubeId(v) {
  const s = String(v || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  const m = s.match(/^https:\/\/(?:www\.|m\.)?(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/))([A-Za-z0-9_-]{11})(?:[?&#/].*)?$/);
  return m ? m[1] : '';
}
const fullAddress = (s) => [s.address, s.city, s.state, s.pin].filter(Boolean).join(', ');

export function migrateRepair(sql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS repair_codes (email TEXT PRIMARY KEY, hash TEXT NOT NULL, expires INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER NOT NULL, sends TEXT)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS repair_sessions (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT, phone TEXT, company TEXT, problem TEXT,
    created_at INTEGER NOT NULL, expires INTEGER NOT NULL, submitted_ref TEXT)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS repair_files (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, grp TEXT NOT NULL, name TEXT, mime TEXT NOT NULL,
    size INTEGER NOT NULL, store TEXT NOT NULL, seq INTEGER NOT NULL, added_at INTEGER NOT NULL)`);
  sql.exec('CREATE INDEX IF NOT EXISTS repair_files_t ON repair_files(token_hash, grp)');
  sql.exec(`CREATE TABLE IF NOT EXISTS repair_groups (token_hash TEXT NOT NULL, grp TEXT NOT NULL, result TEXT, PRIMARY KEY (token_hash, grp))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS repair_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT UNIQUE, at INTEGER NOT NULL, email TEXT, name TEXT,
    phone TEXT, company TEXT, problem TEXT, printers INTEGER, serials TEXT)`);
  const cols = sql.exec('PRAGMA table_info(rma_drafts)').toArray().map((c) => c.name);
  if (cols.length) {
    const sc = sql.exec('PRAGMA table_info(repair_sessions)').toArray().map((c) => c.name);
    if (!sc.includes('serial')) sql.exec('ALTER TABLE repair_sessions ADD COLUMN serial TEXT');
    // Full customer details (GSTIN, address) and consent to receive updates / new product launches.
    for (const c of ['gstin', 'address', 'city', 'state', 'pin', 'consent']) if (!sc.includes(c)) sql.exec(`ALTER TABLE repair_sessions ADD COLUMN ${c} TEXT`);
    const rc = sql.exec('PRAGMA table_info(repair_requests)').toArray().map((c) => c.name);
    for (const c of ['gstin', 'address', 'city', 'state', 'pin', 'consent']) if (!rc.includes(c)) sql.exec(`ALTER TABLE repair_requests ADD COLUMN ${c} TEXT`);
    for (const c of ['rq_ref', 'rq_name', 'rq_email', 'rq_phone', 'rq_company', 'rq_problem', 'rq_cover', 'rq_flags', 'rq_fee', 'rq_utr', 'rq_gstin', 'rq_address', 'rq_consent']) {
      if (!cols.includes(c)) sql.exec(`ALTER TABLE rma_drafts ADD COLUMN ${c} TEXT`);
    }
  }
}

export const repairMethods = {
  repairCfg() {
    const g = (k, d = '') => this.one('SELECT value FROM meta WHERE key = ?', `repair:${k}`)?.value ?? d;
    return { on: g('on', '0') === '1', notify: g('notify', '').split(',').map((x) => x.trim()).filter(Boolean), helpTo: g('help_to', '').split(',').map((x) => x.trim()).filter(Boolean), promo: g('promo', ''),
      fee: Number(g('fee', '0')) || 0, gst: g('gst', '18') === '' ? 18 : Number(g('gst', '18')), upi: g('upi', ''), payee: g('payee', ''), bank: g('bank', ''), verify: g('verify', '0') === '1', siteOnly: g('site_only', '0') === '1', video: g('video', ''), siteUrl: g('site_url', ''), sites: g('sites', ''), feeNote: g('fee_note', '₹100 is adjustable: we will give you ₹100 off your next purchase from us — a new printer, labels or ribbons.') };
  },
  // Website help page "Book service" form: who gets the booking, and which websites may send it.
  helpBookingCfg() {
    const c = this.repairCfg();
    const hosts = String(c.sites || '').split(',').map((h) => h.trim()).filter(Boolean);
    try { if (c.siteUrl) hosts.push(new URL(c.siteUrl).host.replace(/^www\./, '')); } catch { /* no site */ }
    return { to: c.helpTo.length ? c.helpTo : c.notify, hosts };
  },
  // Staff (Admin): settings on the Automations page.
  repairSettings() {
    const c = this.repairCfg();
    const n = this.one("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'repair_requests'").n
      ? this.one('SELECT COUNT(*) AS n, MAX(at) AS last FROM repair_requests') : { n: 0, last: null };
    return { ...c, bulkOn: this.bulkOn(), requests: n.n, lastRequest: n.last };
  },
  repairSave(user, { on, notify, helpTo, promo, fee, gst, upi, payee, bank, feeNote, verify, siteOnly, siteUrl, sites, video } = {}) {
    // How-to video: a YouTube link or id; only the 11-character id is kept.
    const vid = youtubeId(video);
    if (video && !vid) throw new ValidationError({ video: 'Paste a YouTube link, e.g. https://youtu.be/abc123XYZ_-' });
    // "Customers must start from my website": the page sends direct visitors (bookmarks, forwarded links) to this address.
    const su = String(siteUrl ?? '').trim();
    if (su && !/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/[^\s<>"']*)?$/i.test(su)) throw new ValidationError({ siteUrl: 'Enter the full address, e.g. https://www.infinitesolutions.co.in/pages/rma' });
    const hosts = [...new Set(String(sites ?? '').toLowerCase().split(/[\s,;]+/).map((h) => h.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '')).filter((h) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)))].slice(0, 10);
    if (siteOnly && !su) throw new ValidationError({ siteUrl: 'Enter your website RMA page first' });
    const gstPct = gst === '' || gst === null || gst === undefined ? 18 : Number(gst);
    if (!Number.isFinite(gstPct) || gstPct < 0 || gstPct > 28) throw new ValidationError({ gst: 'GST % between 0 and 28' });
    const amt = fee === '' || fee === null || fee === undefined ? 0 : Number(fee);
    if (!Number.isFinite(amt) || amt < 0 || amt > 100000) throw new ValidationError({ fee: 'Enter the fee in rupees, or 0 for no fee' });
    const vpa = String(upi || '').trim();
    if (vpa && !/^[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}$/.test(vpa)) throw new ValidationError({ upi: 'Enter a UPI ID like name@bank' });
    if (amt > 0 && !vpa) throw new ValidationError({ upi: 'Add the UPI ID the fee is paid to' });
    const list = [...new Set(String(Array.isArray(notify) ? notify.join(',') : notify || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
    const bad = list.filter((x) => !EMAIL_RE.test(x));
    if (bad.length) throw new ValidationError({ notify: `Not an email address: ${bad.join(', ')}` });
    if (list.length > 10) throw new ValidationError({ notify: 'Up to 10 addresses' });
    if (on && !list.length) throw new ValidationError({ notify: 'Add at least one address for the copies (for example your RMA mailbox)' });
    // Website help page "Book service" bookings: their own addresses (e.g. jagdish@ or support@). Empty = the copies list above.
    const help = helpTo === undefined ? null : [...new Set(String(Array.isArray(helpTo) ? helpTo.join(',') : helpTo || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
    if (help) {
      const badH = help.filter((x) => !EMAIL_RE.test(x));
      if (badH.length) throw new ValidationError({ helpTo: `Not an email address: ${badH.join(', ')}` });
      if (help.length > 5) throw new ValidationError({ helpTo: 'Up to 5 addresses' });
    }
    if (on && !this.bulkOn()) throw err(409, 'Customer requests arrive as draft RMAs, so switch on "Bulk RMA from photos" first (Automations).');
    const set = (k, v) => this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `repair:${k}`, v);
    set('on', on ? '1' : '0'); set('notify', list.join(',')); if (help) set('help_to', help.join(',')); set('promo', String(promo || '').trim().slice(0, 200));
    set('fee', String(Math.round(amt))); set('gst', String(gstPct)); set('upi', vpa); set('payee', String(payee || '').trim().slice(0, 60));
    if (verify !== undefined) set('verify', verify ? '1' : '0');
    if (siteOnly !== undefined) set('site_only', siteOnly ? '1' : '0');
    if (video !== undefined) set('video', vid);
    if (siteUrl !== undefined) set('site_url', su);
    if (sites !== undefined) set('sites', hosts.join(','));
    set('bank', String(bank || '').trim().slice(0, 300)); if (feeNote !== undefined) set('fee_note', String(feeNote || '').trim().slice(0, 300));
    this.audit(user, 'repair_page_settings', 'settings', null, { on: !!on, notify: list, fee: Math.round(amt), upi: vpa ? 'set' : '' });
    return this.repairSettings();
  },

  // Home company only: switch the page on once with the defaults from env REPAIR_HOME_DEFAULTS.
  // Runs only while no repair setting has ever been saved, so an Admin's later choice (even "off") always wins.
  repairSeed({ defaults, patch } = {}) {
    const seeded = this.repairSeedDefaults(defaults);
    // A one-time change for the home company (env REPAIR_HOME_PATCH with an "id"), e.g. switching the fee off. Runs after the first seed.
    if (patch) {
      let pt = null; try { pt = JSON.parse(patch); } catch { pt = null; }
      if (pt?.id && this.one("SELECT value FROM meta WHERE key = 'repair:patch'")?.value !== String(pt.id)) {
        const set = (k, v) => this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', k, v);
        if (pt.fee !== undefined) set('repair:fee', String(Math.max(0, Math.round(Number(pt.fee) || 0))));
        if (pt.video !== undefined) set('repair:video', youtubeId(pt.video));
        if (pt.helpTo !== undefined) set('repair:help_to', String(pt.helpTo).split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter((x) => EMAIL_RE.test(x)).slice(0, 5).join(','));
        set('repair:patch', String(pt.id));
        this.audit(null, 'repair_page_settings', 'settings', null, { patch: pt.id, fee: pt.fee, by: 'home company update' });
      }
    }
    return seeded;
  },
  repairSeedDefaults(defaults) {
    if (this.one("SELECT value FROM meta WHERE key = 'repair:on'")) return { seeded: false };
    let d = {};
    try { d = JSON.parse(defaults || '{}') || {}; } catch { return { seeded: false }; }
    const notify = [...new Set(String(d.notify || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter((x) => EMAIL_RE.test(x)))].slice(0, 10);
    const vpa = /^[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}$/.test(String(d.upi || '')) ? String(d.upi) : '';
    const fee = vpa ? Math.max(0, Math.min(100000, Math.round(Number(d.fee) || 0))) : 0;
    const gst = Number.isFinite(Number(d.gst)) && Number(d.gst) >= 0 && Number(d.gst) <= 28 ? Number(d.gst) : 18;
    if (!notify.length) return { seeded: false };
    const set = (k, v) => this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', k, v);
    if (!this.bulkOn()) set('set:bulk_photos', '1');
    set('repair:notify', notify.join(',')); set('repair:fee', String(fee)); set('repair:gst', String(gst));
    set('repair:upi', vpa); set('repair:payee', String(d.payee || '').slice(0, 60));
    set('repair:on', '1');
    this.audit(null, 'repair_page_settings', 'settings', null, { on: true, notify, fee, upi: vpa ? 'set' : '', by: 'default for home company' });
    return { seeded: true };
  },

  // ---------- public (no login; reached only through the worker's /api/repair/* routes) ----------
  repairOpen() {
    return this.repairCfg().on && this.bulkOn();
  },
  repairInfo() {
    const c = this.repairCfg();
    const open = this.repairOpen();
    const own = c.siteUrl ? [String(c.siteUrl).replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '').toLowerCase()] : [];
    return { open, verify: c.verify, ...(open && c.video ? { video: c.video } : {}), ...(open && c.siteOnly && c.siteUrl ? { siteOnly: true, siteUrl: c.siteUrl, sites: [...new Set([...own, ...String(c.sites || '').split(',').filter(Boolean)])] } : {}),
      ...(open && c.fee > 0 && c.upi ? { fee: c.fee, gst: c.gst, upi: c.upi, payee: c.payee, bank: c.bank, feeNote: c.feeNote } : {}) };
  },
  async repairCodeMake({ email, serial }) {
    if (!this.repairOpen()) throw err(403, 'This page is not available.');
    migrateRepair(this.sql);
    const e = String(email || '').trim().toLowerCase();
    const errors = {};
    if (serial !== undefined && !serialOk(serial)) errors.serial = 'Type the serial number from the printer label (letters and numbers only)';
    if (!EMAIL_RE.test(e) || e.length > 200) errors.email = 'Enter a valid email address';
    if (Object.keys(errors).length) throw new ValidationError(errors);
    const now = Date.now();
    const row = this.one('SELECT * FROM repair_codes WHERE email = ?', e);
    const sends = (() => { try { return JSON.parse(row?.sends || '[]').filter((t) => now - t < HOUR); } catch { return []; } })();
    if (row && now - row.sent_at < MIN) throw err(429, 'A code was sent less than a minute ago. Check your inbox (and spam), or wait a minute.');
    if (sends.length >= 5) throw err(429, 'Too many codes for this email. Try again in an hour.');
    const code = sixDigits();
    sends.push(now);
    this.sql.exec('INSERT OR REPLACE INTO repair_codes (email, hash, expires, tries, sent_at, sends) VALUES (?, ?, ?, 0, ?, ?)', e, await sha(`${e}:${code}`), now + 15 * MIN, now, JSON.stringify(sends));
    return { code, email: e };
  },
  // Serial first: the code check can come before the name and mobile (sent later with repairProfile).
  async repairStart({ email, code, name, phone, company, problem, serial }) {
    if (!this.repairOpen()) throw err(403, 'This page is not available.');
    migrateRepair(this.sql);
    const e = String(email || '').trim().toLowerCase();
    const errors = {};
    const later = serial !== undefined; // new flow: details after the code
    // Email optional when no code is asked for (serial-first flow); if typed, it must look right.
    const emailOptional = later && !this.repairCfg().verify;
    if (!(emailOptional && !e) && !EMAIL_RE.test(e)) errors.email = 'Enter a valid email address';
    const nm = plain(name, 80); if (!nm && !later) errors.name = 'Enter your name';
    const ph = String(phone || '').replace(/[^\d+]/g, ''); if (ph.replace(/\D/g, '').length < 10 && !later) errors.phone = 'Enter your mobile number';
    const sn = later ? cleanSerialIn(serial) : '';
    if (later && !serialOk(sn)) errors.serial = 'Type the serial number from the printer label (letters and numbers only)';
    // Email code only when the Admin asks for it (Automations → Customer repair page); off by default.
    const needCode = this.repairCfg().verify || !later;
    if (needCode && !/^\d{6}$/.test(String(code || '').trim())) errors.code = 'Enter the 6-digit code from the email';
    if (Object.keys(errors).length) throw new ValidationError(errors);
    if (needCode) {
      const row = this.one('SELECT * FROM repair_codes WHERE email = ?', e);
      if (!row || row.expires < Date.now()) throw new ValidationError({ code: 'The code has expired. Send a new one.' });
      if (row.tries >= 5) throw new ValidationError({ code: 'Too many wrong codes. Send a new one.' });
      if (row.hash !== await sha(`${e}:${String(code).trim()}`)) {
        this.sql.exec('UPDATE repair_codes SET tries = tries + 1 WHERE email = ?', e);
        throw new ValidationError({ code: 'That code is not right. Check the latest email.' });
      }
      this.sql.exec('DELETE FROM repair_codes WHERE email = ?', e);
    }
    const token = randomToken();
    const now = Date.now();
    this.sql.exec('INSERT INTO repair_sessions (token_hash, email, name, phone, company, problem, created_at, expires, serial) VALUES (?,?,?,?,?,?,?,?,?)',
      await sha(token), e, nm || null, ph.slice(0, 20) || null, plain(company, 120) || null, plain(problem, 500) || null, now, now + SESSION_MS, sn || null);
    this.sql.exec('DELETE FROM repair_sessions WHERE expires < ?', now - DAY);
    if (!later) return { token, expiresIn: SESSION_MS };
    return { token, expiresIn: SESSION_MS, serial: sn, cover: this.repairCover(sn), prefill: this.repairPrefill(sn, e) };
  },
  // Company details for a printer found in our records - only when the verified email belongs to that customer
  // (same address, or same company domain), so typing someone else's serial never shows who bought it.
  repairPrefill(serial, email) {
    const n = snNorm(serial);
    let name = null;
    const { device } = this.cpFindSerial(null, { sn: serial, loose: false });
    if (device?.customer_name) name = device.customer_name;
    if (!name && this.one("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'sales_serials'")) {
      name = this.one('SELECT customer_name FROM sales_serials WHERE serial_norm = ?', n)?.customer_name || null;
    }
    if (!name) return { found: !!device, match: false };
    const cust = this.one("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'customers'")
      ? this.one('SELECT * FROM customers WHERE name = ? COLLATE NOCASE', name) : null;
    const mails = String(cust?.email || '').toLowerCase().split(/[,;\s]+/).filter((x) => EMAIL_RE.test(x));
    const dom = (x) => x.split('@')[1] || '';
    const ed = dom(email);
    const ok = mails.includes(email) || (ed && !PUBLIC_MAIL.has(ed) && mails.some((m) => dom(m) === ed));
    // Printer found: the company is filled in. The contact person and phone only for the customer's own email.
    const city = cust?.city || device?.customer_city || '';
    if (!ok) return { found: true, match: true, company: name, contact: '', phone: '', city, state: cust?.state || '' };
    return { found: true, match: true, company: cust.name, contact: cust.contact_name || '', phone: cust.phone || '', city,
      gstin: cust.gstin || '', address: cust.address || '', state: cust.state || '', pin: cust.postal || '' };
  },
  async repairProfile({ token, name, phone, company, problem, email, gstin, address, city, state, pin, consent }) {
    const s = await this.repairSession(token);
    const errors = {};
    const gst = String(gstin || '').toUpperCase().replace(/\s+/g, '');
    if (gst && !GSTIN_RE.test(gst)) errors.gstin = 'GSTIN should be 15 characters, like 07ABCDE1234F1Z5';
    const pc = String(pin || '').replace(/\D/g, '');
    if (!/^[1-9]\d{5}$/.test(pc)) errors.pin = 'Enter the 6-digit PIN code';
    const ct = plain(city, 60); if (!ct) errors.city = 'Enter your city';
    if (!plain(company, 120)) errors.company = 'Enter your company name';
    const em = String(email ?? s.email ?? '').trim().toLowerCase();
    if (em && !EMAIL_RE.test(em)) errors.email = 'Enter a valid email address';
    const nm = plain(name, 80); if (!nm) errors.name = 'Enter your name';
    const ph = String(phone || '').replace(/[^\d+]/g, ''); if (ph.replace(/\D/g, '').length < 10) errors.phone = 'Enter your mobile number';
    if (Object.keys(errors).length) throw new ValidationError(errors);
    const st = plain(state, 40) || (gst ? GST_STATE[gst.slice(0, 2)] || '' : '');
    this.sql.exec(`UPDATE repair_sessions SET name = ?, phone = ?, company = ?, problem = ?, email = ?, gstin = ?, address = ?, city = ?, state = ?, pin = ?, consent = ?
      WHERE token_hash = ?`, nm, ph.slice(0, 20), plain(company, 120) || null, plain(problem, 500) || null, em, gst || null, plain(address, 300) || null,
    ct, st || null, pc, consent ? new Date().toISOString() : null, s.token_hash);
    return { ok: true };
  },
  async repairSession(token) {
    if (!this.repairOpen()) throw err(403, 'This page is not available.');
    migrateRepair(this.sql);
    const s = token ? this.one('SELECT * FROM repair_sessions WHERE token_hash = ?', await sha(token)) : null;
    if (!s || s.expires < Date.now()) throw err(401, 'Your upload session has ended. Start again (it lasts 3 hours).');
    if (s.submitted_ref) throw err(409, `This request was already sent (${s.submitted_ref}). Start again to send more printers.`);
    return s;
  },
  async repairFilePut({ token, group, name, mime, size, r2Id, bytes }) {
    const s = await this.repairSession(token);
    const grp = String(group || '').trim().slice(0, 60);
    if (!grp) throw new ValidationError({ file: 'Missing printer group' });
    const n = this.one('SELECT COUNT(*) AS n FROM repair_files WHERE token_hash = ?', s.token_hash).n;
    if (n >= REPAIR_MAX_FILES) throw new ValidationError({ file: `At most ${REPAIR_MAX_FILES} photos in one request` });
    const groups = this.all('SELECT DISTINCT grp FROM repair_files WHERE token_hash = ?', s.token_hash).map((r) => r.grp);
    if (!groups.includes(grp) && groups.length >= REPAIR_MAX_GROUPS) throw new ValidationError({ file: `At most ${REPAIR_MAX_GROUPS} printers in one request` });
    const inGroup = this.one('SELECT COUNT(*) AS n FROM repair_files WHERE token_hash = ? AND grp = ?', s.token_hash, grp).n;
    if (inGroup >= DRAFT_MAX_PHOTOS) throw new ValidationError({ file: `At most ${DRAFT_MAX_PHOTOS} photos for one printer` });
    const id = r2Id || crypto.randomUUID();
    this.sql.exec('INSERT INTO repair_files (id, token_hash, grp, name, mime, size, store, seq, added_at) VALUES (?,?,?,?,?,?,?,?,?)',
      id, s.token_hash, grp, (plain(name, 120) || 'photo.jpg'), mime, size, r2Id ? 'r2' : 'db', inGroup + 1, Date.now());
    if (!r2Id && bytes) this.storeBytes(id, bytes);
    return { id };
  },
  async repairGroupFiles({ token, group }) {
    const s = await this.repairSession(token);
    const files = this.all('SELECT id, name, mime, size, store FROM repair_files WHERE token_hash = ? AND grp = ? ORDER BY seq', s.token_hash, String(group || ''));
    return { files: files.map((f) => ({ ...f, bytes: f.store === 'db' ? this.readBytes(f.id, f.size) : null })) };
  },
  // Status of one serial for the customer: covered / warranty / ended / not found. Never the buyer's name.
  repairCover(serial) {
    const sn = String(serial || '').trim();
    if (snNorm(sn).length < 5) return { kind: 'unknown', text: 'Serial number needed' };
    const { device } = this.cpFindSerial(null, { sn, loose: false });
    // Company and cover period are shown with each serial (one customer may send printers that belong to different companies).
    if (device) {
      const base = { model: device.printer_model || null, company: device.customer_name || null, type: device.care_pack_type || 'Care pack',
        from: device.cover_from || null, to: device.warranty_end || null };
      return device.expired ? { kind: 'ended', text: `Care pack ended ${dmy(device.warranty_end)} · chargeable`, ...base }
        : { kind: 'covered', text: `Care pack till ${dmy(device.warranty_end)}`, ...base };
    }
    const has = this.one("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'sales_serials'");
    const sale = has ? this.one('SELECT * FROM sales_serials WHERE serial_norm = ?', snNorm(sn)) : null;
    if (sale) {
      const c = standardCover(this.wrCfg().rules, sale, { faulty_part: 'Other' });
      const base = { model: null, company: sale.customer_name || null, type: 'Standard warranty', from: sale.invoice_date || null, to: c.end || null };
      return today() > c.end ? { kind: 'ended', text: `Bought from us · warranty ended ${dmy(c.end)} · chargeable`, ...base }
        : { kind: 'warranty', text: `Bought from us · in warranty till ${dmy(c.end)}`, ...base };
    }
    return { kind: 'notfound', text: 'Not found in our records · our team will check' };
    function today() { return istToday(); }
  },
  async repairGroupSave({ token, group, result }) {
    const s = await this.repairSession(token);
    const r = { ...(result || {}) };
    r.cover = this.repairCover(r.serial);
    this.sql.exec('INSERT OR REPLACE INTO repair_groups (token_hash, grp, result) VALUES (?, ?, ?)', s.token_hash, String(group || ''), JSON.stringify(r));
    return r;
  },
  async repairCheck({ token, serial }) {
    await this.repairSession(token);
    if (!serialOk(serial)) return { kind: 'unknown', text: 'Letters and numbers only' };
    return this.repairCover(serial);
  },
  // Send: one draft per printer (photos move onto the draft), a request number, and what the emails need.
  async repairSubmit({ token, items, payment = {} }) {
    const s = await this.repairSession(token);
    if (!s.name || String(s.phone || '').replace(/\D/g, '').length < 10) throw new ValidationError({ items: 'Go back and add your name and mobile number' });
    this.draftsReady(); migrateRepair(this.sql);
    if (!Array.isArray(items) || !items.length) throw new ValidationError({ items: 'Add at least one printer' });
    if (items.length > REPAIR_MAX_GROUPS) throw new ValidationError({ items: `At most ${REPAIR_MAX_GROUPS} printers in one request` });
    const seen = new Set();
    const clean = items.map((it, i) => {
      const sn = cleanSerialIn(it?.serial);
      if (!serialOk(sn)) throw new ValidationError({ items: `Printer ${i + 1}: type the serial number (letters and numbers only)` });
      if (seen.has(snNorm(sn))) throw new ValidationError({ items: `Serial ${sn} is in the list twice` });
      seen.add(snNorm(sn));
      return { sn, group: String(it?.group || '').slice(0, 60) };
    });
    // Processing fee for printers not bought from this company (when set): a UTR or a payment screenshot is needed.
    const cfg0 = this.repairCfg();
    // Fee per printer plus GST, in rupees with paise (e.g. ₹100 + 18% = ₹118.00).
    const feeEach = cfg0.fee > 0 && cfg0.upi ? Math.round(cfg0.fee * (100 + cfg0.gst)) / 100 : 0;
    const strangers = clean.filter((it) => this.repairCover(it.sn).kind === 'notfound');
    const feeTotal = Math.round(feeEach * strangers.length * 100) / 100;
    const utr = String(payment?.utr || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 30);
    const shots = feeTotal ? this.all("SELECT * FROM repair_files WHERE token_hash = ? AND grp = '_payment' ORDER BY seq", s.token_hash) : [];
    if (feeTotal && !utr && !shots.length) throw new ValidationError({ payment: `Pay the processing fee of ₹${feeTotal} and enter the UTR number, or upload the payment screenshot` });
    if (utr && utr.length < 6) throw new ValidationError({ payment: 'The UTR / reference number looks too short' });
    if (this.one('SELECT COUNT(*) AS n FROM rma_drafts').n + clean.length > 500) throw err(503, 'We cannot take more requests right now. Please email or call us.');
    const now = Date.now();
    const yymm = new Date(now + 5.5 * HOUR).toISOString().slice(2, 7).replace('-', '');
    const nth = this.one('SELECT COUNT(*) AS n FROM repair_requests WHERE ref LIKE ?', `REQ-${yymm}-%`).n + 1;
    const ref = `REQ-${yymm}-${String(nth).padStart(4, '0')}`;
    const part = partFromWords(s.problem);
    const out = [];
    for (const it of clean) {
      const g = it.group ? JSON.parse(this.one('SELECT result FROM repair_groups WHERE token_hash = ? AND grp = ?', s.token_hash, it.group)?.result || '{}') : {};
      const cover = this.repairCover(it.sn);
      const flags = [];
      if (cover.kind === 'notfound') flags.push('Serial not found in sales invoices or care packs');
      if (cover.kind === 'ended') flags.push('Warranty / care pack ended');
      if (g.nameSerial && snNorm(g.nameSerial) !== snNorm(it.sn)) flags.push(`ZIP named ${g.nameSerial}`);
      if (g.readSerial && snNorm(g.readSerial) !== snNorm(it.sn)) flags.push(`Label read as ${g.readSerial}`);
      if (it.group && !g.hasConfig) flags.push('No configuration page found');
      const payHere = feeEach && cover.kind === 'notfound';
      if (payHere) flags.push(`Fee ₹${feeEach}: confirm payment${utr ? ` (UTR ${utr})` : ''}${shots.length ? ' · screenshot attached' : ''} before accepting`);
      this.sql.exec(`INSERT INTO rma_drafts (printer_sn, printer_sn_norm, faulty_part, source_name, config_json, created_at, created_by, updated_at, updated_by,
        rq_ref, rq_name, rq_email, rq_phone, rq_company, rq_problem, rq_cover, rq_flags, rq_fee, rq_utr, rq_gstin, rq_address, rq_consent) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      it.sn, snNorm(it.sn), part, `Customer request ${ref}${it.group && it.group !== it.sn ? ` · ${it.group}` : ''}`, g.config ? JSON.stringify(g.config) : null,
      now, `Customer: ${s.name}`, now, `Customer: ${s.name}`, ref, s.name, s.email, s.phone, s.company, s.problem, cover.text, flags.join(' · ') || null,
      payHere ? String(feeEach) : null, payHere ? utr || null : null, s.gstin || null, fullAddress(s) || null, s.consent ? 'yes' : null);
      const draftId = this.one('SELECT last_insert_rowid() AS id').id;
      // Out of cover or not in our records: a paid repair, not a warranty RMA (worker/paidrepairs.js).
      if (cover.kind === 'ended' || cover.kind === 'notfound') this.sql.exec("UPDATE rma_drafts SET route = 'paid' WHERE id = ?", draftId);
      // The payment screenshot goes with the first printer that pays the fee.
      if (payHere && shots.length && !out.some((o) => o.paid)) {
        shots.forEach((f, i) => this.sql.exec('INSERT INTO rma_draft_photos (id, draft_id, name, mime, size, store, seq, added_at) VALUES (?,?,?,?,?,?,?,?)',
          f.id, draftId, `payment-${i + 1}.jpg`, f.mime, f.size, f.store, 900 + i, now));
        this.sql.exec("DELETE FROM repair_files WHERE token_hash = ? AND grp = '_payment'", s.token_hash);
      }
      if (it.group) {
        const files = this.all('SELECT * FROM repair_files WHERE token_hash = ? AND grp = ? ORDER BY seq', s.token_hash, it.group);
        files.forEach((f, i) => {
          this.sql.exec('INSERT INTO rma_draft_photos (id, draft_id, name, mime, size, store, seq, added_at) VALUES (?,?,?,?,?,?,?,?)', f.id, draftId, f.name, f.mime, f.size, f.store, i + 1, now);
        });
        this.sql.exec('DELETE FROM repair_files WHERE token_hash = ? AND grp = ?', s.token_hash, it.group);
      }
      out.push({ serial: it.sn, model: g.model || cover.model || '', status: cover.text, draftId, paid: payHere ? feeEach : 0, route: cover.kind === 'ended' || cover.kind === 'notfound' ? 'paid' : 'rma' });
    }
    this.sql.exec(`INSERT INTO repair_requests (ref, at, email, name, phone, company, problem, printers, serials, gstin, address, city, state, pin, consent)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, ref, now, s.email, s.name, s.phone, s.company, s.problem, out.length, out.map((x) => x.serial).join(','),
    s.gstin || null, s.address || null, s.city || null, s.state || null, s.pin || null, s.consent || null);
    this.sql.exec('UPDATE repair_sessions SET submitted_ref = ? WHERE token_hash = ?', ref, s.token_hash);
    // Photos uploaded but not sent (a printer the customer removed) are dropped.
    const left = this.all('SELECT id, store FROM repair_files WHERE token_hash = ?', s.token_hash);
    for (const f of left) if (f.store === 'db') this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', f.id);
    this.sql.exec('DELETE FROM repair_files WHERE token_hash = ?', s.token_hash);
    this.audit({ name: `Customer: ${s.name}`, email: s.email, role: 'Customer' }, 'repair_request', 'draft', null, { ref, printers: out.length });
    const cfg = this.repairCfg();
    return { ref, printers: out, fee: feeTotal ? { each: feeEach, base: cfg0.fee, gst: cfg0.gst, note: cfg0.feeNote, count: strangers.length, total: feeTotal, utr, screenshot: shots.length > 0 } : null,
      customer: { name: s.name, email: s.email, phone: s.phone, company: s.company, problem: s.problem, gstin: s.gstin || '', address: fullAddress(s), consent: !!s.consent },
      notify: cfg.notify, promo: cfg.promo, r2Dropped: left.filter((f) => f.store === 'r2').map((f) => f.id) };
  },
  // Everyone who sent printers on the repair page, newest first; "updates" = agreed to receive updates and new product launches.
  repairContacts() {
    migrateRepair(this.sql);
    return this.all(`SELECT ref, at, company, gstin, name, phone, email, address, city, state, pin, consent, printers, serials
      FROM repair_requests ORDER BY at DESC LIMIT 5000`);
  },
  // Uploads never sent are cleared after a day (called from the daily job).
  repairPurge() {
    migrateRepair(this.sql);
    const old = this.all('SELECT f.id, f.store FROM repair_files f LEFT JOIN repair_sessions s ON s.token_hash = f.token_hash WHERE s.token_hash IS NULL OR s.expires < ?', Date.now() - DAY);
    for (const f of old) {
      if (f.store === 'db') this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', f.id);
      this.sql.exec('DELETE FROM repair_files WHERE id = ?', f.id);
    }
    this.sql.exec('DELETE FROM repair_groups WHERE token_hash NOT IN (SELECT token_hash FROM repair_sessions)');
    return { r2: old.filter((f) => f.store === 'r2').map((f) => f.id) };
  },
};
