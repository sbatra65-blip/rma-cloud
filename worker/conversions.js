// Printer conversions / upgrades (mixed into the Company Durable Object's prototype).
// A conversion job records changes made to one or more printers after sale: model change (e.g. TSC T6204e → T6304e),
// resolution change (200 → 300 dpi head), RFID module added, parts added / removed / replaced.
// It updates nothing in the care pack register or warranty (agreed 29 Nov 2026); the printer's device history shows
// the conversion and the new part serials, so later RMAs expect the head that is now fitted.
// The notification email to the OEM is built here (same table as the emails sent by hand before).
// Tables are created on first use; nothing existing is changed.
import { ValidationError } from './validate.js';
import { isHeadPart } from './devices.js';
import { useZohoDev } from './zoho.js';

export const CONV_TYPES = ['Model change', 'Resolution change', 'RFID added', 'RFID removed', 'Part replaced', 'Part added', 'Part removed', 'Other'];
export const CONV_ACTIONS = ['REPLACED', 'ADDED', 'REMOVED'];
export const CONV_PARTS = ['Print head', 'RFID module', 'Main board', 'Power supply', 'Platen roller', 'Cutter', 'Peeler', 'Front panel', 'Other'];
const MAX_PRINTERS = 50;
const MAX_PARTS = 10;

const err = (status, message, extra) => Object.assign(new Error(message), { status, extra });
const snNorm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '') || null;
const clean = (s, max = 200) => String(s ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
const snClean = (s) => String(s ?? '').trim().replace(/\s+/g, '').toUpperCase().slice(0, 100);
const isRfid = (p) => /rfid/i.test(String(p || ''));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// A Zoho item picked in the form: { id, sku, name }. Kept short; only digits allowed in the id.
const zitem = (o) => {
  const id = String(o?.id ?? '').replace(/\D/g, '').slice(0, 30);
  return id ? { id, sku: clean(o.sku, 80) || null, name: clean(o.name, 200) || null } : { id: null, sku: null, name: null };
};
const dmy = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}` : iso || '');

export const conversionMethods = {
  convReady() {
    if (this._convReady) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS vendors (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, gstin TEXT, contact_name TEXT, email TEXT, phone TEXT,
      active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS conversions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conv_no TEXT NOT NULL UNIQUE, done_date TEXT NOT NULL, types TEXT, oem_ref TEXT, notes TEXT,
      status TEXT NOT NULL DEFAULT 'DONE', email_to TEXT, email_cc TEXT, email_subject TEXT, email_sent_at INTEGER, email_sent_by TEXT,
      email_how TEXT, email_count INTEGER NOT NULL DEFAULT 0, ack_ref TEXT, ack_at INTEGER, ack_by TEXT,
      created_at INTEGER NOT NULL, created_by TEXT, updated_at INTEGER, updated_by TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS conversion_printers (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conversion_id INTEGER NOT NULL, seq INTEGER NOT NULL, printer_sn TEXT NOT NULL, printer_sn_norm TEXT,
      model_from TEXT, model_to TEXT, model_to_id INTEGER, customer_name TEXT, vendor_id INTEGER, vendor_name TEXT,
      purchase_invoice_no TEXT, purchase_invoice_date TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS conversion_parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conversion_id INTEGER NOT NULL, printer_id INTEGER NOT NULL, seq INTEGER NOT NULL,
      action TEXT NOT NULL, part TEXT NOT NULL, old_sn TEXT, old_sn_norm TEXT, old_spec TEXT, new_sn TEXT, new_sn_norm TEXT, new_spec TEXT,
      source_vendor_id INTEGER, source_name TEXT)`);
    // Zoho item links (added Dec 2026): which Zoho item each model / part is, so serials can be picked from Zoho stock.
    const addCols = (table, cols) => {
      const have = this.sql.exec(`PRAGMA table_info(${table})`).toArray().map((c) => c.name);
      for (const c of cols) if (!have.includes(c)) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${c} TEXT`);
    };
    addCols('conversion_printers', ['from_item_id', 'from_item_sku', 'from_item_name', 'to_item_id', 'to_item_sku', 'to_item_name']);
    addCols('conversion_parts', ['old_item_id', 'old_item_sku', 'old_item_name', 'new_item_id', 'new_item_sku', 'new_item_name']);
    addCols('vendors', ['zoho_id']);
    addCols('conversions', ['customer_zoho_id', 'customer_name', 'customer_gstin', 'customer_place']);
    this.sql.exec('CREATE INDEX IF NOT EXISTS conv_printer_sn ON conversion_printers(printer_sn_norm)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS conv_part_new ON conversion_parts(new_sn_norm)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS conv_part_old ON conversion_parts(old_sn_norm)');
    this._convReady = true;
  },

  // ---------- Vendors (suppliers of printers and parts) ----------
  vendorList() {
    this.convReady();
    return this.all('SELECT * FROM vendors ORDER BY active DESC, name COLLATE NOCASE');
  },
  checkVendor(r) {
    const name = clean(r.name, 200);
    if (!name) throw new ValidationError({ name: 'Vendor name is required' });
    const email = clean(r.email, 200);
    if (email && !/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(email)) throw new ValidationError({ email: 'Enter a valid email' });
    const gstin = clean(r.gstin, 20).toUpperCase();
    if (gstin && !/^[0-9A-Z]{15}$/.test(gstin)) throw new ValidationError({ gstin: 'GSTIN has 15 letters and digits' });
    return { name, gstin: gstin || null, contact_name: clean(r.contact_name, 150) || null, email: email || null, phone: clean(r.phone, 40) || null };
  },
  // Quick add from the conversion form (anyone who can edit). Returns the existing vendor if the name is already there.
  convVendorAdd(user, { record }) {
    this.convReady();
    const v = this.checkVendor(record || {});
    const same = this.one('SELECT * FROM vendors WHERE name = ? COLLATE NOCASE', v.name);
    if (same) return { vendor: same, vendors: this.vendorList() };
    this.sql.exec('INSERT INTO vendors (name, gstin, contact_name, email, phone, active, created_at) VALUES (?,?,?,?,?,1,?)',
      v.name, v.gstin, v.contact_name, v.email, v.phone, Date.now());
    const vendor = this.one('SELECT * FROM vendors WHERE id = last_insert_rowid()');
    this.audit(user, 'create', 'vendors', vendor.id, { name: v.name });
    return { vendor, vendors: this.vendorList() };
  },
  // Customers straight from Zoho Books (the converted printers go to them).
  async convZohoCustomers(user, { q }) {
    this.convReady();
    const text = String(q || '').trim();
    if (text.length < 2) return { customers: [] };
    if (this.env.ZOHO_DEV_BASE) (await import('./zoho.js')).useZohoDev(this.env.ZOHO_DEV_BASE);
    return { customers: await (await this.zoho()).customerSearch(text) };
  },
  async convZohoCustomer(user, { id }) {
    this.convReady();
    const zid = String(id || '').replace(/\D/g, '').slice(0, 30);
    if (!zid) throw new ValidationError({ customer: 'Choose a customer from Zoho' });
    if (this.env.ZOHO_DEV_BASE) (await import('./zoho.js')).useZohoDev(this.env.ZOHO_DEV_BASE);
    const d = await (await this.zoho()).customerGet(zid);
    if (!d) throw new ValidationError({ customer: 'That customer is no longer in Zoho' });
    return { customer: d };
  },
  // Printer serial picked from Zoho stock: find the purchase bill it came in on (supplier, bill no., date).
  // The supplier is added to / linked in Masters → Vendors from Zoho.
  async convZohoSerialBill(user, { itemId, sn }) {
    this.convReady();
    if (this.env.ZOHO_DEV_BASE) (await import('./zoho.js')).useZohoDev(this.env.ZOHO_DEV_BASE);
    const z = await this.zoho();
    const b = await z.billForSerial(String(itemId || '').replace(/\D/g, ''), String(sn || '').trim());
    if (!b) return { found: false };
    let vendor = null;
    if (b.vendorId) {
      try { vendor = (await this.convVendorFromZoho(user, { zohoId: b.vendorId })).vendor; } catch { vendor = null; }
    }
    return { found: true, bill: b, vendor, vendors: this.vendorList() };
  },

  // Suppliers straight from Zoho Books (contacts of type vendor), so nobody has to type them.
  async convZohoVendors(user, { q }) {
    this.convReady();
    const text = String(q || '').trim();
    if (text.length < 2) return { vendors: [] };
    if (this.env.ZOHO_DEV_BASE) (await import('./zoho.js')).useZohoDev(this.env.ZOHO_DEV_BASE);
    const z = await this.zoho();
    const local = this.vendorList();
    const list = await z.vendorSearch(text);
    return { vendors: list.map((v) => ({ ...v, localId: (local.find((l) => l.zoho_id === v.id) || local.find((l) => l.name.toLowerCase() === String(v.name || '').toLowerCase()))?.id || null })) };
  },
  // Picks a Zoho vendor: adds it to Masters → Vendors with GSTIN, contact, email and phone from Zoho,
  // or links the vendor already there (only empty fields are filled; nothing typed by hand is overwritten).
  async convVendorFromZoho(user, { zohoId }) {
    this.convReady();
    const zid = String(zohoId || '').replace(/\D/g, '').slice(0, 30);
    if (!zid) throw new ValidationError({ zohoId: 'Choose a vendor from Zoho' });
    if (this.env.ZOHO_DEV_BASE) (await import('./zoho.js')).useZohoDev(this.env.ZOHO_DEV_BASE);
    const z = await this.zoho();
    const d = await z.customerGet(zid);
    if (!d) throw new ValidationError({ zohoId: 'That vendor is no longer in Zoho' });
    const gstin = /^[0-9A-Z]{15}$/.test(String(d.gstin || '').toUpperCase()) ? String(d.gstin).toUpperCase() : null;
    const email = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(d.email || '') ? d.email : null;
    const v = { name: clean(d.name, 200), gstin, contact_name: clean(d.contactName, 150) || null, email, phone: clean(d.phone, 40) || null };
    let row = this.one('SELECT * FROM vendors WHERE zoho_id = ?', zid) || this.one('SELECT * FROM vendors WHERE name = ? COLLATE NOCASE', v.name);
    if (row) {
      this.sql.exec(`UPDATE vendors SET zoho_id = ?, gstin = COALESCE(NULLIF(gstin, ''), ?), contact_name = COALESCE(NULLIF(contact_name, ''), ?),
        email = COALESCE(NULLIF(email, ''), ?), phone = COALESCE(NULLIF(phone, ''), ?), active = 1 WHERE id = ?`, zid, v.gstin, v.contact_name, v.email, v.phone, row.id);
    } else {
      this.sql.exec('INSERT INTO vendors (name, gstin, contact_name, email, phone, active, created_at, zoho_id) VALUES (?,?,?,?,?,1,?,?)',
        v.name, v.gstin, v.contact_name, v.email, v.phone, Date.now(), zid);
      row = this.one('SELECT * FROM vendors WHERE id = last_insert_rowid()');
      this.audit(user, 'create', 'vendors', row.id, { name: v.name, from: 'zoho' });
    }
    return { vendor: this.one('SELECT * FROM vendors WHERE id = ?', row.id), vendors: this.vendorList() };
  },
  saveVendor(user, r, id) {
    this.convReady();
    const v = this.checkVendor(r);
    if (this.one('SELECT id FROM vendors WHERE name = ? COLLATE NOCASE AND id != ?', v.name, id || 0)) throw new ValidationError({ name: 'This vendor is already in the list' });
    const active = r.active === false || r.active === 0 || r.active === '0' ? 0 : 1;
    if (id) this.sql.exec('UPDATE vendors SET name = ?, gstin = ?, contact_name = ?, email = ?, phone = ?, active = ? WHERE id = ?', v.name, v.gstin, v.contact_name, v.email, v.phone, active, id);
    else this.sql.exec('INSERT INTO vendors (name, gstin, contact_name, email, phone, active, created_at) VALUES (?,?,?,?,?,1,?)', v.name, v.gstin, v.contact_name, v.email, v.phone, Date.now());
  },
  vendorUses(id) {
    this.convReady();
    return this.one('SELECT COUNT(*) AS n FROM conversion_printers WHERE vendor_id = ?', id).n
      + this.one('SELECT COUNT(*) AS n FROM conversion_parts WHERE source_vendor_id = ?', id).n;
  },

  // ---------- Lookups ----------
  // What we know about a printer: the register (model, customer), the last conversion, and the supplier / invoice
  // entered for it before. Used to fill a new conversion and by the New RMA form.
  convSerialInfo(user, { sn }) {
    this.convReady();
    const norm = snNorm(sn);
    if (!norm || norm.length < 3) return { sn, device: null, last: null, purchase: null };
    let device = null;
    try { device = this.cpFindSerial(user, { sn, loose: false }).device || null; } catch { /* care packs off */ }
    const rows = this.all(`SELECT p.*, c.conv_no, c.done_date, c.id AS cid FROM conversion_printers p JOIN conversions c ON c.id = p.conversion_id
      WHERE p.printer_sn_norm = ? ORDER BY c.done_date DESC, c.id DESC`, norm);
    const last = rows[0] ? { id: rows[0].cid, conv_no: rows[0].conv_no, done_date: rows[0].done_date, model_from: rows[0].model_from, model_to: rows[0].model_to } : null;
    const p = rows.find((r) => r.vendor_name || r.purchase_invoice_no);
    const purchase = p ? { vendor_id: p.vendor_id, vendor_name: p.vendor_name, purchase_invoice_no: p.purchase_invoice_no, purchase_invoice_date: p.purchase_invoice_date } : null;
    let model = last?.model_to || device?.printer_model || null;
    if (!model) model = this.one('SELECT printer_model FROM tickets WHERE printer_sn_norm = ? AND printer_model IS NOT NULL ORDER BY created_at DESC LIMIT 1', norm)?.printer_model || null;
    return { sn, device, last, purchase, model, customer: device?.customer_name || null };
  },

  // Warnings for a conversion being entered (never blocking).
  convCheck(user, { printers = [], id = 0 }) {
    this.convReady();
    if (!Array.isArray(printers)) return { printers: [] };
    const seen = new Map();
    return {
      printers: printers.slice(0, MAX_PRINTERS).map((p) => {
        const notes = [];
        const norm = snNorm(p?.printer_sn);
        if (!norm) return { notes };
        if (seen.has(norm)) notes.push({ tone: 'bad', text: 'This printer is listed twice in this conversion.' });
        seen.set(norm, true);
        const info = this.convSerialInfo(user, { sn: p.printer_sn });
        if (!info.device) notes.push({ tone: 'warn', text: 'Not in the care pack register.' });
        else if (p.model_from && info.device.printer_model && snNorm(info.device.printer_model) !== snNorm(p.model_from) && snNorm(info.last?.model_to) !== snNorm(p.model_from)) {
          notes.push({ tone: 'warn', text: `The register says model ${info.device.printer_model}, not ${p.model_from}.` });
        }
        const prev = this.all(`SELECT c.conv_no, c.done_date, p.model_to FROM conversion_printers p JOIN conversions c ON c.id = p.conversion_id
          WHERE p.printer_sn_norm = ? AND c.id != ? ORDER BY c.done_date DESC`, norm, Number(id) || 0);
        if (prev.length) {
          const same = p.model_to && prev.find((x) => snNorm(x.model_to) === snNorm(p.model_to));
          notes.push({ tone: same ? 'bad' : 'note', text: same ? `Already converted to ${same.model_to} on ${dmy(same.done_date)} (${same.conv_no}).` : `Converted before: ${prev.map((x) => `${x.conv_no} → ${x.model_to || '—'}`).join(', ')}.` });
        }
        const open = this.all("SELECT id, ticket_no, faulty_part FROM tickets WHERE printer_sn_norm = ? AND closed_at IS NULL AND status NOT IN ('CLOSED','CLOSED_RETURNED')", norm);
        if (open.length) notes.push({ tone: 'warn', text: `Open RMA on this printer: ${open.map((t) => t.ticket_no).join(', ')}.`, rmas: open.map((t) => ({ id: t.id, ticket_no: t.ticket_no })) });
        for (const part of (Array.isArray(p.parts) ? p.parts : []).slice(0, MAX_PARTS)) {
          const n = snNorm(part?.new_sn);
          if (!n) continue;
          const other = this.one(`SELECT c.conv_no, pr.printer_sn FROM conversion_parts x JOIN conversions c ON c.id = x.conversion_id
            JOIN conversion_printers pr ON pr.id = x.printer_id WHERE x.new_sn_norm = ? AND c.id != ? LIMIT 1`, n, Number(id) || 0);
          if (other) notes.push({ tone: 'bad', text: `Part ${part.new_sn} is already recorded as fitted in printer ${other.printer_sn} (${other.conv_no}).` });
          const t = this.one('SELECT ticket_no, printer_sn FROM tickets WHERE faulty_part_sn_norm = ? OR received_part_sn_norm = ? LIMIT 1', n, n);
          if (t) notes.push({ tone: 'warn', text: `Part ${part.new_sn} appears on RMA ${t.ticket_no} (printer ${t.printer_sn}).` });
        }
        return { notes, info: { model: info.model, customer: info.customer, purchase: info.purchase, device: info.device ? { printer_model: info.device.printer_model, customer_name: info.device.customer_name, invoice_number: info.device.invoice_number } : null } };
      }),
    };
  },

  // ---------- Save / read ----------
  checkConversion(user, c, printers) {
    const done_date = String(c?.done_date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(done_date)) throw new ValidationError({ done_date: 'Enter the date the work was done' });
    if (done_date > new Date(Date.now() + 5.5 * 3600000 + 86400000).toISOString().slice(0, 10)) throw new ValidationError({ done_date: 'The date cannot be in the future' });
    const types = (Array.isArray(c?.types) ? c.types : []).map(String).filter((t) => CONV_TYPES.includes(t));
    if (!types.length) throw new ValidationError({ types: 'Tick what was done' });
    if (!Array.isArray(printers) || !printers.length) throw new ValidationError({ printers: 'Add at least one printer' });
    if (printers.length > MAX_PRINTERS) throw new ValidationError({ printers: `At most ${MAX_PRINTERS} printers in one conversion` });
    const vendors = new Map(this.vendorList().map((v) => [v.id, v]));
    const seen = new Set();
    const out = printers.map((p, i) => {
      const n = i + 1;
      const sn = snClean(p?.printer_sn);
      if (!snNorm(sn)) throw new ValidationError({ [`p${i}.printer_sn`]: `Printer ${n}: enter the serial number` });
      if (seen.has(snNorm(sn))) throw new ValidationError({ [`p${i}.printer_sn`]: `Printer ${n}: ${sn} is listed twice` });
      seen.add(snNorm(sn));
      const model_from = clean(p.model_from, 60);
      const model_to = clean(p.model_to, 60);
      if (!model_from) throw new ValidationError({ [`p${i}.model_from`]: `Printer ${n}: enter the original model` });
      if (types.includes('Model change') && !model_to) throw new ValidationError({ [`p${i}.model_to`]: `Printer ${n}: choose the model it was converted to` });
      const vendor_id = Number(p.vendor_id) || null;
      if (vendor_id && !vendors.has(vendor_id)) throw new ValidationError({ [`p${i}.vendor_id`]: `Printer ${n}: choose the supplier from the list` });
      const pid = String(p.purchase_invoice_date || '').slice(0, 10);
      if (pid && !/^\d{4}-\d{2}-\d{2}$/.test(pid)) throw new ValidationError({ [`p${i}.purchase_invoice_date`]: `Printer ${n}: invoice date is not a date` });
      const parts = (Array.isArray(p.parts) ? p.parts : []).filter((x) => x && (x.part || x.old_sn || x.new_sn));
      if (parts.length > MAX_PARTS) throw new ValidationError({ [`p${i}.parts`]: `Printer ${n}: at most ${MAX_PARTS} part rows` });
      if (!parts.length && !types.includes('Model change') && !types.includes('Other')) throw new ValidationError({ [`p${i}.parts`]: `Printer ${n}: add the part that was changed` });
      return {
        printer_sn: sn, printer_sn_norm: snNorm(sn), model_from, model_to: model_to || null, model_to_id: Number(p.model_to_id) || null,
        from_item: zitem(p.from_item), to_item: zitem(p.to_item),
        customer_name: clean(p.customer_name, 200) || null, vendor_id, vendor_name: vendor_id ? vendors.get(vendor_id).name : clean(p.vendor_name, 200) || null,
        purchase_invoice_no: clean(p.purchase_invoice_no, 80) || null, purchase_invoice_date: pid || null,
        parts: parts.map((x, k) => {
          const action = CONV_ACTIONS.includes(String(x.action || '').toUpperCase()) ? String(x.action).toUpperCase() : 'REPLACED';
          const part = clean(x.part, 60);
          if (!part) throw new ValidationError({ [`p${i}.parts`]: `Printer ${n}, part ${k + 1}: choose the part` });
          const old_sn = snClean(x.old_sn);
          const new_sn = snClean(x.new_sn);
          if (action !== 'ADDED' && action !== 'REMOVED' && !new_sn) throw new ValidationError({ [`p${i}.parts`]: `Printer ${n}, ${part}: enter the serial of the part fitted` });
          if (action === 'ADDED' && !new_sn) throw new ValidationError({ [`p${i}.parts`]: `Printer ${n}, ${part}: enter the serial of the part added` });
          if (action === 'REMOVED' && !old_sn) throw new ValidationError({ [`p${i}.parts`]: `Printer ${n}, ${part}: enter the serial of the part removed` });
          const sid = Number(x.source_vendor_id) || null;
          if (sid && !vendors.has(sid)) throw new ValidationError({ [`p${i}.parts`]: `Printer ${n}, ${part}: choose the part source from the list` });
          return {
            action, part, old_sn: action === 'ADDED' ? null : old_sn || null, old_spec: action === 'ADDED' ? null : clean(x.old_spec, 60) || null,
            new_sn: action === 'REMOVED' ? null : new_sn || null, new_spec: action === 'REMOVED' ? null : clean(x.new_spec, 60) || null,
            source_vendor_id: sid, source_name: sid ? vendors.get(sid).name : clean(x.source_name, 200) || null,
            old_item: action === 'ADDED' ? zitem(null) : zitem(x.old_item), new_item: action === 'REMOVED' ? zitem(null) : zitem(x.new_item),
          };
        }),
      };
    });
    // Customer the converted printers go to (picked from Zoho on the form); copied onto every printer.
    const customer = { zoho_id: String(c.customer_zoho_id || '').replace(/\D/g, '').slice(0, 30) || null, name: clean(c.customer_name, 200) || null,
      gstin: /^[0-9A-Z]{15}$/.test(String(c.customer_gstin || '').toUpperCase()) ? String(c.customer_gstin).toUpperCase() : null, place: clean(c.customer_place, 120) || null };
    if (customer.name) for (const p of out) p.customer_name = customer.name;
    return { done_date, types, oem_ref: clean(c.oem_ref, 120) || null, notes: String(c.notes || '').trim().slice(0, 2000) || null, printers: out, customer };
  },
  nextConvNo(done_date) {
    const ym = done_date.slice(2, 4) + done_date.slice(5, 7);
    const key = `seq:conv:${ym}`;
    let n = Number(this.one('SELECT value FROM meta WHERE key = ?', key)?.value || 0);
    let no;
    do { n++; no = `CNV-${ym}-${String(n).padStart(4, '0')}`; } while (this.one('SELECT 1 AS x FROM conversions WHERE conv_no = ?', no));
    this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, String(n));
    return no;
  },
  convSave(user, { id, conversion, printers }) {
    this.convReady();
    const v = this.checkConversion(user, conversion || {}, printers);
    const now = Date.now();
    let cid = Number(id) || 0;
    if (cid) {
      const old = this.convRow(cid);
      this.sql.exec('UPDATE conversions SET done_date = ?, types = ?, oem_ref = ?, notes = ?, updated_at = ?, updated_by = ? WHERE id = ?',
        v.done_date, JSON.stringify(v.types), v.oem_ref, v.notes, now, user.name, cid);
      if (v.customer.name || old.customer_name) this.sql.exec('UPDATE conversions SET customer_zoho_id = ?, customer_name = ?, customer_gstin = ?, customer_place = ? WHERE id = ?', v.customer.zoho_id, v.customer.name, v.customer.gstin, v.customer.place, cid);
      this.sql.exec('DELETE FROM conversion_parts WHERE conversion_id = ?', cid);
      this.sql.exec('DELETE FROM conversion_printers WHERE conversion_id = ?', cid);
      this.audit(user, 'update', 'conversion', cid, { conv_no: old.conv_no, printers: v.printers.length });
    } else {
      const no = this.nextConvNo(v.done_date);
      this.sql.exec(`INSERT INTO conversions (conv_no, done_date, types, oem_ref, notes, status, created_at, created_by, updated_at, updated_by)
        VALUES (?,?,?,?,?,'DONE',?,?,?,?)`, no, v.done_date, JSON.stringify(v.types), v.oem_ref, v.notes, now, user.name, now, user.name);
      cid = this.one('SELECT last_insert_rowid() AS id').id;
      if (v.customer.name) this.sql.exec('UPDATE conversions SET customer_zoho_id = ?, customer_name = ?, customer_gstin = ?, customer_place = ? WHERE id = ?', v.customer.zoho_id, v.customer.name, v.customer.gstin, v.customer.place, cid);
      this.audit(user, 'create', 'conversion', cid, { conv_no: no, printers: v.printers.length });
    }
    v.printers.forEach((p, i) => {
      this.sql.exec(`INSERT INTO conversion_printers (conversion_id, seq, printer_sn, printer_sn_norm, model_from, model_to, model_to_id, customer_name,
        vendor_id, vendor_name, purchase_invoice_no, purchase_invoice_date, from_item_id, from_item_sku, from_item_name, to_item_id, to_item_sku, to_item_name)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      cid, i + 1, p.printer_sn, p.printer_sn_norm, p.model_from, p.model_to, p.model_to_id, p.customer_name, p.vendor_id, p.vendor_name,
      p.purchase_invoice_no, p.purchase_invoice_date, p.from_item.id, p.from_item.sku, p.from_item.name, p.to_item.id, p.to_item.sku, p.to_item.name);
      const pid = this.one('SELECT last_insert_rowid() AS id').id;
      p.parts.forEach((x, k) => {
        this.sql.exec(`INSERT INTO conversion_parts (conversion_id, printer_id, seq, action, part, old_sn, old_sn_norm, old_spec, new_sn, new_sn_norm, new_spec,
          source_vendor_id, source_name, old_item_id, old_item_sku, old_item_name, new_item_id, new_item_sku, new_item_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        cid, pid, k + 1, x.action, x.part, x.old_sn, snNorm(x.old_sn), x.old_spec, x.new_sn, snNorm(x.new_sn), x.new_spec, x.source_vendor_id, x.source_name,
        x.old_item.id, x.old_item.sku, x.old_item.name, x.new_item.id, x.new_item.sku, x.new_item.name);
      });
    });
    return this.convGet(user, { id: cid });
  },
  // ---------- Zoho lookups (read only) ----------
  // Search Zoho items for the model / part pickers.
  async convZohoItems(user, { q }) {
    const text = String(q || '').trim();
    if (text.length < 2) return { items: [] };
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    const z = await this.zoho();
    return { items: (await z.itemSearch(text)).slice(0, 40) };
  },
  // Serial numbers of a Zoho item that are still in stock, marked if TrackMyRMA already used them in a conversion.
  async convZohoSerials(user, { itemId }) {
    const id = String(itemId || '').replace(/\D/g, '');
    if (!id) throw err(422, 'Choose the model or part from Zoho first.');
    this.convReady();
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    const z = await this.zoho();
    const list = await z.serialNumbers(id, { inStockOnly: true });
    const usedAs = (sn) => {
      const n = snNorm(sn);
      if (!n) return null;
      const pr = this.one(`SELECT c.conv_no FROM conversion_printers p JOIN conversions c ON c.id = p.conversion_id WHERE p.printer_sn_norm = ? ORDER BY c.id DESC LIMIT 1`, n);
      if (pr) return `printer in ${pr.conv_no}`;
      const pt = this.one(`SELECT c.conv_no, p.printer_sn FROM conversion_parts x JOIN conversion_printers p ON p.id = x.printer_id JOIN conversions c ON c.id = x.conversion_id
        WHERE x.new_sn_norm = ? ORDER BY c.id DESC LIMIT 1`, n);
      return pt ? `fitted in ${pt.printer_sn} (${pt.conv_no})` : null;
    };
    return { itemId: id, serials: list.map((x) => ({ sn: x.sn, status: x.status, used: usedAs(x.sn) })) };
  },

  convRow(id) {
    this.convReady();
    const c = this.one('SELECT * FROM conversions WHERE id = ?', Number(id) || 0);
    if (!c) throw err(404, 'Conversion not found');
    return c;
  },
  convView(c) {
    const printers = this.all('SELECT * FROM conversion_printers WHERE conversion_id = ? ORDER BY seq', c.id);
    const parts = this.all('SELECT * FROM conversion_parts WHERE conversion_id = ? ORDER BY printer_id, seq', c.id);
    let types = [];
    try { types = JSON.parse(c.types || '[]'); } catch { /* none */ }
    return { ...c, types, printers: printers.map((p) => ({ ...p, parts: parts.filter((x) => x.printer_id === p.id) })) };
  },
  convGet(user, { id }) {
    const c = this.convView(this.convRow(id));
    return { conversion: c, check: this.convCheck(user, { printers: c.printers, id: c.id }), types: CONV_TYPES, parts: CONV_PARTS };
  },
  convList(user, { q } = {}) {
    this.convReady();
    const key = clean(q, 100);
    let ids = null;
    if (key) {
      const n = snNorm(key);
      const like = `%${key}%`;
      ids = new Set(this.all(`SELECT DISTINCT c.id FROM conversions c LEFT JOIN conversion_printers p ON p.conversion_id = c.id
        LEFT JOIN conversion_parts x ON x.conversion_id = c.id
        WHERE c.conv_no LIKE ?1 OR c.oem_ref LIKE ?1 OR p.model_from LIKE ?1 OR p.model_to LIKE ?1 OR p.vendor_name LIKE ?1 OR p.customer_name LIKE ?1
          OR p.purchase_invoice_no LIKE ?1 OR (?2 IS NOT NULL AND (p.printer_sn_norm LIKE ?3 OR x.new_sn_norm LIKE ?3 OR x.old_sn_norm LIKE ?3))`,
      like, n, n ? `%${n}%` : null).map((r) => r.id));
    }
    const rows = this.all('SELECT * FROM conversions ORDER BY done_date DESC, id DESC LIMIT 500').filter((c) => !ids || ids.has(c.id));
    return {
      rows: rows.map((c) => {
        const v = this.convView(c);
        return {
          id: c.id, conv_no: c.conv_no, done_date: c.done_date, types: v.types, status: c.status, email_sent_at: c.email_sent_at, email_count: c.email_count,
          zoho_adj_status: c.zoho_adj_status || null, zoho_adj_mode: c.zoho_adj_mode || null, zoho_req_at: c.zoho_req_at || null,
          ack_ref: c.ack_ref, created_by: c.created_by, printers: v.printers.length,
          serials: v.printers.map((p) => p.printer_sn), models: [...new Set(v.printers.map((p) => `${p.model_from}${p.model_to ? ` → ${p.model_to}` : ''}`))],
          vendors: [...new Set(v.printers.map((p) => p.vendor_name).filter(Boolean))], customers: [...new Set(v.printers.map((p) => p.customer_name).filter(Boolean))],
        };
      }),
    };
  },
  convDelete(user, { id }) {
    const c = this.convRow(id);
    if (c.zoho_adj_id) throw Object.assign(new Error(`${c.conv_no} is written to Zoho (adjustment ${c.zoho_adj_ref || c.zoho_adj_id}), so it is kept as the record of that stock change.`), { status: 409 });
    this.sql.exec('DELETE FROM conversion_parts WHERE conversion_id = ?', c.id);
    this.sql.exec('DELETE FROM conversion_printers WHERE conversion_id = ?', c.id);
    this.sql.exec('DELETE FROM conversions WHERE id = ?', c.id);
    this.audit(user, 'delete', 'conversion', c.id, { conv_no: c.conv_no, emailSent: !!c.email_sent_at });
    return { ok: true };
  },
  convAck(user, { id, ack_ref }) {
    const c = this.convRow(id);
    const ref = clean(ack_ref, 120);
    if (!ref) throw new ValidationError({ ack_ref: 'Enter the OEM acknowledgement / reference' });
    this.sql.exec("UPDATE conversions SET ack_ref = ?, ack_at = ?, ack_by = ?, status = 'CLOSED', updated_at = ?, updated_by = ? WHERE id = ?",
      ref, Date.now(), user.name, Date.now(), user.name, c.id);
    this.audit(user, 'acknowledge', 'conversion', c.id, { conv_no: c.conv_no, ref });
    return this.convGet(user, { id: c.id });
  },

  // ---------- Email to the OEM ----------
  // Defaults: recipients of the last conversion email (Sanjay: "refill based on email"), subject and wording like
  // the emails sent by hand ("Printer T6204e Printer Converted to T6304e and RFID_<serials>").
  convEmailDefaults(user, { id }) {
    const c = this.convView(this.convRow(id));
    const last = this.one('SELECT email_to, email_cc FROM conversions WHERE email_sent_at IS NOT NULL ORDER BY email_sent_at DESC LIMIT 1');
    const sign = this.one('SELECT value FROM meta WHERE key = ?', `conv_sign:${user.userId || user.email || user.name}`)?.value;
    const from = [...new Set(c.printers.map((p) => p.model_from))];
    const to = [...new Set(c.printers.map((p) => p.model_to).filter(Boolean))];
    const rfid = c.printers.some((p) => p.parts.some((x) => isRfid(x.part) && x.action !== 'REMOVED'));
    const serials = c.printers.map((p) => p.printer_sn).join(',');
    const modelText = from.length === 1 && to.length === 1 ? `Printer ${from[0]} Printer Converted to ${to[0]}` : to.length ? `Printers converted to ${to.join(' / ')}` : `Printer ${from.join(' / ')} parts changed`;
    const subject = `${modelText}${rfid ? ' and RFID' : ''}_${serials}`.slice(0, 300);
    const intro = `Sir,\n\n${modelText} Printer Details${rfid ? ' and\nRFID Installed' : ''}`;
    const company = user.companyName || '';
    return {
      to: last?.email_to || '', cc: last?.email_cc || '', subject, intro,
      closing: sign || `with Warm Regards\n${user.name}${company ? `\n${company}` : ''}`,
      lastTo: !!last, fileName: `${c.conv_no}.xlsx`, replyTo: this.settings().company_email || user.email || null,
      // Sent from the company sending mailbox (e.g. jagdish@); replies go to that same mailbox.
      from: (() => { const m = this.mailSenderGet(); return m.mode === 'own' && m.fromEmail ? m.fromEmail : null; })(),
      bcc: String(this.settings().oem_rma_email_bcc || '').split(/[,;\s]+/).map((e) => e.trim()).filter(Boolean),
      zohoBlock: this.convEmailBlock(id),
    };
  },
  // The table columns follow the emails sent before; extra columns appear only when used.
  convEmailTable(c) {
    const head = (p) => p.parts.find((x) => isHeadPart(x.part));
    const rfid = (p) => p.parts.find((x) => isRfid(x.part) && x.action !== 'REMOVED');
    const others = (p) => p.parts.filter((x) => !isHeadPart(x.part) && !isRfid(x.part));
    const withSpec = (sn, spec) => (sn ? `${sn}${spec ? ` (${spec})` : ''}` : '');
    const anyOther = c.printers.some((p) => others(p).length);
    const anyRemovedRfid = c.printers.some((p) => p.parts.some((x) => isRfid(x.part) && x.action === 'REMOVED'));
    const cols = ['MODEL - ORIGINAL', 'MODEL - CONVERTED TO', 'PRINTER S/NO', 'SUPPLIER', 'PURCHASE INVOICE NO', 'INVOICE DATE', 'ORIGINAL TPH S/NO', 'ORIGINAL PART',
      'INSTALLED TPH S/NO', 'RFID INSTALLED S/NO', ...(anyRemovedRfid ? ['RFID REMOVED S/NO'] : []), ...(anyOther ? ['OTHER PART CHANGES'] : []), 'PART SOURCE'];
    const rows = c.printers.map((p) => {
      const h = head(p);
      const r = rfid(p);
      const rr = p.parts.find((x) => isRfid(x.part) && x.action === 'REMOVED');
      const sources = [...new Set(p.parts.map((x) => x.source_name).filter(Boolean))].join(', ');
      return [p.model_from, p.model_to || p.model_from, p.printer_sn, (p.vendor_name || '').toUpperCase(), p.purchase_invoice_no || '', dmy(p.purchase_invoice_date),
        h ? withSpec(h.old_sn, h.old_spec) : '', h ? 'HEAD' : '', h ? withSpec(h.new_sn, h.new_spec) : '', r ? withSpec(r.new_sn, r.new_spec || 'RFID') : '',
        ...(anyRemovedRfid ? [rr ? rr.old_sn || '' : ''] : []),
        ...(anyOther ? [others(p).map((x) => `${x.part} ${x.action.toLowerCase()}${x.old_sn ? `: ${x.old_sn}` : ''}${x.new_sn ? ` → ${x.new_sn}` : ''}${x.new_spec ? ` (${x.new_spec})` : ''}`).join('; ')] : []),
        sources.toUpperCase()];
    });
    return { cols, rows };
  },
  convEmailBuild(user, { id, intro, closing }) {
    const c = this.convView(this.convRow(id));
    const { cols, rows } = this.convEmailTable(c);
    const para = (t) => esc(t).replace(/\n/g, '<br>');
    const th = 'background:#E0874A;color:#111;font-weight:700;font-size:11px;text-transform:uppercase;padding:4px 6px;border:1px solid #9a9a9a;text-align:left;vertical-align:bottom';
    const td = 'font-size:11px;font-weight:700;padding:4px 6px;border:1px solid #9a9a9a;vertical-align:top';
    const table = `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:14px 0;font-family:Arial,sans-serif">`
      + `<tr>${cols.map((h) => `<th style="${th}">${esc(h)}</th>`).join('')}</tr>`
      + rows.map((r) => `<tr>${r.map((x) => `<td style="${td}">${esc(x)}</td>`).join('')}</tr>`).join('') + '</table>';
    const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#111"><p>${para(intro || '')}</p>${table}<p style="color:#1f2a7a;font-style:italic">${para(closing || '')}</p></div>`;
    const pad = (s, n) => String(s).padEnd(n);
    const widths = cols.map((h, i) => Math.min(30, Math.max(h.length, ...rows.map((r) => String(r[i]).length))));
    const text = `${intro || ''}\n\n${cols.map((h, i) => pad(h, widths[i])).join(' | ')}\n${rows.map((r) => r.map((x, i) => pad(x, widths[i])).join(' | ')).join('\n')}\n\n${closing || ''}`;
    return { html, text, cols, rows, conv_no: c.conv_no };
  },
  convEmailRecord(user, { id, to, cc, subject, how, closing }) {
    const c = this.convRow(id);
    const now = Date.now();
    this.sql.exec(`UPDATE conversions SET email_to = ?, email_cc = ?, email_subject = ?, email_sent_at = ?, email_sent_by = ?, email_how = ?, email_count = email_count + 1,
      status = CASE WHEN status IN ('CLOSED', 'FINISHED') THEN status ELSE 'SENT' END, updated_at = ?, updated_by = ? WHERE id = ?`,
    String(to || '').slice(0, 1000), String(cc || '').slice(0, 1000), String(subject || '').slice(0, 300), now, user.name, ['own', 'mailbox'].includes(how) ? how : 'app', now, user.name, c.id);
    if (closing) this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `conv_sign:${user.userId || user.email || user.name}`, String(closing).slice(0, 1000));
    this.audit(user, 'email', 'conversion', c.id, { conv_no: c.conv_no, how: how === 'own' ? 'marked as sent from own mail program' : how === 'mailbox' ? 'company mailbox' : 'TrackMyRMA sender', to, cc });
    this.convFinishCheck(c.id);
    return this.convGet(user, { id: c.id });
  },

  // ---------- Device history / part checks ----------
  convForSerial(norm) {
    this.convReady();
    return this.all(`SELECT p.*, c.conv_no, c.done_date, c.types, c.id AS cid, c.created_by FROM conversion_printers p JOIN conversions c ON c.id = p.conversion_id
      WHERE p.printer_sn_norm = ? ORDER BY c.done_date, c.id`, norm).map((p) => ({
      id: p.cid, conv_no: p.conv_no, done_date: p.done_date, created_by: p.created_by, model_from: p.model_from, model_to: p.model_to,
      vendor_name: p.vendor_name, purchase_invoice_no: p.purchase_invoice_no, purchase_invoice_date: p.purchase_invoice_date,
      parts: this.all('SELECT action, part, old_sn, old_spec, new_sn, new_spec, source_name FROM conversion_parts WHERE printer_id = ? ORDER BY seq', p.id),
    }));
  },
  // The newest part of this kind fitted by a conversion (for "which head is in the printer now").
  convLastPart(norm, faultyPart) {
    this.convReady();
    const head = isHeadPart(faultyPart);
    const key = String(faultyPart || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return this.all(`SELECT x.part, x.new_sn, x.new_spec, c.conv_no, c.done_date FROM conversion_parts x JOIN conversion_printers p ON p.id = x.printer_id
      JOIN conversions c ON c.id = x.conversion_id WHERE p.printer_sn_norm = ? AND x.new_sn IS NOT NULL ORDER BY c.done_date DESC, c.id DESC`, norm)
      .find((x) => (head ? isHeadPart(x.part) : String(x.part).toLowerCase().replace(/[^a-z0-9]/g, '') === key)) || null;
  },
};
