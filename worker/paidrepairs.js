// Paid repairs: out-of-warranty jobs the customer pays for (mixed into the Company Durable Object's prototype).
// Kept apart from warranty RMAs: own numbers (INF-PR-2612-0001), own list, own reports.
//   Checking → estimate sent → customer approval recorded → repair → ready → PI / invoice / payment → delivered
//   (or returned unrepaired). Repair and billing stay locked until the approval is recorded.
// The printer's serial ties the jobs together: a printer already known here (earlier paid repair, care pack, Zoho sales
// invoice) is not added again, the new repair is added to its record.
// Website repair requests for printers out of cover arrive as rows of rma_drafts with route = 'paid' (worker/repair.js).
// Tables are created on first use; nothing existing is changed.
import { ValidationError } from './validate.js';
import { useZohoDev } from './zoho.js';
import { makeTrackToken } from './track.js';

export const PAID_FLOW = ['CHECK', 'ESTIMATE', 'REPAIR', 'READY', 'DELIVERED'];
export const PAID_STATUS = { CHECK: 'Checking', ESTIMATE: 'Waiting for approval', REPAIR: 'In repair', READY: 'Ready to deliver', DELIVERED: 'Delivered', DECLINED: 'Returned unrepaired' };
export const PAID_SOURCES = { rma: 'Raise an RMA page', walk: 'Walk-in or phone', staff: 'Warranty over on New RMA' };
export const PAID_APPROVALS = ['Purchase order', 'Email reply', 'WhatsApp message', 'Signed in the office'];
export const PAID_MODES = ['UPI', 'Bank transfer', 'Cash', 'Cheque', 'TDS deducted'];
export const PAID_GST = 18;
const MAX_LINES = 30;
const MAX_PHOTOS = 40;
const SAC_REPAIR = '998713'; // maintenance and repair of computers and peripherals

const err = (status, message, extra) => Object.assign(new Error(message), { status, extra });
const snNorm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const clean = (s, max = 200) => String(s ?? '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().replace(/\s+/g, ' ').slice(0, max);
const long = (s, max = 1000) => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

// GST state number → [state, Zoho Books state code]
export const STATES = {
  '01': ['Jammu and Kashmir', 'JK'], '02': ['Himachal Pradesh', 'HP'], '03': ['Punjab', 'PB'], '04': ['Chandigarh', 'CH'], '05': ['Uttarakhand', 'UK'], '06': ['Haryana', 'HR'],
  '07': ['Delhi', 'DL'], '08': ['Rajasthan', 'RJ'], '09': ['Uttar Pradesh', 'UP'], 10: ['Bihar', 'BR'], 11: ['Sikkim', 'SK'], 12: ['Arunachal Pradesh', 'AR'], 13: ['Nagaland', 'NL'],
  14: ['Manipur', 'MN'], 15: ['Mizoram', 'MZ'], 16: ['Tripura', 'TR'], 17: ['Meghalaya', 'ML'], 18: ['Assam', 'AS'], 19: ['West Bengal', 'WB'], 20: ['Jharkhand', 'JH'], 21: ['Odisha', 'OD'],
  22: ['Chhattisgarh', 'CG'], 23: ['Madhya Pradesh', 'MP'], 24: ['Gujarat', 'GJ'], 26: ['Dadra and Nagar Haveli and Daman and Diu', 'DN'], 27: ['Maharashtra', 'MH'], 29: ['Karnataka', 'KA'],
  30: ['Goa', 'GA'], 31: ['Lakshadweep', 'LD'], 32: ['Kerala', 'KL'], 33: ['Tamil Nadu', 'TN'], 34: ['Puducherry', 'PY'], 35: ['Andaman and Nicobar Islands', 'AN'], 36: ['Telangana', 'TS'],
  37: ['Andhra Pradesh', 'AD'], 38: ['Ladakh', 'LA'],
};
const stateByName = (name) => {
  const k = String(name || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '').replace(/^newdelhi$/, 'delhi').replace(/^orissa$/, 'odisha').replace(/^uttaranchal$/, 'uttarakhand').replace(/^pondicherry$/, 'puducherry');
  const hit = Object.entries(STATES).find(([, [n]]) => n.toLowerCase().replace(/[^a-z]/g, '') === k);
  return hit ? { gst: hit[0], name: hit[1][0], code: hit[1][1] } : null;
};
// A real GSTIN: right shape, a state that exists, and the last character is its check digit (catches typing mistakes).
const CH = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export function gstinCheck(v) {
  const g = String(v || '').toUpperCase().replace(/\s+/g, '');
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z][A-Z][0-9A-Z]$/.test(g)) return { gstin: g, ok: false, problem: 'GSTIN should be 15 characters, like 07ABCDE1234F1Z5' };
  const st = STATES[g.slice(0, 2)];
  if (!st) return { gstin: g, ok: false, problem: `${g.slice(0, 2)} is not a state number. Check the first two digits.` };
  let sum = 0;
  for (let i = 0; i < 14; i++) { const p = CH.indexOf(g[i]) * (i % 2 ? 2 : 1); sum += Math.floor(p / 36) + (p % 36); }
  if (CH[(36 - (sum % 36)) % 36] !== g[14]) return { gstin: g, ok: false, problem: 'This GSTIN has a typing mistake: its last character does not match the rest.' };
  return { gstin: g, ok: true, state: st[0], stateCode: st[1] };
}
const dateOf = (v, field, errors, { max = today() } = {}) => {
  const d = String(v || '').trim() || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) errors[field] = 'Choose a date';
  else if (d > max) errors[field] = 'The date is in the future';
  return d;
};
const stop = (errors) => { if (Object.keys(errors).length) throw new ValidationError(errors); };

// Money of one job. Before the PI the total is the estimate (or the final amount) plus GST, in whole rupees; once a PI
// is made in Zoho, its own total is used.
export function paidMoney(j, lines, payments) {
  const base = r2(lines.reduce((s, l) => s + r2(l.qty * l.rate), 0));
  const sub = j.final_amount === null || j.final_amount === undefined ? base : Number(j.final_amount);
  const withGst = (n) => Math.round(n * (100 + PAID_GST) / 100);
  const total = j.pi_total ? Number(j.pi_total) : withGst(sub);
  const paid = r2(payments.reduce((s, p) => s + Number(p.amount), 0));
  return { base, estTotal: withGst(base), sub, total, gst: r2(total - sub), paid, left: Math.max(0, r2(total - paid)), due: j.inv_no ? Math.max(0, r2(total - paid)) : 0 };
}

export const paidMethods = {
  paidReady() {
    if (this._paidReady) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS paid_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, job_no TEXT NOT NULL UNIQUE, opened_on TEXT NOT NULL, src TEXT NOT NULL, req_ref TEXT,
      customer TEXT NOT NULL, person TEXT, phone TEXT, email TEXT, gstin TEXT, address TEXT, city TEXT, state TEXT, pin TEXT, zoho_customer_id TEXT,
      model TEXT, sn TEXT NOT NULL, sn_norm TEXT NOT NULL, cover TEXT, problem TEXT, got TEXT, found TEXT, status TEXT NOT NULL DEFAULT 'CHECK',
      est_on TEXT, est_to TEXT, ap_how TEXT, ap_ref TEXT, ap_by TEXT, ap_on TEXT, ap_amount REAL, ready_on TEXT,
      final_amount REAL, higher_ok TEXT, pi_id TEXT, pi_no TEXT, pi_on TEXT, pi_total REAL, inv_no TEXT, inv_on TEXT,
      closed_on TEXT, docket TEXT, decline_why TEXT, track_token TEXT,
      created_at INTEGER NOT NULL, created_by TEXT, updated_at INTEGER, updated_by TEXT)`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS paid_lines (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL, seq INTEGER NOT NULL, descr TEXT NOT NULL, qty REAL NOT NULL, rate REAL NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS paid_acts (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL, on_date TEXT NOT NULL, what TEXT NOT NULL, at INTEGER NOT NULL, by_name TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS paid_payments (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL, amount REAL NOT NULL, mode TEXT NOT NULL, ref TEXT, on_date TEXT NOT NULL, at INTEGER NOT NULL, by_name TEXT)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS paid_photos (id TEXT PRIMARY KEY, job_id INTEGER NOT NULL, name TEXT, mime TEXT NOT NULL, size INTEGER NOT NULL, store TEXT NOT NULL,
      added_at INTEGER NOT NULL, added_by TEXT)`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS paid_events (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL, at INTEGER NOT NULL, by_name TEXT, action TEXT NOT NULL, detail TEXT)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS paid_jobs_sn ON paid_jobs(sn_norm)');
    this.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS paid_jobs_track ON paid_jobs(track_token)');
    for (const t of ['lines', 'acts', 'payments', 'photos', 'events']) this.sql.exec(`CREATE INDEX IF NOT EXISTS paid_${t}_job ON paid_${t}(job_id)`);
    this._paidReady = true;
  },
  paidHasTable(name) { return !!this.one("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name); },
  paidRow(id) {
    this.paidReady();
    const j = this.one('SELECT * FROM paid_jobs WHERE id = ?', Number(id) || 0);
    if (!j) throw err(404, 'This paid repair was not found.');
    return j;
  },
  paidEvent(id, user, action, detail) {
    this.sql.exec('INSERT INTO paid_events (job_id, at, by_name, action, detail) VALUES (?,?,?,?,?)', id, Date.now(), user?.name || 'System', action, detail ? String(detail).slice(0, 500) : null);
  },
  paidSet(id, user, set) {
    const all = { ...set, updated_at: Date.now(), updated_by: user?.name || 'System' };
    const k = Object.keys(all);
    this.sql.exec(`UPDATE paid_jobs SET ${k.map((x) => `${x} = ?`).join(', ')} WHERE id = ?`, ...k.map((x) => all[x]), id);
  },
  nextPaidNo(prefix, on) {
    const ym = on.slice(2, 4) + on.slice(5, 7);
    const key = `seq:paid:${ym}`;
    let n = Number(this.one('SELECT value FROM meta WHERE key = ?', key)?.value || 0);
    let no;
    do { n++; no = `${prefix}-PR-${ym}-${String(n).padStart(4, '0')}`; } while (this.one('SELECT 1 AS x FROM paid_jobs WHERE job_no = ?', no));
    this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, String(n));
    return no;
  },

  // ---------- Views ----------
  // Several jobs with their lines, work done and payments, in as few queries as possible.
  paidFull(rows) {
    if (!rows.length) return [];
    const by = (table, order) => {
      const m = new Map();
      const few = rows.length <= 50;
      const list = few ? this.all(`SELECT * FROM ${table} WHERE job_id IN (${rows.map(() => '?').join(',')}) ORDER BY ${order}`, ...rows.map((r) => r.id)) : this.all(`SELECT * FROM ${table} ORDER BY ${order}`);
      for (const x of list) { if (!m.has(x.job_id)) m.set(x.job_id, []); m.get(x.job_id).push(x); }
      return m;
    };
    const lines = by('paid_lines', 'seq'); const acts = by('paid_acts', 'on_date, id'); const pays = by('paid_payments', 'on_date, id');
    return rows.map((j) => {
      const l = lines.get(j.id) || []; const p = pays.get(j.id) || [];
      return { ...j, track_token: undefined, status_label: PAID_STATUS[j.status], src_label: PAID_SOURCES[j.src] || j.src, lines: l, acts: acts.get(j.id) || [], payments: p, money: paidMoney(j, l, p) };
    });
  },
  paidList(user, { q = '' } = {}) {
    this.paidReady();
    const k = clean(q, 80).toLowerCase();
    const rows = this.all('SELECT * FROM paid_jobs ORDER BY id DESC LIMIT 5000')
      .filter((j) => !k || [j.job_no, j.customer, j.sn, j.model, j.inv_no, j.pi_no, j.person, j.phone, j.req_ref].join(' ').toLowerCase().includes(k) || (snNorm(k).length > 2 && j.sn_norm.includes(snNorm(k))));
    return { rows: this.paidFull(rows), requests: this.paidRequestCount(), statuses: PAID_STATUS };
  },
  paidGet(user, { id }) {
    const [job] = this.paidFull([this.paidRow(id)]);
    return {
      job, photos: this.all('SELECT id, name, mime, size, added_at, added_by FROM paid_photos WHERE job_id = ? ORDER BY added_at, id', job.id),
      events: this.all('SELECT * FROM paid_events WHERE job_id = ? ORDER BY id DESC', job.id),
      earlier: this.one('SELECT COUNT(*) AS n FROM paid_jobs WHERE sn_norm = ? AND id != ?', job.sn_norm, job.id).n,
      approvals: PAID_APPROVALS, modes: PAID_MODES, gst: PAID_GST,
    };
  },
  // Everything the reports need. The screen sorts it into the summary and the months.
  paidReport() {
    this.paidReady();
    return { rows: this.paidFull(this.all('SELECT * FROM paid_jobs ORDER BY opened_on DESC, id DESC LIMIT 5000')), statuses: PAID_STATUS };
  },

  // ---------- The printer ----------
  // Where we know a serial from: earlier paid repairs, a care pack, or a Zoho sales invoice.
  paidOrigin(sn) {
    this.paidReady();
    const n = snNorm(sn);
    const sale = this.paidHasTable('sales_serials') ? this.one('SELECT * FROM sales_serials WHERE serial_norm = ?', n) : null;
    let device = null;
    try { device = this.cpFindSerial(null, { sn, loose: false }).device || null; } catch { /* care packs off */ }
    const first = this.one('SELECT id, job_no, opened_on FROM paid_jobs WHERE sn_norm = ? ORDER BY id LIMIT 1', n);
    const ticket = this.one("SELECT ticket_no, created_at, printer_model, customer_company FROM tickets WHERE REPLACE(REPLACE(REPLACE(printer_sn_norm, '-', ''), '/', ''), '.', '') = ? ORDER BY created_at DESC LIMIT 1", n);
    const from = sale ? { kind: 'invoice', text: `Sales invoice ${sale.invoice_no || ''}`.trim(), date: sale.invoice_date }
      : device ? { kind: 'carepack', text: `Care pack${device.invoice_number ? `, invoice ${device.invoice_number}` : ''}`, date: device.invoice_date || device.cover_from || null }
        : first ? { kind: 'paid', text: `Paid repair ${first.job_no}`, date: first.opened_on }
          : ticket ? { kind: 'rma', text: `Warranty RMA ${ticket.ticket_no}`, date: new Date(ticket.created_at + 5.5 * 3600e3).toISOString().slice(0, 10) } : null;
    return { sale, device, ticket, from };
  },
  async paidSerial(user, { sn }) {
    const n = snNorm(sn);
    if (n.length < 4) throw new ValidationError({ sn: 'Enter the full serial number' });
    const o = this.paidOrigin(sn);
    const jobs = this.paidFull(this.all('SELECT * FROM paid_jobs WHERE sn_norm = ? ORDER BY id DESC', n));
    const cover = this.repairCover(String(sn).trim());
    const last = jobs[0] || null;
    const name = last?.customer || o.device?.customer_name || o.sale?.customer_name || o.ticket?.customer_company || '';
    let customer = null;
    if (last) customer = { name: last.customer, person: last.person, phone: last.phone, email: last.email, gstin: last.gstin, address: last.address, city: last.city, state: last.state, pin: last.pin, zohoId: last.zoho_customer_id };
    else if (name) {
      customer = this.paidMaster(name) || { name };
      if (!customer.gstin && o.sale?.customer_zoho_id) {
        try { customer = { ...customer, ...this.paidFromZoho(await (await this.paidZoho()).customerGet(o.sale.customer_zoho_id)) }; } catch { /* Zoho not reachable: the name is enough */ }
      }
    }
    return {
      sn: String(sn).trim().toUpperCase(), known: !!o.from, from: o.from, cover, jobs, openJob: jobs.find((j) => !j.closed_on) ? { id: jobs.find((j) => !j.closed_on).id, job_no: jobs.find((j) => !j.closed_on).job_no } : null,
      model: last?.model || o.device?.printer_model || o.ticket?.printer_model || o.sale?.item_name || '', customer,
      rmas: this.one("SELECT COUNT(*) AS n FROM tickets WHERE REPLACE(REPLACE(REPLACE(printer_sn_norm, '-', ''), '/', ''), '.', '') = ?", n).n,
    };
  },
  // One printer's record: every paid repair, and its warranty RMAs marked as such.
  paidPrinter(user, { sn }) {
    const n = snNorm(sn);
    if (n.length < 4) throw new ValidationError({ sn: 'Enter the full serial number' });
    const o = this.paidOrigin(sn);
    const jobs = this.paidFull(this.all('SELECT * FROM paid_jobs WHERE sn_norm = ? ORDER BY id DESC', n));
    const rmas = this.all(`SELECT id, ticket_no, status, faulty_part, failure_description, created_at, closed_at, received_part_sn FROM tickets
      WHERE REPLACE(REPLACE(REPLACE(printer_sn_norm, '-', ''), '/', ''), '.', '') = ? ORDER BY created_at DESC`, n);
    return {
      sn: jobs[0]?.sn || String(sn).trim().toUpperCase(), known: !!o.from, from: o.from, cover: this.repairCover(String(sn).trim()),
      model: jobs[0]?.model || o.device?.printer_model || o.ticket?.printer_model || o.sale?.item_name || '', customer: jobs[0]?.customer || o.device?.customer_name || o.sale?.customer_name || o.ticket?.customer_company || '',
      jobs, rmas: rmas.map((t) => ({ ...t, status_label: this.statusLabel(t.status) })),
    };
  },
  // For the device history screen and its search box.
  paidForSerial(sn) {
    this.paidReady();
    return this.paidFull(this.all('SELECT * FROM paid_jobs WHERE sn_norm = ? ORDER BY id', snNorm(sn)))
      .map((j) => ({ id: j.id, job_no: j.job_no, opened_on: j.opened_on, status: j.status, status_label: j.status_label, customer: j.customer, model: j.model, problem: j.problem, found: j.found,
        parts: j.lines.map((l) => l.descr), acts: j.acts.map((a) => ({ on_date: a.on_date, what: a.what })) }));
  },
  paidSearchSerials(q) {
    this.paidReady();
    const n = snNorm(q);
    return n.length < 3 ? [] : this.all('SELECT sn AS serial, MAX(model) AS model, MAX(customer) AS customer, COUNT(*) AS paid FROM paid_jobs WHERE sn_norm LIKE ? GROUP BY sn_norm ORDER BY MAX(id) DESC LIMIT 30', `%${n}%`);
  },

  // ---------- The customer ----------
  async paidZoho() {
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    return this.zoho();
  },
  paidFromZoho(c) {
    if (!c) return null;
    return { zohoId: c.id, name: c.name, person: c.contactName || '', phone: c.phone || '', email: c.email || '', gstin: c.gstin || '', address: c.address || '', city: c.city || '', state: c.state || '', pin: c.postal || '' };
  },
  paidMaster(name) {
    const c = this.one('SELECT * FROM customers WHERE name = ? COLLATE NOCASE AND active = 1', name);
    return c ? { name: c.name, person: c.contact_name || '', phone: c.phone || '', email: c.email || '', gstin: c.gstin || '', address: c.address || '', city: c.city || '', state: c.state || '', pin: c.postal || '' } : null;
  },
  // Printers we know for a customer, from paid repairs, sales invoices and care packs.
  paidCustomerPrinters({ zohoId, name, gstin }) {
    const out = new Map();
    const add = (sn, model) => { const n = snNorm(sn); if (n && !out.has(n)) out.set(n, { sn, model: model || '' }); };
    for (const j of this.all("SELECT sn, model FROM paid_jobs WHERE (gstin = ? AND gstin != '') OR customer = ? COLLATE NOCASE ORDER BY id DESC LIMIT 100", gstin || '-', name || '-')) add(j.sn, j.model);
    if (this.paidHasTable('sales_serials')) {
      for (const s of this.all('SELECT serial, item_name FROM sales_serials WHERE customer_zoho_id = ? OR customer_name = ? COLLATE NOCASE ORDER BY invoice_date DESC LIMIT 100', zohoId || '-', name || '-')) add(s.serial, s.item_name);
    }
    try {
      for (const d of this.all(`SELECT d.serial_number AS sn, d.original_model AS model FROM cp_devices d JOIN cp_batches b ON b.id = d.batch_id WHERE b.customer_name = ? COLLATE NOCASE LIMIT 100`, name || '-')) add(d.sn, d.model);
    } catch { /* care packs off */ }
    return [...out.values()].slice(0, 60);
  },
  // "Check customer": is this GSTIN an existing customer in Zoho Books? If yes, their details come back.
  async paidCustomer(user, { gstin }) {
    this.paidReady();
    const g = gstinCheck(gstin);
    if (!g.ok) throw new ValidationError({ gstin: g.problem });
    let customer = null; let note = null; let zoho = true;
    try { customer = this.paidFromZoho(await (await this.paidZoho()).customerByGstin(g.gstin)); } catch (e) {
      if (!e.status) throw e;
      zoho = false; note = e.message;
    }
    if (!customer && !zoho) {
      const c = this.one('SELECT name FROM customers WHERE UPPER(gstin) = ? AND active = 1', g.gstin);
      customer = c ? this.paidMaster(c.name) : null;
    }
    // The person who last brought a printer is more useful than an empty contact in Zoho.
    if (customer) {
      const j = this.one("SELECT person, phone, email FROM paid_jobs WHERE gstin = ? ORDER BY id DESC LIMIT 1", g.gstin);
      for (const k of ['person', 'phone', 'email']) if (!customer[k] && j?.[k]) customer[k] = j[k];
    }
    return { gstin: g.gstin, state: g.state, zoho, note, found: !!customer, customer, printers: customer ? this.paidCustomerPrinters({ zohoId: customer.zohoId, name: customer.name, gstin: g.gstin }) : [] };
  },

  // ---------- Requests from the website ----------
  paidRequestCount() {
    this.draftsReady();
    return this.one("SELECT COUNT(*) AS n FROM rma_drafts WHERE route = 'paid'").n;
  },
  paidRequests() {
    this.draftsReady(); this.paidReady();
    const reqs = this.paidHasTable('repair_requests');
    return {
      rows: this.all("SELECT * FROM rma_drafts WHERE route = 'paid' ORDER BY created_at DESC, id DESC LIMIT 500").map((d) => {
        const rq = reqs && d.rq_ref ? this.one('SELECT * FROM repair_requests WHERE ref = ?', d.rq_ref) : null;
        const cover = this.repairCover(d.printer_sn);
        return { id: d.id, ref: d.rq_ref, at: d.created_at, customer: d.rq_company || d.rq_name || '', person: d.rq_name || '', phone: d.rq_phone || '', email: d.rq_email || '', gstin: d.rq_gstin || '', city: rq?.city || '',
          sn: d.printer_sn, model: cover.model || '', problem: d.rq_problem || '', cover, flags: d.rq_flags || '', fee: d.rq_fee || null, utr: d.rq_utr || null,
          photos: this.all('SELECT id, name FROM rma_draft_photos WHERE draft_id = ? ORDER BY seq', d.id) };
      }),
    };
  },
  paidToDraft(user, { id }) {
    this.draftsReady();
    const d = this.draftRow(id);
    this.sql.exec('UPDATE rma_drafts SET route = NULL, updated_at = ?, updated_by = ? WHERE id = ?', Date.now(), user.name, d.id);
    this.audit(user, 'to_draft_rma', 'draft', d.id, { serial: d.printer_sn, ref: d.rq_ref });
    return { ok: true };
  },
  // A request (or a draft RMA whose cover turned out to be over) becomes a paid repair; its photos move with it.
  paidAccept(user, { id, model }) {
    this.draftsReady(); this.paidReady();
    const d = this.draftRow(id);
    const rq = d.rq_ref && this.paidHasTable('repair_requests') ? this.one('SELECT * FROM repair_requests WHERE ref = ?', d.rq_ref) : null;
    const o = this.paidOrigin(d.printer_sn);
    const known = o.device?.customer_name || o.sale?.customer_name || '';
    const m = this.paidMaster(d.rq_company || known) || {};
    const job = this.paidInsert(user, {
      src: d.rq_ref ? 'rma' : 'staff', req_ref: d.rq_ref || null, customer: d.rq_company || known || d.rq_name || 'Customer name to be added',
      person: d.rq_name || m.person || '', phone: d.rq_phone || m.phone || '', email: d.rq_email || m.email || '', gstin: d.rq_gstin || m.gstin || '',
      address: rq?.address || d.rq_address || m.address || '', city: rq?.city || m.city || '', state: rq?.state || m.state || '', pin: rq?.pin || m.pin || '',
      model: clean(model, 120) || this.repairCover(d.printer_sn).model || o.ticket?.printer_model || o.sale?.item_name || '', sn: d.printer_sn, problem: d.rq_problem || d.faulty_part || '',
    });
    const now = Date.now();
    this.all('SELECT * FROM rma_draft_photos WHERE draft_id = ? ORDER BY seq', d.id).forEach((p, i) => {
      this.sql.exec('INSERT INTO paid_photos (id, job_id, name, mime, size, store, added_at, added_by) VALUES (?,?,?,?,?,?,?,?)', p.id, job.id, p.name, p.mime, p.size, p.store, now + i, d.created_by || user.name);
    });
    this.sql.exec('DELETE FROM rma_draft_photos WHERE draft_id = ?', d.id);
    this.sql.exec('DELETE FROM rma_drafts WHERE id = ?', d.id);
    if (d.rq_fee) this.paidEvent(job.id, user, 'Processing fee to confirm', `₹${d.rq_fee}${d.rq_utr ? `, UTR ${d.rq_utr}` : ', see the screenshot in Photos'}`);
    return { id: job.id, job_no: job.job_no };
  },

  // ---------- Create and edit ----------
  paidFields(b, { sn = true } = {}) {
    const errors = {};
    const v = {
      customer: clean(b.customer, 200), person: clean(b.person, 100), phone: clean(b.phone, 30), email: clean(b.email, 200).toLowerCase(), gstin: '', address: clean(b.address, 400), city: clean(b.city, 80),
      state: clean(b.state, 60), pin: String(b.pin || '').replace(/\D/g, '').slice(0, 6), model: clean(b.model, 120), problem: long(b.problem, 1000), got: clean(b.got, 300),
    };
    if (!v.customer) errors.customer = 'Enter the company';
    if (!v.person) errors.person = 'Enter the contact person';
    if (v.phone.replace(/\D/g, '').length < 8) errors.phone = 'Enter a mobile number';
    if (v.email && !EMAIL_RE.test(v.email)) errors.email = 'Enter a valid email';
    if (v.pin && !/^[1-9]\d{5}$/.test(v.pin)) errors.pin = 'The PIN code has 6 digits';
    if (!v.model) errors.model = 'Enter the model';
    if (!v.problem) errors.problem = 'Write the problem';
    if (String(b.gstin || '').trim()) {
      const g = gstinCheck(b.gstin);
      if (!g.ok) errors.gstin = g.problem;
      v.gstin = g.gstin;
      if (g.ok && !v.state) v.state = g.state;
    }
    if (sn) {
      v.sn = String(b.sn || '').trim().toUpperCase().replace(/\s+/g, '').slice(0, 60);
      if (snNorm(v.sn).length < 4) errors.sn = 'Enter the serial number';
    }
    stop(errors);
    return v;
  },
  paidInsert(user, v) {
    const n = snNorm(v.sn);
    const open = this.one('SELECT id, job_no FROM paid_jobs WHERE sn_norm = ? AND closed_on IS NULL', n);
    if (open) throw err(409, `This printer already has an open paid repair, ${open.job_no}. Add the new problem there.`, { openJob: open.id });
    const known = !!this.paidOrigin(v.sn).from;
    const on = today(); const now = Date.now();
    const no = this.nextPaidNo(user.ticketPrefix || 'INF', on);
    const cover = this.repairCover(v.sn);
    this.sql.exec(`INSERT INTO paid_jobs (job_no, opened_on, src, req_ref, customer, person, phone, email, gstin, address, city, state, pin, zoho_customer_id, model, sn, sn_norm, cover, problem, got, status,
      created_at, created_by, updated_at, updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'CHECK',?,?,?,?)`,
    no, on, PAID_SOURCES[v.src] ? v.src : 'walk', v.req_ref || null, v.customer, v.person || null, v.phone || null, v.email || null, v.gstin || null, v.address || null, v.city || null, v.state || null, v.pin || null,
    v.zohoId || null, v.model || null, v.sn, n, cover.text, v.problem || null, v.got || null, now, user.name, now, user.name);
    const id = this.one('SELECT last_insert_rowid() AS id').id;
    this.paidEvent(id, user, 'Job opened', [PAID_SOURCES[v.src], v.req_ref].filter(Boolean).join(', '));
    this.audit(user, 'create', 'paid_repair', id, { job_no: no, serial: v.sn });
    return { id, job_no: no, known };
  },
  paidCreate(user, { job = {} }) {
    this.paidReady();
    const v = this.paidFields(job);
    const r = this.paidInsert(user, { ...v, src: job.src, zohoId: String(job.zohoId || '').replace(/\D/g, '').slice(0, 30) || null });
    return { ...r, message: r.known ? 'Repair added to this printer\'s record' : 'New printer saved in your records' };
  },
  paidUpdate(user, { id, job = {} }) {
    const j = this.paidRow(id);
    const free = j.status === 'CHECK' && !j.pi_id;
    const v = this.paidFields(job, { sn: free });
    if (j.pi_id && (v.customer !== j.customer || (v.gstin || '') !== (j.gstin || ''))) throw err(409, `The PI ${j.pi_no} is already made for ${j.customer}. The company and GSTIN cannot change now.`);
    if (free) {
      const n = snNorm(v.sn);
      const open = this.one('SELECT job_no FROM paid_jobs WHERE sn_norm = ? AND closed_on IS NULL AND id != ?', n, j.id);
      if (open) throw new ValidationError({ sn: `This serial already has an open paid repair, ${open.job_no}` });
      v.sn_norm = n; v.cover = this.repairCover(v.sn).text;
    }
    // A different company is a different Zoho customer: look it up again when the PI is made.
    if (v.customer !== j.customer || (v.gstin || '') !== (j.gstin || '')) v.zoho_customer_id = null;
    const changed = Object.keys(v).filter((k) => !['sn_norm', 'cover', 'zoho_customer_id'].includes(k) && String(v[k] ?? '') !== String(j[k] ?? ''));
    if (changed.length) {
      this.paidSet(j.id, user, Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x === '' ? null : x])));
      this.paidEvent(j.id, user, 'Details changed', changed.map((k) => ({ sn: 'serial', customer: 'company', got: 'what came with it' }[k] || k)).join(', '));
    }
    return this.paidGet(user, { id: j.id });
  },
  // Admin / Manager: remove a job made by mistake. Not once a PI, invoice or payment is on it.
  paidDelete(user, { id }) {
    const j = this.paidRow(id);
    if (j.pi_id || j.inv_no || this.one('SELECT 1 AS x FROM paid_payments WHERE job_id = ?', j.id)) throw err(409, 'This job has a PI, an invoice or a payment, so it cannot be deleted.');
    const photos = this.all('SELECT id, store FROM paid_photos WHERE job_id = ?', j.id);
    for (const p of photos) this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', p.id);
    for (const t of ['lines', 'acts', 'payments', 'photos', 'events']) this.sql.exec(`DELETE FROM paid_${t} WHERE job_id = ?`, j.id);
    this.sql.exec('DELETE FROM paid_jobs WHERE id = ?', j.id);
    this.audit(user, 'delete', 'paid_repair', j.id, { job_no: j.job_no, serial: j.sn });
    return { ok: true, r2: photos.filter((p) => p.store === 'r2').map((p) => p.id) };
  },

  // ---------- Steps ----------
  paidNeed(j, statuses, message) { if (!statuses.includes(j.status)) throw err(409, message || `This job is at "${PAID_STATUS[j.status]}", so this cannot be done now. Reload the page.`); },
  paidLines(id) { return this.all('SELECT * FROM paid_lines WHERE job_id = ? ORDER BY seq', id); },
  paidMoneyOf(j) { return paidMoney(j, this.paidLines(j.id), this.all('SELECT * FROM paid_payments WHERE job_id = ?', j.id)); },
  // The fault and the estimate lines, saved while the job is being checked.
  paidEstimate(user, { id, found, lines }) {
    const j = this.paidRow(id);
    this.paidNeed(j, ['CHECK'], 'The estimate can change only while the job is being checked. Use "Change estimate" first.');
    if (!Array.isArray(lines) || lines.length > MAX_LINES) throw new ValidationError({ lines: `At most ${MAX_LINES} lines` });
    const errors = {};
    const out = lines.map((l) => ({ descr: clean(l?.descr, 200), qty: Number(l?.qty), rate: Number(l?.rate) })).filter((l, i) => {
      if (!l.descr && !l.rate) return false;
      if (!l.descr) errors[`d${i}`] = 'Write the part or service';
      if (!(l.qty > 0 && l.qty <= 9999)) errors[`q${i}`] = 'Quantity?';
      if (!(l.rate >= 0 && l.rate <= 1e7)) errors[`r${i}`] = 'Rate?';
      return true;
    });
    stop(errors);
    this.sql.exec('DELETE FROM paid_lines WHERE job_id = ?', j.id);
    out.forEach((l, i) => this.sql.exec('INSERT INTO paid_lines (job_id, seq, descr, qty, rate) VALUES (?,?,?,?,?)', j.id, i + 1, l.descr, r2(l.qty), r2(l.rate)));
    this.paidSet(j.id, user, { found: long(found, 1000) || null });
    return this.paidGet(user, { id: j.id });
  },
  // The estimate email. The Worker sends it from the company's own mailbox and then calls paidEstimateSent.
  paidEstimateMail(user, { id }) {
    const j = this.paidRow(id);
    this.paidNeed(j, ['CHECK', 'ESTIMATE']);
    const lines = this.paidLines(j.id);
    const m = this.paidMoneyOf(j);
    if (!lines.length || !(m.base > 0)) throw new ValidationError({ lines: 'Add at least one part or service with a rate' });
    const rows = lines.map((l) => `<tr><td style="padding:7px 10px;border:1px solid #ddd">${esc(l.descr)}</td><td style="padding:7px 10px;border:1px solid #ddd;text-align:right">${l.qty}</td><td style="padding:7px 10px;border:1px solid #ddd;text-align:right">${inr(l.rate)}</td><td style="padding:7px 10px;border:1px solid #ddd;text-align:right">${inr(r2(l.qty * l.rate))}</td></tr>`).join('');
    const sum = (k, v, b) => `<tr><td colspan="3" style="padding:7px 10px;border:1px solid #ddd;text-align:right${b ? ';font-weight:bold' : ''}">${k}</td><td style="padding:7px 10px;border:1px solid #ddd;text-align:right${b ? ';font-weight:bold' : ''}">${v}</td></tr>`;
    const th = (t, r) => `<th style="padding:7px 10px;border:1px solid #ddd;background:#f3f2f8;text-align:${r ? 'right' : 'left'}">${t}</th>`;
    const c = this.centreProfile(user.companyName);
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p>Hi ${esc(j.person || j.customer)},</p><p>Greetings!!</p>
<p>We have checked your ${esc(j.model || 'printer')}, serial number <b>${esc(j.sn)}</b>. This is a chargeable repair, and our estimate is below.</p>
${j.problem ? `<p><b>Problem you told us:</b> ${esc(j.problem)}</p>` : ''}${j.found ? `<p><b>What we found:</b> ${esc(j.found)}</p>` : ''}
<table cellspacing="0" style="border-collapse:collapse;font-size:14px"><tr>${th('Part or service')}${th('Qty', 1)}${th('Rate', 1)}${th('Amount', 1)}</tr>${rows}${sum('Subtotal', inr(m.base))}${sum(`GST ${PAID_GST}%`, inr(m.estTotal - m.base))}${sum('Total', inr(m.estTotal), 1)}</table>
<p>Please reply to this email with your approval or a purchase order. We start the repair only after that.</p>
<p style="color:#666;font-size:13px">Repair job number: ${esc(j.job_no)}</p>
<p>Regards,<br>${esc(user.companyName)}${c.phone ? `<br>${esc(c.phone)}` : ''}</p></div>`;
    return { to: j.email || '', subject: `Repair estimate ${j.job_no}: ${j.model || 'printer'} ${j.sn}`, html, total: m.estTotal, replyTo: c.email || '' };
  },
  paidEstimateSent(user, { id, to, how }) {
    const j = this.paidRow(id);
    this.paidNeed(j, ['CHECK', 'ESTIMATE']);
    const m = this.paidMoneyOf(j);
    if (!(m.base > 0)) throw new ValidationError({ lines: 'Add at least one part or service with a rate' });
    this.paidSet(j.id, user, { status: 'ESTIMATE', est_on: today(), est_to: to || null });
    this.paidEvent(j.id, user, j.status === 'ESTIMATE' ? 'Estimate sent again' : 'Estimate sent', `${inr(m.estTotal)} with GST, ${how === 'app' ? `email to ${to}` : 'given another way'}`);
    this.audit(user, 'estimate_sent', 'paid_repair', j.id, { job_no: j.job_no, how });
    return this.paidGet(user, { id: j.id });
  },
  async paidStep(user, { id, step, ...b }) {
    const steps = ['revise', 'approve', 'decline', 'ready', 'activity', 'payment', 'paymentRemove', 'invoice', 'deliver'];
    if (!steps.includes(step)) throw err(400, 'Unknown step');
    const j = this.paidRow(id);
    this[`paidDo_${step}`](j, user, b);
    if (step !== 'activity') this.audit(user, step, 'paid_repair', j.id, { job_no: j.job_no });
    return this.paidGet(user, { id: j.id });
  },
  // More faults found, or the customer wants a change: back to the estimate. An approval already given no longer counts.
  paidDo_revise(j, user) {
    this.paidNeed(j, ['ESTIMATE', 'REPAIR']);
    const m = this.paidMoneyOf(j);
    this.paidSet(j.id, user, { status: 'CHECK', est_on: null, ap_how: null, ap_ref: null, ap_by: null, ap_on: null, ap_amount: null });
    this.paidEvent(j.id, user, 'Estimate opened for a change', `It was ${inr(m.estTotal)} with GST${j.ap_by ? `, approved by ${j.ap_by}. A new approval is needed.` : ''}`);
  },
  paidDo_approve(j, user, b) {
    this.paidNeed(j, ['ESTIMATE']);
    const errors = {};
    const how = PAID_APPROVALS.includes(b.how) ? b.how : '';
    if (!how) errors.how = 'Choose how they approved';
    const by = clean(b.by, 100); if (!by) errors.by = 'Enter who approved it';
    const ref = clean(b.ref, 80); if (how === 'Purchase order' && !ref) errors.ref = 'Enter the PO number';
    const on = dateOf(b.on, 'on', errors);
    if (!errors.on && on < j.opened_on) errors.on = 'This is before the job was opened';
    stop(errors);
    this.paidSet(j.id, user, { status: 'REPAIR', ap_how: how, ap_ref: ref || null, ap_by: by, ap_on: on, ap_amount: this.paidMoneyOf(j).base });
    this.paidEvent(j.id, user, 'Customer approved', [how, ref, `by ${by}`].filter(Boolean).join(', '));
  },
  paidDo_decline(j, user, b) {
    this.paidNeed(j, ['CHECK', 'ESTIMATE', 'REPAIR']);
    const why = clean(b.why, 300);
    if (!why) throw new ValidationError({ why: 'Write the reason' });
    this.paidSet(j.id, user, { status: 'DECLINED', closed_on: today(), decline_why: why });
    this.paidEvent(j.id, user, 'Returned unrepaired', why);
  },
  paidDo_ready(j, user) {
    this.paidNeed(j, ['REPAIR'], j.status === 'CHECK' || j.status === 'ESTIMATE' ? 'The customer has not approved the estimate yet.' : undefined);
    this.paidSet(j.id, user, { status: 'READY', ready_on: today() });
    this.paidEvent(j.id, user, 'Repair finished');
  },
  paidDo_activity(j, user, b) {
    const errors = {};
    const what = long(b.what, 500); if (!what) errors.what = 'Write what was done';
    const on = dateOf(b.on, 'on', errors);
    stop(errors);
    if (j.closed_on) throw err(409, 'This job is closed.');
    this.sql.exec('INSERT INTO paid_acts (job_id, on_date, what, at, by_name) VALUES (?,?,?,?,?)', j.id, on, what, Date.now(), user.name);
    this.paidEvent(j.id, user, 'Work done', what);
    this.paidSet(j.id, user, {});
  },
  paidDo_payment(j, user, b) {
    if (!j.ap_on) throw err(409, 'Record the customer\'s approval first.');
    const errors = {};
    const m = this.paidMoneyOf(j);
    const amount = r2(Number(b.amount));
    if (!(amount > 0)) errors.amount = 'Enter the amount received';
    else if (amount > m.left) errors.amount = m.left ? `Only ${inr(m.left)} is left to pay` : 'This job is fully paid';
    const mode = PAID_MODES.includes(b.mode) ? b.mode : ''; if (!mode) errors.mode = 'Choose how it was paid';
    const on = dateOf(b.on, 'on', errors);
    stop(errors);
    const ref = clean(b.ref, 80);
    this.sql.exec('INSERT INTO paid_payments (job_id, amount, mode, ref, on_date, at, by_name) VALUES (?,?,?,?,?,?,?)', j.id, amount, mode, ref || null, on, Date.now(), user.name);
    this.paidEvent(j.id, user, j.inv_no || j.pi_no ? 'Payment received' : 'Advance received', [`${inr(amount)} by ${mode}`, ref].filter(Boolean).join(', '));
    this.paidSet(j.id, user, {});
  },
  paidDo_paymentRemove(j, user, b) {
    if (!['Admin', 'Manager'].includes(user.role)) throw err(403, 'Only an Admin or Manager can remove a payment.');
    const p = this.one('SELECT * FROM paid_payments WHERE id = ? AND job_id = ?', Number(b.paymentId) || 0, j.id);
    if (!p) throw err(404, 'This payment is not there any more.');
    this.sql.exec('DELETE FROM paid_payments WHERE id = ?', p.id);
    this.paidEvent(j.id, user, 'Payment entry removed', `${inr(p.amount)} by ${p.mode}, dated ${p.on_date}`);
    this.paidSet(j.id, user, {});
  },
  // The final amount before GST. More than the customer approved needs a note of who agreed.
  paidFinal(j, b, errors) {
    const m = this.paidMoneyOf(j);
    const final = b.final === undefined || b.final === '' || b.final === null ? m.base : r2(Number(b.final));
    if (!(final > 0 && final <= 1e8)) errors.final = 'Enter the final amount';
    const ok = clean(b.higherOk, 200);
    if (final > Number(j.ap_amount ?? m.base) && !ok) errors.higherOk = `The customer approved ${inr(j.ap_amount ?? m.base)}. Write who agreed to the higher amount, and how.`;
    return { final, higherOk: final > Number(j.ap_amount ?? m.base) ? ok : null, base: m.base };
  },
  paidDo_invoice(j, user, b) {
    this.paidNeed(j, ['READY', 'DELIVERED'], 'The bill comes after the repair is finished.');
    if (j.inv_no) throw err(409, `Invoice ${j.inv_no} is already on this job.`);
    const errors = {};
    const no = clean(b.no, 60).toUpperCase(); if (!no) errors.no = 'Enter the invoice number';
    const on = dateOf(b.on, 'on', errors);
    const set = { inv_no: no, inv_on: on };
    if (!j.pi_id) { const f = this.paidFinal(j, b, errors); set.final_amount = f.final; set.higher_ok = f.higherOk; }
    if (!errors.no) {
      const used = this.one('SELECT job_no FROM paid_jobs WHERE inv_no = ? COLLATE NOCASE AND id != ?', no, j.id);
      if (used && !b.sameOk) errors.no = `This invoice number is already on ${used.job_no}`;
    }
    stop(errors);
    this.paidSet(j.id, user, set);
    this.paidEvent(j.id, user, 'Invoice added', no);
  },
  paidDo_deliver(j, user, b) {
    this.paidNeed(j, ['READY']);
    if (!j.inv_no) throw err(409, 'Add the invoice number first.');
    const docket = clean(b.docket, 100);
    this.paidSet(j.id, user, { status: 'DELIVERED', closed_on: today(), docket: docket || null });
    this.paidEvent(j.id, user, 'Delivered', docket);
  },

  // ---------- PI in Zoho Books ----------
  // Who the PI would go to: the saved Zoho customer, the GSTIN, or a customer with exactly this name.
  async paidFindZohoCustomer(z, j) {
    if (j.zoho_customer_id) { const c = await z.customerGet(j.zoho_customer_id).catch((e) => { if (e.status === 502) return null; throw e; }); if (c) return { c, by: 'saved' }; }
    if (j.gstin) { const c = await z.customerByGstin(j.gstin); return c ? { c, by: 'gstin' } : null; }
    const hit = await z.findContact(j.customer);
    return hit ? { c: await z.customerGet(String(hit.contact_id)), by: 'name' } : null;
  },
  async paidPiInfo(user, { id }) {
    const j = this.paidRow(id);
    this.paidNeed(j, ['READY'], 'The PI is made once the repair is finished.');
    const z = await this.paidZoho();
    const home = await z.homeState();
    const f = await this.paidFindZohoCustomer(z, j);
    const m = this.paidMoneyOf(j);
    return { approved: j.ap_amount ?? m.base, base: m.base, home, found: f ? { ...this.paidFromZoho(f.c), by: f.by } : null, gst: PAID_GST, states: Object.values(STATES).map(([n]) => n).sort() };
  },
  async paidMakePi(user, { id, final, higherOk, customer }) {
    const j = this.paidRow(id);
    this.paidNeed(j, ['READY'], 'The PI is made once the repair is finished.');
    if (j.pi_id) throw err(409, `PI ${j.pi_no} is already made for this job.`);
    if (j.inv_no) throw err(409, `This job is already billed on ${j.inv_no}.`);
    // One at a time: a second tap while Zoho is still answering must not make a second PI.
    this._paidPi ||= new Set();
    if (this._paidPi.has(j.id)) throw err(409, 'The PI is being made. Wait a few seconds and reload.');
    this._paidPi.add(j.id);
    try { return await this.paidMakePiNow(user, j, { final, higherOk, customer }); } finally { this._paidPi.delete(j.id); }
  },
  async paidMakePiNow(user, j, b) {
    const errors = {};
    const f = this.paidFinal(j, b, errors);
    stop(errors);
    const z = await this.paidZoho();
    // Made before, but the answer never reached us: link that PI instead of making another.
    const old = await z.estimateByReference(j.job_no);
    let found = await this.paidFindZohoCustomer(z, j);
    let added = false;
    let nv = null;
    if (!found) {
      if (!b.customer) throw err(409, 'This customer is not in Zoho Books. Enter the company details first.', { code: 'need_customer' });
      nv = this.paidNewCustomer(b.customer, j);
      const dup = nv.gstin ? await z.customerByGstin(nv.gstin) : await z.findContact(nv.name).then((h) => (h ? z.customerGet(String(h.contact_id)) : null));
      if (dup) found = { c: dup, by: nv.gstin ? 'gstin' : 'name' };
      else { found = { c: await z.createCustomer(nv), by: 'new' }; added = true; }
      // Saved at once: if the PI step fails, the next try uses this customer and does not add another.
      this.paidSet(j.id, user, { zoho_customer_id: found.c.id, customer: found.c.name || nv.name, gstin: nv.gstin || null, address: nv.address, city: nv.city || j.city, state: nv.state, pin: nv.pin, phone: nv.phone || j.phone, email: nv.email || j.email });
      if (added) { this.paidEvent(j.id, user, 'Customer added in Zoho Books', nv.name); this.audit(user, 'zoho_customer_added', 'paid_repair', j.id, { job_no: j.job_no, zoho_id: found.c.id }); }
    }
    let pi = old;
    if (!pi) {
      const home = await z.homeState();
      const c = found.c;
      const custState = (c.gstin && STATES[c.gstin.slice(0, 2)]?.[1]) || stateByName(c.state)?.code || stateByName(nv?.state || j.state)?.code;
      if (!custState) throw err(422, `Zoho Books has no state for ${c.name}, so the GST type cannot be chosen. Add the state on the customer in Zoho Books and try again.`);
      const intra = custState === home.code;
      const taxId = await z.gstTax(PAID_GST, intra);
      const item = await z.itemByName('Repair Charges');
      const line = (name, qty, rate) => ({ ...(item ? { item_id: item.id } : { hsn_or_sac: SAC_REPAIR }), name: item ? item.name : name, description: item ? name : undefined, quantity: qty, rate, tax_id: taxId });
      const lines = this.paidLines(j.id);
      const what = `Repair of ${j.model || 'printer'}, S/No. ${j.sn}`;
      const items = f.final === f.base ? lines.map((l, i) => line(i ? l.descr : `${l.descr}\n${what}`, l.qty, l.rate)) : [line(`${what}\n${lines.map((l) => (l.qty === 1 ? l.descr : `${l.descr} x ${l.qty}`)).join('\n')}`, 1, f.final)];
      pi = await z.createEstimate({ customer_id: c.id, date: today(), reference_number: j.job_no, line_items: items });
    }
    this.paidSet(j.id, user, { pi_id: pi.id, pi_no: pi.number, pi_on: pi.date || today(), pi_total: pi.total || null, final_amount: pi.subTotal || f.final, higher_ok: f.higherOk, zoho_customer_id: found.c.id });
    this.paidEvent(j.id, user, old ? 'PI found in Zoho Books and linked' : 'PI made in Zoho Books', `${pi.number}, ${inr(pi.total)}${f.higherOk ? `. Higher amount agreed: ${f.higherOk}` : ''}`);
    this.audit(user, 'pi_made', 'paid_repair', j.id, { job_no: j.job_no, pi: pi.number, total: pi.total });
    return { ...this.paidGet(user, { id: j.id }), pi: { number: pi.number, total: pi.total, customerAdded: added, linked: !!old } };
  },
  // Details of a customer who is not in Zoho yet. With a GSTIN: its check digit and state must fit. Without: staff confirm.
  paidNewCustomer(c, j) {
    const errors = {};
    const v = { name: clean(c.name, 200), address: clean(c.address, 400), city: clean(c.city || j.city, 80), state: clean(c.state, 60), pin: String(c.pin || '').replace(/\D/g, ''), phone: clean(c.phone, 30), email: clean(c.email, 200).toLowerCase(), person: clean(j.person, 100), gstin: '' };
    if (!v.name) errors.name = 'Enter the company name';
    if (!v.address) errors.address = 'Enter the billing address';
    if (!/^[1-9]\d{5}$/.test(v.pin)) errors.pin = 'Enter the 6-digit PIN code';
    if (v.phone.replace(/\D/g, '').length < 8) errors.phone = 'Enter a mobile number';
    if (v.email && !EMAIL_RE.test(v.email)) errors.email = 'Enter a valid email';
    const st = stateByName(v.state);
    if (!st) errors.state = v.state ? 'Choose the state from the list' : 'Choose the state';
    if (!c.noGst) {
      const g = gstinCheck(c.gstin);
      if (!String(c.gstin || '').trim()) errors.gstin = 'Enter the GSTIN, or tick "no GST number"';
      else if (!g.ok) errors.gstin = g.problem;
      else if (st && g.state !== st.name) errors.state = `This GSTIN belongs to ${g.state}`;
      v.gstin = g.gstin;
    }
    if (!c.checked) errors.checked = c.noGst ? 'Tick this once you have checked the details with the customer' : 'Tick this once the name and address match their GST certificate';
    stop(errors);
    return { ...v, state: st.name, stateCode: st.code };
  },

  // ---------- Photos ----------
  paidPhotoPut(user, { id, name, mime, bytes, r2Id }) {
    const j = this.paidRow(id);
    if (this.one('SELECT COUNT(*) AS n FROM paid_photos WHERE job_id = ?', j.id).n >= MAX_PHOTOS) throw new ValidationError({ file: `A job can hold ${MAX_PHOTOS} photos and documents` });
    const pid = r2Id || crypto.randomUUID();
    const size = typeof bytes === 'number' ? bytes : bytes.byteLength;
    this.sql.exec('INSERT INTO paid_photos (id, job_id, name, mime, size, store, added_at, added_by) VALUES (?,?,?,?,?,?,?,?)', pid, j.id, clean(name, 120) || 'photo', mime, size, r2Id ? 'r2' : 'db', Date.now(), user.name);
    if (!r2Id) this.storeBytes(pid, bytes);
    this.paidEvent(j.id, user, mime === 'application/pdf' ? 'Document added' : 'Photo added', clean(name, 120));
    return { id: pid };
  },
  paidPhotoGet(user, { id }) {
    this.paidReady();
    const p = this.one('SELECT * FROM paid_photos WHERE id = ?', id);
    if (!p) throw err(404, 'Photo not found');
    return { meta: p, bytes: p.store === 'db' ? this.readBytes(p.id, p.size) : null };
  },
  paidPhotoDelete(user, { id }) {
    this.paidReady();
    const p = this.one('SELECT * FROM paid_photos WHERE id = ?', id);
    if (!p) throw err(404, 'Photo not found');
    if (this.paidRow(p.job_id).closed_on && user.role !== 'Admin') throw err(409, 'This job is closed. Only an Admin can remove photos.');
    this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', p.id);
    this.sql.exec('DELETE FROM paid_photos WHERE id = ?', p.id);
    this.paidEvent(p.job_id, user, 'Photo removed', p.name);
    return { store: p.store };
  },
  // For backups: the photos of paid repairs, in the same shape as RMA photos.
  paidPhotoFiles() {
    this.paidReady();
    return this.all("SELECT p.id, NULL AS ticket_id, j.job_no AS ticket_no, 'INBOUND' AS direction, p.name, p.mime, p.size, p.store FROM paid_photos p JOIN paid_jobs j ON j.id = p.job_id ORDER BY p.job_id");
  },

  // ---------- Customer status page (/t/<token>) ----------
  // Shows the stage only: no amounts, no fault details.
  paidTrackSummary(j) {
    const declined = j.status === 'DECLINED';
    const step = declined ? 4 : PAID_FLOW.indexOf(j.status);
    const dates = [j.opened_on, j.est_on, j.ap_on, j.ready_on, j.closed_on];
    const message = {
      CHECK: 'We have received your printer and our team is checking it.', ESTIMATE: 'We have sent you the repair estimate. We start the repair once you approve it.',
      REPAIR: 'Thank you for your approval. Your printer is being repaired.', READY: 'Your printer is repaired and tested. It is ready for delivery.', DELIVERED: 'Your printer has been delivered. Thank you.', DECLINED: 'Your printer has been returned without repair.',
    }[j.status];
    return {
      noun: 'Repair job', ticketNo: j.job_no, status: j.status, step, returned: declined, message,
      steps: ['Received', 'Estimate sent', 'Repair approved', 'Repaired', declined ? 'Returned without repair' : 'Delivered'].map((label, i) => ({ label, date: i <= step ? dates[i] || null : null, done: i < step || (i === step && step === 4), current: i === step })),
      item: j.model || '', serial: j.sn, customer: j.customer || '', docket: j.docket || '', updatedAt: j.updated_at, terms: '',
    };
  },
  paidTrackView({ token, companyName }) {
    this.paidReady();
    const j = this.one('SELECT * FROM paid_jobs WHERE track_token = ?', String(token));
    return j ? { ...this.paidTrackSummary(j), centre: this.centreProfile(companyName) } : null;
  },
  paidTrackToken(j, user) {
    if (j.track_token) return j.track_token;
    const token = makeTrackToken(user.companyId);
    this.sql.exec('UPDATE paid_jobs SET track_token = ? WHERE id = ?', token, j.id);
    return token;
  },
  paidTrackMail(user, { id, to }) {
    const j = this.paidRow(id);
    const email = clean(to || j.email, 200);
    if (!EMAIL_RE.test(email)) throw err(422, 'This job has no customer email. Add one to the job first.');
    const token = this.paidTrackToken(j, user);
    return { to: email, token, view: this.paidTrackSummary(j), centre: this.centreProfile(user.companyName), contact: j.person || '' };
  },
  paidTrackSent(user, { id, to }) { this.paidEvent(this.paidRow(id).id, user, 'Status link emailed', `To ${to}`); return { ok: true }; },
};
