// Bulk shipment reading (mixed into the Company Durable Object).
//
// 1. Service-provider shipment tables (e.g. R-Logic's "Please refer the below shipment details" mail):
//    one email lists many OEM RMA numbers, each with the replacement part serial ("REPLACEMENT SL NO"),
//    the provider's DC number, the AWB and the ship date. Every row is applied to its own RMA.
// 2. Our own delivery challans in Zoho Books (read every day at 08:30 IST): one DC often carries many RMA replacement
//    parts to a customer. The DC text lists the OEM RMA numbers (either a plain list, or per line
//    "Printer S/No … RMA HEAD … RMA No …"). Every RMA on the DC is marked received (with the replacement serial),
//    dispatched on that challan (number, date, courier / docket when the DC gives one) and closed. The list of
//    RMAs closed is mailed to the company's RMA mailbox (setting dcread:notify_to, else the sending mailbox).
//
// Safety: nothing is overwritten silently. A value that differs from what the RMA already holds is logged as
// "check" and left alone. Every automatic change stores the RMA's values from before the change in
// auto_change_log, so it can be undone (autoChangeUndo) one change at a time.
import { isHeadPart } from './devices.js';

const SYSTEM_USER = { name: 'Email reader', email: null, role: 'Admin' };
const DC_USER = { name: 'Challan reader', email: null, role: 'Admin' };
const snNorm = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
// Case numbers compare without leading zeros: "00772880" = "772880". A "-2" suffix marks a re-shipment for the same case.
export function caseKey(v) { return String(v || '').trim().replace(/^\*+/, '').replace(/-\d+$/, '').replace(/^0+/, '').toUpperCase(); }
const OPEN = "status NOT IN ('CLOSED','CLOSED_RETURNED')";
// Columns an automatic change may touch (snapshotted before the change for undo).
const SNAP_COLS = ['status', 'oem_rma_number', 'oem_ship_via', 'oem_awb', 'oem_ship_date', 'oem_ship_note', 'oem_ship_from', 'oem_eta',
  'oem_repl_sn', 'oem_repl_dc', 'goods_received_date', 'received_part_sn', 'received_part_sn_norm', 'received_part_at', 'received_part_by',
  'challan_number', 'challan_date', 'dispatch_to_customer_date', 'dispatch_docket'];

export function migrateShipRead(sql) {
  const cols = sql.exec('PRAGMA table_info(tickets)').toArray().map((c) => c.name);
  if (cols.length) for (const c of ['oem_repl_sn', 'oem_repl_dc']) if (!cols.includes(c)) sql.exec(`ALTER TABLE tickets ADD COLUMN ${c} TEXT`);
  sql.exec(`CREATE TABLE IF NOT EXISTS auto_change_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, source TEXT, ref TEXT,
    ticket_id INTEGER NOT NULL, ticket_no TEXT, before TEXT NOT NULL, after TEXT, undone_at INTEGER, undone_by TEXT)`);
  sql.exec('CREATE INDEX IF NOT EXISTS auto_change_log_t ON auto_change_log(ticket_id)');
}

// ---------- Reading the words ----------
const SHIP_DATE = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/;
function isoDate(s) {
  const m = String(s || '').trim().match(SHIP_DATE);
  if (!m) return null;
  const y = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
  const d = Number(m[1]); const mo = Number(m[2]);
  if (!(d >= 1 && d <= 31 && mo >= 1 && mo <= 12)) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
// Only the newest message of the thread (quoted older mails can contain older tables).
function newestPart(text) {
  const t = String(text || '').replace(/\r/g, '');
  const m = t.search(/^_{8,}\s*$|^-{2,}\s*Original Message|^From:\s|^On .+ wrote:$|^-{3,}\s*On .+wrote/im);
  return m > 0 ? t.slice(0, m) : t;
}

// Shipment table → rows. Works on the vertical layout Outlook gives as plain text (one cell per line)
// and on tab / wide-space separated rows. Returns [] when there is no such table.
export function parseProviderTable(text) {
  const top = newestPart(text);
  const hi = top.search(/RMA\s*NO/i);
  if (hi < 0 || !/REPLACEMENT\s*SL/i.test(top)) return [];
  const after = top.slice(hi);
  // One cell per line (Outlook plain text); a line with tabs is a whole row.
  const cells = after.split('\n').flatMap((l) => (l.includes('\t') ? l.split('\t') : [l])).map((c) => c.trim()).filter(Boolean);
  // Header cells: everything before the first case number.
  const isCase = (c) => /^\*?0*\d{5,10}(-\d{1,2})?$/.test(c);
  const first = cells.findIndex(isCase);
  if (first < 1) return [];
  const header = cells.slice(0, first).map((h) => h.toUpperCase().replace(/\s+/g, ' '));
  const col = (re) => header.findIndex((h) => re.test(h));
  const ix = { rma: col(/RMA NO/), part: col(/PART NO/), spare: col(/SPARE SERIAL|OLD|DEFECT/), repl: col(/REPLACEMENT SL|REPLACEMENT S\/?N/),
    dc: col(/^DC|CHALLAN/), awb: col(/AWB|DOCKET|DKT|TRACKING/), date: col(/SHIP DATE|DISPATCH DATE|DATE/) };
  if (ix.rma < 0 || ix.repl < 0) return [];
  const courierHdr = ix.awb >= 0 ? header[ix.awb].replace(/\s*(AWB|DOCKET|DKT|TRACKING)\s*#?.*$/i, '').trim() : '';
  const n = header.length;
  const rows = [];
  for (let i = first; i + n - 1 < cells.length; i += n) {
    const r = cells.slice(i, i + n);
    if (!isCase(r[ix.rma])) break; // end of the table (signature etc.)
    const raw = r[ix.rma].replace(/^\*/, '');
    rows.push({
      caseRaw: raw, caseNo: caseKey(raw), reship: /-\d+$/.test(raw) ? raw.match(/-(\d+)$/)[1] : null,
      part: ix.part >= 0 ? r[ix.part] : null, spareSn: ix.spare >= 0 ? snNorm(String(r[ix.spare]).replace(/-\d{1,2}$/, '')) : null, replSn: snNorm(r[ix.repl]),
      providerDc: ix.dc >= 0 ? r[ix.dc] : null, awb: ix.awb >= 0 ? r[ix.awb].replace(/\s+/g, '') : null,
      shipDate: ix.date >= 0 ? isoDate(r[ix.date]) : null, courier: courierHdr ? titleCase(courierHdr) : null,
    });
  }
  return rows.filter((r) => r.caseNo && r.replSn);
}
function titleCase(s) { return String(s).toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()); }

// Delivery challan text → [{ caseNo, replSn, printerSn }].
// Styles seen: "RMA No. 772839,772841 772842 …" (plain list) and, per line,
// "Printer S/No. TEBT25270381 (RMA HEAD 5T264101543) RMA NO. 769377" / "RMA Head # 5T264101631 / RMA No # 00769189".
export function parseChallanText(text) {
  const t = String(text || '').replace(/\r/g, '');
  const out = []; const seen = new Set();
  const labels = [...t.matchAll(/RMA\s*No\.?\s*[#:.]*\s*/gi)];
  for (let k = 0; k < labels.length; k++) {
    const lab = labels[k];
    const start = lab.index + lab[0].length;
    const end = k + 1 < labels.length ? labels[k + 1].index : t.length;
    // The numbers right after the label, up to the next word (a list) — or just the first one (per-line style).
    const tail = t.slice(start, end);
    const listPart = tail.match(/^[\s.#:]*((?:0*\d{5,8}[\s,;/.]*)+)/);
    if (!listPart) continue;
    const nums = [...listPart[1].matchAll(/0*(\d{5,8})\b/g)].map((m) => m[1]);
    // Per-line style: the RMA head / printer serial before this label (since the previous label).
    const prevEnd = k > 0 ? labels[k - 1].index + labels[k - 1][0].length : 0;
    const block = t.slice(prevEnd, lab.index);
    // "RMA HEAD 5T264101543", "RMA Head # TA261102443", "New Head S/No. TA235101792", "RMA Motherboard # KC261100285": a serial must contain a digit.
    const head = nums.length === 1 ? block.match(/(?:RMA|New)\s*(?!No\b)[A-Za-z]+(?:\s+(?!No\b)[A-Za-z]+)?\s*(?:S\/?\s*No\.?)?\s*[#:.]*\s*(?=[A-Z-]*\d)([A-Z0-9][A-Z0-9-]{5,})/i) : null;
    // The first "S/No" of the block is the printer's ("Printer S/No. X", "TSC TE310 S/No # X", "T6304e S/No. X").
    const prn = nums.length === 1 ? block.match(/S\/?\s*No\.?\s*[#:.]*\s*(?=[A-Z]*\d)([A-Z0-9]{6,})/i) : null;
    for (const n of nums) {
      const key = caseKey(n);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ caseNo: key, replSn: head ? snNorm(head[1]) : null, printerSn: prn ? snNorm(prn[1]) : null });
    }
  }
  return out;
}
const COURIERS = [['FedEx', /fed\s*-?ex/i], ['DHL', /\bdhl\b/i], ['Blue Dart', /blue\s*dart/i], ['DTDC', /\bdtdc\b/i], ['Delhivery', /delhivery/i],
  ['Shree Maruti', /shre+\s*maruth?i/i], ['Trackon', /trackon/i], ['Professional Couriers', /professional\s+courier/i], ['By hand', /\bby\s*hand\b/i]];
// Courier and docket from the DC's reference number / notes, when Jagdish writes them there.
export function courierFrom(text) {
  const t = String(text || '');
  const c = COURIERS.find(([, re]) => re.test(t));
  const d = t.match(/(?:AWB|docket|dkt|pod|tracking)\s*(?:no\.?|#|:)?\s*([A-Z0-9-]{6,20})/i) || (c ? t.match(/\b([A-Z]?\d{7,14})\b/) : null);
  if (!c && !d) return null;
  return [c && c[0], d && d[1]].filter(Boolean).join(' ');
}

// ---------- Applying ----------
export const shipReadMethods = {
  // Stores the RMA's values before an automatic change (for undo).
  autoSnap(t, source, ref) {
    migrateShipRead(this.sql);
    const before = Object.fromEntries(SNAP_COLS.map((c) => [c, t[c] ?? null]));
    this.sql.exec('INSERT INTO auto_change_log (at, source, ref, ticket_id, ticket_no, before) VALUES (?, ?, ?, ?, ?, ?)', Date.now(), source, String(ref || '').slice(0, 200), t.id, t.ticket_no, JSON.stringify(before));
    return this.one('SELECT last_insert_rowid() AS id').id;
  },
  autoSnapDone(logId, ticketId) {
    const t = this.one('SELECT * FROM tickets WHERE id = ?', ticketId);
    const after = Object.fromEntries(SNAP_COLS.map((c) => [c, t?.[c] ?? null]));
    this.sql.exec('UPDATE auto_change_log SET after = ? WHERE id = ?', JSON.stringify(after), logId);
  },
  // Undo one automatic change: puts back the values from before it (only if nobody changed the RMA since).
  autoChangeUndo(user, { id }) {
    migrateShipRead(this.sql);
    const r = this.one('SELECT * FROM auto_change_log WHERE id = ?', Number(id) || 0);
    if (!r) throw Object.assign(new Error('That change is not in the log.'), { status: 404 });
    if (r.undone_at) throw Object.assign(new Error('That change was already undone.'), { status: 409 });
    const before = JSON.parse(r.before); const after = JSON.parse(r.after || '{}');
    const t = this.one('SELECT * FROM tickets WHERE id = ?', r.ticket_id);
    const moved = SNAP_COLS.filter((c) => after[c] !== undefined && String(t[c] ?? '') !== String(after[c] ?? ''));
    if (moved.length) throw Object.assign(new Error(`${t.ticket_no} was changed again since (${moved.join(', ')}). Undo the later change first, or fix it by hand.`), { status: 409 });
    const cols = SNAP_COLS.filter((c) => String(t[c] ?? '') !== String(before[c] ?? ''));
    if (cols.length) this.sql.exec(`UPDATE tickets SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ?, updated_by = ? WHERE id = ?`, ...cols.map((c) => before[c]), Date.now(), user.name, t.id);
    this.sql.exec('UPDATE auto_change_log SET undone_at = ?, undone_by = ? WHERE id = ?', Date.now(), user.name, r.id);
    this.event(t.id, user, 'Automatic change undone', `${r.source} ${r.ref}`.trim());
    this.audit(user, 'auto_change_undo', 'ticket', t.id, { log: r.id, cols });
    return { undone: r.id, ticket_no: t.ticket_no, restored: cols };
  },
  autoChangeList(user, { limit = 200 } = {}) {
    migrateShipRead(this.sql);
    return { rows: this.all('SELECT id, at, source, ref, ticket_id, ticket_no, undone_at, undone_by FROM auto_change_log ORDER BY id DESC LIMIT ?', Math.min(1000, Number(limit) || 200)) };
  },

  ticketByCase(caseNo) {
    return this.one(`SELECT * FROM tickets WHERE ltrim(trim(oem_rma_number), '0') = ? AND ${OPEN} ORDER BY created_at DESC LIMIT 1`, caseKey(caseNo))
      || this.one(`SELECT * FROM tickets WHERE ltrim(trim(oem_rma_number), '0') = ? ORDER BY created_at DESC LIMIT 1`, caseKey(caseNo));
  },

  // One row of a provider shipment table → its RMA. Returns { result, detail, ticket }.
  providerRowApply(row, mail, provider) {
    migrateShipRead(this.sql);
    let t = this.ticketByCase(row.caseNo);
    if (!t) return { result: 'no match', detail: `No RMA with OEM RMA ${row.caseNo}` };
    if (row.spareSn && t.printer_sn_norm && t.faulty_part_sn_norm && row.spareSn !== t.printer_sn_norm && row.spareSn !== t.faulty_part_sn_norm && !row.reship) {
      return { result: 'check', detail: `${t.ticket_no}: the mail's spare serial ${row.spareSn} is not this RMA's printer ${t.printer_sn} / part ${t.faulty_part_sn || '-'}. Not changed.`, ticket: t };
    }
    const done = [];
    const ref = `${mail.subject || ''} · ${row.caseRaw}`;
    // Replacement serial: a re-shipment ("-2") replaces the earlier one; otherwise never overwrite a different value.
    if (t.oem_repl_sn && t.oem_repl_sn !== row.replSn && !row.reship) {
      return { result: 'check', detail: `${t.ticket_no} already has replacement ${t.oem_repl_sn}; the mail says ${row.replSn}. Not changed.`, ticket: t };
    }
    if (t.received_part_sn_norm && t.received_part_sn_norm !== row.replSn && !row.reship) {
      return { result: 'check', detail: `${t.ticket_no} was received with head ${t.received_part_sn}; the mail says ${row.replSn}. Not changed.`, ticket: t };
    }
    const logId = this.autoSnap(t, 'provider mail', ref);
    if (t.oem_repl_sn !== row.replSn) {
      this.sql.exec('UPDATE tickets SET oem_repl_sn = ?, oem_repl_dc = ?, updated_at = ?, updated_by = ? WHERE id = ?', row.replSn, row.providerDc || null, Date.now(), SYSTEM_USER.name, t.id);
      this.event(t.id, SYSTEM_USER, row.reship ? `Replacement re-shipped (${row.caseRaw})` : 'Replacement serial from provider', `${t.oem_repl_sn ? `${t.oem_repl_sn} → ` : ''}${row.replSn}${row.providerDc ? ` · DC ${row.providerDc}` : ''}`);
      done.push(`replacement ${row.replSn}`);
    }
    // Shipping (only while the part is still on its way to us).
    t = this.one('SELECT * FROM tickets WHERE id = ?', t.id);
    const via = [provider, row.courier].filter(Boolean).join(' / ') || null;
    if (this.nextActions(t).includes('oem_shipped') && (row.awb !== t.oem_awb || t.status !== 'OEM_PART_SHIPPED')) {
      const cfg = this.oemMailCfg();
      const eta = row.shipDate && cfg.daysIndia !== null ? new Date(Date.parse(`${row.shipDate}T00:00:00Z`) + cfg.daysIndia * 86400000).toISOString().slice(0, 10) : '';
      const shipDate = row.shipDate && row.shipDate <= istToday() ? row.shipDate : '';
      this.ticketAction(SYSTEM_USER, { id: t.id, action: 'oem_shipped', data: { oem_ship_via: via || '', oem_awb: row.awb || '', oem_ship_date: shipDate, oem_ship_from: 'India', oem_eta: eta } });
      done.push(`on the way: ${[via, row.awb && `AWB ${row.awb}`, row.shipDate].filter(Boolean).join(' · ')}`);
    }
    // Already received from the OEM but the serial was not typed in: fill it from the provider's list.
    t = this.one('SELECT * FROM tickets WHERE id = ?', t.id);
    if (!t.received_part_sn && ['GOODS_RECEIVED_FROM_OEM', 'DISPATCHED_TO_CUSTOMER'].includes(t.status)) {
      this.sql.exec('UPDATE tickets SET received_part_sn = ?, received_part_sn_norm = ?, received_part_at = ?, received_part_by = ? WHERE id = ?', row.replSn, row.replSn, Date.now(), SYSTEM_USER.name, t.id);
      this.event(t.id, SYSTEM_USER, 'Received part serial (from provider mail)', row.replSn);
      done.push(`received serial ${row.replSn}`);
    }
    this.autoSnapDone(logId, t.id);
    if (!done.length) { this.sql.exec('DELETE FROM auto_change_log WHERE id = ? AND after = before', logId); return { result: 'no change', detail: `${t.ticket_no} already up to date`, ticket: t }; }
    this.event(t.id, SYSTEM_USER, 'Read from provider shipment mail', String(mail.subject || '').slice(0, 200));
    return { result: 'updated', detail: `${t.ticket_no}: ${done.join('; ')}`, ticket: t };
  },

  // A provider mail with a shipment table: every row is applied and logged on its own line (key = mail key + case).
  providerMailApply(mail, rows) {
    const prov = this.all("SELECT rma_provider FROM oems WHERE rma_provider IS NOT NULL AND rma_provider != ''").map((o) => o.rma_provider);
    const fromDom = String(mail.from || '').toLowerCase();
    const provider = prov.find((p) => fromDom.includes(p.toLowerCase().replace(/[^a-z0-9]+/g, '-'))) || prov.find((p) => fromDom.includes(p.toLowerCase().replace(/[^a-z0-9]+/g, ''))) || prov[0] || null;
    const counts = { updated: 0, check: 0, skipped: 0 };
    for (const row of rows) {
      const key = `${mail.key}#${row.caseRaw}`;
      if (this.one("SELECT 1 AS x FROM oem_mail_log WHERE key = ? AND result IN ('updated','no change')", key)) continue;
      let r;
      try { r = this.providerRowApply(row, mail, provider); } catch (e) { r = { result: 'error', detail: e.message }; }
      if (r.result === 'updated') counts.updated++; else if (r.result === 'no change') counts.skipped++; else counts.check++;
      this.sql.exec(`INSERT OR REPLACE INTO oem_mail_log (key, at, source, received_at, subject, case_no, serial, ticket_id, ticket_no, result, detail, candidates, parsed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`, key, Date.now(), mail.source, mail.receivedAt || null, `${String(mail.subject).slice(0, 240)} [row ${row.caseRaw}]`,
      row.caseNo, row.spareSn || null, r.ticket?.id || null, r.ticket?.ticket_no || null, r.result, String(r.detail || '').slice(0, 500), JSON.stringify({ table: row }));
    }
    return counts;
  },

  // ---------- Our delivery challans in Zoho Books ----------
  dcReadCfg() {
    const g = (k, d = '') => this.one('SELECT value FROM meta WHERE key = ?', `dcread:${k}`)?.value ?? d;
    return { on: g('on', '0') === '1', notifyTo: g('notify_to', ''), last: (() => { try { return JSON.parse(g('last', 'null')); } catch { return null; } })() };
  },
  // Reads delivery challans made in the last `days` days and applies the RMA numbers on them.
  async dcReadRun({ days = 10, user = null, only = null, preview = false } = {}) {
    migrateShipRead(this.sql);
    const cfg = this.dcReadCfg();
    if (!cfg.on && !user) return { skipped: 'off' };
    const z = await this.zoho();
    const since = new Date(Date.now() + 5.5 * 3600e3 - days * 86400000).toISOString().slice(0, 10);
    const list = [];
    for (let page = 1; page <= 3; page++) {
      const d = await z.call('GET', 'deliverychallans', { query: { date_start: since, sort_column: 'date', sort_order: 'D', per_page: 200, page, ...(only ? { search_text: only } : {}) } });
      list.push(...(d.deliverychallans || []));
      if (!d.page_context?.has_more_page) break;
    }
    // Fetch the challans first (network), then apply them all at once (so a preview can be rolled back).
    const fetched = [];
    for (const s of list) {
      if (only && s.deliverychallan_number !== only) continue;
      if (['void', 'draft'].includes(String(s.status || '').toLowerCase())) continue;
      if (!only && !preview && this.one('SELECT 1 AS x FROM meta WHERE key = ? AND value = ?', `dcread:seen:${s.deliverychallan_id}`, String(s.last_modified_time || ''))) continue;
      const d = (await z.call('GET', `deliverychallans/${encodeURIComponent(s.deliverychallan_id)}`)).deliverychallan || {};
      fetched.push({ s, d });
    }
    const PREVIEW = Symbol('preview');
    let result;
    const work = () => { result = this.dcApplyAll(fetched, user); if (preview) throw PREVIEW; };
    if (preview) {
      try { this.ctx.storage.transactionSync(work); } catch (e) { if (e !== PREVIEW) throw e; }
      return { preview: true, ...result.counts, rows: result.rows, closedList: result.closed, flagged: result.flagged };
    }
    work();
    const last = { at: Date.now(), ...result.counts, closed: result.closed.length, by: user?.name || 'schedule' };
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('dcread:last', ?)", JSON.stringify(last));
    return { ...last, rows: result.rows, closedList: result.closed, flagged: result.flagged, notifyTo: this.dcReadNotifyTo() };
  },
  // Applies fetched challans (synchronous: no network). Returns counts, closed, flagged and one row per RMA found.
  dcApplyAll(fetched, user) {
    const counts = { challans: 0, rmas: 0, updated: 0, check: 0, skipped: 0 };
    const closed = []; const flagged = []; const out = [];
    for (const { s, d } of fetched) {
      const lines = d.line_items || [];
      const text = lines.map((l) => `${l.name || ''}\n${l.description || ''}`).join('\n');
      const found = parseChallanText(text);
      this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `dcread:seen:${s.deliverychallan_id}`, String(s.last_modified_time || ''));
      if (!found.length) {
        // An RMA part sent without RMA numbers in the DC text (e.g. "As per other side list"): flag it so the DC is corrected.
        if (lines.some((l) => /RMA|print\s*head|other\s*side\s*list|spare\s*part/i.test(`${l.name || ''} ${l.description || ''}`))) {
          counts.check++;
          flagged.push({ caseNo: null, dc: d.deliverychallan_number, detail: 'No OEM RMA numbers written in the DC text' });
          out.push({ dc: d.deliverychallan_number, date: d.date, customer: d.customer_name || '', caseNo: null, result: 'check', detail: 'No OEM RMA numbers written in the DC text' });
          this.sql.exec(`INSERT OR REPLACE INTO oem_mail_log (key, at, source, received_at, subject, case_no, serial, ticket_id, ticket_no, result, detail, candidates, parsed)
            VALUES (?, ?, 'Zoho delivery challan', ?, ?, NULL, NULL, NULL, NULL, 'check', ?, NULL, NULL)`, `dc:${d.deliverychallan_id}#none`, Date.now(),
          Date.parse(`${d.date}T00:00:00+05:30`) || null, `${d.deliverychallan_number} · ${d.customer_name || ''}`.slice(0, 300),
          `${d.deliverychallan_number} looks like an RMA dispatch but its text has no OEM RMA numbers. Add "RMA No." for each part (or Printer S/No + RMA Head + RMA No per line) in the DC.`);
        }
        continue;
      }
      counts.challans++;
      const qty = lines.filter((l) => /RMA/i.test(l.description || '')).reduce((a, l) => a + (Number(l.quantity) || 0), 0);
      const docket = courierFrom(`${d.reference_number || ''}\n${d.notes || ''}`);
      const qtyNote = qty && qty !== found.length ? `DC qty ${qty} but ${found.length} RMA numbers found` : null;
      for (const f of found) {
        counts.rmas++;
        const key = `dc:${d.deliverychallan_id}#${f.caseNo}`;
        if (this.one("SELECT 1 AS x FROM oem_mail_log WHERE key = ? AND result IN ('updated','no change')", key)) { counts.skipped++; out.push({ dc: d.deliverychallan_number, date: d.date, customer: d.customer_name || '', caseNo: f.caseNo, result: 'done before', detail: 'Already applied' }); continue; }
        let r;
        try { r = this.dcApply(f, d, docket); } catch (e) { r = { result: 'error', detail: e.message }; }
        if (qtyNote && r.result === 'updated') r.detail = `${r.detail} (${qtyNote})`;
        if (r.result === 'updated') counts.updated++; else if (r.result === 'no change') counts.skipped++; else counts.check++;
        if (r.closed) closed.push({ ticket_no: r.ticket.ticket_no, caseNo: f.caseNo, dc: d.deliverychallan_number, date: d.date, customer: d.customer_name || '', printer: r.ticket.printer_sn || '', repl: r.repl || '' });
        else if (r.result !== 'updated' && r.result !== 'no change') flagged.push({ caseNo: f.caseNo, dc: d.deliverychallan_number, detail: r.detail });
        out.push({ dc: d.deliverychallan_number, date: d.date, customer: d.customer_name || '', caseNo: f.caseNo, ticket_id: r.ticket?.id || null, ticket_no: r.ticket?.ticket_no || null, result: r.closed ? 'closed' : r.result, detail: r.detail });
        this.sql.exec(`INSERT OR REPLACE INTO oem_mail_log (key, at, source, received_at, subject, case_no, serial, ticket_id, ticket_no, result, detail, candidates, parsed)
          VALUES (?, ?, 'Zoho delivery challan', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`, key, Date.now(), Date.parse(`${d.date}T00:00:00+05:30`) || null,
        `${d.deliverychallan_number} · ${d.customer_name || ''}`.slice(0, 300), f.caseNo, f.printerSn, r.ticket?.id || null, r.ticket?.ticket_no || null, r.result,
        String(r.detail || '').slice(0, 500), JSON.stringify({ dc: d.deliverychallan_number, date: d.date, ...f, docket }));
      }
    }
    return { counts, closed, flagged, rows: out };
  },
  // One RMA number found on a DC → that RMA: received from OEM (with the replacement serial) and dispatched to the customer.
  dcApply(f, d, docket) {
    let t = this.ticketByCase(f.caseNo);
    if (!t) return { result: 'no match', detail: `No RMA with OEM RMA ${f.caseNo}` };
    // A printer serial typed short by a letter or two ("EBT25440860" for "TEBT25440860") still counts as the same printer.
    const samePrinter = (a, b) => a === b || ((a.endsWith(b) || b.endsWith(a)) && Math.abs(a.length - b.length) <= 2 && Math.min(a.length, b.length) >= 8);
    if (f.printerSn && t.printer_sn_norm && !samePrinter(f.printerSn, t.printer_sn_norm)) {
      return { result: 'check', detail: `${t.ticket_no} is printer ${t.printer_sn}; ${d.deliverychallan_number} says ${f.printerSn}. Not changed.`, ticket: t };
    }
    if (t.challan_number && t.challan_number !== d.deliverychallan_number) {
      return { result: 'check', detail: `${t.ticket_no} already has challan ${t.challan_number}; also on ${d.deliverychallan_number}. Not changed.`, ticket: t };
    }
    const repl = f.replSn || t.oem_repl_sn || null;
    if (repl && t.received_part_sn_norm && repl !== t.received_part_sn_norm) {
      return { result: 'check', detail: `${t.ticket_no} was received with head ${t.received_part_sn}; ${d.deliverychallan_number} says ${repl}. Not changed.`, ticket: t };
    }
    if (t.challan_number === d.deliverychallan_number && ['CLOSED', 'CLOSED_RETURNED'].includes(t.status)) return { result: 'no change', detail: `${t.ticket_no} already closed on ${d.deliverychallan_number}`, ticket: t };
    const done = [];
    const logId = this.autoSnap(t, 'delivery challan', d.deliverychallan_number);
    const dcDate = d.date && d.date <= istToday() ? d.date : istToday();
    if (this.nextActions(t).includes('goods_received')) {
      const head = isHeadPart(t.faulty_part);
      if (head && !repl) {
        this.sql.exec('DELETE FROM auto_change_log WHERE id = ?', logId);
        return { result: 'check', detail: `${t.ticket_no}: no replacement head serial yet (provider mail not read). Not changed.`, ticket: t };
      }
      this.ticketAction(DC_USER, { id: t.id, action: 'goods_received', data: { goods_received_date: dcDate, received_part_sn: repl || '', noSerial: !repl } });
      done.push(`received${repl ? ` (${repl})` : ''}`);
      t = this.one('SELECT * FROM tickets WHERE id = ?', t.id);
    }
    if (this.nextActions(t).includes('dispatch_customer')) {
      this.ticketAction(DC_USER, { id: t.id, action: 'dispatch_customer', data: { dispatch_to_customer_date: dcDate, challan_number: d.deliverychallan_number, challan_date: dcDate, dispatch_docket: docket || '' } });
      done.push(`dispatched on ${d.deliverychallan_number} (${dcDate})${docket ? ` · ${docket}` : ''}`);
      t = this.one('SELECT * FROM tickets WHERE id = ?', t.id);
    } else if (!t.challan_number) {
      this.sql.exec('DELETE FROM auto_change_log WHERE id = ?', logId);
      return { result: 'check', detail: `${t.ticket_no} is "${t.status}"; cannot mark it dispatched on ${d.deliverychallan_number}. Not changed.`, ticket: t };
    }
    // Replacement delivered on our challan: the RMA is finished.
    let closedNow = false;
    if (this.nextActions(t).includes('close')) {
      this.ticketAction(DC_USER, { id: t.id, action: 'close', data: { closure_remarks: `Replacement${repl ? ` ${repl}` : ''} sent on ${d.deliverychallan_number} dated ${dcDate}. Closed by the daily challan check.` } });
      done.push('closed'); closedNow = true;
      t = this.one('SELECT * FROM tickets WHERE id = ?', t.id);
    }
    this.autoSnapDone(logId, t.id);
    this.event(t.id, DC_USER, 'Read from delivery challan', `${d.deliverychallan_number} · ${d.customer_name || ''}`);
    return { result: 'updated', detail: `${t.ticket_no}: ${done.join('; ')}${docket ? '' : ' · courier not on the DC'}`, ticket: t, closed: closedNow, repl };
  },
  // Where the daily list of closed RMAs goes: setting dcread:notify_to, else the company's sending mailbox.
  dcReadNotifyTo() {
    const v = this.one("SELECT value FROM meta WHERE key = 'dcread:notify_to'")?.value;
    if (v) return v;
    const m = this.mailCfg?.() || {};
    return m.mode === 'own' ? (m.fromEmail || m.username || null) : null;
  },
  async dcReadNow(user, { dc = null, days = 10, preview = false } = {}) {
    return this.dcReadRun({ days: Math.min(60, Number(days) || 10), user, only: dc ? String(dc).trim() : null, preview: !!preview });
  },
  dcReadSettings() {
    migrateShipRead(this.sql);
    const c = this.dcReadCfg();
    return { on: c.on, notifyTo: c.notifyTo, notifyDefault: (() => { const m = this.mailCfg?.() || {}; return m.mode === 'own' ? (m.fromEmail || m.username || '') : ''; })(), last: c.last };
  },
  dcReadSave(user, { on, notifyTo } = {}) {
    const to = String(notifyTo || '').trim().toLowerCase();
    if (to && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw Object.assign(new Error('Enter a valid email address, or leave it empty.'), { status: 422 });
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('dcread:on', ?)", on ? '1' : '0');
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('dcread:notify_to', ?)", to);
    this.audit(user, 'dc_read_settings', 'settings', null, { on: !!on, notifyTo: to });
    return this.dcReadSettings();
  },
};
