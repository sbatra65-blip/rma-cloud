// Reports and charts (mixed into the Company Durable Object).
// reportData: the Reports page tabs (failures, print heads, warranty, customers, conversions, monthly summary).
// dashCharts: the small charts on the Dashboard. reportMonthlyMail: the summary emailed on the 1st (off by default).
import { DEFAULT_RULES } from './warranty.js';

const err = (status, message) => Object.assign(new Error(message), { status });
const IST = 5.5 * 3600e3;
const DAY = 86400000;
const COMPLETED = ['DISPATCHED_TO_CUSTOMER', 'CLOSED', 'CLOSED_RETURNED'];
const OPEN_STAGES = [
  ['OPEN', 'Open'], ['AWAITING_OEM_RMA', 'Awaiting OEM RMA'], ['OEM_RMA_RECEIVED', 'OEM RMA received'], ['DISPATCHED_TO_OEM', 'Sent to OEM'],
  ['OEM_PART_SHIPPED', 'Part on the way'], ['GOODS_RECEIVED_FROM_OEM', 'Received from OEM'],
];
const isHead = (p) => /\b(print\s*)?head\b|\btph\b|printhead/i.test(String(p || ''));
const norm = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
const monthKey = (ms) => new Date(ms + IST).toISOString().slice(0, 7);
const monthLabel = (k) => new Date(`${k}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', year: '2-digit', timeZone: 'UTC' });
const istToday = () => new Date(Date.now() + IST).toISOString().slice(0, 10);
const dayStart = (iso) => Date.parse(`${iso}T00:00:00Z`) - IST; // start of that day in IST, as ms
const lastMonths = (n, endIso = istToday()) => {
  const out = [];
  const [y, m] = endIso.split('-').map(Number);
  for (let i = n - 1; i >= 0; i--) { const d = new Date(Date.UTC(y, m - 1 - i, 1)); out.push(d.toISOString().slice(0, 7)); }
  return out;
};
const avg = (a) => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 10) / 10 : null);
const validIso = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

export const reportsMethods = {
  // Whole-period numbers for the Reports page. from/to: YYYY-MM-DD (IST), RMAs raised in that period.
  reportData(user, { from, to } = {}) {
    const today = istToday();
    const toIso = validIso(to) ? to : today;
    const fromIso = validIso(from) ? from : new Date(Date.parse(`${toIso}T00:00:00Z`) - 365 * DAY).toISOString().slice(0, 10);
    if (fromIso > toIso) throw err(422, 'The start date is after the end date.');
    const a = dayStart(fromIso); const b = dayStart(toIso) + DAY - 1;
    const rows = this.all(`SELECT id, ticket_no, status, created_at, closed_at, customer_company, printer_model, printer_sn, printer_sn_norm, faulty_part,
      faulty_part_sn_norm, tph_mileage, cover_type, created_by, is_imported FROM tickets WHERE created_at BETWEEN ? AND ? ORDER BY created_at`, a, b);
    const has = (t) => !!this.one("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", t);
    const hasSales = has('sales_serials');
    const months = (() => { const out = []; let k = fromIso.slice(0, 7); const end = toIso.slice(0, 7); while (k <= end && out.length < 37) { out.push(k); const [y, m] = k.split('-').map(Number); k = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7); } return out; })();

    // ---- Failures by model and part; failure rate = RMAs ÷ units sold (Zoho sales invoices, same period) ----
    const byModel = new Map();
    for (const t of rows) {
      const k = (t.printer_model || '—').trim() || '—';
      const m = byModel.get(k) || { model: k, rmas: 0, parts: new Map() };
      m.rmas++; const p = (t.faulty_part || 'Other').trim(); m.parts.set(p, (m.parts.get(p) || 0) + 1);
      byModel.set(k, m);
    }
    let sales = [];
    if (hasSales) sales = this.all('SELECT item_name, sku, serial_norm FROM sales_serials WHERE invoice_date BETWEEN ? AND ?', fromIso, toIso);
    const soldFor = (model) => {
      const k = norm(model);
      if (!hasSales || k.length < 3) return null;
      return sales.filter((x) => norm(x.item_name).includes(k) || norm(x.sku).includes(k)).length;
    };
    const models = [...byModel.values()].map((m) => {
      const top = [...m.parts.entries()].sort((x, y) => y[1] - x[1])[0];
      const sold = soldFor(m.model);
      return { model: m.model, rmas: m.rmas, sold, rate: sold && sold >= 10 ? Math.round((m.rmas / sold) * 1000) / 10 : null, topPart: top ? `${top[0]} (${top[1]})` : '' };
    }).sort((x, y) => y.rmas - x.rmas);
    const partCount = new Map();
    for (const t of rows) { const p = (t.faulty_part || 'Other').trim(); partCount.set(p, (partCount.get(p) || 0) + 1); }
    const parts = [...partCount.entries()].map(([part, n]) => ({ part, n })).sort((x, y) => y.n - x.n);
    const sns = [...new Set(rows.map((t) => t.printer_sn_norm).filter(Boolean))];
    const repeats = [];
    for (let i = 0; i < sns.length; i += 90) {
      const chunk = sns.slice(i, i + 90);
      const q = this.all(`SELECT printer_sn_norm, MAX(printer_sn) AS sn, MAX(printer_model) AS model, MAX(customer_company) AS customer, COUNT(*) AS n,
        GROUP_CONCAT(faulty_part, ', ') AS parts, MAX(created_at) AS last FROM tickets WHERE printer_sn_norm IN (${chunk.map(() => '?').join(',')})
        GROUP BY printer_sn_norm HAVING COUNT(*) >= 2`, ...chunk);
      repeats.push(...q);
    }
    repeats.sort((x, y) => y.n - x.n || y.last - x.last);

    // ---- Print heads ----
    const rules = (() => { try { return { ...DEFAULT_RULES, ...JSON.parse(this.one("SELECT value FROM meta WHERE key = 'warranty:rules'")?.value || '{}') }; } catch { return DEFAULT_RULES; } })();
    const heads = rows.filter((t) => isHead(t.faulty_part));
    const spareSet = new Set();
    if (hasSales) {
      const hsn = [...new Set(heads.map((t) => t.faulty_part_sn_norm).filter(Boolean))];
      for (let i = 0; i < hsn.length; i += 90) {
        const chunk = hsn.slice(i, i + 90);
        for (const r of this.all(`SELECT serial_norm FROM sales_serials WHERE serial_norm IN (${chunk.map(() => '?').join(',')})`, ...chunk)) spareSet.add(r.serial_norm);
      }
    }
    const kms = heads.map((t) => (t.tph_mileage === null || t.tph_mileage === '' ? null : Number(t.tph_mileage) / 1000)).filter((x) => x !== null && !Number.isNaN(x));
    const buckets = [[0, 5], [5, 10], [10, 15], [15, 20], [20, 25], [25, 30], [30, Infinity]];
    const headHist = buckets.map(([lo, hi]) => ({ label: hi === Infinity ? `${lo}+` : `${lo}–${hi}`, n: kms.filter((k) => k >= lo && k < hi).length }));
    const headRows = heads.map((t) => ({ ticket_no: t.ticket_no, id: t.id, created_at: t.created_at, model: t.printer_model, serial: t.printer_sn, customer: t.customer_company,
      km: t.tph_mileage === null || t.tph_mileage === '' ? null : Math.round(Number(t.tph_mileage) / 100) / 10, spare: spareSet.has(t.faulty_part_sn_norm), cover: t.cover_type || '' }));

    // ---- Warranty ----
    const coverOf = (t) => (t.cover_type === 'standard' ? 'standard' : t.cover_type === 'care_pack' ? 'care_pack' : 'other');
    const warrMonths = months.map((k) => {
      const inM = rows.filter((t) => monthKey(t.created_at) === k);
      return { month: k, label: monthLabel(k), standard: inM.filter((t) => coverOf(t) === 'standard').length, care_pack: inM.filter((t) => coverOf(t) === 'care_pack').length, other: inM.filter((t) => coverOf(t) === 'other').length };
    });
    const blocks = has('warranty_blocks') ? this.all('SELECT at, serial, model, part, customer, reason FROM warranty_blocks WHERE at BETWEEN ? AND ? ORDER BY at DESC', a, b) : [];
    const reasonCount = new Map();
    for (const x of blocks) reasonCount.set(x.reason, (reasonCount.get(x.reason) || 0) + 1);
    for (const m of warrMonths) m.blocked = blocks.filter((x) => monthKey(x.at) === m.month).length;

    // ---- Customers ----
    const byCust = new Map();
    for (const t of rows) {
      const k = t.customer_company || '—';
      const c = byCust.get(k) || { customer: k, rmas: 0, open: 0, days: [] };
      c.rmas++; if (!COMPLETED.includes(t.status)) c.open++;
      if (t.closed_at) c.days.push((t.closed_at - t.created_at) / DAY);
      byCust.set(k, c);
    }
    const customers = [...byCust.values()].map((c) => ({ customer: c.customer, rmas: c.rmas, open: c.open, avgDays: avg(c.days) })).sort((x, y) => y.rmas - x.rmas);

    // ---- Conversions ----
    let conversions = { months: [], rows: [], pairs: [] };
    if (has('conversions')) {
      const ccols = this.all('PRAGMA table_info(conversions)').map((x) => x.name);
      const zcols = ccols.includes('zoho_adj_status') ? 'c.zoho_adj_status, c.zoho_adj_mode' : 'NULL AS zoho_adj_status, NULL AS zoho_adj_mode';
      const cv = this.all(`SELECT c.id, c.conv_no, c.done_date, c.status, ${zcols},
        (SELECT COUNT(*) FROM conversion_printers p WHERE p.conversion_id = c.id) AS printers,
        (SELECT COUNT(*) FROM conversion_parts x WHERE x.conversion_id = c.id AND x.old_sn IS NOT NULL AND x.old_sn != '') AS parts_out,
        (SELECT COUNT(*) FROM conversion_parts x WHERE x.conversion_id = c.id AND x.new_sn IS NOT NULL AND x.new_sn != '') AS parts_in
        FROM conversions c WHERE c.done_date BETWEEN ? AND ? ORDER BY c.done_date DESC`, fromIso, toIso);
      const ids = cv.map((c) => c.id);
      const pairs = new Map();
      for (let i = 0; i < ids.length; i += 90) {
        const chunk = ids.slice(i, i + 90);
        for (const p of this.all(`SELECT model_from, model_to FROM conversion_printers WHERE conversion_id IN (${chunk.map(() => '?').join(',')})`, ...chunk)) {
          const k = `${p.model_from || '?'} → ${p.model_to || '?'}`; pairs.set(k, (pairs.get(k) || 0) + 1);
        }
      }
      conversions = {
        rows: cv,
        months: months.map((k) => ({ month: k, label: monthLabel(k), printers: cv.filter((c) => c.done_date.slice(0, 7) === k).reduce((s, c) => s + c.printers, 0) })),
        pairs: [...pairs.entries()].map(([pair, n]) => ({ pair, n })).sort((x, y) => y.n - x.n),
      };
    }

    // ---- Monthly summary (period totals + month by month) ----
    const closedIn = this.all('SELECT created_at, closed_at FROM tickets WHERE closed_at BETWEEN ? AND ?', a, b);
    const summaryMonths = months.map((k) => {
      const cl = closedIn.filter((t) => monthKey(t.closed_at) === k);
      return { month: k, label: monthLabel(k), new: rows.filter((t) => monthKey(t.created_at) === k).length, closed: cl.length, avgDays: avg(cl.map((t) => (t.closed_at - t.created_at) / DAY)) };
    });
    const summary = {
      new: rows.length, closed: closedIn.length, avgDays: avg(closedIn.map((t) => (t.closed_at - t.created_at) / DAY)),
      openNow: this.one(`SELECT COUNT(*) AS n FROM tickets WHERE status NOT IN (${COMPLETED.map(() => '?').join(',')})`, ...COMPLETED).n,
      months: summaryMonths,
    };

    // ---- OEM turnaround (days between the steps, per OEM) ----
    const full = rows.length ? this.all(`SELECT t.id, t.ticket_no, t.created_at, t.closed_at, t.oem_rma_assign_date, t.oem_dispatch_date, t.goods_received_date, t.dispatch_to_customer_date,
      t.printer_model, t.faulty_part, t.status, COALESCE(o.name, 'Not set') AS oem FROM tickets t LEFT JOIN models m ON m.id = t.model_id LEFT JOIN products p ON p.id = m.product_id
      LEFT JOIN oems o ON o.id = p.oem_id WHERE t.created_at BETWEEN ? AND ?`, a, b) : [];
    const dd = (x, y) => { // days from x to y; x, y: ms or YYYY-MM-DD
      const ms = (v) => (v === null || v === undefined || v === '' ? null : typeof v === 'number' ? v : Date.parse(`${String(v).slice(0, 10)}T00:00:00Z`) - IST);
      const p = ms(x); const q = ms(y);
      if (p === null || q === null || Number.isNaN(p) || Number.isNaN(q) || q < p) return null;
      return (q - p) / DAY;
    };
    const STEPS = [['Raised → OEM RMA #', (t) => dd(t.created_at, t.oem_rma_assign_date)], ['OEM RMA # → sent to OEM', (t) => dd(t.oem_rma_assign_date, t.oem_dispatch_date)],
      ['With OEM', (t) => dd(t.oem_dispatch_date || t.oem_rma_assign_date, t.goods_received_date)], ['Received → to customer', (t) => dd(t.goods_received_date, t.dispatch_to_customer_date)],
      ['Raised → closed', (t) => dd(t.created_at, t.closed_at)]];
    const oemDays = (t) => STEPS[2][1](t);
    const oemNames = [...new Set(full.map((t) => t.oem))];
    const turnaround = {
      steps: STEPS.map(([step, f]) => ({ step, avg: avg(full.map(f).filter((x) => x !== null)), n: full.map(f).filter((x) => x !== null).length })),
      oems: oemNames.map((oem) => {
        const ts = full.filter((t) => t.oem === oem);
        const od = ts.map(oemDays).filter((x) => x !== null);
        return { oem, rmas: ts.length, done: od.length, avgOemDays: avg(od), within30: od.length ? Math.round((od.filter((x) => x <= 30).length / od.length) * 100) : null, over30: od.filter((x) => x > 30).length };
      }).sort((x, y) => y.rmas - x.rmas),
      months: months.map((k) => ({ month: k, label: monthLabel(k), avgOemDays: avg(full.filter((t) => monthKey(t.created_at) === k).map(oemDays).filter((x) => x !== null)) })),
      slow: full.map((t) => ({ id: t.id, ticket_no: t.ticket_no, oem: t.oem, model: t.printer_model, part: t.faulty_part, days: oemDays(t) })).filter((x) => x.days !== null && x.days > 30).sort((x, y) => y.days - x.days).slice(0, 100)
        .map((x) => ({ ...x, days: Math.round(x.days) })),
    };

    // ---- Staff activity ----
    const ev = this.all('SELECT by_name, action FROM ticket_events WHERE at BETWEEN ? AND ?', a, b);
    const staffMap = new Map();
    const bump = (name, k) => { if (!name || name === 'System') return; const x = staffMap.get(name) || { name, raised: 0, updates: 0, oemEmails: 0, closed: 0 }; x[k]++; staffMap.set(name, x); };
    for (const t of rows) if (!t.is_imported) bump(t.created_by, 'raised');
    for (const e of ev) {
      if (/^created$|^imported$/.test(e.action)) continue;
      bump(e.by_name, 'updates');
      if (/^OEM email sent/i.test(e.action)) bump(e.by_name, 'oemEmails');
      if (/^status: (Closed|Dispatched to Customer)/i.test(e.action)) bump(e.by_name, 'closed');
    }
    const staff = [...staffMap.values()].sort((x, y) => y.updates + y.raised - (x.updates + x.raised));

    return {
      from: fromIso, to: toIso, total: rows.length, hasSales, turnaround, staff,
      failures: { models, parts, repeats: repeats.slice(0, 200) },
      heads: { total: heads.length, avgKm: avg(kms), spare: headRows.filter((h) => h.spare).length, overLimit: kms.filter((k) => k > rules.headKm).length, limitKm: rules.headKm, hist: headHist, rows: headRows },
      warranty: { months: warrMonths, standard: rows.filter((t) => coverOf(t) === 'standard').length, carePack: rows.filter((t) => coverOf(t) === 'care_pack').length,
        other: rows.filter((t) => coverOf(t) === 'other').length, blocked: blocks.length, reasons: [...reasonCount.entries()].map(([reason, n]) => ({ reason, n })).sort((x, y) => y.n - x.n), blocks: blocks.slice(0, 500) },
      customers,
      conversions,
      summary,
      monthlyMail: this.one("SELECT value FROM meta WHERE key = 'reports:monthly'")?.value === '1',
    };
  },

  // Reports about today (no date range): ageing of open RMAs, late parts, warranties and care packs ending soon.
  reportNow(user, { days = 60 } = {}) {
    const win = Math.min(365, Math.max(7, Number(days) || 60));
    const today = istToday();
    const now = Date.now();
    const has = (t) => !!this.one("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", t);
    const cols = this.all('PRAGMA table_info(tickets)').map((c) => c.name);
    const shipCols = cols.includes('oem_eta') ? 'oem_eta, oem_ship_via, oem_awb, oem_ship_date' : "NULL AS oem_eta, NULL AS oem_ship_via, NULL AS oem_awb, NULL AS oem_ship_date";
    const open = this.all(`SELECT id, ticket_no, status, created_at, updated_at, customer_company, printer_model, printer_sn, faulty_part, oem_rma_number, oem_dispatch_date, ${shipCols}
      FROM tickets WHERE status NOT IN (${COMPLETED.map(() => '?').join(',')}) ORDER BY created_at`, ...COMPLETED);
    const WITH_OEM = ['AWAITING_OEM_RMA', 'DISPATCHED_TO_OEM', 'OEM_PART_SHIPPED'];
    const B = [[0, 7, '0–7 days'], [8, 15, '8–15'], [16, 30, '16–30'], [31, 60, '31–60'], [61, Infinity, '60+']];
    const ageOf = (t) => Math.floor((now - t.created_at) / DAY);
    const ageing = {
      buckets: B.map(([lo, hi, label]) => {
        const inB = open.filter((t) => { const g = ageOf(t); return g >= lo && g <= hi; });
        return { label, us: inB.filter((t) => !WITH_OEM.includes(t.status)).length, oem: inB.filter((t) => WITH_OEM.includes(t.status)).length };
      }),
      rows: open.map((t) => ({ id: t.id, ticket_no: t.ticket_no, status: t.status, age: ageOf(t), idle: Math.floor((now - (t.updated_at || t.created_at)) / DAY), withOem: WITH_OEM.includes(t.status),
        customer: t.customer_company, model: t.printer_model, serial: t.printer_sn, part: t.faulty_part })).sort((x, y) => y.age - x.age).slice(0, 300),
    };
    const late = {
      parts: open.filter((t) => t.status === 'OEM_PART_SHIPPED' && t.oem_eta && t.oem_eta < today).map((t) => ({ id: t.id, ticket_no: t.ticket_no, customer: t.customer_company, model: t.printer_model,
        part: t.faulty_part, oemRma: t.oem_rma_number, via: t.oem_ship_via, awb: t.oem_awb, shipDate: t.oem_ship_date, eta: t.oem_eta,
        daysLate: Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${t.oem_eta}T00:00:00Z`)) / DAY) })).sort((x, y) => y.daysLate - x.daysLate),
      atOem: open.filter((t) => t.status === 'DISPATCHED_TO_OEM' && t.oem_dispatch_date && (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${t.oem_dispatch_date}T00:00:00Z`)) / DAY > 30)
        .map((t) => ({ id: t.id, ticket_no: t.ticket_no, customer: t.customer_company, model: t.printer_model, part: t.faulty_part, oemRma: t.oem_rma_number, sent: t.oem_dispatch_date,
          days: Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${t.oem_dispatch_date}T00:00:00Z`)) / DAY) })).sort((x, y) => y.days - x.days),
      noOemRma: open.filter((t) => t.status === 'AWAITING_OEM_RMA' && ageOf(t) > 7).map((t) => ({ id: t.id, ticket_no: t.ticket_no, customer: t.customer_company, model: t.printer_model, part: t.faulty_part, age: ageOf(t) }))
        .sort((x, y) => y.age - x.age),
    };
    // Standard warranty ending within the window (printers / devices sold; spare parts and care-pack serials left out).
    let ending = { rows: [], customers: [] };
    if (has('sales_serials')) {
      let rules = DEFAULT_RULES;
      try { rules = { ...DEFAULT_RULES, ...JSON.parse(this.one("SELECT value FROM meta WHERE key = 'warranty:rules'")?.value || '{}') }; } catch { /* defaults */ }
      const addM = (iso, mo) => { const [y, m, d] = iso.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1 + mo, d)); if (t.getUTCDate() !== d) t.setUTCDate(0); return new Date(t.getTime() - DAY).toISOString().slice(0, 10); };
      const maxM = Math.max(rules.printerMonths, rules.bluebirdMonths);
      const earliest = new Date(Date.parse(`${today}T00:00:00Z`) - (maxM * 31 + 5) * DAY).toISOString().slice(0, 10);
      const until = new Date(Date.parse(`${today}T00:00:00Z`) + win * DAY).toISOString().slice(0, 10);
      const cp = has('cp_devices') ? new Set(this.all('SELECT serial_number FROM cp_devices').map((r) => norm(r.serial_number))) : new Set();
      const sold = this.all('SELECT serial, serial_norm, invoice_no, invoice_date, customer_name, item_name, sku FROM sales_serials WHERE invoice_date >= ?', earliest);
      const rowsE = [];
      for (const x of sold) {
        if (/head|platen|roller|adaptor|adapter|power supply|cable|battery|ribbon|label/i.test(`${x.item_name} ${x.sku}`)) continue;
        if (cp.has(x.serial_norm)) continue;
        const blue = /blue\s*bird|bluebird/i.test(`${x.item_name} ${x.sku}`);
        const end = addM(x.invoice_date, blue ? rules.bluebirdMonths : rules.printerMonths);
        if (end < today || end > until) continue;
        rowsE.push({ serial: x.serial, item: x.item_name, customer: x.customer_name, invoice: x.invoice_no, invoiceDate: x.invoice_date, end,
          daysLeft: Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY) });
      }
      rowsE.sort((x, y) => x.end.localeCompare(y.end));
      const byC = new Map();
      for (const r of rowsE) byC.set(r.customer || '—', (byC.get(r.customer || '—') || 0) + 1);
      ending = { rows: rowsE.slice(0, 1000), customers: [...byC.entries()].map(([customer, n]) => ({ customer, n })).sort((x, y) => y.n - x.n) };
    }
    // Care packs ending within the window (and those that ended in the last 30 days), with RMAs raised against each.
    let renewals = { rows: [], months: [] };
    if (has('cp_devices')) {
      const fromD = new Date(Date.parse(`${today}T00:00:00Z`) - 30 * DAY).toISOString().slice(0, 10);
      const until = new Date(Date.parse(`${today}T00:00:00Z`) + win * DAY).toISOString().slice(0, 10);
      const r = this.all(`SELECT d.serial_number, d.warranty_end, d.care_pack_type, COALESCE(d.original_model, b.printer_model) AS model, b.customer_name, b.invoice_number
        FROM cp_devices d LEFT JOIN cp_batches b ON b.id = d.batch_id WHERE d.warranty_end BETWEEN ? AND ? ORDER BY d.warranty_end`, fromD, until);
      const rmaCount = (sn) => this.one('SELECT COUNT(*) AS n FROM tickets WHERE printer_sn_norm = ?', norm(sn)).n;
      renewals = {
        rows: r.slice(0, 1000).map((x) => ({ serial: x.serial_number, model: x.model, type: x.care_pack_type, customer: x.customer_name, invoice: x.invoice_number, end: x.warranty_end,
          daysLeft: Math.round((Date.parse(`${x.warranty_end}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY), rmas: rmaCount(x.serial_number) })),
      };
      const mk = new Map();
      for (const x of renewals.rows) { const k = x.end.slice(0, 7); mk.set(k, (mk.get(k) || 0) + 1); }
      renewals.months = [...mk.entries()].sort().map(([k, n]) => ({ month: k, label: monthLabel(k), n }));
    }
    return { today, days: win, ageing, late, ending, renewals };
  },

  // Small charts on the Dashboard: last 6 months, open RMAs by stage, a few headline numbers.
  dashCharts() { // (user) unused: counts only
    const ms = lastMonths(6);
    const a = dayStart(`${ms[0]}-01`);
    const made = this.all('SELECT created_at FROM tickets WHERE created_at >= ?', a);
    const closed = this.all('SELECT created_at, closed_at FROM tickets WHERE closed_at >= ?', a);
    const open = this.all(`SELECT status, COUNT(*) AS n FROM tickets WHERE status NOT IN (${COMPLETED.map(() => '?').join(',')}) GROUP BY status`, ...COMPLETED);
    const n = (s) => open.find((o) => o.status === s)?.n || 0;
    const since90 = Date.now() - 90 * DAY;
    const closed90 = this.all('SELECT created_at, closed_at FROM tickets WHERE closed_at >= ?', since90);
    const cols = this.all('PRAGMA table_info(tickets)').map((c) => c.name);
    const late = cols.includes('oem_eta') ? this.one("SELECT COUNT(*) AS n FROM tickets WHERE status = 'OEM_PART_SHIPPED' AND oem_eta IS NOT NULL AND oem_eta != '' AND oem_eta < ?", istToday()).n : 0;
    const thisMonth = monthKey(Date.now());
    return {
      months: ms.map((k) => ({ month: k, label: monthLabel(k), new: made.filter((t) => monthKey(t.created_at) === k).length, closed: closed.filter((t) => monthKey(t.closed_at) === k).length })),
      stages: OPEN_STAGES.map(([s, label]) => ({ status: s, label, n: n(s) })),
      kpi: { open: open.reduce((s, o) => s + o.n, 0), newThisMonth: made.filter((t) => monthKey(t.created_at) === thisMonth).length, avgDays: avg(closed90.map((t) => (t.closed_at - t.created_at) / DAY)), lateParts: late },
    };
  },

  reportSettingsSave(user, { monthly } = {}) {
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('reports:monthly', ?)", monthly ? '1' : '0');
    this.audit(user, 'reports_settings', 'settings', null, { monthly: !!monthly });
    return { monthlyMail: !!monthly };
  },

  // On the 1st (IST): last month's summary for the Admins and Managers, when turned on. Returns null when off.
  reportMonthlyMail(user, { companyName = '' } = {}) {
    if (this.one("SELECT value FROM meta WHERE key = 'reports:monthly'")?.value !== '1') return null;
    const [y, m] = istToday().split('-').map(Number);
    const first = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
    const last = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
    const d = this.reportData(null, { from: first, to: last });
    const label = monthLabel(first.slice(0, 7));
    const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const row = (k, v) => `<tr><td style="padding:4px 12px 4px 0;color:#555">${esc(k)}</td><td style="padding:4px 0"><b>${esc(v)}</b></td></tr>`;
    const list = (items) => items.length ? `<ul style="margin:4px 0 12px;padding-left:18px">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p style="color:#777">None</p>';
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">
      <h2 style="margin:0 0 8px">${esc(companyName)} — RMA summary for ${esc(label)}</h2>
      <table>${row('New RMAs', d.summary.new)}${row('Closed', d.summary.closed)}${row('Open now', d.summary.openNow)}${row('Average days to close', d.summary.avgDays ?? '—')}
      ${row('Standard warranty / care pack', `${d.warranty.standard} / ${d.warranty.carePack}`)}${row('Blocked by the warranty check', d.warranty.blocked)}
      ${row('Print head claims', d.heads.total)}${row('Printers converted', d.conversions.rows.reduce((s, c) => s + c.printers, 0))}</table>
      <h3 style="margin:16px 0 4px">Most RMAs by model</h3>${list(d.failures.models.slice(0, 5).map((x) => `${x.model}: ${x.rmas}${x.rate !== null ? ` (${x.rate}% of units sold)` : ''}`))}
      <h3 style="margin:16px 0 4px">Top customers</h3>${list(d.customers.slice(0, 5).map((x) => `${x.customer}: ${x.rmas} RMA${x.rmas === 1 ? '' : 's'}, ${x.open} open`))}
      <h3 style="margin:16px 0 4px">Printers with repeat RMAs</h3>${list(d.failures.repeats.slice(0, 5).map((x) => `${x.sn} (${x.model || ''}) — ${x.customer || ''}: ${x.n} RMAs`))}
      <p style="color:#777;font-size:12px;margin-top:16px">Open Reports in TrackMyRMA for charts and Excel. Turn this email off on the Reports page → Monthly summary.</p></div>`;
    return { subject: `RMA summary — ${label}`, html };
  },
};
