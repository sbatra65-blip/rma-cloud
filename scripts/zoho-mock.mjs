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
const serials = {
  1001: ['T6EV3422506097', 'T6EV3422511084', 'T6EV3422603072'],
  2001: ['1T264101836', '1T264101817', '1T264101834'],
  2002: ['1T262802966', '1T262802969'],
};
const adjustments = [];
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
  if (u.pathname.startsWith('/books/v3/organizations/')) return send(200, { code: 0, organization: { name: 'Mock Org' } });
  if (u.pathname === '/books/v3/items') {
    const q = (u.searchParams.get('search_text') || '').toLowerCase();
    return send(200, { code: 0, items: items.filter((i) => i.name.toLowerCase().includes(q) || i.sku.toLowerCase().includes(q)) });
  }
  if (u.pathname === '/inventory/v1/items/serialnumbers') {
    const id = u.searchParams.get('item_id');
    if (id === '9999') return send(401, { code: 57, message: 'You are not authorized to perform this operation (invalid oauth scope)' });
    return send(200, { code: 0, serial_numbers: (serials[id] || []).map((sn, k) => ({ serialnumber_id: `${id}${k}`, serialnumber: sn, status: 'active', is_transacted_out: false })) });
  }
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
    if (mm && req.method === 'GET') { const a = adjustments.find((x) => x.id === mm[1]); return a ? send(200, { code: 0, inventory_adjustment: { inventory_adjustment_id: a.id, reference_number: a.body.reference_number, status: a.status } }) : send(404, { code: 1002, message: 'Inventory adjustment does not exist.' }); } }
  send(404, { code: 1, message: 'not found' });
}).listen(port, '127.0.0.1', () => console.log(`zoho mock on ${port}`));
