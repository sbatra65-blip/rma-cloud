// Zoho Books client (Self Client OAuth). One per company; credentials come from the company's own settings.
const DCS = {
  com: ['https://accounts.zoho.com', 'https://www.zohoapis.com'],
  in: ['https://accounts.zoho.in', 'https://www.zohoapis.in'],
  eu: ['https://accounts.zoho.eu', 'https://www.zohoapis.eu'],
  au: ['https://accounts.zoho.com.au', 'https://www.zohoapis.com.au'],
  jp: ['https://accounts.zoho.jp', 'https://www.zohoapis.jp'],
  ca: ['https://accounts.zohocloud.ca', 'https://www.zohoapis.ca'],
  sa: ['https://accounts.zoho.sa', 'https://www.zohoapis.sa'],
};
const zerr = (status, message) => Object.assign(new Error(message), { status });
const str = (v) => (v === null || v === undefined ? null : String(v));
const first = (...vals) => vals.map(str).find((v) => v && v.trim()) ?? null;

async function tokenPost(accounts, form) {
  const res = await fetch(`${accounts}/oauth/v2/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form),
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { error: 'non_json', raw: text.slice(0, 300) }; }
}

// Local tests only: point every Zoho call at a stand-in server.
export function useZohoDev(base) { if (base) DCS.local = [base, base]; }
const writeScopeHelp = 'The Zoho connection is missing permission to create inventory adjustments. Company settings → Zoho Books: generate a NEW grant code with the scope shown there (it now includes ZohoInventory.inventoryadjustments.CREATE) and click Connect again.';
const piScopeHelp = 'The Zoho connection cannot make a PI or add a customer yet. Company settings → Zoho Books: generate a NEW grant code with the scope shown there (it now includes ZohoBooks.estimates.CREATE, ZohoBooks.estimates.READ and ZohoBooks.contacts.CREATE) and click Connect again.';
const mailScopeHelp = 'The Zoho connection cannot read email yet. Company settings → Zoho Books: generate a NEW grant code with the scope shown there (it now includes ZohoMail.accounts.READ, ZohoMail.folders.READ and ZohoMail.messages.READ) and click Connect again.';
const htmlToTextZ = (h) => String(h || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
const scopeHelp = 'The Zoho connection is missing permission to read items and serial numbers. Company settings → Zoho Books: generate a NEW grant code with the scope shown there (it now includes ZohoBooks.items.READ and ZohoInventory.items.READ) and click Connect again.';

export class Zoho {
  static DCS = DCS;
  static excludedPoStatus(s) { return ['draft', 'cancelled', 'canceled', 'deleted'].includes(String(s || '').trim().toLowerCase()); }
  static isOemVendor(name) { const n = String(name || '').toUpperCase(); return n.includes('TSC') || n.includes('PRINTRONIX') || n.includes('HONEYWELL'); }

  // Turns a one-time Self Client grant code into a long-lived refresh token.
  static async exchangeGrant({ dc, clientId, clientSecret, code }) {
    const [accounts] = DCS[dc] || DCS.com;
    const r = await tokenPost(accounts, { code, client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code' });
    if (r.refresh_token) return r.refresh_token;
    const why = r.error === 'invalid_code'
      ? 'the grant code is invalid, expired or already used. Generate a NEW code (it lasts a few minutes) with the scope shown in Company settings and try again'
      : r.error === 'invalid_client' ? 'Client ID / Secret are wrong, or belong to a different data centre than the one selected'
        : `${r.error || 'no refresh token returned'}${r.raw ? `: ${r.raw}` : ''}`;
    throw zerr(422, `Zoho connect failed — ${why}. (Calling ${accounts}.)`);
  }

  constructor({ dc, orgId, clientId, clientSecret, refreshToken, cache }) {
    [this.accounts, this.api] = DCS[dc] || DCS.com;
    Object.assign(this, { orgId, clientId, clientSecret, refreshToken, cache });
  }

  async token(force = false) {
    const c = this.cache.get();
    if (!force && c && c.exp > Date.now()) return c.token;
    const r = await tokenPost(this.accounts, { refresh_token: this.refreshToken, client_id: this.clientId, client_secret: this.clientSecret, grant_type: 'refresh_token' });
    if (r.access_token) {
      const life = Number(r.expires_in) > 60 ? Number(r.expires_in) : 3300;
      this.cache.set({ token: r.access_token, exp: Date.now() + Math.max(60, life - 120) * 1000 });
      return r.access_token;
    }
    // Rate limited: keep using a token that expired less than 10 minutes ago.
    if (c && (/too many requests/i.test(JSON.stringify(r)) || r.error === 'Access Denied') && c.exp + 600000 > Date.now()) return c.token;
    throw zerr(502, `Zoho sign-in failed (${r.error || 'unknown'}). Reconnect Zoho Books in Company settings with a fresh grant code.`);
  }

  async call(method, path, { query = {}, body } = {}, retried = false) {
    const url = new URL(`${this.api}/books/v3/${path}`);
    url.searchParams.set('organization_id', this.orgId);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Zoho-oauthtoken ${await this.token(retried)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && !retried) {
      this.cache.set(null);
      return this.call(method, path, { query, body }, true);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (data.code && data.code !== 0)) {
      if (/scope|not authori[sz]ed|permission/i.test(String(data.message || '')) || res.status === 403) throw zerr(403, scopeHelp);
      throw zerr(502, `Zoho Books said: ${data.message || `HTTP ${res.status}`}${data.code ? ` (code ${data.code})` : ''}`);
    }
    return data;
  }

  // Zoho Inventory API (same organisation and sign-in as Books).
  async callInventory(path, query = {}, retried = false) {
    const url = new URL(`${this.api}/inventory/v1/${path}`);
    url.searchParams.set('organization_id', this.orgId);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
    const res = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${await this.token(retried)}` } });
    if (res.status === 401 && !retried) {
      const body = await res.clone().json().catch(() => ({}));
      if (/scope/i.test(String(body.message || ''))) throw zerr(403, scopeHelp);
      this.cache.set(null);
      return this.callInventory(path, query, true);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (data.code && data.code !== 0)) {
      if (/scope|not authori[sz]ed|permission/i.test(String(data.message || '')) || res.status === 401 || res.status === 403) throw zerr(403, scopeHelp);
      throw zerr(502, `Zoho Inventory said: ${data.message || `HTTP ${res.status}`}${data.code ? ` (code ${data.code})` : ''}`);
    }
    return data;
  }

  // The same sign-in, pointed at another organisation (e.g. a test copy of the books).
  forOrg(orgId) {
    const z = Object.create(Zoho.prototype);
    Object.assign(z, this, { orgId: String(orgId) });
    return z;
  }

  async callInventoryWrite(method, path, body, retried = false) {
    const url = new URL(`${this.api}/inventory/v1/${path}`);
    url.searchParams.set('organization_id', this.orgId);
    const res = await fetch(url, {
      method, headers: { Authorization: `Zoho-oauthtoken ${await this.token(retried)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (res.status === 401 && !retried) {
      const b = await res.clone().json().catch(() => ({}));
      if (/scope/i.test(String(b.message || ''))) throw zerr(403, writeScopeHelp);
      this.cache.set(null);
      return this.callInventoryWrite(method, path, body, true);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (data.code && data.code !== 0)) {
      if (/scope|not authori[sz]ed|permission/i.test(String(data.message || '')) || res.status === 401 || res.status === 403) throw zerr(403, writeScopeHelp);
      throw zerr(502, `Zoho said: ${data.message || `HTTP ${res.status}`}${data.code ? ` (code ${data.code})` : ''}`);
    }
    return data;
  }

  // ---------- Zoho Mail (read only): OEM case emails in the connected person's mailbox ----------
  mailBase() { return this.accounts.replace('://accounts.zohocloud.', '://mail.zohocloud.').replace('://accounts.', '://mail.'); }
  async mailGet(path, query = {}, retried = false) {
    const url = new URL(`${this.mailBase()}/api/${path}`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
    const res = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${await this.token(retried)}`, Accept: 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && !retried && !/scope/i.test(JSON.stringify(data))) { this.cache.set(null); return this.mailGet(path, query, true); }
    if (!res.ok || (data.status && data.status.code && data.status.code >= 400)) {
      const why = JSON.stringify(data).slice(0, 200);
      if (res.status === 401 || res.status === 403 || /scope|INVALID_OAUTHTOKEN|not authori[sz]ed/i.test(why)) throw zerr(403, mailScopeHelp);
      throw zerr(502, `Zoho Mail said: ${data?.data?.errorCode || data?.status?.description || `HTTP ${res.status}`}`);
    }
    return data;
  }
  // Emails newer than sinceMs in the named folder and the Inbox: [{ id, subject, from, receivedAt, text }].
  async mailRecent({ folderName = 'RMA Emails', sinceMs = 0, max = 60 } = {}) {
    const acc = await this.mailGet('accounts');
    const aid = str((acc.data || [])[0]?.accountId);
    if (!aid) throw zerr(422, 'No Zoho Mail account found for the connected Zoho user.');
    const folders = (await this.mailGet(`accounts/${aid}/folders`)).data || [];
    const want = [folderName, 'Inbox'].filter(Boolean).map((n) => n.toLowerCase());
    const pick = folders.filter((f) => want.includes(String(f.folderName || '').toLowerCase()));
    if (folderName && !pick.some((f) => String(f.folderName).toLowerCase() === folderName.toLowerCase())) throw zerr(422, `Folder "${folderName}" was not found in the connected mailbox.`);
    const seen = new Set(); const out = [];
    for (const f of pick) {
      const list = (await this.mailGet(`accounts/${aid}/messages/view`, { folderId: f.folderId, limit: max, start: 1 })).data || [];
      for (const m of list) {
        const at = Number(m.receivedTime) || 0;
        const id = str(m.messageId);
        if (!id || at < sinceMs || seen.has(id)) continue;
        seen.add(id);
        let text = '';
        try { text = htmlToTextZ((await this.mailGet(`accounts/${aid}/folders/${f.folderId}/messages/${id}/content`)).data?.content || ''); } catch { text = m.summary || ''; }
        out.push({ id, subject: m.subject || '', from: m.fromAddress || m.sender || '', receivedAt: at, text });
      }
    }
    return out;
  }

  // Warehouses / locations of the organisation.
  async locations() {
    const d = await this.callInventory('locations');
    return (d.locations || []).filter((l) => l.status !== 'inactive').map((l) => ({ id: str(l.location_id), name: str(l.location_name) || '' }));
  }

  // Creates a quantity adjustment; returns { id, ref }.
  async createAdjustment({ date, reason, description, reference, locationId, lines }) {
    const body = {
      date, reason, description, reference_number: reference, adjustment_type: 'quantity',
      ...(locationId ? { location_id: locationId } : {}),
      line_items: lines.map((l) => ({ item_id: l.itemId, quantity_adjusted: l.qty, serial_numbers: l.serials, ...(locationId ? { location_id: locationId } : {}) })),
    };
    const d = await this.callInventoryWrite('POST', 'inventoryadjustments', body);
    const a = d.inventory_adjustment || {};
    return { id: str(a.inventory_adjustment_id), ref: str(a.reference_number) || reference, status: String(a.status || '').toLowerCase() || null };
  }

  // One adjustment's status (draft / pending_approval / adjusted / rejected ...). null = no longer in Zoho.
  async adjustmentStatus(id) {
    try {
      const d = await this.callInventory(`inventoryadjustments/${encodeURIComponent(id)}`);
      const a = d.inventory_adjustment || {};
      return { status: String(a.status || '').toLowerCase() || 'unknown', ref: str(a.reference_number) };
    } catch (e) {
      if (/not exist|not found|invalid.*id|HTTP 404/i.test(String(e.message))) return null;
      if (e.status === 403) throw zerr(403, 'The Zoho connection cannot read inventory adjustments yet. Company settings → Zoho Books: generate a NEW grant code with the scope shown there (it now includes ZohoInventory.inventoryadjustments.READ) and click Connect again.');
      throw e;
    }
  }

  // One adjustment in full (date, reason, reference and every line with its serials) for the cross-check. null = gone.
  async adjustmentGet(id) {
    try {
      const d = await this.callInventory(`inventoryadjustments/${encodeURIComponent(id)}`);
      const a = d.inventory_adjustment || {};
      const sers = (x) => (Array.isArray(x) ? x : String(x || '').split(',')).map((s) => (typeof s === 'object' ? str(s.serial_number ?? s.serialnumber ?? s.name) : str(s))).map((s) => String(s || '').trim()).filter(Boolean);
      return {
        status: String(a.status || '').toLowerCase() || 'unknown', reference: str(a.reference_number), date: str(a.date), reason: str(a.reason),
        lines: (a.line_items || []).map((l) => ({ itemId: str(l.item_id), sku: str(l.sku) || '', name: str(l.name) || '', qty: Number(l.quantity_adjusted) || 0, serials: sers(l.serial_numbers) })),
      };
    } catch (e) {
      if (/not exist|not found|invalid.*id|HTTP 404/i.test(String(e.message))) return null;
      throw e;
    }
  }

  // Suppliers (Zoho Books contacts of type vendor) for the conversion form.
  async vendorSearch(text) {
    const d = await this.call('GET', 'contacts', { query: { contact_type: 'vendor', search_text: String(text || '').slice(0, 100), per_page: 25, filter_by: 'Status.Active' } });
    return (d.contacts || []).map((c) => ({ id: str(c.contact_id), name: str(c.contact_name) || str(c.company_name), company: str(c.company_name), gstin: str(c.gst_no), email: str(c.email), phone: str(c.mobile) || str(c.phone) }));
  }

  // Items whose name or SKU matches the text (for picking part codes).
  async itemSearch(text) {
    const d = await this.call('GET', 'items', { query: { search_text: String(text || '').slice(0, 100), per_page: 50, filter_by: 'Status.Active' } });
    return (d.items || []).map((i) => ({ id: str(i.item_id), name: str(i.name), sku: str(i.sku) || '', serialTracked: !!i.track_serial_number }));
  }

  // The item with exactly this SKU (part code), or null.
  async itemBySku(sku) {
    const want = String(sku || '').trim().toUpperCase();
    if (!want) return null;
    const list = await this.itemSearch(want);
    return list.find((i) => i.sku.toUpperCase() === want) || null;
  }

  // Serial numbers of an item. inStockOnly = only those not yet sold, fitted or moved out.
  async serialNumbers(itemId, { inStockOnly = true, maxPages = 5 } = {}) {
    const out = [];
    for (let page = 1; page <= maxPages; page++) {
      const d = await this.callInventory('items/serialnumbers', { item_id: itemId, show_transacted_out: inStockOnly ? 'false' : 'true', per_page: 200, page, sort_column: 'serialnumber' });
      const list = d.serial_numbers || [];
      for (const x of list) out.push({ id: str(x.serialnumber_id), sn: str(x.serialnumber) || '', status: str(x.status) || '', out: !!x.is_transacted_out });
      if (list.length < 200) break;
    }
    return out;
  }

  async test() {
    const d = await this.call('GET', `organizations/${encodeURIComponent(this.orgId)}`);
    return `Connected to Zoho Books: ${d.organization?.name || this.orgId}`;
  }

  async invoiceByNumber(number) {
    const list = await this.call('GET', 'invoices', { query: { invoice_number: number } });
    const hit = (list.invoices || []).find((i) => String(i.invoice_number).toUpperCase() === number.toUpperCase()) || list.invoices?.[0];
    if (!hit) return null;
    const { invoice: i } = await this.call('GET', `invoices/${hit.invoice_id}`);
    if (!i) return null;
    const e = i.einvoice_details && typeof i.einvoice_details === 'object' ? i.einvoice_details : {};
    return {
      invoiceId: str(i.invoice_id), invoiceNumber: str(i.invoice_number) || number, customerName: str(i.customer_name), customerCity: str(i.billing_address?.city),
      date: str(i.date), total: Number(i.total || 0), status: str(i.status), irn: first(e.irn, i.irn), irnAckNo: first(e.ack_no, e.ack_number),
      irnAckDate: first(e.ack_date), notes: first(i.notes, i.terms, i.customer_notes),
      lineItems: (i.line_items || []).map((l) => ({
        name: first(l.name, l.item_name) || '', description: first(l.description, l.item_description, l.line_item_description, l.header_name),
        quantity: Number(l.quantity || 0), rate: Number(l.rate || 0),
      })),
    };
  }

  // ---------- Standard warranty: sales invoices with serial numbers, customers ----------
  // Invoices dated on/after dateStart (oldest first), one page.
  async invoicePage({ dateStart, page = 1, perPage = 200 }) {
    const d = await this.call('GET', 'invoices', { query: { date_start: dateStart, sort_column: 'date', sort_order: 'A', page, per_page: perPage } });
    return { invoices: (d.invoices || []).filter((i) => !['void', 'draft'].includes(String(i.status))).map((i) => ({ id: str(i.invoice_id), number: str(i.invoice_number), date: str(i.date) })),
      more: !!d.page_context?.has_more_page };
  }
  // Lines of one invoice that carry serial numbers.
  async invoiceSerials(id) {
    const { invoice: i } = await this.call('GET', `invoices/${id}`);
    if (!i) return null;
    return {
      id: str(i.invoice_id), number: str(i.invoice_number), date: str(i.date), status: str(i.status), customerId: str(i.customer_id), customerName: str(i.customer_name),
      lines: (i.line_items || []).filter((l) => Array.isArray(l.serial_numbers) && l.serial_numbers.length)
        .map((l) => ({ name: first(l.name, l.item_name) || '', sku: str(l.sku), itemId: str(l.item_id), serials: l.serial_numbers.map((x) => String(x).trim()).filter(Boolean) })),
    };
  }
  // A customer's invoices (newest first), ids only.
  async invoicesForCustomer(customerId, { dateStart } = {}) {
    const d = await this.call('GET', 'invoices', { query: { customer_id: customerId, date_start: dateStart, sort_column: 'date', sort_order: 'D', per_page: 200 } });
    return (d.invoices || []).filter((i) => !['void', 'draft'].includes(String(i.status))).map((i) => ({ id: str(i.invoice_id), number: str(i.invoice_number), date: str(i.date) }));
  }
  async invoiceIdByNumber(number) {
    const list = await this.call('GET', 'invoices', { query: { invoice_number: number } });
    const hit = (list.invoices || []).find((i) => String(i.invoice_number).toUpperCase() === String(number).toUpperCase());
    return hit ? str(hit.invoice_id) : null;
  }
  async customerSearch(text) {
    const d = await this.call('GET', 'contacts', { query: { contact_type: 'customer', search_text: text, per_page: 20, filter_by: 'Status.Active' } });
    return (d.contacts || []).map((c) => ({ id: str(c.contact_id), name: str(c.contact_name) || str(c.company_name), company: str(c.company_name), email: str(c.email), phone: str(c.mobile) || str(c.phone), gstin: str(c.gst_no) }));
  }
  // The purchase bill a serial number came in on: newest bills for that item first, matched on the line's serials.
  // null = not on any bill (e.g. opening stock). Needs ZohoBooks.bills.READ.
  async billForSerial(itemId, serial, { maxBills = 25 } = {}) {
    const want = String(serial || '').trim().toUpperCase();
    if (!itemId || !want) return null;
    let d;
    try { d = await this.call('GET', 'bills', { query: { item_id: itemId, per_page: 50, sort_column: 'date', sort_order: 'D', filter_by: 'Status.All' } }); }
    catch (e) {
      if (/scope|not authori[sz]ed|permission|57\b|code 57/i.test(String(e.message))) throw Object.assign(new Error('The Zoho connection cannot read bills yet. Company settings → Zoho & care packs: generate a new grant code with the scope shown there (it now includes ZohoBooks.bills.READ) and click Connect again.'), { status: 403 });
      throw e;
    }
    const sers = (x) => (Array.isArray(x) ? x : String(x || '').split(',')).map((s) => (typeof s === 'object' ? str(s.serial_number ?? s.serialnumber ?? s.name) : str(s))).map((s) => String(s || '').trim().toUpperCase()).filter(Boolean);
    for (const b of (d.bills || []).slice(0, maxBills)) {
      const { bill } = await this.call('GET', `bills/${b.bill_id}`);
      const line = (bill?.line_items || []).find((l) => (!l.item_id || String(l.item_id) === String(itemId)) && sers(l.serial_numbers).includes(want));
      if (line) return { billId: str(bill.bill_id), billNumber: str(bill.bill_number), reference: str(bill.reference_number), date: str(bill.date), vendorId: str(bill.vendor_id), vendorName: str(bill.vendor_name) };
    }
    return null;
  }

  async customerGet(id) {
    const { contact: c } = await this.call('GET', `contacts/${id}`);
    if (!c) return null;
    const b = c.billing_address || {};
    const p = (c.contact_persons || []).find((x) => x.is_primary_contact) || (c.contact_persons || [])[0] || {};
    return {
      id: str(c.contact_id), name: str(c.contact_name) || str(c.company_name), gstin: str(c.gst_no), email: str(p.email) || str(c.email), phone: str(p.mobile) || str(p.phone) || str(c.mobile) || str(c.phone),
      contactName: [p.first_name, p.last_name].filter(Boolean).join(' ') || '', address: [b.address, b.street2].filter(Boolean).join(', '), city: str(b.city), state: str(b.state), postal: str(b.zip), country: str(b.country) || 'India',
    };
  }

  poSummary(p) {
    return {
      id: str(p.purchaseorder_id), number: str(p.purchaseorder_number), reference: str(p.reference_number), vendorName: str(p.vendor_name),
      date: str(p.date), status: str(p.status) || 'issued', currency: str(p.currency_code), total: Number(p.total || 0),
      quantity: Number(p.quantity ?? p.total_quantity ?? 0),
    };
  }
  // All issued/closed POs, newest first (pages through instead of stopping at the first 200).
  async purchaseOrders(maxPages = 5) {
    const out = [];
    for (let page = 1; page <= maxPages; page++) {
      const d = await this.call('GET', 'purchaseorders', { query: { filter_by: 'Status.All', per_page: 200, page, sort_column: 'date', sort_order: 'D' } });
      out.push(...(d.purchaseorders || []).map((p) => this.poSummary(p)));
      if (!d.page_context?.has_more_page) break;
    }
    return out.filter((p) => !Zoho.excludedPoStatus(p.status));
  }
  async purchaseOrderById(id) {
    if (!id) return null;
    const { purchaseorder: p } = await this.call('GET', `purchaseorders/${encodeURIComponent(id)}`);
    if (!p) return null;
    return { ...this.poSummary(p), lineItems: (p.line_items || []).map((l) => ({ name: str(l.name), description: str(l.description), quantity: Number(l.quantity || 0) })) };
  }
  async purchaseOrderByNumber(number) {
    for (const q of [{ purchaseorder_number: number }, { search_text: number }]) {
      const d = await this.call('GET', 'purchaseorders', { query: q });
      const list = d.purchaseorders || [];
      if (!list.length) continue;
      const hit = list.find((p) => String(p.purchaseorder_number).toUpperCase() === number.toUpperCase()) || list[0];
      return this.purchaseOrderById(hit.purchaseorder_id);
    }
    return null;
  }

  // ---------- Paid repairs: customer by GSTIN, new customer, PI (an estimate in Zoho Books) ----------
  async piCall(method, path, opts) {
    try { return await this.call(method, path, opts); } catch (e) { if (e.status === 403) throw zerr(403, piScopeHelp); throw e; }
  }
  // The search also returns near matches, so the GSTIN is compared here. (With contact_type in the query Zoho ignores the text.)
  async customerByGstin(gstin) {
    const g = String(gstin || '').trim().toUpperCase();
    if (!g) return null;
    const d = await this.call('GET', 'contacts', { query: { search_text: g, per_page: 50 } });
    const hits = (d.contacts || []).filter((c) => String(c.gst_no || '').toUpperCase() === g && c.contact_type !== 'vendor');
    const hit = hits.find((c) => c.status !== 'inactive') || null;
    return hit ? this.customerGet(str(hit.contact_id)) : null;
  }
  async createCustomer(v) {
    const [first_name, ...rest] = String(v.person || '').split(' ').filter(Boolean);
    const body = {
      contact_name: v.name, company_name: v.name, contact_type: 'customer', customer_sub_type: 'business',
      gst_treatment: v.gstin ? 'business_gst' : 'business_none', ...(v.gstin ? { gst_no: v.gstin } : {}), place_of_contact: v.stateCode,
      billing_address: { address: v.address, city: v.city || undefined, state: v.state, zip: v.pin, country: 'India', phone: v.phone || undefined },
      contact_persons: [{ first_name: first_name || v.name, last_name: rest.join(' ') || undefined, email: v.email || undefined, mobile: v.phone || undefined, is_primary_contact: true }],
    };
    const { contact: c } = await this.piCall('POST', 'contacts', { body });
    if (!c?.contact_id) throw zerr(502, 'Zoho Books did not confirm the new customer. Look for it in Zoho Books before trying again.');
    return { id: str(c.contact_id), name: str(c.contact_name) || v.name, gstin: str(c.gst_no) || v.gstin, state: v.state };
  }
  // The organisation's own GST state, e.g. { code: 'DL', name: 'Delhi' }.
  async homeState() {
    const { organization: o } = await this.call('GET', `organizations/${encodeURIComponent(this.orgId)}`);
    const a = o?.address || {};
    if (!a.state_code) throw zerr(422, 'Zoho Books does not show the state of your organisation. Set it in Zoho Books → Settings → Organisation profile.');
    return { code: str(a.state_code), name: str(a.state) || str(a.state_code) };
  }
  // The GST rate to use: CGST + SGST inside the home state, IGST outside.
  async gstTax(percent, intra) {
    const d = await this.call('GET', 'settings/taxes', { query: { per_page: 200 } });
    const t = (d.taxes || []).find((x) => Number(x.tax_percentage) === percent && x.tax_specification === (intra ? 'intra' : 'inter') && !x.is_inactive);
    if (!t) throw zerr(422, `Zoho Books has no active ${intra ? 'GST' : 'IGST'} ${percent}% tax. Add it in Zoho Books → Settings → Taxes.`);
    return str(t.tax_id);
  }
  async itemByName(name) {
    const want = String(name).toLowerCase();
    return (await this.itemSearch(name)).find((i) => String(i.name).toLowerCase() === want) || null;
  }
  piOut(e) { return e ? { id: str(e.estimate_id), number: str(e.estimate_number), date: str(e.date), total: Number(e.total || 0), subTotal: Number(e.sub_total || 0) || null } : null; }
  async estimateByReference(ref) {
    const d = await this.piCall('GET', 'estimates', { query: { reference_number: ref } });
    const hit = (d.estimates || []).find((e) => str(e.reference_number) === ref && e.status !== 'declined');
    if (!hit) return null;
    return this.piOut((await this.piCall('GET', `estimates/${encodeURIComponent(hit.estimate_id)}`)).estimate || hit);
  }
  async createEstimate(body) {
    const e = this.piOut((await this.piCall('POST', 'estimates', { body })).estimate);
    if (!e?.id) throw zerr(502, 'Zoho Books did not confirm the PI. Look for it in Zoho Books before trying again.');
    return e;
  }

  // Customer contact by exact name (Zoho requires customer_id on a delivery challan).
  async findContact(name) {
    if (!name) return null;
    const d = await this.call('GET', 'contacts', { query: { contact_name: name, contact_type: 'customer' } });
    const list = d.contacts || [];
    return list.find((c) => String(c.contact_name).toUpperCase() === name.toUpperCase()) || null;
  }
  // Delivery challan as a PDF (attached to the RMA after it is made in Zoho).
  async deliveryChallanPdf(id, retried = false) {
    const url = new URL(`${this.api}/books/v3/deliverychallans/${encodeURIComponent(id)}`);
    url.searchParams.set('organization_id', this.orgId);
    url.searchParams.set('accept', 'pdf');
    const res = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${await this.token(retried)}` } });
    if (res.status === 401 && !retried) { this.cache.set(null); return this.deliveryChallanPdf(id, true); }
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf.slice(0, 4))[0] === 0x25 ? buf : null; // starts with %PDF
  }
  async createDeliveryChallan(body) {
    const d = await this.call('POST', 'deliverychallans', { body });
    const c = d.deliverychallan || d.delivery_challan || {};
    return { id: str(c.deliverychallan_id || c.delivery_challan_id), number: str(c.deliverychallan_number || c.delivery_challan_number) };
  }
}
