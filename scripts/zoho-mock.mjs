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
