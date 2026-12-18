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

    return {
      from: fromIso, to: toIso, total: rows.length, hasSales,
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
