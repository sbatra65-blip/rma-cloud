// Standard warranty (mixed into the Company Durable Object). Off until an Admin turns it on.
// Sales register: printer serials from Zoho Books invoices (serial numbers on invoice lines), filled a batch at a time
// (newest 13 months first run, then new invoices). On a new RMA without a care pack, the serial's invoice date gives the cover:
//   printers 12 months from invoice; head: within 12 months AND TPH mileage up to 25 km; platen roller: up to 25 km;
//   power supply / adaptor: 3 months; BlueBird devices 12 months, breakage not covered.
//   Spare print head (the head's own serial on a sales invoice): within 3 months AND TPH mileage up to 25 km. Out of cover blocks the RMA.
import { useZohoDev } from './zoho.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const snNorm = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const addMonths = (iso, m) => {
  const [y, mo, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, mo - 1 + m, d));
  if (t.getUTCDate() !== d) t.setUTCDate(0); // 31 Jan + 1 month → 28/29 Feb
  return new Date(t.getTime() - 86400000).toISOString().slice(0, 10); // cover ends the day before
};
const dmy = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');
export const DEFAULT_RULES = { printerMonths: 12, bluebirdMonths: 12, headMonths: 12, headKm: 25, platenKm: 25, adaptorMonths: 3, spareHeadMonths: 3, spareHeadKm: 25 };
const isHead = (p) => /\b(print\s*)?head\b|\btph\b|printhead/i.test(String(p || ''));
const isPlaten = (p) => /platen|roller/i.test(String(p || ''));
const isAdaptor = (p) => /power\s*(supply|adaptor|adapter)|adaptor|adapter|psu/i.test(String(p || ''));
export const isBlueBird = (...t) => /blue\s*bird|bluebird/i.test(t.filter(Boolean).join(' '));

export function migrateWarranty(sql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS sales_serials (serial_norm TEXT PRIMARY KEY, serial TEXT, invoice_id TEXT, invoice_no TEXT, invoice_date TEXT,
    customer_name TEXT, customer_zoho_id TEXT, item_name TEXT, sku TEXT, synced_at INTEGER)`);
  sql.exec('CREATE TABLE IF NOT EXISTS sales_invoices_seen (invoice_id TEXT PRIMARY KEY, invoice_date TEXT, at INTEGER)');
  // RMAs the warranty check stopped (for the Warranty report). Kept from Dec 2026 on.
  sql.exec('CREATE TABLE IF NOT EXISTS warranty_blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, serial TEXT, model TEXT, part TEXT, customer TEXT, reason TEXT)');
  const has = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tickets'").toArray().length;
  if (has) {
    const cols = sql.exec('PRAGMA table_info(tickets)').toArray().map((c) => c.name);
    for (const c of ['cover_type', 'warranty_invoice_no', 'warranty_invoice_date', 'warranty_end']) if (!cols.includes(c)) sql.exec(`ALTER TABLE tickets ADD COLUMN ${c} TEXT`);
    if (!cols.includes('physical_damage')) sql.exec('ALTER TABLE tickets ADD COLUMN physical_damage INTEGER');
    for (const c of ['tc_opened', 'tc_head_damage', 'tc_label']) if (!cols.includes(c)) sql.exec(`ALTER TABLE tickets ADD COLUMN ${c} INTEGER`);
  }
}

// The cover decision. sale: { invoice_date, item_name, sku }, t: { faulty_part, tph_mileage (m), printer_mileage (m), physical_damage, printer_model }.
export function standardCover(rules, sale, t, today = istToday()) {
  const r = { ...DEFAULT_RULES, ...rules };
  const blue = isBlueBird(sale.item_name, sale.sku, t.printer_model);
  const kind = blue ? 'BlueBird device' : 'Printer';
  const part = String(t.faulty_part || '');
  let end = addMonths(sale.invoice_date, blue ? r.bluebirdMonths : r.printerMonths);
  const why = [];
  let rule = `${kind}: ${blue ? r.bluebirdMonths : r.printerMonths} months from invoice`;
  if (!blue && isAdaptor(part)) { end = addMonths(sale.invoice_date, r.adaptorMonths); rule = `Power adaptor: ${r.adaptorMonths} months from invoice`; }
  if (!blue && isHead(part)) {
    // A head sold on its own (spare) has its own, shorter cover from the invoice that sold it.
    const months = t.spare_head ? r.spareHeadMonths : r.headMonths;
    const km = t.spare_head ? r.spareHeadKm : r.headKm;
    end = addMonths(sale.invoice_date, months);
    rule = `${t.spare_head ? 'Spare print head' : 'Print head'}: ${km} km or ${months} months, whichever is earlier`;
    const m = t.tph_mileage === '' || t.tph_mileage === null || t.tph_mileage === undefined ? null : Number(t.tph_mileage);
    if (m === null || Number.isNaN(m)) why.push('Enter the TPH mileage — head warranty depends on it.');
    else if (m / 1000 > km) why.push(`Head has run ${(m / 1000).toFixed(1)} km; ${t.spare_head ? 'spare ' : ''}head warranty covers up to ${km} km.`);
  }
  if (!blue && isPlaten(part)) {
    rule = `Platen roller: up to ${r.platenKm} km (within the printer's ${r.printerMonths} months)`;
    const m = t.printer_mileage === '' || t.printer_mileage === null || t.printer_mileage === undefined ? null : Number(t.printer_mileage);
    if (m === null || Number.isNaN(m)) why.push('Enter the printer mileage — platen roller warranty depends on it.');
    else if (m / 1000 > r.platenKm) why.push(`Printer has run ${(m / 1000).toFixed(1)} km; platen roller warranty covers up to ${r.platenKm} km.`);
  }
  if (blue && Number(t.physical_damage) === 1) why.push('Breakage / physical damage is not covered by BlueBird standard warranty.');
  // Invoice terms & conditions (when turned on in the warranty settings).
  if (t.terms) {
    if (Number(t.tc_opened) === 1) why.push('Warranty void: printer opened / repaired by an unauthorised company (terms & conditions 1).');
    if (!blue && isHead(part) && Number(t.tc_head_damage) === 1) why.push('No warranty on print heads with physical damage, white spots or scratches (terms & conditions 1).');
    if (Number(t.tc_label) === 1) why.push('No warranty without the original, undamaged serial number label (terms & conditions 1).');
  }
  if (today > end) why.unshift(`Standard warranty ended on ${dmy(end)} (invoice ${sale.invoice_no || ''} dated ${dmy(sale.invoice_date)}).`);
  return { ok: why.length === 0, end, rule, kind, bluebird: blue, reasons: why };
}

// Short reason for the Warranty report.
export function blockReason(r) {
  if (/not found/i.test(r)) return 'Serial not in sales invoices';
  if (/ended/i.test(r)) return 'Warranty ended';
  if (/km/i.test(r)) return 'Over the km limit';
  if (/mileage/i.test(r)) return 'Mileage not entered';
  if (/unauthorised/i.test(r)) return 'Opened / repaired by others (T&C)';
  if (/white spots|scratches/i.test(r)) return 'Head damage (T&C)';
  if (/label/i.test(r)) return 'Serial label missing (T&C)';
  if (/breakage|physical/i.test(r)) return 'Breakage (BlueBird)';
  return r.slice(0, 60) || 'Other';
}

export const warrantyMethods = {
  wrCfg() {
    migrateWarranty(this.sql);
    const g = (k, d = '') => this.one('SELECT value FROM meta WHERE key = ?', `warranty:${k}`)?.value ?? d;
    let rules = {}; try { rules = JSON.parse(g('rules', '{}')); } catch { rules = {}; }
    let last = null; try { last = JSON.parse(g('last', 'null')); } catch { last = null; }
    const n = this.one('SELECT COUNT(*) AS n, MIN(invoice_date) AS a, MAX(invoice_date) AS b FROM sales_serials');
    return { on: g('on') === '1', terms: g('terms') === '1', rules: { ...DEFAULT_RULES, ...rules }, syncedTo: g('synced_to') || null, last, register: { serials: n.n, from: n.a, to: n.b } };
  },
  wrSettings() { return this.wrCfg(); },
  wrSave(user, b = {}) {
    migrateWarranty(this.sql);
    const r = {};
    for (const [k, max] of [['printerMonths', 120], ['bluebirdMonths', 120], ['headMonths', 120], ['headKm', 1000], ['platenKm', 1000], ['adaptorMonths', 120], ['spareHeadMonths', 120], ['spareHeadKm', 1000]]) {
      const v = Number(b.rules?.[k] ?? DEFAULT_RULES[k]);
      if (!(v >= 0 && v <= max)) throw err(422, `Check the value for ${k}.`);
      r[k] = Math.round(v * 10) / 10;
    }
    const set = (k, v) => this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `warranty:${k}`, String(v));
    set('on', b.on ? '1' : '0'); set('rules', JSON.stringify(r)); set('terms', b.terms ? '1' : '0');
    this.audit(user, 'warranty_settings', 'settings', null, { on: !!b.on, terms: !!b.terms, ...r });
    return this.wrCfg();
  },

  // Adds the serials of one invoice to the register.
  wrStore(inv) {
    let n = 0;
    for (const l of inv.lines) {
      for (const s of l.serials) {
        const k = snNorm(s);
        if (!k) continue;
        this.sql.exec(`INSERT OR REPLACE INTO sales_serials (serial_norm, serial, invoice_id, invoice_no, invoice_date, customer_name, customer_zoho_id, item_name, sku, synced_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, k, s, inv.id, inv.number, inv.date, inv.customerName, inv.customerId, l.name, l.sku, Date.now());
        n++;
      }
    }
    this.sql.exec('INSERT OR REPLACE INTO sales_invoices_seen (invoice_id, invoice_date, at) VALUES (?, ?, ?)', inv.id, inv.date, Date.now());
    return n;
  },

  // Fills the register from Zoho Books invoices: up to `max` new invoices per run (Zoho limits daily API calls).
  async wrSync({ max = 150, force = false, user = null, paceMs = 0 } = {}) {
    const cfg = this.wrCfg();
    // The daily read also runs while the check is Off once an Admin has started reading (so the register is ready before it is turned on).
    if (!cfg.on && !cfg.last && !force) return { skipped: 'off' };
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    const z = await this.zoho();
    const start = cfg.syncedTo ? new Date(Date.parse(`${cfg.syncedTo}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10)
      : new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
    let done = 0; let serials = 0; let page = 1; let lastDate = cfg.syncedTo; let finished = true;
    outer: for (;;) {
      const { invoices, more } = await z.invoicePage({ dateStart: start, page });
      for (const i of invoices) {
        if (this.one('SELECT 1 AS x FROM sales_invoices_seen WHERE invoice_id = ?', i.id)) { lastDate = i.date > (lastDate || '') ? i.date : lastDate; continue; }
        if (done >= max) { finished = false; break outer; }
        if (paceMs && done) await new Promise((x) => setTimeout(x, paceMs)); // stays under Zoho's 100 calls a minute
        const inv = await z.invoiceSerials(i.id);
        done++;
        if (inv) serials += this.wrStore(inv);
        lastDate = i.date > (lastDate || '') ? i.date : lastDate;
      }
      if (!more) break;
      page++;
      if (page > 40) { finished = false; break; }
    }
    if (lastDate) this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('warranty:synced_to', ?)", finished ? lastDate : (cfg.syncedTo || ''));
    const last = { at: Date.now(), invoices: done, serials, finished, by: user?.name || 'schedule' };
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('warranty:last', ?)", JSON.stringify(last));
    return { ...last, register: this.wrCfg().register };
  },
  // Daily at 8 am IST, before work starts: up to 600 invoices, paced for Zoho's limits (about 7 minutes at most).
  async wrScheduled() { return this.wrSync({ max: 600, paceMs: 700 }); },
  async wrSyncNow(user) { return this.wrSync({ force: true, user, max: 150 }); },

  // For the RMA form: what cover this serial has. invoiceNo: look up that invoice in Zoho if the serial is not in the register yet.
  // The sale of a spare print head: the faulty head's own serial on a sales invoice (not the printer's).
  wrSpareHeadSale(part, partSn, printerSn) {
    const hk = snNorm(partSn);
    if (!isHead(part) || !hk || hk === snNorm(printerSn)) return null;
    return this.one('SELECT * FROM sales_serials WHERE serial_norm = ?', hk);
  },

  async wrCheck(user, { sn, invoiceNo, part, partSn, tph, printerMileage, damage, model, opened, headDamage, label }) {
    const cfg = this.wrCfg();
    const tc = { terms: cfg.terms, tc_opened: opened ? 1 : 0, tc_head_damage: headDamage ? 1 : 0, tc_label: label ? 1 : 0 };
    const k = snNorm(sn);
    const spare = this.wrSpareHeadSale(part, partSn, sn);
    if (spare) {
      const cover = standardCover(cfg.rules, spare, { faulty_part: part, tph_mileage: tph, printer_mileage: printerMileage, physical_damage: damage ? 1 : 0, printer_model: model, spare_head: true, ...tc });
      const cust = spare.customer_name ? this.one('SELECT id, name, city FROM customers WHERE name = ? COLLATE NOCASE AND active = 1', spare.customer_name) : null;
      return { on: cfg.on, terms: cfg.terms, found: true, spareHead: true, sale: { invoice_no: spare.invoice_no, invoice_date: spare.invoice_date, customer_name: spare.customer_name, customer_zoho_id: spare.customer_zoho_id, item_name: spare.item_name, sku: spare.sku },
        customer: cust, cover };
    }
    if (!k) return { on: cfg.on, found: false };
    let sale = this.one('SELECT * FROM sales_serials WHERE serial_norm = ?', k);
    let problem = null;
    if (!sale && invoiceNo) {
      if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
      const z = await this.zoho();
      const id = await z.invoiceIdByNumber(String(invoiceNo).trim());
      if (!id) problem = `Invoice ${invoiceNo} was not found in Zoho Books.`;
      else {
        const inv = await z.invoiceSerials(id);
        if (inv) this.wrStore(inv);
        sale = this.one('SELECT * FROM sales_serials WHERE serial_norm = ?', k);
        if (!sale) problem = `Invoice ${invoiceNo} does not list serial ${k}. Check the invoice, or add the serial to it in Zoho.`;
      }
    }
    const cust = sale?.customer_name ? this.one('SELECT id, name, city FROM customers WHERE name = ? COLLATE NOCASE AND active = 1', sale.customer_name) : null;
    if (!sale) return { on: cfg.on, found: false, problem };
    const cover = standardCover(cfg.rules, sale, { faulty_part: part, tph_mileage: tph, printer_mileage: printerMileage, physical_damage: damage ? 1 : 0, printer_model: model, ...tc });
    return { on: cfg.on, terms: cfg.terms, found: true, sale: { invoice_no: sale.invoice_no, invoice_date: sale.invoice_date, customer_name: sale.customer_name, customer_zoho_id: sale.customer_zoho_id, item_name: sale.item_name, sku: sale.sku },
      customer: cust, cover };
  },

  wrBlockLog(v, reasons) {
    try {
      migrateWarranty(this.sql);
      this.sql.exec('INSERT INTO warranty_blocks (at, serial, model, part, customer, reason) VALUES (?, ?, ?, ?, ?, ?)',
        Date.now(), v.printer_sn || '', v.printer_model || '', v.faulty_part || '', v.customer_company || '', blockReason(reasons[0] || ''));
    } catch { /* the block still happens */ }
  },

  // Called while creating an RMA (no care pack for the serial). Blocks when out of cover; returns the fields to store.
  wrEnsure(v) {
    const cfg = this.wrCfg();
    if (!cfg.on) return {};
    const spare = this.wrSpareHeadSale(v.faulty_part, v.faulty_part_sn, v.printer_sn);
    if (spare) {
      const c = standardCover(cfg.rules, spare, { ...v, spare_head: true, terms: cfg.terms });
      if (!c.ok) { this.wrBlockLog(v, c.reasons); throw err(409, `RMA blocked — spare print head out of warranty: ${c.reasons.join(' ')}`); }
      return { cover_type: 'standard', warranty_invoice_no: spare.invoice_no, warranty_invoice_date: spare.invoice_date, warranty_end: c.end, physical_damage: Number(v.physical_damage) === 1 ? 1 : 0, ...(cfg.terms ? { tc_opened: Number(v.tc_opened) === 1 ? 1 : 0, tc_head_damage: Number(v.tc_head_damage) === 1 ? 1 : 0, tc_label: Number(v.tc_label) === 1 ? 1 : 0 } : {}) };
    }
    const sale = this.one('SELECT * FROM sales_serials WHERE serial_norm = ?', snNorm(v.printer_sn));
    if (!sale) { this.wrBlockLog(v, ['Serial not found in sales invoices']); }
    if (!sale) throw err(409, `RMA blocked: serial ${v.printer_sn} is not in the care pack register or in Zoho sales invoices. Enter the sales invoice number on the form to check its standard warranty.`);
    const c = standardCover(cfg.rules, sale, { ...v, terms: cfg.terms });
    if (!c.ok) { this.wrBlockLog(v, c.reasons); throw err(409, `RMA blocked — out of standard warranty: ${c.reasons.join(' ')}`); }
    return { cover_type: 'standard', warranty_invoice_no: sale.invoice_no, warranty_invoice_date: sale.invoice_date, warranty_end: c.end, physical_damage: Number(v.physical_damage) === 1 ? 1 : 0, ...(cfg.terms ? { tc_opened: Number(v.tc_opened) === 1 ? 1 : 0, tc_head_damage: Number(v.tc_head_damage) === 1 ? 1 : 0, tc_label: Number(v.tc_label) === 1 ? 1 : 0 } : {}) };
  },

  // Devices (serial-numbered items) sold to a customer, from Zoho invoices: reads up to 40 of their invoices not read yet
  // (last 3 years), keeps them in the sales register, and lists every serial sold to them, newest first.
  async wrCustomerDevices(user, { customerId }) {
    migrateWarranty(this.sql);
    const c = this.one('SELECT id, name FROM customers WHERE id = ?', Number(customerId) || 0);
    if (!c) throw err(404, 'Choose the customer first.');
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    const z = await this.zoho();
    let zid = this.one('SELECT customer_zoho_id FROM sales_serials WHERE customer_name = ? COLLATE NOCASE AND customer_zoho_id IS NOT NULL LIMIT 1', c.name)?.customer_zoho_id;
    if (!zid) {
      const hits = await z.customerSearch(c.name);
      zid = (hits.find((h) => String(h.name).toLowerCase() === c.name.toLowerCase()) || (hits.length === 1 ? hits[0] : null))?.id || null;
    }
    let read = 0;
    if (zid) {
      const since = new Date(Date.now() - 3 * 366 * 86400000).toISOString().slice(0, 10);
      for (const i of await z.invoicesForCustomer(zid, { dateStart: since })) {
        if (this.one('SELECT 1 AS x FROM sales_invoices_seen WHERE invoice_id = ?', i.id)) continue;
        if (read >= 40) break;
        const inv = await z.invoiceSerials(i.id);
        read++;
        if (inv) this.wrStore(inv);
      }
    }
    const rows = this.all(`SELECT serial, invoice_no, invoice_date, item_name, sku FROM sales_serials
      WHERE (customer_zoho_id = ? OR customer_name = ? COLLATE NOCASE) ORDER BY invoice_date DESC, serial LIMIT 500`, zid || '-', c.name);
    return { customer: c.name, zohoFound: !!zid, read, devices: rows.map((r) => ({ ...r, bluebird: isBlueBird(r.item_name, r.sku) })) };
  },

  // Zoho customers for the RMA form; importing one adds it to the customer list.
  async zohoCustomerSearch(user, { q }) {
    if (String(q || '').trim().length < 2) return { customers: [] };
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    return { customers: await (await this.zoho()).customerSearch(String(q).trim().slice(0, 80)) };
  },
  async zohoCustomerImport(user, { id }) {
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    const c = await (await this.zoho()).customerGet(String(id || '').replace(/\D/g, ''));
    if (!c?.name) throw err(404, 'That customer was not found in Zoho Books.');
    const old = this.one('SELECT * FROM customers WHERE name = ? COLLATE NOCASE', c.name);
    if (old) return { customer: old, existed: true };
    let code = c.name.replace(/[^A-Za-z0-9]+/g, '').toUpperCase().slice(0, 10) || 'CUST';
    for (let i = 2; this.one('SELECT 1 AS x FROM customers WHERE code = ?', code); i++) code = `${code.replace(/\d+$/, '').slice(0, 8)}${i}`;
    this.sql.exec(`INSERT INTO customers (code, name, state, city, address, postal, country, contact_name, email, phone, gstin, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`, code, c.name, c.state, c.city, c.address, c.postal, c.country, c.contactName || null, c.email, c.phone, c.gstin, Date.now());
    const cust = this.one('SELECT * FROM customers WHERE code = ?', code);
    this.audit(user, 'customer_from_zoho', 'customer', cust.id, { name: c.name, zoho_id: c.id });
    return { customer: cust, existed: false };
  },
};
