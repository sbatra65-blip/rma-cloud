// Write a printer conversion back to Zoho as an Inventory Adjustment (mixed into the Company Durable Object).
// Same shape as the adjustments done by hand ("PRINTER CONVERTED"):
//   old model −1 / new model +1 with the printer serial; part fitted −1 with its serial; part removed +1 with its serial.
// Approval happens in TrackMyRMA (Zoho Books has no approval step for adjustments): staff prepare the adjustment,
// it waits as "Waiting for approval", and only an Admin's Approve sends it to Zoho.
// Safety: off by default; "test" posts to a separate test organisation; stock is re-checked at approval;
// only one adjustment per conversion. Nothing in Zoho is ever deleted or changed afterwards from here.
import { useZohoDev } from './zoho.js';

const err = (status, message, extra) => Object.assign(new Error(message), { status, extra });
const snUp = (s) => String(s || '').trim().toUpperCase();
const MODES = ['off', 'test', 'live'];
// What was approved: item, quantity and serials of every line (used to spot changes after the request).
const sig = (plan) => plan.lines.map((l) => [l.liveItemId, l.qty, [...l.serials].sort()]);

export function migrateConvZoho(sql) {
  const have = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversions'").toArray().length;
  if (!have) return;
  const cols = sql.exec('PRAGMA table_info(conversions)').toArray().map((c) => c.name);
  for (const c of ['zoho_adj_id', 'zoho_adj_ref', 'zoho_adj_org', 'zoho_adj_mode', 'zoho_adj_by', 'zoho_adj_status', 'zoho_req_by', 'zoho_req_lines', 'zoho_req_edits', 'zoho_req_mode', 'zoho_rej_by', 'zoho_rej_note']) if (!cols.includes(c)) sql.exec(`ALTER TABLE conversions ADD COLUMN ${c} TEXT`);
  if (!cols.includes('zoho_adj_at')) sql.exec('ALTER TABLE conversions ADD COLUMN zoho_adj_at INTEGER');
  for (const c of ['finished_at', 'zoho_req_at', 'zoho_rej_at']) if (!cols.includes(c)) sql.exec(`ALTER TABLE conversions ADD COLUMN ${c} INTEGER`);
  // Auto send (Dec 2026) and the cross-check of the adjustment saved in Zoho against the conversion.
  for (const c of ['zoho_auto_at', 'zoho_chk_at']) if (!cols.includes(c)) sql.exec(`ALTER TABLE conversions ADD COLUMN ${c} INTEGER`);
  for (const c of ['zoho_auto_note', 'zoho_chk_ok', 'zoho_chk_notes']) if (!cols.includes(c)) sql.exec(`ALTER TABLE conversions ADD COLUMN ${c} TEXT`);
}

export const convZohoMethods = {
  zwbGet() {
    this.convReady(); migrateConvZoho(this.sql);
    const g = (k) => this.one('SELECT value FROM meta WHERE key = ?', `zwb:${k}`)?.value || '';
    const mode = MODES.includes(g('mode')) ? g('mode') : 'off';
    let autoUsers = [];
    try { autoUsers = JSON.parse(g('auto_users') || '[]'); } catch { autoUsers = []; }
    return { mode, testOrg: g('test_org'), locationId: g('location_id'), locationName: g('location_name'), liveOrg: String(this.settings().zoho_org_id || ''),
      auto: g('auto') === 'on', autoUsers: Array.isArray(autoUsers) ? autoUsers.map(String) : [] };
  },
  zwbSettings() { return this.zwbGet(); },
  zwbSave(user, b = {}) {
    const mode = MODES.includes(b.mode) ? b.mode : 'off';
    const testOrg = String(b.testOrg || '').replace(/\D/g, '').slice(0, 30);
    if (mode === 'test' && !testOrg) throw err(422, 'Enter the test organisation ID (Zoho Books → Settings → Organisation profile of the test copy).');
    const s = this.settings();
    if (mode === 'test' && testOrg === String(s.zoho_org_id || '')) throw err(422, 'The test organisation must be a different organisation from your live books.');
    const set = (k, v) => this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `zwb:${k}`, String(v ?? ''));
    set('mode', mode); set('test_org', testOrg);
    set('location_id', String(b.locationId || '').replace(/\D/g, '').slice(0, 30)); set('location_name', String(b.locationName || '').slice(0, 120));
    const auto = b.auto === true && mode !== 'off';
    const autoUsers = [...new Set((Array.isArray(b.autoUsers) ? b.autoUsers : []).map((x) => String(x).replace(/[^\w*-]/g, '').slice(0, 40)).filter(Boolean))].slice(0, 200);
    if (auto && !autoUsers.length) throw err(422, 'Choose who can send conversions to Zoho automatically (or Everyone).');
    set('auto', auto ? 'on' : 'off'); set('auto_users', JSON.stringify(autoUsers));
    this.audit(user, 'zoho_writeback', 'settings', null, { mode, testOrg: testOrg || null, auto, autoUsers });
    return this.zwbGet();
  },
  async zwbZoho() {
    const w = this.zwbGet();
    if (w.mode === 'off') throw err(422, 'Zoho write-back is off. Company settings → Zoho Books → Write conversions to Zoho.');
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    const z = await this.zoho();
    return { z: w.mode === 'test' ? z.forOrg(w.testOrg) : z, w };
  },
  async zwbLocations(user, { mode, testOrg }) {
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    const z = await this.zoho();
    const org = mode === 'test' ? String(testOrg || '').replace(/\D/g, '') : null;
    return { locations: await (org ? z.forOrg(org) : z).locations() };
  },

  // The adjustment lines a conversion needs (no Zoho calls): old model −1 / new model +1, part fitted −1 / part removed +1.
  convZohoBuild(c) {
    const printers = this.all('SELECT * FROM conversion_printers WHERE conversion_id = ? ORDER BY seq', c.id);
    const problems = [];
    const lines = new Map(); // key: sku/item + sign
    const add = (item, qty, sn, what) => {
      if (!item.id) { problems.push(`${what}: not linked to a Zoho item (edit the conversion and pick it from Zoho).`); return; }
      const k = `${item.id}|${qty > 0 ? '+' : '-'}`;
      if (!lines.has(k)) lines.set(k, { liveItemId: item.id, sku: item.sku || '', name: item.name || '', qty: 0, serials: [], sign: qty > 0 ? 'in' : 'out' });
      const l = lines.get(k);
      l.qty += qty;
      if (sn) l.serials.push(snUp(sn)); else problems.push(`${what}: serial missing.`);
    };
    for (const p of printers) {
      const from = { id: p.from_item_id, sku: p.from_item_sku, name: p.from_item_name };
      const to = { id: p.to_item_id, sku: p.to_item_sku, name: p.to_item_name };
      if (p.to_item_id && p.to_item_id !== p.from_item_id) {
        add(from, -1, p.printer_sn, `Printer ${p.printer_sn} (old model)`);
        add(to, +1, p.printer_sn, `Printer ${p.printer_sn} (new model)`);
      } else if (p.model_to && p.model_to !== p.model_from) {
        problems.push(`Printer ${p.printer_sn}: model changed but the Zoho items for old and new model are not both picked.`);
      }
      for (const x of this.all('SELECT * FROM conversion_parts WHERE printer_id = ? ORDER BY seq', p.id)) {
        if (x.action !== 'REMOVED') add({ id: x.new_item_id, sku: x.new_item_sku, name: x.new_item_name }, -1, x.new_sn, `${p.printer_sn} ${x.part} fitted`);
        if (x.action !== 'ADDED') add({ id: x.old_item_id, sku: x.old_item_sku, name: x.old_item_name }, +1, x.old_sn, `${p.printer_sn} ${x.part} removed`);
      }
    }
    return { printers, problems, lines };
  },

  // Builds the adjustment lines from a conversion and checks them against Zoho stock. Changes nothing.
  async convZohoPlan(user, { id, edits }) {
    this.convReady(); migrateConvZoho(this.sql);
    const c = this.convRow(id);
    if (c.zoho_adj_id) throw err(409, `Already written to Zoho (${c.zoho_adj_ref || c.zoho_adj_id}, ${c.zoho_adj_mode}).`);
    if (!Array.isArray(edits) && c.zoho_req_edits) { try { edits = JSON.parse(c.zoho_req_edits); } catch { edits = []; } }
    const { z, w } = await this.zwbZoho();
    const { printers, problems, lines } = this.convZohoBuild(c);
    let list = [...lines.values()];
    // Serials edited in the preview (only serial lists can change, same count).
    if (Array.isArray(edits)) {
      for (const e of edits) {
        const l = list.find((x) => x.liveItemId === String(e.liveItemId) && x.sign === e.sign);
        if (!l) continue;
        const ser = [...new Set(String(e.serials || '').split(/[\s,;]+/).map(snUp).filter(Boolean))];
        if (ser.length !== Math.abs(l.qty)) problems.push(`${l.sku || l.name}: ${Math.abs(l.qty)} serials needed, ${ser.length} given.`);
        l.serials = ser;
      }
    }
    // In test mode the same items are found in the test organisation by part code.
    for (const l of list) {
      if (w.mode === 'live') { l.itemId = l.liveItemId; continue; }
      const t = l.sku ? await z.itemBySku(l.sku).catch(() => null) : null;
      if (!t) problems.push(`${l.sku || l.name}: not found in the test organisation (create the item there with the same SKU).`);
      l.itemId = t?.id || null;
    }
    // Stock checks: what goes out must be in Zoho stock; what comes in must not already be in stock.
    for (const l of list) {
      if (!l.itemId) continue;
      const dup = l.serials.filter((s, i) => l.serials.indexOf(s) !== i);
      if (dup.length) problems.push(`${l.sku}: serial listed twice (${dup[0]}).`);
      let stock = [];
      try { stock = (await z.serialNumbers(l.itemId, { inStockOnly: true })).map((x) => snUp(x.sn)); } catch (e) { problems.push(`${l.sku}: could not read Zoho stock (${e.message}).`); continue; }
      if (l.sign === 'out') {
        const missing = l.serials.filter((s) => !stock.includes(s));
        if (missing.length) problems.push(`${l.sku}: not in Zoho stock: ${missing.join(', ')}.`);
      } else {
        const already = l.serials.filter((s) => stock.includes(s));
        if (already.length) problems.push(`${l.sku}: already in Zoho stock: ${already.join(', ')}.`);
      }
    }
    const models = [...new Set(printers.map((p) => (p.model_to && p.model_to !== p.model_from ? `${p.model_from} → ${p.model_to}` : p.model_from)).filter(Boolean))].join(', ');
    const customers = [...new Set(printers.map((p) => p.customer_name).filter(Boolean))].join(', ');
    const description = `${c.conv_no}: ${models}, ${printers.length} pc${printers.length === 1 ? '' : 's'}${customers ? ` for ${customers}` : ''}. Written by TrackMyRMA.`.slice(0, 500);
    list = list.sort((a, b) => (a.sign === b.sign ? 0 : a.sign === 'out' ? -1 : 1));
    const out = {
      mode: w.mode, org: w.mode === 'test' ? w.testOrg : String(this.settings().zoho_org_id || ''), location: w.locationName || null,
      date: c.done_date, reason: 'PRINTER CONVERTED', reference: c.conv_no, description,
      lines: list.map((l) => ({ liveItemId: l.liveItemId, itemId: l.itemId, sku: l.sku, name: l.name, qty: l.qty, sign: l.sign, serials: l.serials })),
      problems, ok: problems.length === 0,
    };
    if (c.zoho_req_at) {
      out.request = { at: c.zoho_req_at, by: c.zoho_req_by, mode: c.zoho_req_mode, changed: c.zoho_req_mode !== out.mode || JSON.stringify(sig(out)) !== c.zoho_req_lines };
    }
    return out;
  },

  // Staff send the checked adjustment for approval. Nothing goes to Zoho yet.
  async convZohoRequest(user, { id, edits }) {
    const plan = await this.convZohoPlan(user, { id, edits });
    if (!plan.ok) throw err(422, `Fix these first: ${plan.problems.join(' ')}`);
    const c = this.convRow(id);
    this.sql.exec(`UPDATE conversions SET zoho_req_at = ?, zoho_req_by = ?, zoho_req_lines = ?, zoho_req_edits = ?, zoho_req_mode = ?,
      zoho_rej_at = NULL, zoho_rej_by = NULL, zoho_rej_note = NULL WHERE id = ?`,
    Date.now(), user.name, JSON.stringify(sig(plan)), JSON.stringify(Array.isArray(edits) ? edits : []), plan.mode, c.id);
    this.audit(user, 'zoho_request', 'conversion', c.id, { conv_no: c.conv_no, mode: plan.mode, lines: plan.lines.length });
    return this.convGet(user, { id: c.id });
  },

  // Withdraw (anyone who can edit) or reject (Admin) a waiting request. Nothing in Zoho is touched.
  convZohoCancel(user, { id, note }) {
    this.convReady(); migrateConvZoho(this.sql);
    const c = this.convRow(id);
    if (!c.zoho_req_at) throw err(422, 'Nothing is waiting for approval.');
    const n = String(note || '').trim().slice(0, 300);
    this.sql.exec(`UPDATE conversions SET zoho_req_at = NULL, zoho_req_by = NULL, zoho_req_lines = NULL, zoho_req_edits = NULL, zoho_req_mode = NULL,
      zoho_rej_at = ?, zoho_rej_by = ?, zoho_rej_note = ? WHERE id = ?`, Date.now(), user.name, n || null, c.id);
    this.audit(user, 'zoho_request_cancel', 'conversion', c.id, { conv_no: c.conv_no, note: n || null });
    return this.convGet(user, { id: c.id });
  },

  // Admin approval: re-checks Zoho stock and sends the adjustment. One per conversion.
  async convZohoPost(user, { id, edits, confirm }) {
    this.convReady(); migrateConvZoho(this.sql);
    const c0 = this.convRow(id);
    let useEdits = edits;
    if (c0.zoho_req_at) {
      try { useEdits = JSON.parse(c0.zoho_req_edits || '[]'); } catch { useEdits = []; }
    }
    const plan = await this.convZohoPlan(user, { id, edits: useEdits });
    if (c0.zoho_req_at && (c0.zoho_req_mode !== plan.mode || JSON.stringify(sig(plan)) !== c0.zoho_req_lines)) {
      throw err(409, 'The conversion or the Zoho setting changed after it was sent for approval. Withdraw it and send it again.');
    }
    if (!plan.ok) throw err(422, `Fix these first: ${plan.problems.join(' ')}`, { plan });
    if (plan.mode === 'live' && confirm !== 'LIVE') throw err(422, 'Type LIVE to confirm writing to your live Zoho books.');
    const r = await this.convZohoSend(user, id, plan, user.name);
    const check = await this.convZohoVerify(user, { id }).catch((e) => ({ error: e.message }));
    return { ...this.convGet(user, { id }), adjustment: { id: r.id, ref: r.ref, mode: plan.mode, status: r.status }, check };
  },

  async convZohoSend(user, id, plan, by) {
    const c = this.convRow(id);
    const { z, w } = await this.zwbZoho();
    const r = await z.createAdjustment({
      date: plan.date, reason: plan.reason, description: plan.description, reference: plan.reference, locationId: w.locationId || null,
      lines: plan.lines.map((l) => ({ itemId: l.itemId, qty: l.qty, serials: l.serials })),
    });
    this.sql.exec('UPDATE conversions SET zoho_adj_id = ?, zoho_adj_ref = ?, zoho_adj_org = ?, zoho_adj_mode = ?, zoho_adj_at = ?, zoho_adj_by = ?, zoho_adj_status = ? WHERE id = ?',
      r.id, r.ref, plan.org, plan.mode, Date.now(), by, r.status || 'unknown', c.id);
    this.sql.exec('UPDATE conversions SET zoho_req_edits = NULL WHERE id = ?', c.id);
    this.audit(user, 'zoho_adjustment', 'conversion', c.id, { conv_no: c.conv_no, mode: plan.mode, org: plan.org, zoho_id: r.id, status: r.status, lines: plan.lines.length, by });
    this.convFinishCheck(c.id);
    return r;
  },

  // Auto send (Company settings → Write conversions to Zoho → Send automatically). Runs after a conversion is saved
  // by a user on the auto list: checks Zoho stock, creates the adjustment, reads it back and compares it with the conversion.
  // If any check fails nothing is sent; the reason is shown on the conversion and it can go the normal approval way.
  async convAutoRun(user, { id }) {
    this.convReady(); migrateConvZoho(this.sql);
    const w = this.zwbGet();
    const c = this.convRow(id);
    if (w.mode === 'off') return null;
    if (c.zoho_adj_id) return { checked: await this.convZohoVerify(user, { id }).catch((e) => ({ error: e.message })) }; // already in Zoho: re-check after the edit
    if (!w.auto || !(w.autoUsers.includes('*') || w.autoUsers.includes(String(user.userId)))) return null;
    if (c.zoho_req_at) return null; // waiting for an Admin: leave it to them
    let plan;
    try { plan = await this.convZohoPlan(user, { id }); } catch (e) { plan = { ok: false, problems: [e.message] }; }
    if (!plan.ok) {
      const note = plan.problems.join(' ').slice(0, 1500);
      this.sql.exec('UPDATE conversions SET zoho_auto_at = ?, zoho_auto_note = ? WHERE id = ?', Date.now(), note, c.id);
      this.audit(user, 'zoho_auto_stopped', 'conversion', c.id, { conv_no: c.conv_no, problems: plan.problems.slice(0, 10) });
      return { sent: false, problems: plan.problems };
    }
    const r = await this.convZohoSend(user, id, plan, `${user.name} (auto)`);
    this.sql.exec('UPDATE conversions SET zoho_auto_at = ?, zoho_auto_note = NULL WHERE id = ?', Date.now(), c.id);
    const check = await this.convZohoVerify(user, { id }).catch((e) => ({ error: e.message }));
    return { sent: true, adjustment: { id: r.id, ref: r.ref, mode: plan.mode, status: r.status }, check };
  },

  // Reads the adjustment saved in Zoho and compares it line by line with what the conversion needs:
  // reference, date, reason, every item, quantity and serial. Saves the result on the conversion.
  async convZohoVerify(user, { id }) {
    this.convReady(); migrateConvZoho(this.sql);
    const c = this.convRow(id);
    if (!c.zoho_adj_id) throw err(422, 'Nothing has been sent to Zoho for this conversion yet.');
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    const base = await this.zoho();
    const z = String(c.zoho_adj_org) === String(this.settings().zoho_org_id || '') ? base : base.forOrg(c.zoho_adj_org);
    const a = await z.adjustmentGet(c.zoho_adj_id);
    const notes = [];
    if (!a) notes.push('The adjustment is no longer in Zoho.');
    else {
      if (String(a.reference || '') !== c.conv_no) notes.push(`Reference in Zoho is "${a.reference || '—'}", expected ${c.conv_no}.`);
      if (a.date && a.date !== c.done_date) notes.push(`Date in Zoho is ${a.date}, conversion date is ${c.done_date}.`);
      if (a.reason && a.reason.toUpperCase() !== 'PRINTER CONVERTED') notes.push(`Reason in Zoho is "${a.reason}".`);
      const { problems, lines } = this.convZohoBuild(c);
      for (const p of problems) notes.push(`Conversion: ${p}`);
      // Live books match by item id; a test organisation has its own ids, so match by part code (SKU).
      const live = c.zoho_adj_mode === 'live';
      const k = (x, sign) => `${live ? x.itemId : String(x.sku || '').toUpperCase()}|${sign}`;
      const want = new Map([...lines.values()].map((l) => [k({ itemId: l.liveItemId, sku: l.sku }, l.sign), l]));
      const got = new Map();
      for (const l of a.lines) {
        const key = k(l, l.qty > 0 ? 'in' : 'out');
        const g = got.get(key) || { ...l, qty: 0, serials: [] };
        g.qty += l.qty; g.serials.push(...l.serials.map(snUp));
        got.set(key, g);
      }
      for (const [key, wl] of want) {
        const g = got.get(key);
        const label = wl.sku || wl.name;
        if (!g) { notes.push(`${label} ${wl.qty > 0 ? '+' : ''}${wl.qty}: missing in Zoho.`); continue; }
        if (g.qty !== wl.qty) notes.push(`${label}: quantity in Zoho ${g.qty}, conversion needs ${wl.qty}.`);
        const ws = [...wl.serials].map(snUp).sort(); const gs = [...g.serials].sort();
        const miss = ws.filter((x) => !gs.includes(x)); const extra = gs.filter((x) => !ws.includes(x));
        if (miss.length) notes.push(`${label}: serial${miss.length > 1 ? 's' : ''} not in Zoho: ${miss.join(', ')}.`);
        if (extra.length) notes.push(`${label}: serial${extra.length > 1 ? 's' : ''} in Zoho but not in the conversion: ${extra.join(', ')}.`);
      }
      for (const [key, g] of got) if (!want.has(key)) notes.push(`${g.sku || g.name || g.itemId} ${g.qty > 0 ? '+' : ''}${g.qty}: in Zoho but not in the conversion.`);
      if (a.status && a.status !== c.zoho_adj_status) this.sql.exec('UPDATE conversions SET zoho_adj_status = ? WHERE id = ?', a.status, c.id);
    }
    const okAll = notes.length === 0;
    this.sql.exec('UPDATE conversions SET zoho_chk_at = ?, zoho_chk_ok = ?, zoho_chk_notes = ? WHERE id = ?', Date.now(), okAll ? '1' : '0', JSON.stringify(notes.slice(0, 50)), c.id);
    if (!okAll) this.audit(user, 'zoho_check_mismatch', 'conversion', c.id, { conv_no: c.conv_no, notes: notes.slice(0, 10) });
    this.convFinishCheck(c.id);
    return { ok: okAll, notes, status: a?.status || null };
  },

  // Reads the adjustment's status back from Zoho (after you approve / convert it there).
  // If it was deleted in Zoho, the link is cleared here so a new draft can be sent.
  async convZohoRefresh(user, { id }) {
    this.convReady(); migrateConvZoho(this.sql);
    const c = this.convRow(id);
    if (!c.zoho_adj_id) throw err(422, 'Nothing has been sent to Zoho for this conversion yet.');
    if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
    const base = await this.zoho();
    const z = String(c.zoho_adj_org) === String(this.settings().zoho_org_id || '') ? base : base.forOrg(c.zoho_adj_org);
    const r = await z.adjustmentStatus(c.zoho_adj_id);
    if (!r) {
      this.sql.exec(`UPDATE conversions SET zoho_adj_id = NULL, zoho_adj_ref = NULL, zoho_adj_status = NULL, zoho_adj_at = NULL, zoho_adj_by = NULL, finished_at = NULL,
        status = CASE WHEN status = 'FINISHED' THEN (CASE WHEN email_sent_at IS NOT NULL THEN 'SENT' ELSE 'DONE' END) ELSE status END WHERE id = ?`, c.id);
      this.audit(user, 'zoho_adjustment_gone', 'conversion', c.id, { conv_no: c.conv_no, zoho_id: c.zoho_adj_id });
      return { ...this.convGet(user, { id: c.id }), gone: true };
    }
    if (r.status !== c.zoho_adj_status) {
      this.sql.exec('UPDATE conversions SET zoho_adj_status = ? WHERE id = ?', r.status, c.id);
      this.audit(user, 'zoho_adjustment_status', 'conversion', c.id, { conv_no: c.conv_no, status: r.status });
    }
    await this.convZohoVerify(user, { id: c.id }).catch(() => null);
    this.convFinishCheck(c.id);
    return this.convGet(user, { id: c.id });
  },

  // While Zoho write-back is on, the OEM email waits until the adjustment is in Zoho and matches the conversion.
  convEmailBlock(id) {
    migrateConvZoho(this.sql);
    if (this.zwbGet().mode === 'off') return null;
    const c = this.convRow(id);
    if (!c.zoho_adj_id) return c.zoho_req_at ? 'The Zoho inventory adjustment is waiting for an Admin to approve it. The OEM email can go once it is in Zoho and checked.'
      : 'First create the inventory adjustment in Zoho (Zoho stock, above). The OEM email can go once it is in Zoho and checked against this conversion.';
    if (c.zoho_chk_ok !== '1') return c.zoho_chk_at ? 'The adjustment in Zoho does not match this conversion. Correct it in Zoho (or the conversion), then press "Check against Zoho".'
      : 'Press "Check against Zoho" above to compare the adjustment in Zoho with this conversion first.';
    return null;
  },
  convEmailGate(user, { id }) {
    const why = this.convEmailBlock(id);
    if (why) throw err(409, why);
    return { ok: true };
  },

  // Finished = email sent and the Zoho adjustment is adjusted (in the live books). OEM acknowledgement still closes it.
  convFinishCheck(id) {
    migrateConvZoho(this.sql);
    const c = this.one('SELECT * FROM conversions WHERE id = ?', id);
    if (!c || c.status === 'CLOSED' || c.status === 'FINISHED') return;
    if (c.email_sent_at && c.zoho_adj_status === 'adjusted' && c.zoho_adj_mode === 'live') {
      this.sql.exec("UPDATE conversions SET status = 'FINISHED', finished_at = ? WHERE id = ?", Date.now(), c.id);
    }
  },
};
