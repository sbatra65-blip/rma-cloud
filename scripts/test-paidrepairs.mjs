// End-to-end checks of Paid repairs against a FRESH local server with ZOHO_DEV_BASE=http://127.0.0.1:8798
// (rm -rf .wrangler/state first). Every company, person, serial and GSTIN here is made up.
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';

const BASE = process.env.BASE || 'http://localhost:8787';
let pass = 0; let fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}`, extra === undefined ? '' : JSON.stringify(extra).slice(0, 600)); } };
function totp(secret, step = 0) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0; let v = 0; const out = [];
  for (const ch of secret.replace(/=+$/, '')) { v = (v << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + step));
  const m = createHmac('sha1', Buffer.from(out)).update(b).digest(); const o = m[m.length - 1] & 15;
  return String((m.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}
function client() {
  const jar = new Map();
  return async (method, path, body, headers = {}) => {
    const bin = body instanceof Uint8Array;
    const res = await fetch(BASE + path, { method, headers: { Origin: BASE, Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...(body !== undefined && !bin ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : bin ? body : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) { const [k, ...v] = c.split(';')[0].split('='); if (v.join('=')) jar.set(k, v.join('=')); else jar.delete(k); }
    return { status: res.status, type: res.headers.get('content-type') || '', data: (res.headers.get('content-type') || '').includes('json') ? await res.json() : await res.text() };
  };
}
const PW = 'Correct-Horse-91!x';
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(1), 0xff, 0xd9]);
const zmock = spawn('node', ['scripts/zoho-mock.mjs', '8798'], { stdio: 'ignore' });
await new Promise((x) => setTimeout(x, 600));
const zoho = async (q = '') => (await fetch(`http://127.0.0.1:8798/__pi${q}`)).json();
const P = '/api/paid-repairs';
const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
try {
  console.log('Setup');
  const a = client(); let r;
  r = await a('POST', '/api/setup', { name: 'Owner', email: 'owner@example.com', password: PW, confirm: PW, companyName: 'Demo Service', companyCode: 'DEM', ticketPrefix: 'DEM' });
  r = await a('POST', '/api/auth/enroll', { setupToken: r.data.setupToken, code: totp(r.data.secret) });
  ok(r.status === 200, 'signed in', r.data);
  r = await a('GET', '/api/auth/me');
  ok(r.data.user.company.modules.includes('paidrepairs'), 'Paid repairs is on for a company');
  r = await a('GET', P);
  ok(r.status === 200 && r.data.rows.length === 0 && r.data.requests === 0, 'empty list opens', r.data);

  console.log('Before Zoho is connected');
  r = await a('GET', `${P}/customer?gstin=09AAAPX0001A1ZH`);
  ok(r.status === 200 && r.data.zoho === false && !r.data.found && /not set up/.test(r.data.note), 'customer check says why it cannot look in Zoho', r.data);
  await a('POST', '/api/settings/zoho', { dc: 'local', org_id: '422206824', client_id: 'cid', client_secret: 'csecret' });
  r = await a('POST', '/api/settings/zoho/connect', { grant_code: 'good-code' });
  ok(r.status === 200, 'Zoho connected (stand-in)', r.data);
  await a('POST', '/api/automations/warranty/sync', {}).catch(() => {});

  console.log('Check customer');
  r = await a('GET', `${P}/customer?gstin=09AAAPX0001A1Z5`);
  ok(r.status === 422 && /typing mistake/.test(r.data.fields.gstin), 'wrong check digit caught', r.data);
  r = await a('GET', `${P}/customer?gstin=99AAAPX0001A1ZH`);
  ok(r.status === 422 && /state number/.test(r.data.fields.gstin), 'unknown state number caught');
  r = await a('GET', `${P}/customer?gstin=09aaapx0001a1zh`);
  ok(r.data.found && r.data.customer.name === 'Sample Garments LLP' && r.data.customer.zohoId === '6010' && r.data.customer.pin === '201301' && r.data.customer.person === 'Rakesh' && r.data.state === 'Uttar Pradesh', 'existing customer found by GSTIN with details, vendor with the same GSTIN ignored', r.data);
  r = await a('GET', `${P}/customer?gstin=27AAAPX0003C1ZD`);
  ok(r.status === 200 && r.data.zoho && !r.data.found && r.data.state === 'Maharashtra', 'new company: not in Zoho, state read from the GSTIN', r.data);

  console.log('New job and the printer');
  r = await a('GET', `${P}/serial?sn=TT-9001`);
  ok(r.status === 200 && !r.data.known && r.data.cover.kind === 'notfound' && !r.data.customer, 'unknown printer', r.data);
  r = await a('POST', P, { customer: 'x' });
  ok(r.status === 422 && r.data.fields.sn && r.data.fields.phone && r.data.fields.problem && r.data.fields.model, 'missing fields named', r.data);
  const A = { src: 'walk', sn: 'tt-9001', customer: 'Sample Garments LLP', person: 'Rakesh', phone: '9800000011', email: 'rakesh@garments.example', gstin: '09AAAPX0001A1ZH', zohoId: '6010', address: 'Plot 0', city: 'Noida', state: 'Uttar Pradesh', pin: '201301', model: 'TSC TTP-345', problem: 'White line <b>down</b> the label', got: 'Power cable' };
  r = await a('POST', P, A);
  ok(r.status === 200 && /^DEM-PR-\d{4}-0001$/.test(r.data.job_no) && /New printer/.test(r.data.message), 'job made, new printer saved', r.data);
  const j1 = r.data.id;
  r = await a('POST', P, { ...A, sn: 'TT 9001' });
  ok(r.status === 409 && r.data.openJob === j1, 'second open job on the same serial refused, points to the first', r.data);
  r = await a('GET', '/api/dashboard');
  ok(r.status === 200 && !JSON.stringify(r.data).includes('DEM-PR'), 'not counted on the RMA dashboard');
  const g = async (id = j1) => (await a('GET', `${P}/${id}`)).data;
  const step = (id, s, b = {}) => a('POST', `${P}/${id}/step`, { step: s, ...b });

  console.log('Estimate and approval');
  for (const s of ['ready', 'approve', 'deliver', 'invoice']) { r = await step(j1, s, { how: 'Purchase order', ref: 'X', by: 'X', no: 'X' }); ok(r.status === 409, `${s} refused while checking`, r.data); }
  r = await step(j1, 'payment', { amount: 10, mode: 'Cash' });
  ok(r.status === 409, 'no payment before the approval', r.data);
  r = await a('POST', `${P}/${j1}/send-estimate`, { how: 'other' });
  ok(r.status === 422, 'an empty estimate cannot be sent', r.data);
  r = await a('POST', `${P}/${j1}/estimate`, { found: 'Head worn', lines: [{ descr: 'Print head', qty: 0, rate: 10 }] });
  ok(r.status === 422 && r.data.fields.q0, 'quantity 0 refused', r.data);
  r = await a('POST', `${P}/${j1}/estimate`, { found: 'Head worn', lines: [{ descr: 'Print head 203 dpi', qty: 1, rate: 14200 }, { descr: 'Service charge', qty: 1, rate: 1500 }, { descr: '', qty: 1, rate: '' }] });
  ok(r.status === 200 && r.data.job.lines.length === 2 && r.data.job.money.base === 15700 && r.data.job.money.estTotal === 18526, 'estimate saved, GST 18% added, blank line dropped', r.data.job?.money);
  r = await a('GET', `${P}/${j1}/estimate-mail`);
  ok(r.data.to === 'rakesh@garments.example' && r.data.html.includes('₹18,526') && r.data.html.includes('&lt;b&gt;down') && !r.data.html.includes('<b>down'), 'estimate email: total, and typed text is escaped', r.data.subject);
  r = await a('POST', `${P}/${j1}/send-estimate`, {});
  ok(r.status === 502 && (await g()).job.status === 'CHECK', 'email not sent: the job stays at Checking', r.data);
  r = await a('POST', `${P}/${j1}/send-estimate`, { to: 'bad' });
  ok(r.status === 422 && r.data.fields.to, 'bad address refused');
  r = await a('POST', `${P}/${j1}/send-estimate`, { how: 'other' });
  ok(r.data.job.status === 'ESTIMATE' && r.data.job.est_on === today, 'estimate given another way recorded');
  r = await a('POST', `${P}/${j1}/estimate`, { found: 'x', lines: [] });
  ok(r.status === 409, 'a sent estimate cannot change silently');
  r = await step(j1, 'approve', { how: 'Purchase order', by: 'Rakesh' });
  ok(r.status === 422 && r.data.fields.ref, 'PO number needed for a purchase order');
  r = await step(j1, 'approve', { how: 'WhatsApp message', by: 'Rakesh', on: '2099-01-01' });
  ok(r.status === 422 && r.data.fields.on, 'future date refused');
  r = await step(j1, 'approve', { how: 'Purchase order', ref: 'PO-SAMPLE-1', by: 'Rakesh' });
  ok(r.data.job.status === 'REPAIR' && r.data.job.ap_amount === 15700, 'approval recorded, repair open', r.data);
  r = await step(j1, 'revise');
  ok(r.data.job.status === 'CHECK' && !r.data.job.ap_by && /approved by Rakesh/.test(JSON.stringify(r.data.events)), 'estimate change needs a new approval; the old one stays in the history');
  await a('POST', `${P}/${j1}/send-estimate`, { how: 'other' });
  await step(j1, 'approve', { how: 'WhatsApp message', by: 'Rakesh' });

  console.log('Repair, activity, advance');
  r = await step(j1, 'activity', { what: 'Print head replaced' });
  ok(r.data.job.acts.length === 1, 'activity saved');
  r = await step(j1, 'activity', { what: '' });
  ok(r.status === 422, 'empty activity refused');
  r = await step(j1, 'payment', { amount: 3000, mode: 'UPI', ref: 'UTR1' });
  ok(r.data.job.money.paid === 3000 && r.data.events[0].action === 'Advance received', 'advance recorded', r.data.job?.money);
  r = await step(j1, 'payment', { amount: 99999, mode: 'UPI' });
  ok(r.status === 422 && /15,526/.test(r.data.fields.amount), 'more than what is left refused', r.data);
  r = await step(j1, 'invoice', { no: 'T-1' });
  ok(r.status === 409, 'no bill before the repair is finished');
  r = await a('GET', `${P}/${j1}/pi`);
  ok(r.status === 409, 'no PI before the repair is finished');
  r = await step(j1, 'ready');
  ok(r.data.job.status === 'READY' && r.data.job.ready_on === today, 'marked ready');
  r = await step(j1, 'deliver');
  ok(r.status === 409 && /invoice/.test(r.data.error), 'no delivery without the invoice number');

  console.log('PI in Zoho');
  await zoho('?noPiScope=1');
  r = await a('POST', `${P}/${j1}/pi`, {});
  ok(r.status === 403 && /ZohoBooks\.estimates\.CREATE/.test(r.data.error), 'missing Zoho permission explained', r.data);
  await zoho('?noPiScope=0&delay=250');
  r = await a('GET', `${P}/${j1}/pi`);
  ok(r.data.found?.name === 'Sample Garments LLP' && r.data.home.code === 'DL' && r.data.approved === 15700, 'PI screen: existing customer, approved amount', r.data);
  r = await a('POST', `${P}/${j1}/pi`, { final: 16000 });
  ok(r.status === 422 && /15,700/.test(r.data.fields.higherOk), 'more than approved needs a note of who agreed', r.data);
  const two = await Promise.all([a('POST', `${P}/${j1}/pi`, {}), a('POST', `${P}/${j1}/pi`, {})]);
  let z = await zoho();
  ok(two.filter((x) => x.status === 200).length === 1 && z.estimates.length === 1, 'two taps make one PI', two.map((x) => [x.status, x.data.error]));
  const e1 = z.estimates[0];
  ok(e1.customer_id === '6010' && e1.reference_number.startsWith('DEM-PR') && e1.line_items.length === 2 && e1.line_items.every((l) => l.tax_id === 'igst18' && l.item_id === '3001') && /TT-9001/.test(e1.line_items[0].description), 'PI: right customer, IGST for another state, his "Repair Charges" item, serial in the text', e1);
  r = { data: await g() };
  ok(r.data.job.pi_no === 'PI-TEST-0001' && r.data.job.money.total === 18526 && r.data.job.money.left === 15526, 'PI number and total on the job', r.data.job.money);
  r = await a('POST', `${P}/${j1}/pi`, {});
  ok(r.status === 409, 'second PI refused');
  r = await a('POST', `${P}/${j1}`, { ...A, customer: 'Other Co' });
  ok(r.status === 409, 'company cannot change after the PI');
  r = await step(j1, 'invoice', { no: 'inv-t-1' });
  ok(r.data.job.inv_no === 'INV-T-1' && r.data.job.money.due === 15526, 'invoice added, due shown', r.data.job?.money);
  r = await step(j1, 'deliver', { docket: 'AWB 1' });
  ok(r.data.job.status === 'DELIVERED' && r.data.job.closed_on === today, 'delivered with payment due');
  r = await step(j1, 'payment', { amount: 15526, mode: 'Bank transfer' });
  ok(r.data.job.money.due === 0, 'balance paid after delivery', r.data.job?.money);
  r = await a('DELETE', `${P}/${j1}`);
  ok(r.status === 409, 'a billed job cannot be deleted');

  console.log('Same printer again, new customer');
  r = await a('GET', `${P}/serial?sn=TT9001`);
  ok(r.data.known && r.data.from.kind === 'paid' && r.data.jobs.length === 1 && r.data.customer.name === 'Sample Garments LLP' && r.data.model === 'TSC TTP-345' && !r.data.openJob, 'known printer brings its customer, model and earlier repair', r.data);
  const full = async (body, lines, ap = {}) => {
    const id = (await a('POST', P, body)).data.id;
    await a('POST', `${P}/${id}/estimate`, { found: 'Fault', lines });
    await a('POST', `${P}/${id}/send-estimate`, { how: 'other' });
    await step(id, 'approve', { how: 'Email reply', by: 'Buyer', ...ap });
    await step(id, 'ready');
    return id;
  };
  r = await a('POST', P, { ...A, sn: 'TT-9001', problem: 'Ribbon error' });
  ok(/added to this printer/.test(r.data.message), 'known serial: repair added, printer not added again', r.data);
  const j2 = r.data.id;
  r = await step(j2, 'decline', {});
  ok(r.status === 422, 'a reason is needed to return it unrepaired');
  r = await step(j2, 'decline', { why: 'Too costly' });
  ok(r.data.job.status === 'DECLINED', 'returned unrepaired');
  r = await a('GET', `${P}/printer?sn=tt-9001`);
  ok(r.data.jobs.length === 2 && r.data.jobs[1].acts[0].what === 'Print head replaced' && r.data.from.kind === 'paid', 'printer record: both repairs with what was done', r.data);

  const B = { ...A, sn: 'NEW-5005', customer: 'Sample Packaging', gstin: '', zohoId: '', person: 'Neha Rao', phone: '9800000055', email: 'neha@pack.example', state: '', address: '', pin: '' };
  const j3 = await full(B, [{ descr: 'Main board', qty: 2, rate: 1000.5 }]);
  r = await a('GET', `${P}/${j3}/pi`);
  ok(r.data.found === null && r.data.states.includes('Delhi'), 'new customer not in Zoho');
  r = await a('POST', `${P}/${j3}/pi`, {});
  ok(r.status === 409 && r.data.code === 'need_customer', 'details asked first', r.data);
  const N = { name: 'Sample Packaging LLP', gstin: '07AAAPX0002B1ZI', address: 'Shop 0', city: 'Delhi', pin: '110001', state: 'Haryana', phone: '9800000055', email: 'neha@pack.example', checked: true };
  r = await a('POST', `${P}/${j3}/pi`, { customer: N });
  ok(r.status === 422 && /Delhi/.test(r.data.fields.state), 'state must fit the GSTIN', r.data);
  r = await a('POST', `${P}/${j3}/pi`, { customer: { ...N, state: 'Delhi', checked: false } });
  ok(r.status === 422 && r.data.fields.checked, 'staff must confirm the details');
  await zoho('?failPi=1&delay=0');
  r = await a('POST', `${P}/${j3}/pi`, { final: 1500, customer: { ...N, state: 'Delhi' } });
  z = await zoho();
  ok(r.status === 502 && z.contacts.filter((c) => c.contact_name === 'Sample Packaging LLP').length === 1 && z.estimates.length === 1, 'PI step fails after the customer was added', r.data);
  await zoho('?failPi=2');
  r = await a('POST', `${P}/${j3}/pi`, { final: 1500 });
  ok(r.status === 502 && (await zoho()).estimates.length === 2, 'PI made but the answer is lost');
  await zoho('?failPi=0');
  r = await a('POST', `${P}/${j3}/pi`, { final: 1500 });
  z = await zoho();
  ok(r.status === 200 && r.data.pi.linked && z.estimates.length === 2 && z.contacts.filter((c) => c.contact_name === 'Sample Packaging LLP').length === 1, 'try again: the same PI is linked, no second PI or customer', r.data.pi || r.data);
  const nc = z.contacts.find((c) => c.contact_name === 'Sample Packaging LLP'); const e2 = z.estimates[1];
  ok(nc.gst_no === '07AAAPX0002B1ZI' && nc.gst_treatment === 'business_gst' && nc.place_of_contact === 'DL' && nc.contact_persons[0].first_name === 'Neha' && nc.billing_address.zip === '110001', 'customer added with GSTIN, state, address and contact', nc);
  ok(e2.line_items.length === 1 && e2.line_items[0].rate === 1500 && e2.line_items[0].tax_id === 'gst18' && /Main board x 2/.test(e2.line_items[0].description), 'lower final amount: one line, CGST + SGST inside Delhi', e2);
  ok(r.data.job.customer === 'Sample Packaging LLP' && r.data.job.money.total === 1770 && r.data.job.money.base === 2001, 'job shows the PI total and the new customer', r.data.job.money);
  const j4 = await full({ ...B, sn: 'NEW-6006', customer: 'Walk In Person' }, [{ descr: 'Belt', qty: 1, rate: 500 }]);
  r = await a('POST', `${P}/${j4}/pi`, { customer: { ...N, name: 'Walk In Person', gstin: '', noGst: true, state: 'Kerala', pin: '682001' } });
  z = await zoho();
  ok(r.status === 200 && z.contacts.at(-1).gst_treatment === 'business_none' && z.estimates.at(-1).line_items[0].tax_id === 'igst18', 'customer without GST number', r.data.error);
  const j5 = await full({ ...B, sn: 'NEW-7007' }, [{ descr: 'Belt', qty: 1, rate: 500 }]);
  r = await step(j5, 'invoice', { no: 'INV-T-1', final: 500 });
  ok(r.status === 422 && /already on/.test(r.data.fields.no), 'same invoice number on two jobs caught');
  r = await step(j5, 'invoice', { no: 'INV-T-2', final: 450 });
  ok(r.status === 200 && r.data.job.money.total === 531, 'invoice without a PI, final amount kept', r.data.job?.money);

  console.log('Photos, tracking, reports, history');
  r = await a('POST', `${P}/${j5}/photos`, JPEG, { 'X-File-Name': 'fault.jpg', 'Content-Type': 'image/jpeg' });
  const ph = r.data.id;
  ok(r.status === 200 && (await g(j5)).photos.length === 1, 'photo saved', r.data);
  r = await a('GET', `${P}/photos/${ph}`);
  ok(r.status === 200 && r.type === 'image/jpeg', 'photo opens');
  r = await a('POST', `${P}/${j5}/photos`, new TextEncoder().encode('<script>'), { 'X-File-Name': 'x.jpg' });
  ok(r.status === 422, 'not a photo: refused');
  r = await a('DELETE', `${P}/photos/${ph}`);
  ok(r.status === 200 && (await g(j5)).photos.length === 0, 'photo removed');
  r = await a('POST', `${P}/${j5}/track-email`, {});
  ok(r.status === 502 || r.status === 200, 'tracking email reaches the mail step', r.data);
  r = await a('GET', `${P}/report`);
  ok(r.data.rows.length === 5 && r.data.rows.every((x) => x.money && x.lines && x.acts && x.track_token === undefined), 'report rows with money, lines and work done; no status link in them', r.data.rows?.length);
  r = await a('GET', `${P}?q=tt9001`);
  ok(r.data.rows.length === 2, 'search by serial without the dash');
  r = await a('GET', '/api/devices/history?sn=TT-9001');
  ok(r.data.paid.length === 2 && r.data.summary.total === 0, 'device history lists paid repairs and does not count them as RMAs', r.data.summary);
  r = await a('GET', '/api/devices?q=TT-90');
  ok(r.data.some((x) => x.serial === 'TT-9001' && x.paid === 2), 'device search finds it', r.data);
  const j6 = (await a('POST', P, { ...B, sn: 'DEL-1111' })).data.id;
  r = await a('DELETE', `${P}/${j6}`);
  ok(r.status === 200 && (await a('GET', `${P}/${j6}`)).status === 404, 'a job made by mistake can be removed');
  r = await a('POST', `${P}/${j5}`, { ...B, sn: 'NEW-7007', person: 'New Person' });
  ok(r.status === 200 && r.data.job.person === 'New Person', 'details edited');
} finally { zmock.kill(); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
