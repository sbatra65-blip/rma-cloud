// Stand-in for Zoho (accounts + Books items + Inventory serial numbers) for local tests.
// Usage: node scripts/zoho-mock.mjs [port]. Grant code "good-code" works; access token "tok".
import http from 'node:http';
const port = Number(process.argv[2] || 8798);
const items = [
  { item_id: '1001', name: 'Printronix Barcode Printer T6204e PART # T6E2X4-F100-00', sku: 'T6E2X4-F100-00', track_serial_number: true },
  { item_id: '1002', name: 'Printronix Barcode Printer T6304e with Peel-Off Kit', sku: 'T6E3X4-F101-00', track_serial_number: true },
  { item_id: '2001', name: 'PRINTRONIX PRINTHEAD ASSY,T6000e,4IN,300 DPI, # P220355-001', sku: 'P220355-001', track_serial_number: true },
  { item_id: '2003', name: 'PRINTRONIX PRINTHEAD ASSY,T6000e,4IN,203 DPI, # P220354-001', sku: 'P220354-001', track_serial_number: true },
  { item_id: '2002', name: 'RFID Module for T6000, FIELD KIT,INT RFID,4IN,T6e Part P220382-901', sku: 'P220382-901', track_serial_number: true },
];
items.push({ item_id: '3001', name: 'Repair Charges', sku: 'Repair Charges', track_serial_number: false });
const serials = {
  1001: ['T6EV3422506097', 'T6EV3422511084', 'T6EV3422603072'],
  2001: ['1T264101836', '1T264101817', '1T264101834'],
  2002: ['1T262802966', '1T262802969'],
};
const adjustments = [];
const BILLS = [
  { bill_id: '7001', bill_number: 'AISPL/0236', reference_number: 'PO-00012', date: '2026-12-12', vendor_id: '6020', vendor_name: 'Printronix India Pvt Ltd',
    line_items: [{ item_id: '1001', name: 'T6204e', quantity: 2, serial_numbers: ['T6EV3422506097', 'T6EV3422511084'] }] },
  { bill_id: '7000', bill_number: 'AISPL/0101', date: '2026-10-01', vendor_id: '6020', vendor_name: 'Printronix India Pvt Ltd',
    line_items: [{ item_id: '1001', name: 'T6204e', quantity: 1, serial_numbers: 'T6EV3422603072' }] },
];
const wdNodes = [];
const wdFull = { on: false };
const dAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const INVOICES = [
  { invoice_id: '7001', invoice_number: 'IS-GST-2627-0101', date: dAgo(100), status: 'paid', customer_id: '6001', customer_name: 'Sharma Printer Care',
    line_items: [{ name: 'TSC TE310 Printer', sku: 'TE310-A001', item_id: '1001', quantity: 2, serial_numbers: ['WARR0001', 'WARR0002'] }, { name: 'Labels', sku: 'LBL', quantity: 10 }, { name: 'TSC TE310 Print Head 203 dpi', sku: 'TPH-TE310', item_id: '1009', quantity: 1, serial_numbers: ['TPHSPARE1'] }] },
  { invoice_id: '7002', invoice_number: 'IS-GST-2526-0900', date: dAgo(500), status: 'paid', customer_id: '6001', customer_name: 'Sharma Printer Care',
    line_items: [{ name: 'TSC TE310 Printer', sku: 'TE310-A001', item_id: '1001', quantity: 1, serial_numbers: ['WARROLD01'] }] },
  { invoice_id: '7003', invoice_number: 'IS-GST-2627-0102', date: dAgo(40), status: 'sent', customer_id: '6002', customer_name: 'Verma Retail Pvt Ltd',
    line_items: [{ name: 'BLUEBIRD EF501 Mobile Computer', sku: 'EF501-BB', item_id: '1005', quantity: 1, serial_numbers: ['BBEF5010001'] }, { name: 'TSC TE310 Print Head 203 dpi', sku: 'TPH-TE310', item_id: '1009', quantity: 1, serial_numbers: ['TPHSPARE2'] }] },
  { invoice_id: '7004', invoice_number: 'IS-GST-2627-0103', date: dAgo(20), status: 'sent', customer_id: '6002', customer_name: 'Verma Retail Pvt Ltd', hidden: true,
    line_items: [{ name: 'TSC TE310 Printer', sku: 'TE310-A001', item_id: '1001', quantity: 1, serial_numbers: ['WARRLATE1'] }] },
];
const CONTACTS = [
  { contact_id: '6002', contact_name: 'Verma Retail Pvt Ltd', company_name: 'Verma Retail Pvt Ltd', gst_no: '07ABCDE1234F1Z5', email: 'it@verma.example', mobile: '9810000000',
    billing_address: { address: '12 Market Road', city: 'New Delhi', state: 'Delhi', zip: '110001', country: 'India' }, contact_persons: [{ first_name: 'Ravi', last_name: 'Verma', email: 'ravi@verma.example', mobile: '9810000001', is_primary_contact: true }] },
];
// Paid repairs: a customer found by GSTIN, a vendor with a near-match, taxes, PIs (estimates) and customers made by the app.
CONTACTS.push({ contact_id: '6010', contact_name: 'Sample Garments LLP', company_name: 'Sample Garments LLP', contact_type: 'customer', gst_no: '09AAAPX0001A1ZH', email: 'accounts@garments.example', mobile: '9800000010',
  billing_address: { address: 'Plot 0, Sample Road', city: 'Noida', state: 'Uttar Pradesh', zip: '201301', country: 'India' }, contact_persons: [{ first_name: 'Rakesh', last_name: '', email: 'rakesh@garments.example', mobile: '9800000011', is_primary_contact: true }] });
CONTACTS.push({ contact_id: '6011', contact_name: 'Sample Garments LLP (vendor)', company_name: 'Sample Garments LLP', contact_type: 'vendor', gst_no: '09AAAPX0001A1ZH', billing_address: {} });
// Suppliers (vendors) for the conversion form.
CONTACTS.push({ contact_id: '6020', contact_name: 'Printronix India Pvt Ltd', company_name: 'Printronix India Pvt Ltd', contact_type: 'vendor', gst_no: '29AABCP1234Q1Z2', email: 'sales@printronix.example', mobile: '9845000000',
  billing_address: { address: 'Whitefield', city: 'Bengaluru', state: 'Karnataka', zip: '560066', country: 'India' }, contact_persons: [{ first_name: 'Anil', last_name: 'Kumar', email: 'anil@printronix.example', mobile: '9845000001', is_primary_contact: true }] });
const estimates = []; const state = { noPiScope: false, failPi: false, delay: 0 };
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (u.pathname === '/oauth/v2/token') {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
      const f = new URLSearchParams(b);
      if (f.get('grant_type') === 'authorization_code') return f.get('code') === 'good-code' ? send(200, { refresh_token: 'refresh', access_token: 'tok', expires_in: 3600 }) : send(200, { error: 'invalid_code' });
      return send(200, { access_token: 'tok', expires_in: 3600 });
    });
    return;
  }
  if (u.pathname.startsWith('/__')) { /* test helpers below */ } else if (req.headers.authorization !== 'Zoho-oauthtoken tok') return send(401, { code: 57, message: 'Invalid OAuth token' });
  if (u.pathname.startsWith('/books/v3/organizations/')) return send(200, { code: 0, organization: { name: 'Mock Org', address: { state: 'Delhi', state_code: 'DL' } } });
  if (u.pathname === '/__pi') { for (const k of Object.keys(state)) if (u.searchParams.has(k)) state[k] = Number(u.searchParams.get(k)); return send(200, { estimates, contacts: CONTACTS, state }); }
  if (u.pathname === '/books/v3/settings/taxes') return send(200, { code: 0, taxes: [{ tax_id: 't5', tax_percentage: 5, tax_specification: 'intra' }, { tax_id: 'gst18', tax_percentage: 18, tax_specification: 'intra' }, { tax_id: 'igst18', tax_percentage: 18, tax_specification: 'inter' }] });
  if (/^\/books\/v3\/(estimates|contacts)/.test(u.pathname) && (req.method === 'POST' || u.pathname.includes('estimates')) && state.noPiScope) return send(401, { code: 57, message: 'You are not authorized to perform this operation' });
  if (u.pathname === '/books/v3/contacts' && req.method === 'POST') {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
      const c = JSON.parse(b);
      if (CONTACTS.some((x) => x.contact_name.toLowerCase() === c.contact_name.toLowerCase())) return send(400, { code: 3062, message: `The customer "${c.contact_name}" already exists.` });
      const n = { ...c, contact_id: String(6100 + CONTACTS.length) }; CONTACTS.push(n);
      return send(201, { code: 0, contact: n });
    });
    return;
  }
  if (u.pathname === '/books/v3/estimates' && req.method === 'POST') {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => setTimeout(() => {
      const e = JSON.parse(b);
      if (state.failPi === 1) return send(500, { code: 9, message: 'Zoho is busy' });
      const sub = e.line_items.reduce((s, l) => s + l.rate * l.quantity, 0);
      const x = { ...e, estimate_id: `e${estimates.length + 1}`, estimate_number: `PI-TEST-${String(estimates.length + 1).padStart(4, '0')}`, status: 'draft', sub_total: sub, total: Math.round(sub * 1.18) };
      estimates.push(x);
      return state.failPi === 2 ? send(502, { code: 9, message: 'Answer lost' }) : send(201, { code: 0, estimate: x });
    }, state.delay));
    return;
  }
  if (u.pathname === '/books/v3/estimates') return send(200, { code: 0, estimates: estimates.filter((e) => e.reference_number === u.searchParams.get('reference_number')) });
  { const mm = u.pathname.match(/^\/books\/v3\/estimates\/(\w+)$/); if (mm) { const e = estimates.find((x) => x.estimate_id === mm[1]); return e ? send(200, { code: 0, estimate: e }) : send(404, { code: 5, message: 'Not found' }); } }
  // Books: delivery challans (RMA replacements sent to customers)
  if (u.pathname === '/books/v3/deliverychallans') {
    const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    return send(200, { code: 0, deliverychallans: [
      { deliverychallan_id: 'dc1', deliverychallan_number: 'DC-TEST-0001', date: today, status: 'open', last_modified_time: 't1', customer_name: 'Mock Customer' },
      { deliverychallan_id: 'dc2', deliverychallan_number: 'DC-TEST-0002', date: today, status: 'open', last_modified_time: 't1', customer_name: 'Mock Customer' },
      { deliverychallan_id: 'dc3', deliverychallan_number: 'DC-TEST-0003', date: today, status: 'draft', last_modified_time: 't1', customer_name: 'Mock Customer' },
    ], page_context: { has_more_page: false } });
  }
  if (u.pathname.startsWith('/books/v3/deliverychallans/')) {
    const id = u.pathname.split('/').pop();
    const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const d = { dc1: { line_items: [{ name: 'Spare Part', quantity: 2, description: 'Printronix T6304e S/No. T6EV3422333130\nOld Head S/No. OLDH1\nNew Head S/No.  5TDCTEST1\nRMA No. 00774634' },
      { name: 'Spare Part', quantity: 1, description: 'TE210 PRINTHEAD RMA No.\n770681' }], reference_number: 'Blue Dart AWB 90812345678' },
      dc2: { line_items: [{ name: 'Spare Part', quantity: 3, description: 'RMA heads as per other side list' }] } }[id];
    if (!d) return send(404, { code: 1, message: 'not found' });
    return send(200, { code: 0, deliverychallan: { deliverychallan_id: id, deliverychallan_number: id === 'dc1' ? 'DC-TEST-0001' : 'DC-TEST-0002', date: today, customer_name: 'Mock Customer', notes: '', ...d } });
  }
  if (u.pathname === '/books/v3/items') {
    const q = (u.searchParams.get('search_text') || '').toLowerCase();
    return send(200, { code: 0, items: items.filter((i) => i.name.toLowerCase().includes(q) || i.sku.toLowerCase().includes(q)) });
  }
  // Purchase bills (for "where did this printer serial come from")
  if (u.pathname === '/books/v3/bills') {
    const list = BILLS.filter((b) => !u.searchParams.get('item_id') || b.line_items.some((l) => l.item_id === u.searchParams.get('item_id')));
    return send(200, { code: 0, bills: list.map(({ line_items: _l, ...b }) => b), page_context: { has_more_page: false } });
  }
  { const mb = u.pathname.match(/^\/books\/v3\/bills\/(\w+)$/); if (mb) { const b = BILLS.find((x) => x.bill_id === mb[1]); return b ? send(200, { code: 0, bill: b }) : send(404, { code: 1002, message: 'Bill does not exist.' }); } }
  if (u.pathname === '/inventory/v1/items/serialnumbers') {
    const id = u.searchParams.get('item_id');
    if (id === '9999') return send(401, { code: 57, message: 'You are not authorized to perform this operation (invalid oauth scope)' });
    return send(200, { code: 0, serial_numbers: (serials[id] || []).map((sn, k) => ({ serialnumber_id: `${id}${k}`, serialnumber: sn, status: 'active', is_transacted_out: false })) });
  }
  // Books: sales invoices with serials, contacts
  if (u.pathname === '/books/v3/invoices' && u.searchParams.get('invoice_number')) {
    const n = u.searchParams.get('invoice_number');
    const hit = INVOICES.find((i) => i.invoice_number === n);
    return send(200, { code: 0, invoices: hit ? [{ invoice_id: hit.invoice_id, invoice_number: hit.invoice_number, date: hit.date, status: 'sent' }] : [], page_context: { has_more_page: false } });
  }
  if (u.pathname === '/books/v3/invoices') {
    const start = u.searchParams.get('date_start') || '0000';
    const cid = u.searchParams.get('customer_id');
    const list = INVOICES.filter((i) => i.date >= start && (cid ? i.customer_id === cid : !i.hidden)).map((i) => ({ invoice_id: i.invoice_id, invoice_number: i.invoice_number, date: i.date, status: 'paid' }));
    return send(200, { code: 0, invoices: list, page_context: { has_more_page: false } });
  }
  { const mm = u.pathname.match(/^\/books\/v3\/invoices\/(\d+)$/);
    if (mm) { const i = INVOICES.find((x) => x.invoice_id === mm[1]); return i ? send(200, { code: 0, invoice: i }) : send(404, { code: 5, message: 'Invoice not found' }); } }
  if (u.pathname === '/books/v3/contacts') {
    const q = (u.searchParams.get('search_text') || '').toLowerCase();
    const cn = (u.searchParams.get('contact_name') || '').toLowerCase(); const ty = u.searchParams.get('contact_type');
    return send(200, { code: 0, contacts: CONTACTS.filter((c) => (!ty || (c.contact_type || 'customer') === ty) && (cn ? c.contact_name.toLowerCase() === cn : c.contact_name.toLowerCase().includes(q) || (!ty && q.length > 9 && String(c.gst_no || '').toLowerCase().slice(0, 9) === q.slice(0, 9))))
      .map((c) => ({ contact_id: c.contact_id, contact_name: c.contact_name, company_name: c.company_name, contact_type: c.contact_type || 'customer', gst_no: c.gst_no, email: c.email, mobile: c.mobile, status: 'active' })) });
  }
  { const mm = u.pathname.match(/^\/books\/v3\/contacts\/(\d+)$/);
    if (mm) { const c = CONTACTS.find((x) => x.contact_id === mm[1]); return c ? send(200, { code: 0, contact: c }) : send(404, { code: 5, message: 'Contact not found' }); } }
  // Zoho Mail (read only)
  if (u.pathname === '/api/accounts') return send(200, { status: { code: 200 }, data: [{ accountId: '777', primaryEmailAddress: 'owner@demo.example' }] });
  if (u.pathname === '/api/accounts/777/folders') return send(200, { status: { code: 200 }, data: [{ folderId: '11', folderName: 'Inbox' }, { folderId: '22', folderName: 'RMA Emails' }, { folderId: '33', folderName: 'Sent' }] });
  if (u.pathname === '/api/accounts/777/messages/view') {
    const now = Date.now();
    const f = u.searchParams.get('folderId');
    const list = f === '22' ? [
      { messageId: '9001', subject: 'T6304_T6EV3422333130_Printhead - Case #: 00774634', fromAddress: 'email@00dd500000c816tear.sfcustomeremail.com', receivedTime: String(now - 3600e3) },
      { messageId: '9002', subject: 'DA310_DA326110054_HEAD - Case #: 00770681', fromAddress: 'email@00dd500000c816tear.sfcustomeremail.com', receivedTime: String(now - 1800e3) },
      { messageId: '9003', subject: 'Fwd: 00774634: T6304_T6EV3422333130_Printhead - Case #: 00774634', fromAddress: 'jagdish@demo.example', receivedTime: String(now - 600e3) },
      { messageId: '9004', subject: 'T6304_T6EV9990001_Printhead - Case #: 00788888', fromAddress: 'email@00dd500000c816tear.sfcustomeremail.com', receivedTime: String(now - 300e3) },
    ] : f === '11' ? [{ messageId: '9100', subject: 'Price list update', fromAddress: 'news@vendor.example', receivedTime: String(now - 500e3) }] : [];
    return send(200, { status: { code: 200 }, data: list });
  }
  { const mm = u.pathname.match(/^\/api\/accounts\/777\/folders\/\d+\/messages\/(\d+)\/content$/);
    if (mm) {
      const body = {
        9001: '<div>Dear Sir,<br><br>FYI<br><br>We will arrange by R-Logic.<br><br>Thank you.<br>P220358-001 TPH 1 *00774634 INFINITE SOUTIONS<br><br>- Original Message -<br>From: Jagdish Kumar [jagdish@demo.example]<br>Kindly arrange the head</div>',
        9002: '<div>Dear Sir,<br>We dispatched on 10th DEC via FedEx.<br>The AWB# is below.<br>Thanks.<br>8601 6505 3733<br>- Original Message -<br>From: APAC RMA [tsc_rma@tscprinters.com]</div>',
        9004: '<div>Dear Sir,<br>We will arrange by R-Logic.<br>Thanks.</div>',
        9003: '<div>FYI<br>---------- Forwarded message ---------<br>Regarding case number: 00774634, it has been closed.</div>',
        9100: '<p>New prices</p>',
      }[mm[1]];
      return send(200, { status: { code: 200 }, data: { messageId: mm[1], content: body || '' } });
    } }
  if (u.pathname === '/inventory/v1/locations') return send(200, { code: 0, locations: [{ location_id: '501', location_name: 'Main Warehouse', status: 'active' }] });
  if (u.pathname === '/inventory/v1/inventoryadjustments' && req.method === 'POST') {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
      const body = JSON.parse(b || '{}');
      const id = `9${adjustments.length + 1}`;
      // Like Zoho Books (no approval for adjustments): stock is adjusted at once.
      adjustments.push({ id, org: u.searchParams.get('organization_id'), body, status: 'adjusted' });
      for (const l of body.line_items || []) {
        const list = (serials[l.item_id] ||= []);
        for (const sn of l.serial_numbers || []) { if (l.quantity_adjusted < 0) { const i = list.indexOf(sn); if (i >= 0) list.splice(i, 1); } else list.push(sn); }
      }
      send(201, { code: 0, message: 'The inventory adjustment has been created.', inventory_adjustment: { inventory_adjustment_id: id, reference_number: body.reference_number, status: 'adjusted' } });
    });
    return;
  }
  if (u.pathname === '/__adjustments') return send(200, { code: 0, adjustments });
  // Zoho WorkDrive (folders + uploads), for the WorkDrive backup.
  if (u.pathname === '/__workdrive') { if (u.searchParams.has('full')) wdFull.on = u.searchParams.get('full') === '1'; return send(200, { nodes: wdNodes }); }
  { const mm = u.pathname.match(/^\/workdrive\/api\/v1\/files\/([\w]+)\/files$/);
    if (mm && req.method === 'GET') {
      if (!mm[1].startsWith('WDROOTFOLDER') && !wdNodes.some((n) => n.id === mm[1])) return send(404, { errors: [{ title: 'Invalid folder' }] });
      return send(200, { data: wdNodes.filter((n) => n.parent === mm[1]).map((n) => ({ id: n.id, attributes: { name: n.name, type: n.folder ? 'folder' : 'file' } })) });
    } }
  if (u.pathname === '/workdrive/api/v1/files' && req.method === 'POST') {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
      const a = JSON.parse(b || '{}').data?.attributes || {};
      const id = `WDF${String(wdNodes.length + 1).padStart(8, '0')}`;
      wdNodes.push({ id, parent: a.parent_id, name: a.name, folder: true });
      send(201, { data: { id, type: 'files', attributes: { name: a.name } } });
    });
    return;
  }
  if (u.pathname === '/workdrive/api/v1/upload' && req.method === 'POST' && wdFull.on) { req.resume(); return send(507, { errors: [{ id: 'F7005', title: 'Organization storage is full' }] }); }
  if (u.pathname === '/workdrive/api/v1/upload' && req.method === 'POST') {
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', async () => {
      const fd = await new Request('http://x/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: Buffer.concat(chunks) }).formData();
      const f = fd.get('content');
      const id = `WDU${String(wdNodes.length + 1).padStart(8, '0')}`;
      wdNodes.push({ id, parent: fd.get('parent_id'), name: fd.get('filename'), folder: false, size: f?.size || 0 });
      send(200, { data: [{ id, attributes: { resource_id: id, FileName: fd.get('filename') } }] });
    });
    return;
  }
  // Stand-in for "Convert to Adjusted" in Zoho: stock moves only now.
  if (u.pathname === '/__approve') {
    const a = adjustments.find((x) => x.id === u.searchParams.get('id'));
    if (!a) return send(404, { code: 1, message: 'no such adjustment' });
    a.status = 'adjusted';
    for (const l of a.body.line_items || []) {
      const list = (serials[l.item_id] ||= []);
      for (const sn of l.serial_numbers || []) { if (l.quantity_adjusted < 0) { const i = list.indexOf(sn); if (i >= 0) list.splice(i, 1); } else list.push(sn); }
    }
    return send(200, { code: 0 });
  }
  { const mm = u.pathname.match(/^\/inventory\/v1\/inventoryadjustments\/(\w+)$/);
    if (mm && req.method === 'GET') {
      const a = adjustments.find((x) => x.id === mm[1]);
      if (!a) return send(404, { code: 1002, message: 'Inventory adjustment does not exist.' });
      return send(200, { code: 0, inventory_adjustment: { inventory_adjustment_id: a.id, reference_number: a.body.reference_number, status: a.status, date: a.body.date, reason: a.body.reason,
        line_items: (a.body.line_items || []).map((l) => ({ item_id: l.item_id, sku: items.find((i) => i.item_id === l.item_id)?.sku || '', name: items.find((i) => i.item_id === l.item_id)?.name || '', quantity_adjusted: l.quantity_adjusted, serial_numbers: (l.serial_numbers || []).map((x) => (a.tamper && x === a.tamper ? 'TAMPERED1' : x)) })) } });
    } }
  // Test helper: change one serial in a saved adjustment, to see the cross-check catch it.
  if (u.pathname === '/__tamper') { const a = adjustments.find((x) => x.id === u.searchParams.get('id')); if (a) a.tamper = u.searchParams.get('sn'); return send(200, { code: 0 }); }
  send(404, { code: 1, message: 'not found' });
}).listen(port, '127.0.0.1', () => console.log(`zoho mock on ${port}`));
