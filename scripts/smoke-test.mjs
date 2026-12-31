import { writeFileSync } from 'node:fs';
// End-to-end API checks against `wrangler dev` (http://localhost:8787 by default).
// Starts from an empty database: run `rm -rf .wrangler/state` first if you ran it before.
import { createHmac } from 'node:crypto';

const BASE = process.env.BASE || 'http://localhost:8787';
let pass = 0;
let fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}`, extra ?? ''); }
};

// ---- TOTP (RFC 6238) with replay-safe counters ----
function b32decode(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0;
  const out = [];
  for (const ch of s.replace(/=+$/, '')) {
    value = (value << 5) | A.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function hotp(secret, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', b32decode(secret)).update(buf).digest();
  const off = mac[mac.length - 1] & 15;
  return String(((mac.readUInt32BE(off) & 0x7fffffff) % 1_000_000)).padStart(6, '0');
}
const used = new Map();
async function totp(secret) {
  for (;;) {
    const now = Math.floor(Date.now() / 30000);
    const last = used.get(secret) ?? -1;
    const c = Math.max(now, last + 1);
    if (c <= now + 1) { used.set(secret, c); return hotp(secret, c); }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// ---- tiny client with its own cookie jar ----
function client(ua = 'smoke') {
  const jar = new Map(); // name -> value, like a browser (app and console cookies side by side)
  return async function call(method, path, body, { raw = false, headers = {} } = {}) {
    const isBin = body instanceof Uint8Array || body instanceof ArrayBuffer;
    const res = await fetch(BASE + path, {
      method,
      headers: {
        Origin: BASE, 'User-Agent': ua, ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...(body !== undefined && !isBin ? { 'Content-Type': 'application/json' } : {}), ...headers,
      },
      body: body === undefined ? undefined : isBin ? body : JSON.stringify(body),
    });
    for (const set of res.headers.getSetCookie?.() || []) {
      const [k, ...rest] = set.split(';')[0].split('=');
      const v = rest.join('=');
      if (v) jar.set(k, v); else jar.delete(k);
    }
    if (raw) return res;
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : null;
    return { status: res.status, data };
  };
}

async function enroll(api, setup) {
  const r = await api('POST', '/api/auth/enroll', { setupToken: setup.setupToken, code: await totp(setup.secret) });
  return r;
}
async function login(api, companyCode, email, password, secret, endOther = false) {
  const a = await api('POST', '/api/auth/login', { companyCode, email, password });
  if (a.status !== 200) return a;
  return api('POST', '/api/auth/login/verify', { loginToken: a.data.loginToken, code: await totp(secret), endOther });
}

const PW = 'Correct-Horse-91!x';
const PW2 = 'Battery-Staple-73#q';
const PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(1), 0xff, 0xd9]);

console.log('Setup and login');
const owner = client('Chrome on Windows PC');
let r = await owner('GET', '/api/setup');
ok(r.data?.needsSetup === true, 'fresh database needs setup', r.data);
r = await owner('POST', '/api/setup', { name: 'Sanjay', email: 'owner@example.com', password: 'short', confirm: 'short', companyName: 'Infinite Solutions', companyCode: 'INF', ticketPrefix: 'INF' });
ok(r.status === 422 && r.data.fields?.password, 'weak password rejected');
r = await owner('POST', '/api/setup', { name: 'Sanjay', email: 'owner@example.com', password: PW, confirm: PW, companyName: 'Infinite Solutions', companyCode: 'inf', ticketPrefix: 'INF' });
ok(r.status === 200 && r.data.secret && r.data.otpauth.includes('INF'), 'setup returns authenticator secret', r.data);
const setupA = r.data;
const ownerSecret = setupA.secret;
r = await owner('POST', '/api/auth/enroll', { setupToken: setupA.setupToken, code: '000000' });
ok(r.status === 400, 'wrong enroll code rejected');
r = await enroll(owner, setupA);
ok(r.status === 200 && r.data.recoveryCodes?.length === 10 && r.data.user.isOwner && r.data.user.role === 'Admin', 'enroll signs in as owner Admin with 10 recovery codes', r.data);
const ownerRecovery = r.data.recoveryCodes;
r = await owner('GET', '/api/setup');
ok(r.data.needsSetup === false, 'setup closed after first login');
r = await owner('POST', '/api/setup', { name: 'X', email: 'x@example.com', password: PW, confirm: PW, companyName: 'Hijack', companyCode: 'HJ', ticketPrefix: 'HJ' });
ok(r.status === 409, 'second setup refused');
r = await owner('GET', '/api/auth/me');
ok(r.status === 200 && r.data.user.company.code === 'INF', 'session works (me)');

const anon = client();
r = await anon('GET', '/api/dashboard');
ok(r.status === 401, 'no session → 401');
r = await anon('POST', '/api/auth/login', { companyCode: 'INF', email: 'owner@example.com', password: PW }, { headers: { Origin: 'https://evil.example' } });
ok(r.status === 403, 'cross-site POST blocked');
r = await anon('POST', '/api/auth/login', { companyCode: 'NOPE', email: 'owner@example.com', password: PW });
ok(r.status === 401, 'wrong company code → same 401');
r = await anon('POST', '/api/auth/login', { companyCode: 'INF', email: 'owner@example.com', password: 'Wrong-pass-123!' });
ok(r.status === 401, 'wrong password → 401');
r = await login(anon, 'INF', 'owner@example.com', PW, ownerSecret);
ok(r.status === 409 && r.data.active, 'second device blocked while owner is signed in');

console.log('RMA tickets');
r = await owner('POST', '/api/masters/customers', { name: 'Acme Logistics (Gurugram)', city: 'Gurugram' });
const acmeId = r.data.customers.find((c) => c.name === 'Acme Logistics (Gurugram)').id;
const base = {
  customer_id: acmeId, customer_company: 'Typed name is ignored', customer_city: 'Delhi', customer_email: 'service@acme.example', printer_model: 'TE310', printer_sn: 'teb t25370458',
  faulty_part: 'Head', faulty_part_sn: 'h-1001', failure_description: 'Lines on print', tph_mileage: '12.5',
};
r = await owner('POST', '/api/rma', { ticket: { ...base, customer_email: '' } });
ok(r.status === 422 && r.data.fields?.customer_email, 'new RMA needs a customer email', JSON.stringify(r.data));
r = await owner('POST', '/api/rma', { ticket: { ...base, customer_id: '' } });
ok(r.status === 422 && r.data.fields?.customer_company, 'customer must be chosen from the list');
r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: '' } });
ok(r.status === 422 && r.data.fields?.printer_sn, 'serial required');
r = await owner('POST', '/api/rma', { ticket: base });
ok(r.status === 200 && /^INF-RMA-\d{6}-0001$/.test(r.data.ticket.ticket_no) && r.data.ticket.printer_sn === 'TEBT25370458', 'create RMA, number + serial cleaned', r.data?.ticket?.ticket_no);
const t1 = r.data.ticket;
r = await owner('POST', '/api/rma', { ticket: { ...base, faulty_part_sn: ' h-1001.' } });
ok(r.status === 409 && r.data.code === 'duplicate', 'same part SN blocked as duplicate');
r = await owner('POST', '/api/rma', { ticket: { ...base, faulty_part: 'Platen roller', faulty_part_sn: 'P-9' } });
ok(r.status === 200, 'different part on same printer allowed');
const t2 = r.data.ticket;
ok(r.data.sameMachine.length === 1, 'detail shows other open RMA on same printer');
r = await owner('POST', '/api/rma', { ticket: { ...base, faulty_part_sn: 'H-1001' }, overrideReason: 'Customer sent second head by mistake' });
ok(r.status === 200 && r.data.ticket.dup_reason?.includes('Customer sent'), 'Admin override with reason stamped');
const t3 = r.data.ticket;

console.log('Customer status page');
r = await owner('GET', `/api/rma/${t1.id}/track`);
ok(r.status === 200 && /\/t\/[A-Za-z0-9_-]{37,38}$/.test(r.data.url), 'RMA has a private status link', r.data?.url);
const trackToken = r.data.token;
r = await owner('GET', `/api/rma/${t1.id}/track`);
ok(r.data.token === trackToken, 'status link stays the same');
{
  const pub = client('Customer phone');
  let x = await pub('GET', `/api/track/${trackToken}`);
  ok(x.status === 200 && x.data.ticketNo === t1.ticket_no && x.data.steps.length === 5 && x.data.step === 0 && x.data.centre.name, 'customer sees status without logging in', JSON.stringify(x.data).slice(0, 160));
  ok(!JSON.stringify(x.data).includes('failure_description') && !('tph_mileage' in x.data), 'status page shows no internal fields');
  x = await pub('GET', `/api/track/${trackToken.slice(0, -3)}AAA`);
  ok(x.status === 404, 'wrong status link → 404');
  x = await pub('GET', '/api/track/not-a-token');
  ok(x.status === 404, 'malformed status link → 404');
  x = await pub('POST', '/api/track/lookup', { rma: t1.ticket_no });
  ok(x.status === 200 && /If this RMA number is right/.test(x.data.message), 'check by RMA number answers generically');
  const generic = x.data.message;
  x = await pub('POST', '/api/track/lookup', { rma: 'INF-RMA-209901-9999' });
  ok(x.status === 200 && x.data.message === generic, 'unknown RMA number gets the same answer');
  x = await pub('POST', '/api/track/lookup', { rma: '' });
  ok(x.status === 422, 'empty RMA number refused');
}
r = await owner('POST', `/api/rma/${t1.id}/track/email`, {});
ok(r.status === 502 && /Could not send/.test(r.data.error || ''), 'tracking email goes to the customer email on the RMA', JSON.stringify(r.data));
r = await owner('POST', `/api/rma/${t1.id}/track/email`, { to: 'buyer@example.com' });
ok(r.status === 502 && /Could not send/.test(r.data.error || ''), 'tracking email can go to an address typed for this send', JSON.stringify(r.data));
r = await owner('GET', '/api/dashboard');
ok(r.status === 200 && r.data.customers && r.data.customers.total >= 1 && r.data.customers.printers >= 1, 'dashboard shows customer and printer totals', JSON.stringify(r.data.customers));

r = await owner('GET', '/api/rma?q=TEBT25370458');
ok(r.data.rows.length === 3, 'search by serial');
r = await owner('POST', `/api/rma/${t1.id}/action`, { action: 'goods_received' });
ok(r.status === 409, 'out-of-order status step blocked');
r = await owner('POST', `/api/rma/${t1.id}/action`, { action: 'oem_rma', data: { oem_rma_number: 'TEBT25-RMA-1' } });
ok(r.status === 200 && r.data.ticket.status === 'OEM_RMA_RECEIVED', 'OEM RMA # saved');
r = await owner('POST', `/api/rma/${t2.id}/action`, { action: 'oem_rma', data: { oem_rma_number: 'TEBT25-RMA-1' } });
ok(r.status === 409 && r.data.code === 'oem_rma_used', 'same OEM RMA # on another ticket warned');

r = await owner('POST', `/api/rma/${t1.id}/photos`, JPEG, { headers: { 'X-Direction': 'INBOUND', 'X-File-Name': 'head.jpg' } });
ok(r.status === 200 && r.data.id, 'photo upload');
const photoId = r.data.id;
r = await owner('POST', `/api/rma/${t1.id}/photos`, new TextEncoder().encode('<script>alert(1)</script>'), { headers: { 'X-File-Name': 'x.jpg' } });
ok(r.status === 422, 'non-image upload rejected');
let res = await owner('GET', `/api/photos/${photoId}`, undefined, { raw: true });
ok(res.status === 200 && res.headers.get('content-type') === 'image/jpeg', 'photo download');
r = await owner('POST', `/api/rma/${t1.id}/photos`, PDF, { headers: { 'X-Direction': 'OUTBOUND', 'X-File-Name': 'challan.pdf', 'X-Kind': 'challan' } });
ok(r.status === 200 && r.data.id, 'PDF upload to outbound');
res = await owner('GET', `/api/photos/${r.data.id}`, undefined, { raw: true });
ok(res.status === 200 && res.headers.get('content-type') === 'application/pdf' && !/sandbox/.test(res.headers.get('content-security-policy') || ''), 'PDF download inline');
res = await owner('GET', '/api/template', undefined, { raw: true });
ok(res.status === 200 && (await res.arrayBuffer()).byteLength > 50000, 'default OEM Excel template served');
r = await owner('GET', `/api/rma/${t1.id}/email`);
ok(r.data.fileName === 'TE310_TEBT25370458_Head.xlsx' && r.data.to.includes('tsc_rma@tscprinters.com'), 'OEM email draft + file name', r.data?.fileName);

r = await owner('DELETE', `/api/rma/${t3.id}`);
ok(r.status === 200, 'delete OPEN ticket');

console.log('Batch to OEM and closing');
r = await owner('GET', '/api/batches');
ok(r.data.candidates.length === 1, 'one ticket ready for batch');
r = await owner('POST', '/api/batches', { ticketIds: [t1.id, t2.id], dispatch_date: new Date().toISOString().slice(0, 10) });
ok(r.status === 409, 'batch refuses ticket without OEM RMA #');
r = await owner('POST', '/api/batches', { ticketIds: [t1.id], dispatch_date: new Date().toISOString().slice(0, 10), courier: 'Blue Dart', docket: 'BD123' });
ok(r.status === 200 && /^BATCH-\d{6}$/.test(r.data.batch.batch_code) && r.data.tickets[0].status === 'DISPATCHED_TO_OEM', 'batch created, ticket dispatched');
const bcode = r.data.batch.batch_code;
r = await owner('POST', `/api/batches/${bcode}/challan`, JPEG, { headers: { 'X-File-Name': 'c.jpg' } });
ok(r.status === 422, 'batch challan must be a PDF');
r = await owner('POST', `/api/batches/${bcode}/challan`, PDF, { headers: { 'X-File-Name': 'oem-challan.pdf' } });
ok(r.status === 200, 'batch challan attached', r.data);
r = await owner('GET', `/api/batches/${bcode}`);
ok(r.data.challan?.name === 'oem-challan.pdf', 'batch shows challan', r.data?.challan);
res = await owner('GET', `/api/batches/${bcode}/challan`, undefined, { raw: true });
ok(res.status === 200 && res.headers.get('content-type') === 'application/pdf', 'batch challan download');
r = await owner('GET', `/api/rma/${t1.id}`);
ok(r.data.batchChallan?.name === 'oem-challan.pdf', 'RMA shows its batch challan', r.data?.batchChallan);
r = await owner('DELETE', `/api/rma/${t1.id}`);
ok(r.status === 409, 'cannot delete after OEM dispatch');
r = await owner('POST', `/api/rma/${t1.id}/action`, { action: 'goods_received', data: {} });
ok(r.status === 422 && r.data.fields?.received_part_sn, 'goods received for a head asks for the new head serial');
for (const [action, data] of [['goods_received', { received_part_sn: 'h-new 1' }], ['dispatch_customer', { challan_number: 'DC-77' }], ['close', { closure_remarks: 'Head replaced' }]]) {
  r = await owner('POST', `/api/rma/${t1.id}/action`, { action, data });
}
ok(r.status === 200 && r.data.ticket.status === 'CLOSED' && r.data.ticket.closure_type === 'REPAIRED' && r.data.ticket.received_part_sn === 'H-NEW1', 'goods back (new head serial saved) → customer → closed', r.data?.ticket?.received_part_sn);
ok(r.data.events.length >= 6, 'history recorded');
r = await owner('POST', `/api/rma/${t1.id}/received-part`, { received_part_sn: 'H-NEW-1' });
ok(r.status === 200 && r.data.ticket.received_part_sn === 'H-NEW-1', 'received part serial corrected later');
r = await owner('POST', `/api/rma/${t2.id}/received-part`, { received_part_sn: 'X1' });
ok(r.status === 422, 'received serial only after goods are back');
r = await owner('POST', '/api/rma/check-duplicates', { printer_sn: 'TEBT25370458', faulty_part: 'Print head', faulty_part_sn: '' });
ok(r.data.partCheck?.last?.received_part_sn === 'H-NEW-1' && r.data.partCheck.match === null, 'new head RMA suggests the last received head serial');
r = await owner('POST', '/api/rma/check-duplicates', { printer_sn: 'TEBT25370458', faulty_part: 'Head', faulty_part_sn: 'hnew1' });
ok(r.data.partCheck?.match === true, 'entered serial matches last received head');
r = await owner('POST', '/api/rma', { ticket: { ...base } });
ok(r.status === 409 && r.data.code === 'part_serial_mismatch' && r.data.partCheck?.last?.ticket_no === t1.ticket_no, 'different head serial than last received is challenged');
r = await owner('GET', '/api/rma?q=H-NEW-1');
ok(r.data.rows.some((t) => t.id === t1.id), 'search by received part serial');
r = await owner('POST', '/api/rma', { ticket: { ...base }, partSnNote: 'Customer fitted an old spare head' });
ok(r.status === 200 && r.data.ticket.part_sn_note?.startsWith('Customer fitted'), 'closed RMA no longer blocks a new one; serial difference reason saved');

console.log('Bulk RMA from photo zips (drafts)');
r = await owner('GET', '/api/drafts/count');
ok(r.status === 200 && r.data.on === true && r.data.n === 0, 'drafts: switched on by default, none yet', r.data);
r = await owner('POST', '/api/drafts/check', { items: [{ sn: 'TEBT25370458', part: 'Print head' }, { sn: 'NEWSN-001', part: 'Main board' }, { sn: '' }] });
ok(r.status === 200 && r.data.items[0].likely.length >= 1 && r.data.items[0].repeat.some((t) => t.id === t1.id), 'check: same head on open RMA = likely duplicate; closed head = repeat failure', JSON.stringify(r.data.items[0]).slice(0, 300));
ok(r.data.items[1].cover === 'none' && r.data.items[1].open.length === 0 && r.data.items[2].error, 'check: unknown serial not in register; blank serial reported');
r = await owner('POST', '/api/drafts', { printer_sn: 'NEWSN-001', faulty_part: '', source_name: 'NEWSN-001.zip' });
ok(r.status === 422, 'draft needs a faulty part');
r = await owner('POST', '/api/drafts', { printer_sn: 'NEWSN-001', faulty_part: 'Main board', source_name: 'NEWSN-001.zip' });
ok(r.status === 200 && r.data.id, 'draft created');
const draftId = r.data.id;
const dp = [];
for (const n of ['a.jpg', 'b.jpg']) {
  r = await owner('POST', `/api/drafts/${draftId}/photos`, JPEG, { headers: { 'X-File-Name': n } });
  dp.push(r.data?.id);
}
ok(dp.every(Boolean), 'draft photos uploaded');
r = await owner('POST', `/api/drafts/${draftId}/photos`, PDF, { headers: { 'X-File-Name': 'x.pdf' } });
ok(r.status === 422, 'draft takes photos only');
res = await owner('GET', `/api/drafts/photos/${dp[0]}`, undefined, { raw: true });
ok(res.status === 200 && res.headers.get('content-type') === 'image/jpeg', 'draft photo download');
r = await owner('GET', '/api/drafts');
ok(r.data.drafts.length === 1 && r.data.drafts[0].photos.length === 2 && r.data.drafts[0].check.cover === 'none', 'drafts list with photos and cover');
r = await owner('POST', '/api/drafts/check', { items: [{ sn: 'newsn-001', part: 'Main board' }] });
ok(r.data.items[0].drafts.includes(draftId), 'check: serial already waiting in drafts');
r = await owner('POST', `/api/drafts/${draftId}`, { photo_order: [dp[1], dp[0]], photo_skip: [dp[0]] });
ok(r.data.draft.photo_order.length === 1 && r.data.draft.photo_order[0] === dp[1] && r.data.draft.photo_skip[0] === dp[0], 'photo choice saved on the draft (left-out photo cannot be an Excel photo)');
r = await owner('POST', '/api/drafts', { printer_sn: 'NEWSN-002', faulty_part: 'Other', source_name: 'NEWSN-002.zip' });
const d2 = r.data.id;
await owner('POST', `/api/drafts/${d2}/photos`, JPEG, { headers: { 'X-File-Name': 'c.jpg' } });
r = await owner('POST', '/api/drafts/delete', { ids: [d2] });
ok(r.status === 200 && r.data.deleted === 1, 'draft deleted with its photos');
r = await owner('GET', `/api/drafts/${d2}`);
ok(r.status === 404, 'deleted draft is gone');
r = await owner('GET', '/api/dashboard');
const totalBefore = r.data.total;
r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'NEWSN-001', faulty_part: 'Main board', faulty_part_sn: '' }, draftId, draftPhotos: [dp[1]], draftSkip: [dp[0]] });
ok(r.status === 200 && r.data.ticket.ticket_no && r.data.photos.length === 1 && r.data.photos[0].id === dp[1] && r.data.photos[0].direction === 'INBOUND', 'draft accepted: RMA raised with only the kept photos', JSON.stringify(r.data?.photos || r.data).slice(0, 300));
ok(r.data.events.some((e) => e.action === 'Created from photo zip'), 'RMA history says it came from a photo zip');
const fromDraft = r.data.ticket.id;
res = await owner('GET', `/api/photos/${dp[1]}`, undefined, { raw: true });
ok(res.status === 200, 'kept photo opens as an RMA photo');
res = await owner('GET', `/api/photos/${dp[0]}`, undefined, { raw: true });
ok(res.status === 404, 'left-out photo deleted with the draft');
r = await owner('GET', `/api/drafts/${draftId}`);
ok(r.status === 404, 'accepted draft removed from drafts');
r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'NEWSN-009', faulty_part: 'Other', faulty_part_sn: '' }, draftId });
ok(r.status === 404, 'accepting a draft that is gone creates no RMA');
r = await owner('GET', '/api/dashboard');
ok(r.data.total === totalBefore + 1, 'only the accepted draft became an RMA');
// Config printout reading (canned model answers from scripts/dev-test.sh: cfg.jpg = this printer, other.jpg = another printer)
r = await owner('POST', '/api/drafts', { printer_sn: 'NEWSN-CFG', faulty_part: 'Print head', source_name: 'NEWSN-CFG.zip' });
const dc = r.data.id;
const cfp = [];
for (const n of ['part.jpg', 'other.jpg', 'cfg.jpg']) cfp.push((await owner('POST', `/api/drafts/${dc}/photos`, JPEG, { headers: { 'X-File-Name': n } })).data.id);
r = await owner('POST', `/api/drafts/${dc}/read-config`, { order: [cfp[2], cfp[0], cfp[1]] });
ok(r.status === 200 && r.data.draft.config.found && r.data.draft.config.match === true && r.data.draft.config.read.non_reset_m === 10304 && r.data.draft.config.photoId === cfp[2] && r.data.draft.config.tried === 1,
  'printout read from the most likely photo first: NON-RESET 10304 m, S/N matches', JSON.stringify(r.data).slice(0, 300));
r = await owner('POST', `/api/drafts/${dc}/read-config`, { order: [cfp[0], cfp[1], cfp[2]] });
ok(r.data.draft.config.found && r.data.draft.config.match === false && r.data.draft.config.read.serial === 'OTHER123', 'printout of another printer is flagged (S/N does not match)');
r = await owner('POST', `/api/drafts/${dc}`, { photo_skip: [cfp[1], cfp[2]] });
r = await owner('POST', `/api/drafts/${dc}/read-config`, {});
ok(r.data.draft.config.found === false && r.data.draft.config.tried === 1, 'left-out photos are not read; no printout found');
r = await owner('GET', '/api/drafts');
ok(r.data.drafts.find((d) => d.id === dc)?.config?.found === false, 'drafts list carries what was read');
r = await owner('POST', '/api/settings/config-read', { on: false });
ok(r.data.config_read === false, 'Admin switches printout reading off');
r = await owner('POST', `/api/drafts/${dc}/read-config`, {});
ok(r.status === 403 && r.data.code === 'config_off', 'printout reading refused while off');
await owner('POST', '/api/settings/config-read', { on: true });
await owner('POST', '/api/drafts/delete', { ids: [dc] });
r = await owner('POST', '/api/settings/bulk-photos', { on: false });
ok(r.status === 200 && r.data.bulk_photos === false, 'Admin switches bulk photos off');
r = await owner('GET', '/api/drafts');
ok(r.status === 403 && r.data.code === 'bulk_off', 'drafts refused while switched off');
r = await owner('GET', '/api/drafts/count');
ok(r.data.on === false, 'count says switched off');
r = await owner('POST', '/api/settings/bulk-photos', { on: true });
ok(r.data.bulk_photos === true, 'switched back on');
r = await owner('GET', '/api/admin/users');
const meId = (r.data.users || r.data).find((u) => u.you)?.id;
ok(meId && (r.data.users || r.data).every((u) => u.bulkPhotos === true), 'every login can use bulk photos by default');
r = await owner('POST', `/api/admin/users/${meId}`, { bulkPhotos: false });
ok(r.status === 200, 'Admin switches bulk photos off for one login');
r = await owner('POST', '/api/drafts/check', { items: [{ sn: 'X1', part: 'Other' }] });
ok(r.status === 403 && r.data.code === 'bulk_user_off', 'that login is refused');
r = await owner('GET', '/api/auth/me');
ok(r.data.user.bulkPhotos === false, 'login shows the switch is off');
await owner('POST', `/api/admin/users/${meId}`, { bulkPhotos: true });
r = await owner('GET', '/api/drafts/count');
ok(r.data.on === true, 'switched back on for that login');
r = await owner('DELETE', `/api/rma/${fromDraft}`);
ok(r.status === 200, 'RMA from draft deleted (test clean-up)');

console.log('Always-Bcc on OEM emails');
{ const sg = (await owner('GET', '/api/settings')).data; r = await owner('POST', '/api/settings', { ...(sg.settings || sg), oem_rma_email_bcc: 'not-an-email' }); }
ok(r.status === 422 && r.data.fields?.oem_rma_email_bcc, 'Always Bcc must be valid emails');
{ const sg = (await owner('GET', '/api/settings')).data; r = await owner('POST', '/api/settings', { ...(sg.settings || sg), oem_rma_email_bcc: 'boss@demo.example' }); }
ok(r.status === 200, 'Always Bcc saved');
r = await owner('GET', `/api/rma/${t2.id}/email`);
ok(r.data.bcc?.[0] === 'boss@demo.example', 'OEM email context carries the Bcc');

console.log('Printer conversions');
r = await owner('GET', '/api/conversions');
ok(r.status === 200 && Array.isArray(r.data.rows), 'conversions module on by default');
r = await owner('POST', '/api/masters/vendors', { name: 'Demo Distribution Pvt Ltd', gstin: '07AAACD1234F1Z5', email: 'sales@demo-dist.example' });
const vend = r.data.vendors?.find((v) => v.name === 'Demo Distribution Pvt Ltd');
ok(r.status === 200 && vend, 'vendor added in Masters');
r = await owner('POST', '/api/conversions/vendors', { record: { name: 'demo distribution pvt ltd' } });
ok(r.data.vendor.id === vend.id, 'quick add returns the existing vendor (same name)');
r = await owner('POST', '/api/conversions/vendors', { record: { name: 'Parts Hub' } });
const vParts = r.data.vendor;
r = await owner('POST', '/api/conversions', { conversion: { done_date: '2026-11-20', types: [] }, printers: [{ printer_sn: 'CNV-TEST-1', model_from: 'T6204e' }] });
ok(r.status === 422 && r.data.fields?.types, 'conversion needs a type');
const convBody = {
  conversion: { done_date: '2026-11-20', types: ['Model change', 'Resolution change', 'RFID added'], oem_ref: '' },
  printers: [
    { printer_sn: 'T6EVTEST0001', model_from: 'T6204e', model_to: 'T6304e', vendor_id: vend.id, purchase_invoice_no: 'DD/101/26-27', purchase_invoice_date: '2026-11-13',
      parts: [{ action: 'REPLACED', part: 'Print head', old_sn: 'HD200A', old_spec: '200dpi', new_sn: 'HD300A', new_spec: '300dpi', source_vendor_id: vParts.id },
        { action: 'ADDED', part: 'RFID module', new_sn: 'RF0001', new_spec: 'RFID', source_vendor_id: vParts.id }] },
    { printer_sn: 'T6EVTEST0002', model_from: 'T6204e', model_to: 'T6304e', vendor_id: vend.id, purchase_invoice_no: 'DD/101/26-27', purchase_invoice_date: '2026-11-13',
      parts: [{ action: 'REPLACED', part: 'Print head', old_sn: 'HD200B', new_sn: 'HD300B', new_spec: '300dpi' }] },
  ],
};
r = await owner('POST', '/api/conversions', { ...convBody, printers: [convBody.printers[0], { ...convBody.printers[0] }] });
ok(r.status === 422, 'same printer twice in one conversion refused');
r = await owner('POST', '/api/conversions', convBody);
ok(r.status === 200 && /^CNV-2611-\d{4}$/.test(r.data.conversion.conv_no) && r.data.conversion.printers.length === 2 && r.data.conversion.status === 'DONE', 'conversion saved with number', JSON.stringify(r.data).slice(0, 300));
const conv = r.data.conversion;
ok(conv.printers[0].vendor_name === 'Demo Distribution Pvt Ltd' && conv.printers[0].parts[1].source_name === 'Parts Hub', 'supplier and part source names stored');
r = await owner('GET', '/api/conversions/serial?sn=t6ev-test-0001');
ok(r.data.last?.model_to === 'T6304e' && r.data.purchase?.purchase_invoice_no === 'DD/101/26-27' && r.data.model === 'T6304e', 'serial lookup: converted model and supplier invoice remembered');
r = await owner('POST', '/api/conversions/check', { printers: [{ printer_sn: 'T6EVTEST0001', model_from: 'T6204e', model_to: 'T6304e', parts: [{ new_sn: 'HD300B' }] }] });
const cn = r.data.printers[0].notes.map((n) => n.text).join(' | ');
ok(/Already converted to T6304e/.test(cn) && /HD300B is already recorded/.test(cn), 'check warns: already converted, part serial used on another printer', cn);
r = await owner('GET', `/api/conversions/${conv.id}/email`);
ok(r.status === 200 && r.data.subject === 'Printer T6204e Printer Converted to T6304e and RFID_T6EVTEST0001,T6EVTEST0002' && /Sir,/.test(r.data.intro), 'email subject and intro like the hand-written ones', r.data.subject);
r = await owner('POST', `/api/conversions/${conv.id}/email/preview`, { intro: 'Sir,', closing: 'Regards' });
ok(r.data.cols[0] === 'MODEL - ORIGINAL' && r.data.cols.includes('RFID INSTALLED S/NO') && r.data.rows[0].includes('HD300A (300dpi)') && r.data.rows[0].includes('RF0001 (RFID)')
  && r.data.rows[0].includes('20-11-2026') === false && r.data.rows[0].includes('13-11-2026') && /<table/.test(r.data.html), 'email table: columns, part serials with spec, invoice date', JSON.stringify(r.data.rows[0]));
r = await owner('POST', `/api/conversions/${conv.id}/email/send`, { to: 'oem@tsc.example, service@partner.example', cc: 'boss@demo.example', subject: 'Conversion test', intro: 'Sir,', closing: 'Regards\nOwner' });
// Local tests run without an email key: the send reaches the mail step and reports it (full send checked with the mail mock).
ok(r.status === 502 && /RESEND_API_KEY/.test(r.data.error), 'send from the app reaches the mail service', JSON.stringify(r.data));
r = await owner('POST', `/api/conversions/${conv.id}/email/send`, { to: 'not-an-email', subject: 'x' });
ok(r.status === 422, 'bad recipient refused');
r = await owner('POST', `/api/conversions/${conv.id}/email/own`, { to: 'oem@tsc.example, service@partner.example', cc: 'boss@demo.example', subject: 'Conversion test', closing: 'Regards\nOwner' });
ok(r.status === 200 && r.data.conversion.status === 'SENT' && r.data.conversion.email_count === 1 && r.data.conversion.email_how === 'own', 'sent from own mailbox recorded, status Sent');
r = await owner('POST', '/api/conversions', { ...convBody, printers: [{ ...convBody.printers[0], printer_sn: 'T6EVTEST0003', parts: [{ action: 'ADDED', part: 'RFID module', new_sn: 'RF0003' }] }] });
const conv2 = r.data.conversion;
r = await owner('GET', `/api/conversions/${conv2.id}/email`);
ok(r.data.to === 'oem@tsc.example, service@partner.example' && r.data.cc === 'boss@demo.example' && r.data.closing === 'Regards\nOwner', 'next email: recipients and signature from the last one');
// ---- Email sending through the company's own mailbox (stand-in SMTP server on localhost) ----
{
  const { spawn } = await import('node:child_process');
  const { readFileSync } = await import('node:fs');
  const MOCK_OUT = '/tmp/smtp-mock-smoke.json';
  const mock = spawn('node', ['scripts/smtp-mock.mjs', '2526', MOCK_OUT], { stdio: 'ignore' });
  await new Promise((res) => setTimeout(res, 600));
  const mails = () => JSON.parse(readFileSync(MOCK_OUT, 'utf8'));
  try {
    r = await owner('GET', '/api/settings/mail-sender');
    ok(r.status === 200 && r.data.mode === 'app' && r.data.hasPassword === false, 'email sending starts as TrackMyRMA');
    r = await owner('PUT', '/api/settings/mail-sender', { mode: 'own', host: 'not a host', port: 25, security: 'ssl', username: '', password: '' });
    ok(r.status === 422 && r.data.fields.host && r.data.fields.port && r.data.fields.username && r.data.fields.password, 'bad server, port 25, missing login refused', JSON.stringify(r.data.fields));
    r = await owner('PUT', '/api/settings/mail-sender', { mode: 'own', provider: 'other', host: '10.0.0.5', port: 465, security: 'ssl', username: 'a@b.example', password: 'x' });
    ok(r.status === 422 && r.data.fields.host, 'IP address as server refused');
    r = await owner('PUT', '/api/settings/mail-sender', { mode: 'own', provider: 'other', host: 'localhost', port: 2526, security: 'none', username: 'service@demo.example', password: 'wrong-pass', fromName: 'Sharma Printer Care', fallback: false });
    ok(r.status === 200 && r.data.mode === 'own' && r.data.hasPassword === true && !JSON.stringify(r.data).includes('wrong-pass'), 'own mailbox saved; password never sent back', JSON.stringify(r.data));
    r = await owner('POST', '/api/settings/mail-sender/test');
    ok(r.status === 502 && /did not accept the login/.test(r.data.error), 'wrong app password: clear message', JSON.stringify(r.data));
    r = await owner('PUT', '/api/settings/mail-sender', { mode: 'own', provider: 'other', host: 'localhost', port: 2526, security: 'none', username: 'jagdish@demo.example', fromName: 'Sharma Printer Care', fallback: false });
    ok(r.status === 422 && /app password of jagdish@demo.example/.test(r.data.fields?.password || ''), 'new sending mailbox needs its own app password', JSON.stringify(r.data));
    r = await owner('GET', '/api/settings/mail-sender');
    ok(r.data.lastTest && r.data.lastTest.ok === false, 'failed test remembered');
    r = await owner('PUT', '/api/settings/mail-sender', { mode: 'own', provider: 'other', host: 'localhost', port: 2526, security: 'none', username: 'service@demo.example', password: 'good-app-pass', fromName: 'Sharma Printer Care', fallback: false });
    r = await owner('POST', '/api/settings/mail-sender/test');
    let m = mails();
    ok(r.status === 200 && m.length === 1 && m[0].from === 'service@demo.example' && /Subject: TrackMyRMA: test email/.test(m[0].raw), 'test email delivered through own mailbox', JSON.stringify(r.data));
    r = await owner('POST', `/api/conversions/${conv.id}/email/send`, { to: 'oem@tsc.example', cc: 'boss@demo.example', subject: 'Conversion test ₹ हिंदी', intro: 'Sir,', closing: 'Regards', excelBase64: Buffer.from('PK fake excel '.repeat(20)).toString('base64') });
    m = mails();
    const last = m[m.length - 1];
    ok(r.status === 200 && m.length === 2 && last.rcpt.includes('oem@tsc.example') && last.rcpt.includes('boss@demo.example'), 'conversion email sent through own mailbox', JSON.stringify(r.data));
    ok(/From: "Sharma Printer Care" <service@demo.example>/.test(last.raw) && /Subject: =\?UTF-8\?B\?/.test(last.raw) && /filename="CNV/.test(last.raw) && !/^Bcc:/m.test(last.raw), 'headers: company name, encoded subject, Excel attached, no Bcc header');
    r = await owner('GET', '/api/settings/mail-sender');
    ok(r.data.lastSend?.ok === true && r.data.lastSend.via === 'own', 'last email recorded as sent from own mailbox');
    r = await owner('PUT', '/api/settings/mail-sender', { mode: 'own', provider: 'other', host: 'localhost', port: 2526, security: 'none', username: 'service@demo.example', password: 'expired', fromName: 'Sharma Printer Care', fallback: true });
    r = await owner('POST', `/api/conversions/${conv.id}/email/send`, { to: 'oem@tsc.example', subject: 'Fallback test', intro: 'Sir,', closing: 'Regards' });
    ok(r.status === 502 && /did not accept the login/.test(r.data.error) && mails().length === 2, 'conversion email: own mailbox fails, nothing sent from another address', JSON.stringify(r.data));
    r = await owner('GET', '/api/settings/mail-sender');
    ok(r.data.lastSend?.ok === false && r.data.lastSend.via === 'own', 'failure noted for the admin', r.data.lastSend);
    r = await owner('PUT', '/api/settings/mail-sender', { mode: 'app' });
    ok(r.data.mode === 'app' && r.data.hasPassword === true, 'switch back to TrackMyRMA keeps the saved login');
    r = await owner('DELETE', '/api/settings/mail-sender');
    ok(r.data.mode === 'app' && r.data.hasPassword === false, 'saved login removed');
  } finally {
    mock.kill();
  }
}

r = await owner('POST', `/api/conversions/${conv2.id}/email/own`, { to: r.data.to, subject: 'x' });
ok(r.data.conversion.status === 'SENT', 'second conversion marked sent');
r = await owner('POST', `/api/conversions/${conv.id}/ack`, { ack_ref: 'TSC-ACK-77' });
ok(r.data.conversion.status === 'CLOSED', 'OEM acknowledgement closes the conversion');
r = await owner('GET', '/api/devices/history?sn=T6EVTEST0001');
ok(r.data.conversions?.length === 1 && r.data.summary.currentModel === 'T6304e', 'device history shows the conversion and current model');
r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'T6EVTEST0001', faulty_part: 'Head', faulty_part_sn: 'HD200A' } });
ok(r.status === 409 && r.data.code === 'part_serial_mismatch' && /HD300A/.test(r.data.error), 'RMA expects the head fitted by the conversion', r.data.error);
r = await owner('GET', '/api/conversions?q=HD300B');
ok(r.data.rows.length === 1 && r.data.rows[0].id === conv.id, 'search by head serial');
r = await owner('DELETE', `/api/masters/vendors/${vend.id}`);
ok(r.status === 409, 'vendor in use cannot be deleted');
r = await owner('DELETE', `/api/conversions/${conv2.id}`);
ok(r.status === 200, 'conversion deleted');

console.log('Dashboard, reminders, import, masters');
r = await owner('GET', '/api/dashboard');
ok(r.status === 200 && r.data.total === 3 && r.data.counts.CLOSED === 1, 'dashboard counts', r.data?.counts);
r = await owner('GET', '/api/reminders');
ok(r.data.items.some((i) => i.kind === 'Generate OEM Excel'), 'reminders list');
{
  const it = r.data.items.find((i) => i.kind === 'Generate OEM Excel');
  ok(it && /^rma:\d+:/.test(it.key) && Array.isArray(r.data.marked), 'reminders carry a key and a marked list', it);
  const before = r.data.items.length;
  r = await owner('POST', '/api/reminders/mark', { keys: [it.key], state: 'read' });
  ok(r.status === 200 && r.data.count === 1, 'admin marks a reminder as read', r.data);
  r = await owner('GET', '/api/reminders');
  ok(r.data.items.length === before - 1 && r.data.marked.some((m) => m.key === it.key && m.mark === 'read'), 'read reminder leaves the list and shows as marked');
  r = await owner('GET', '/api/dashboard');
  ok(r.status === 200 && typeof r.data.reminders === 'number', 'dashboard count still works');
  r = await owner('POST', '/api/reminders/mark', { keys: [it.key], state: 'mute' });
  r = await owner('GET', '/api/reminders');
  ok(r.data.marked.some((m) => m.key === it.key && m.mark === 'mute'), 'do not remind again');
  r = await owner('POST', '/api/reminders/mark', { keys: [it.key], state: 'bogus' });
  ok(r.status === 400, 'unknown mark refused');
  r = await owner('POST', '/api/reminders/mark', { keys: [it.key], state: 'clear' });
  r = await owner('GET', '/api/reminders');
  ok(r.status === 200 && r.data.items.length === before && !r.data.marked.length, 'remind again puts it back');
}
r = await owner('POST', '/api/import/rma', { fileName: 'old.xlsx', rows: [
  { _row: 2, printer_sn: 'TEBT2200001', printer_model: 'TE200', customer_company: 'Old Co', status: 'Closed', created_at: '15-03-2025', oem_rma_number: 'OLD-1' },
  { _row: 3, printer_sn: 'TEBT2200002', status: 'sent to tsc', created_at: '45000' },
  { _row: 4, printer_sn: '', status: 'open' },
  { _row: 5, printer_sn: 'TEBT2200003', oem_rma_number: 'OLD-1' },
] });
ok(r.data.imported === 2 && r.data.errors === 1 && r.data.duplicates === 1, 'import: 2 in, 1 error, 1 duplicate', r.data);
r = await owner('GET', '/api/rma?q=TEBT2200001');
ok(r.data.rows[0]?.ticket_no === 'INF-RMA-202503-0001' && r.data.rows[0].status === 'CLOSED', 'imported ticket numbered by its own month');
r = await owner('POST', '/api/masters/oems', { code: 'tsc', name: 'TSC Auto ID' });
ok(r.status === 200 && r.data.oems[0].code === 'TSC', 'add OEM');
r = await owner('POST', '/api/masters/products', { oem_id: r.data.oems[0].id, code: 'DT', name: 'Desktop printers' });
r = await owner('POST', '/api/masters/models', { product_id: r.data.products[0].id, code: 'TE310', name: 'TE310 300 dpi' });
ok(r.data.models.length === 1, 'add product and model');
r = await owner('POST', '/api/masters/customers', { name: 'Acme Logistics', city: 'Delhi', gstin: 'bad' });
ok(r.status === 422 && r.data.fields?.gstin, 'GSTIN validated');
r = await owner('POST', '/api/import/customers', { rows: [{ name: 'Acme Logistics', city: 'Delhi' }, { name: 'Beta Retail', email: 'ops@beta.in' }] });
ok(r.data.added === 2 && r.data.masters.customers[0].code.startsWith('C'), 'customer import with auto codes');


console.log('Several parts from one printer, same day');
r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'TEBT7770001', faulty_part: 'Head', faulty_part_sn: 'HX-1' } });
const mp1 = r.data.ticket;
r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'TEBT7770001', faulty_part: 'Main board', faulty_part_sn: 'MB-9', failure_description: 'No power' } });
ok(r.status === 200 && r.data.sameMachine.some((t) => t.id === mp1.id), 'second part on same printer same day allowed, linked as same machine');
r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'TEBT7770001', faulty_part: 'Platen roller', faulty_part_sn: '' } });
ok(r.status === 200, 'third part (no part serial) allowed');
r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'TEBT7770001', faulty_part: 'platen  ROLLER', faulty_part_sn: '' } });
ok(r.status === 409, 'same part type again with no serial blocked');
r = await owner('GET', `/api/rma/${mp1.id}/email`);
ok(r.data.fileName === 'TE310_TEBT7770001_Head.xlsx', 'each part gets its own Excel name');

console.log('Company logo');
{ const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
  r = await owner('POST', '/api/company/logo', new TextEncoder().encode('<svg onload=alert(1)>'), { 'Content-Type': 'image/svg+xml' });
  ok(r.status === 422, 'logo: SVG / non-image refused');
  r = await owner('POST', '/api/company/logo', PNG, { 'Content-Type': 'image/png' });
  ok(r.status === 200 && r.data.logoAt > 0, 'logo uploaded by Admin');
  r = await owner('GET', '/api/company/logo');
  ok(r.status === 200, 'logo served to the company');
  r = await owner('GET', '/api/bootstrap');
  ok(r.data.settings.logoAt > 0, 'bootstrap tells the app a logo exists'); }
console.log('Device categories, print-head limit, device history');
r = await owner('GET', '/api/bootstrap');
const cats = r.data.masters.categories || [];
const prn = cats.find((c) => c.code === 'PRN');
const mt = cats.find((c) => c.code === 'MT');
ok(prn?.has_head === 1 && mt && !mt.has_head, 'Printer and Mobile terminal categories seeded');
ok(t1.category === 'Printer' && t1.category_id === prn.id, 'RMA defaults to Printer category');
r = await owner('POST', '/api/masters/categories', { code: 'scn', name: 'Scanner', has_head: false, active: true });
ok(r.status === 200 && r.data.categories.some((c) => c.code === 'SCN'), 'add a new device category');
r = await owner('POST', '/api/rma/check-duplicates', { printer_sn: 'TEBT25370458', faulty_part: 'Print head', faulty_part_sn: 'H-3' });
ok(r.data.heads && r.data.heads.count === 2 && r.data.heads.limit === 2, 'check shows print-head limit reached (2 earlier heads)');
r = await owner('POST', '/api/rma', { ticket: { ...base, faulty_part: 'Thermal print head', faulty_part_sn: 'H-3' } });
ok(r.status === 409 && r.data.code === 'head_limit' && r.data.heads?.tickets?.length === 2, 'third head RMA needs a reason');
r = await owner('POST', '/api/rma', { ticket: { ...base, faulty_part: 'Head cable', faulty_part_sn: 'HC-1' } });
ok(r.status === 200, 'head cable is not a print head');
r = await owner('POST', '/api/rma', { ticket: { ...base, faulty_part: 'Thermal print head', faulty_part_sn: 'H-3' }, headReason: 'OEM approved third head', partSnNote: 'Spare head' });
ok(r.status === 200 && r.data.ticket.head_override_reason?.startsWith('OEM approved third head') && r.data.ticket.head_override_by?.includes('(Admin)'), 'head override with reason stamped on RMA', r.data?.ticket?.head_override_by);
const tHead = r.data.ticket;
r = await owner('POST', '/api/rma', { ticket: { ...base, category_id: mt.id, printer_sn: 'TEBT25370458', faulty_part: 'Head', faulty_part_sn: 'H-4' }, partSnNote: 'Test' });
ok(r.status === 200 && r.data.ticket.category === 'Mobile terminal', 'mobile terminal: no print-head limit');
r = await owner('GET', '/api/rma?view=heads');
ok(r.data.rows.length === 1 && r.data.rows[0].id === tHead.id, 'list view: head limit overridden');
r = await owner('GET', `/api/rma?category=${mt.id}`);
ok(r.data.rows.length === 1, 'list filter by device category');
r = await owner('GET', '/api/rma?open=1&view=mine');
ok(r.data.rows.length > 0, 'list view: raised by me');
r = await owner('GET', '/api/devices?q=37045');
ok(r.data.some((d) => d.serial === 'TEBT25370458'), 'device search by part of serial');
r = await owner('GET', '/api/devices/history?sn=tebt 25370458');
ok(r.status === 200 && r.data.summary.total >= 6 && r.data.summary.heads === 4 && r.data.tickets.some((t) => t.head_override_reason), 'device history with summary and head count', r.data?.summary);
ok(r.data.summary.currentHead?.received_part_sn === 'H-NEW-1', 'device history shows the head fitted now');
r = await owner('GET', '/api/devices/history?sn=HNEW1');
ok(r.data.asPart.some((t) => t.role === 'received'), 'device history finds a serial received as a new part');
r = await owner('GET', '/api/devices/history?sn=H1001');
ok(r.data.asPart.length >= 1, 'device history finds a serial used as faulty part');
r = await owner('GET', '/api/devices/history?sn=a');
ok(r.status === 422, 'device history needs 3+ characters');
{ const sg = (await owner('GET', '/api/settings')).data; r = await owner('POST', '/api/settings', { ...(sg.settings || sg), head_claim_limit: 25 }); }
ok(r.status === 422, 'head limit setting validated');
r = await owner('GET', '/api/rma?show=all');
const allN = r.data.rows.length;
const doneTicket = r.data.rows.find((t) => t.status === 'CLOSED' || t.status === 'DISPATCHED_TO_CUSTOMER');
r = await owner('GET', '/api/rma?show=active');
ok(r.data.rows.every((t) => !['CLOSED', 'CLOSED_RETURNED', 'DISPATCHED_TO_CUSTOMER'].includes(t.status)) && (!doneTicket || r.data.rows.length < allN), 'Active only hides completed RMAs');
r = await owner('GET', '/api/rma?show=active&status=CLOSED');
ok(r.data.rows.every((t) => t.status === 'CLOSED'), 'chosen stage overrides Active only');
r = await owner('GET', `/api/rma?show=active&category=${mt.id}`);
const mtIds = r.data.rows.map((t) => t.id);
r = await owner('POST', '/api/rma/bulk-close', { ids: mtIds, remarks: '' });
ok(r.status === 422 && r.data.fields?.remarks, 'bulk close needs a remark');
r = await owner('POST', '/api/rma/bulk-close', { ids: mtIds, type: 'close_returned', remarks: 'Old RMAs, delivered' });
ok(r.status === 200 && r.data.closed === mtIds.length, 'bulk close', r.data);
r = await owner('GET', `/api/rma?show=active&category=${mt.id}`);
ok(r.data.rows.length === 0, 'bulk-closed RMAs leave Active only');
r = await owner('GET', `/api/rma/${mtIds[0]}`);
ok(r.data.ticket.status === 'CLOSED_RETURNED' && r.data.events.some((e) => /bulk close/.test(e.action || e.title || JSON.stringify(e))), 'bulk close recorded in RMA history');
r = await owner('GET', '/api/dashboard?show=active');
ok(r.data.recent.every((t) => !['CLOSED', 'CLOSED_RETURNED', 'DISPATCHED_TO_CUSTOMER'].includes(t.status)), 'dashboard recent respects Active only');
r = await owner('GET', '/api/dashboard');
ok(Array.isArray(r.data.queue) && typeof r.data.queueTotal === 'number', 'dashboard has next-step queue');

console.log('Care Pack');
const cp = (o = {}) => ({ invoice_number: 'IS-GST-2627-0300', invoice_date: '2026-10-01', customer_name: 'Acme Logistics', source: 'manual',
  products: [{ printer_model: 'TE310', oem_brand: 'TSC Auto ID', care_pack_type: '3 Year', serial_text: 'S/N: CPX0001, CPX0002', qty: 2 }], ...o });
r = await owner('POST', '/api/carepack/register', cp({ products: [{ printer_model: 'TE310', oem_brand: 'TSC Auto ID', care_pack_type: '3 Year', serial_text: 'CPX0001', qty: 2 }] }));
ok(r.status === 422 && r.data.fields?.p0_serials, 'qty must equal serial count');
r = await owner('POST', '/api/carepack/register', cp({ products: [{ printer_model: 'TE310', oem_brand: 'Printronix', care_pack_type: '3 Year', serial_text: 'CPX0001, CPX0002', qty: 2 }] }));
ok(r.status === 422 && /TSC Auto ID model/.test(r.data.error), 'brand that contradicts model blocked');
r = await owner('POST', '/api/carepack/register', cp({ invoice_date: '2020-01-01', products: [{ printer_model: 'TE310', oem_brand: 'TSC Auto ID', care_pack_type: '1 Year', serial_text: 'OLD1', qty: 1 }] }));
ok(r.status === 422 && /already ended/.test(r.data.error), 'expired care pack cannot be registered');
r = await owner('POST', '/api/carepack/register', cp({ products: [
  { printer_model: 'TE310', oem_brand: 'TSC Auto ID', care_pack_type: '3 Year', serial_text: 'S/N: CPX0001, CPX0002', qty: 2 },
  { printer_model: 'T6304E', oem_brand: 'Printronix', care_pack_type: '5 Year', serial_text: 't6ev 900001', qty: 1 }] }));
ok(r.status === 200 && r.data.ids.length === 2, 'manual register: 2 product sets');
const cpId = r.data.ids[0];
r = await owner('POST', '/api/carepack/register', cp({ invoice_number: 'IS-GST-2627-0301', products: [{ printer_model: 'TE310', oem_brand: 'TSC Auto ID', care_pack_type: '3 Year', serial_text: 'cpx0002', qty: 1 }] }));
ok(r.status === 409 && /CPX0002 \(invoice IS-GST-2627-0300\)/.test(r.data.error), 'serial already registered elsewhere blocked');
r = await owner('POST', '/api/carepack/register', cp({ products: [{ printer_model: 'TE310', oem_brand: 'TSC Auto ID', care_pack_type: '3 Year', serial_text: 'NEW0009', qty: 1 }] }));
ok(r.status === 409 && /already exists/.test(r.data.error), 'same invoice cannot be registered twice');
r = await owner('GET', '/api/carepack/serial?sn=cpx 0001');
ok(r.data.device?.warranty_end === '2029-10-01' && !r.data.device.expired, 'serial lookup + 3-year cover end');
r = await owner('GET', `/api/carepack/${cpId}`);
ok(r.data.canDelete && r.data.canEditDevices, 'fresh batch editable and deletable');
// Cover dates: a calendar-year care pack sold mid-year (invoice 07-06-2026, cover 01-01-2026 to 31-12-2026)
r = await owner('POST', '/api/carepack/register', cp({ invoice_number: 'IS-GST-2627-0067', invoice_date: '2026-06-07',
  products: [{ printer_model: 'TE310', oem_brand: 'TSC Auto ID', care_pack_type: '1 Year', serial_text: 'CAL2026A', qty: 1, cover_from: '2026-01-01', cover_to: '2026-12-31' }] }));
ok(r.status === 200, 'register with cover dates set by hand', JSON.stringify(r.data));
const calId = r.data.ids?.[0];
r = await owner('GET', '/api/carepack/serial?sn=CAL2026A');
ok(r.data.device?.warranty_end === '2026-12-31', 'serial cover ends 31-12-2026, not a year after the invoice', JSON.stringify(r.data.device));
r = await owner('GET', `/api/carepack/${calId}`);
ok(r.data.batch.cover_start === '2026-01-01' && r.data.batch.cover_set && r.data.batch.auto_to === '2027-06-07', 'detail shows hand-set dates and the automatic ones');
r = await owner('POST', `/api/carepack/${calId}/period`, { cover_from: '2026-01-01', cover_to: '2025-12-31', note: 'x' });
ok(r.status === 422 && r.data.fields?.cover_to, 'cover to must be after cover from');
r = await owner('POST', `/api/carepack/${calId}/period`, { cover_from: '2026-01-01', cover_to: '2026-12-31' });
ok(r.status === 422 && r.data.fields?.note, 'reason needed for hand-set dates');
r = await owner('POST', `/api/carepack/${calId}/period`, { cover_from: '', cover_to: '' });
ok(r.status === 200 && r.data.batch.warranty_end === '2027-06-07' && !r.data.batch.cover_set, 'back to automatic dates');
r = await owner('POST', `/api/carepack/${calId}/period`, { cover_from: '2026-01-01', cover_to: '2026-12-31', note: 'Calendar year 2026 care pack' });
ok(r.status === 200 && r.data.devices[0].warranty_end === '2026-12-31', 'Admin sets the dates on an existing invoice; serials follow');
r = await owner('POST', `/api/carepack/${calId}/product`, { oem_brand: 'TSC Auto ID', printer_model: 'TE310', care_pack_type: '2 Year' });
ok(r.status === 200 && r.data.batch.warranty_end === '2026-12-31', 'changing the care pack length keeps hand-set dates');
r = await owner('GET', `/api/carepack/${cpId}`);
ok(r.data.batch.sets === 2, 'detail says how many product sets the invoice has');
r = await owner('POST', `/api/carepack/${cpId}/period`, { cover_from: '2026-01-01', cover_to: '2028-12-31', note: 'Calendar years', allSets: true });
ok(r.status === 200 && r.data.batch.warranty_end === '2028-12-31', 'dates set for one set');
r = await owner('GET', '/api/carepack/serial?sn=CPX0002');
const otherSet = r.data.device;
r = await owner('GET', '/api/carepack?q=IS-GST-2627-0300');
const sets0300 = (r.data.rows || r.data.items || []).filter((x) => x.invoice_number === 'IS-GST-2627-0300');
ok(sets0300.length === 2 && sets0300.every((x) => x.cover_to === '2028-12-31'), 'all sets of the invoice got the same dates', JSON.stringify(sets0300.map((x) => [x.id, x.cover_to])));
r = await owner('POST', `/api/carepack/${cpId}/period`, { cover_from: '', cover_to: '', allSets: true });
ok(r.status === 200 && !r.data.batch.cover_set, 'all sets back to automatic');

r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'CPX0001', faulty_part: 'Head', faulty_part_sn: 'ZZ1' } });
ok(r.status === 200 && r.data.cover?.serial_number === 'CPX0001', 'RMA shows care pack cover');
const cpRma = r.data.ticket;
r = await owner('GET', `/api/carepack/${cpId}`);
ok(!r.data.canDelete && /linked to RMA/.test(r.data.deleteHint), 'batch delete blocked once an RMA uses its serial');
r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'NOTINCP9', faulty_part: 'Head', faulty_part_sn: 'ZZ2' }, addToCarePack: { reason: 'SN missing from import' } });
ok(r.status === 200 && r.data.cover?.serial_number === 'NOTINCP9' && r.data.cover.overridden, 'RMA adds missing serial to care pack (override)', JSON.stringify(r.data).slice(0, 300));

// PO: manual with serials missing → blocked; then perfect match
const poIn = (o = {}) => ({ batchId: cpId, mode: 'manual', po: { number: 'PO-2627-0087', vendor: 'TSC AUTO ID', currency: 'USD', qty: 2 }, ...o });
r = await owner('POST', '/api/carepack/po-preview', poIn({ serials: ['CPX0001'] }));
ok(r.status === 200 && !r.data.allMatch && r.data.matches[0].missing[0] === 'CPX0002', 'PO preview shows missing serial');
r = await owner('POST', '/api/carepack/po-confirm', poIn({ serials: ['CPX0001'] }));
ok(r.status === 422, 'mismatched PO not linked without Accept Anyway');
r = await owner('POST', '/api/carepack/po-confirm', poIn({ serials: ['CPX0001', 'CPX0002', 'OTHER77'] }));
ok(r.status === 200 && r.data.linked === 1, 'perfect (clubbed) PO linked');
r = await owner('GET', `/api/carepack/${cpId}`);
ok(r.data.batch.status === 'PO_VALIDATED' && !r.data.canEditDevices && r.data.batch.po_matched, 'serials locked after PO');
r = await owner('POST', `/api/carepack/${cpId}/oem`, { oem_invoice_number: 'TSC-INV-55', oem_invoice_date: '2026-10-20', oem_amount: 1200, oem_currency: 'USD' });
r = await owner('GET', `/api/rma/${cpRma.id}/email`);
ok(/Invoice Number: IS-GST-2627-0300 dated 01-10-2026/.test(r.data.body) && /OEM Invoice Number: TSC-INV-55 dated 20-10-2026/.test(r.data.body)
  && r.data.tokens.OEM_INVOICE_NUMBER === 'TSC-INV-55' && r.data.photoSize === 'large', 'OEM email shows our and the OEM invoice numbers', r.data.body);
r = await owner('GET', `/api/rma/${t2.id}/email`);
ok(!/Invoice Number/.test(r.data.body), 'no invoice lines for a printer not in the register');
r = await owner('POST', `/api/carepack/${cpId}/pdf`, new TextEncoder().encode('%PDF-1.4 fake'), { headers: { 'X-File-Name': 'oem.pdf' } });
ok(r.status === 200 && r.data.batch.status === 'COMPLETE' && r.data.batch.verified, '100% verified after PO + OEM invoice + PDF');
r = await owner('GET', '/api/carepack?status=COMPLETE');
ok(r.status === 200 && r.data.rows.length === 1 && r.data.rows[0].id === cpId && r.data.counts.COMPLETE === 1 && r.data.counts.all > 1, 'status button: 100% verified only', r.data?.counts);
r = await owner('GET', '/api/carepack?status=IMPORTED');
ok(r.data.rows.length >= 1 && r.data.rows.every((x) => x.status === 'IMPORTED') && r.data.rows.length === r.data.counts.IMPORTED, 'status button: unverified only');
r = await owner('GET', '/api/carepack/registry?status=COMPLETE');
ok(r.data.length >= 1 && r.data.every((x) => x.invoice_number && !('_status' in x)), 'export follows status button');
r = await owner('POST', `/api/carepack/${cpId}/paid`, { paid: true });
r = await owner('POST', `/api/carepack/${cpId}/remove`, { kind: 'po', reason: 'wrong', confirmed: true });
ok(r.status === 409 && /payment is still recorded/.test(r.data.error), 'remove order enforced (payment first)');
for (const kind of ['payment', 'invoice', 'po']) r = await owner('POST', `/api/carepack/${cpId}/remove`, { kind, reason: 'Wrong PO linked', confirmed: true });
ok(r.status === 200 && r.data.batch.status === 'IMPORTED' && r.data.audits.length === 3, 'payment → invoice → PO removed with 3 audit rows');
r = await owner('GET', '/api/carepack/pending');
ok(r.status === 200 && r.data.noPo.length >= 2, 'pending report');
r = await owner('GET', '/api/dashboard');
ok(r.data.carePack.devices === 5 && r.data.carePack.batches === 4, 'dashboard care pack counts', r.data.carePack);

console.log('Users and roles (company INF)');
r = await owner('POST', '/api/admin/users', { name: 'Ravi Tech', email: 'ravi@example.com', role: 'Technician' });
ok(r.status === 200 && r.data.link.includes('/invite#token='), 'invite technician (link returned)');
const ravi = client('Chrome on Android');
const raviToken = decodeURIComponent(r.data.link.split('token=')[1]);
r = await ravi('POST', '/api/auth/invite/check', { token: raviToken });
ok(r.data.company.code === 'INF', 'invite shows company');
r = await ravi('POST', '/api/auth/invite/accept', { token: raviToken, password: PW2, confirm: PW2 });
const raviSecret = r.data.secret;
r = await enroll(ravi, r.data);
ok(r.status === 200 && r.data.user.role === 'Technician', 'technician set up with 2FA');
r = await ravi('POST', '/api/masters/oems', { code: 'HON', name: 'Honeywell' });
ok(r.status === 403, 'technician cannot edit masters');
r = await ravi('POST', `/api/carepack/${calId}/period`, { cover_from: '2026-01-01', cover_to: '2027-12-31', note: 'try' });
ok(r.status === 403, 'only an Admin can change cover dates');
r = await ravi('GET', '/api/reminders/preview');
ok(r.status === 403, 'only an Admin can preview reminders');
r = await ravi('POST', '/api/reminders/mark', { keys: ['rma:1:Generate OEM Excel'], state: 'mute' });
ok(r.status === 403, 'only an Admin can mark reminders');
r = await ravi('GET', '/api/settings/mail-sender');
ok(r.status === 403, 'only an Admin can see email sending settings');
r = await ravi('POST', '/api/settings/mail-sender/test');
ok(r.status === 403, 'only an Admin can send a test through the company mailbox');
r = await ravi('GET', '/api/backup');
ok(r.status === 403, 'only an Admin can see backups');
r = await ravi('GET', '/api/backup/data');
ok(r.status === 403, 'only an Admin can download a backup');
r = await ravi('GET', '/api/admin/security');
ok(r.status === 403, 'only an Admin can change auto sign-out');
r = await owner('GET', '/api/admin/security');
ok(r.status === 200 && r.data.defaultMinutes === 15 && r.data.effective === 15, 'auto sign-out defaults to 15 minutes', JSON.stringify(r.data));
r = await owner('POST', '/api/admin/security', { idleMinutes: 90 });
ok(r.status === 422, 'auto sign-out over 60 minutes refused');
r = await owner('POST', '/api/admin/security', { idleMinutes: 30 });
ok(r.status === 200 && r.data.effective === 30, 'Admin sets auto sign-out to 30 minutes');
r = await owner('GET', '/api/auth/me');
ok(r.data.idleMinutes === 30, 'new setting reaches the app', JSON.stringify(r.data.idleMinutes));
r = await owner('POST', '/api/admin/security', { idleMinutes: 0 });
ok(r.status === 200 && r.data.effective === 15, 'back to the default');
r = await owner('GET', '/api/backup');
ok(r.status === 200 && r.data.schedule === 'weekly' && r.data.last === null, 'backups default to weekly email', JSON.stringify(r.data));
r = await owner('GET', '/api/backup/data');
ok(r.status === 200 && r.data.tables.tickets.length >= 3 && r.data.company.code === 'INF' && !JSON.stringify(r.data).includes('client_secret'), 'Admin downloads backup data without secrets');
r = await owner('POST', '/api/backup/email', {});
ok(r.status === 502 && /Backup not sent/.test(r.data.error), 'backup email reports when email is not set up', JSON.stringify(r.data));
r = await owner('GET', '/api/backup');
ok(r.data.last && r.data.last.ok === false && r.data.last.size > 500 && r.data.lastDownload, 'failed backup and last download are recorded', JSON.stringify(r.data));
r = await ravi('GET', '/api/admin/users');
ok(r.status === 403, 'technician cannot manage users');
r = await ravi('POST', '/api/rma', { ticket: { ...base, printer_sn: 'TEBT9990001', faulty_part_sn: 'X1' } });
ok(r.status === 200, 'technician can raise RMA');
const raviTicket = r.data.ticket;
r = await ravi('POST', '/api/rma', { ticket: { ...base, printer_sn: 'TEBT9990001', faulty_part_sn: 'X1' }, overrideReason: 'please' });
ok(r.status === 403, 'technician without permission cannot override duplicate');
r = await owner('GET', '/api/admin/users');
const raviRow = r.data.users.find((u) => u.email === 'ravi@example.com');
r = await owner('POST', `/api/admin/users/${raviRow.id}`, { role: 'Viewer' });
r = await ravi('POST', `/api/rma/${raviTicket.id}/action`, { action: 'mark_sent' });
ok(r.status === 403, 'role change applies at once (now Viewer)');
r = await ravi('GET', '/api/drafts');
ok(r.status === 403, 'Viewer cannot open draft RMAs');
r = await ravi('GET', '/api/auth/me');
ok(r.data.user.bulkPhotos === false, 'Viewer never gets bulk photos');
r = await owner('POST', `/api/admin/users/${raviRow.id}`, { disabled: true });
r = await ravi('GET', '/api/dashboard');
ok(r.status === 401, 'disabled user signed out immediately');
r = await owner('POST', `/api/admin/users/${setupA ? (await owner('GET', '/api/auth/me')).data.user.id : ''}`, { role: 'Viewer' });
ok(r.status === 422, 'admin cannot demote self');
r = await owner('GET', '/api/admin/login-log');
ok(r.data.some((e) => e.event === 'login_failed') && r.data.some((e) => e.event === 'user_invited'), 'login log records events');

console.log('Console: setup and access');
const KEY = process.env.CONSOLE_SETUP_KEY || 'local-console-setup-key-123';
const opc = client('Edge on Windows PC');
let pageRes = await fetch(`${BASE}/console`);
ok(pageRes.status === 200 && (await pageRes.text()).includes('TrackMyRMA Console'), 'console page served at /console');
pageRes = await fetch(`${BASE}/console/companies/x`);
ok(pageRes.status === 200 && (await pageRes.text()).includes('TrackMyRMA Console'), 'console deep link served');
pageRes = await fetch(`${BASE}/rma`);
ok(!(await pageRes.text()).includes('TrackMyRMA Console'), 'app pages are not the console');
r = await opc('GET', '/api/console/setup');
ok(r.data.needsSetup && r.data.keyConfigured && !r.data.owner, 'console needs setup; stranger is not offered the easy path');
r = await opc('POST', '/api/console/setup', { email: 'op@provider.example', password: PW, confirm: PW });
ok(r.status === 422 && r.data.fields?.key, 'stranger without key refused');
r = await opc('POST', '/api/console/setup', { key: 'wrong', name: 'Op', email: 'op@provider.example', password: PW, confirm: PW });
ok(r.status === 422 && r.data.fields?.key, 'wrong setup key refused');
r = await owner('GET', '/api/console/setup');
ok(r.data.owner?.email === 'owner@example.com', 'signed-in owner is offered setup without key');
r = await owner('POST', '/api/console/setup', { email: 'op@provider.example', password: PW, confirm: PW });
ok(r.status === 200 && r.data.otpauth.includes('Console'), 'owner sets up console with just email + password → own authenticator entry');
const opSecret = r.data.secret;
r = await owner('POST', '/api/console/enroll', { setupToken: r.data.setupToken, code: await totp(opSecret) });
ok(r.status === 200 && r.data.recoveryCodes.length === 10, 'operator enrolled with 10 recovery codes');
r = await opc('POST', '/api/console/login', { email: 'op@provider.example', password: PW });
r = await opc('POST', '/api/console/login/verify', { loginToken: r.data.loginToken, code: await totp(opSecret) });
ok(r.status === 200, 'operator logs in to the console with email, password and 2FA');
r = await owner('POST', '/api/console/logout');
r = await opc('GET', '/api/console/setup');
ok(!r.data.needsSetup, 'console setup closed after first operator');
r = await owner('GET', '/api/console/companies');
ok(r.status === 401, 'company login cannot open the console');
r = await opc('GET', '/api/bootstrap');
ok(r.status === 401, 'console login cannot open company data');
r = await opc('GET', '/api/console/companies');
ok(r.status === 200 && r.data.companies.some((c) => c.code === 'INF'), 'operator lists companies');

console.log('Second company: created from the console, with limits');
r = await opc('POST', '/api/console/companies', { company: { name: 'Sister Concern Pvt Ltd', code: 'inf', maxUsers: 2, maxConcurrent: 1 }, admin: { name: 'Priya', email: 'owner@example.com' } });
ok(r.status === 409 && r.data.fields?.code, 'duplicate login code refused');
r = await opc('POST', '/api/console/companies', { company: { name: 'Sister Concern Pvt Ltd', code: 'SCP', ticketPrefix: 'SCP', maxUsers: 2, maxConcurrent: 1,
  modules: ['batches'], contactEmail: 'accounts@scp.example', gstin: '07AAACX1234Q1Z5' }, admin: { name: 'Priya', email: 'owner@example.com' } });
ok(r.status === 200 && r.data.company.code === 'SCP' && r.data.link.includes('/invite#token='), 'console creates SCP with first Admin invite (same email allowed)');
const scpId = r.data.company.id;
const scpToken = decodeURIComponent(r.data.link.split('token=')[1]);
const priya = client('Safari on iPhone / iPad');
r = await priya('POST', '/api/auth/invite/accept', { token: scpToken, password: PW2, confirm: PW2 });
ok(r.status === 200 && r.data.otpauth.includes('SCP'), 'separate authenticator entry for SCP');
const scpSecret = r.data.secret;
ok(scpSecret !== ownerSecret, 'different 2FA secret from INF login');
r = await enroll(priya, r.data);
ok(r.status === 200 && r.data.user.company.code === 'SCP' && !r.data.user.isOwner && r.data.user.company.modules.join() === 'batches', 'SCP Admin signed in, modules = batches only');
r = await priya('GET', '/api/rma');
ok(r.data.rows.length === 0, 'SCP sees none of INF\'s RMAs');
r = await priya('POST', '/api/rma', { ticket: { ...base } });
ok(r.status === 422, 'INF customer id cannot be used in SCP');
r = await priya('POST', '/api/masters/customers', { name: 'SCP Customer' });
r = await priya('POST', '/api/rma', { ticket: { ...base, customer_id: r.data.customers[0].id } });
ok(r.status === 200 && r.data.ticket.ticket_no.startsWith('SCP-RMA-'), 'SCP numbering + same serial allowed in other company');
r = await priya('GET', `/api/rma/${t1.id}`);
ok(r.status === 404 || (r.data?.ticket?.customer_company !== 'Acme Logistics' || r.data.ticket.ticket_no.startsWith('SCP')), 'INF ticket id not readable from SCP');
r = await priya('GET', '/api/carepack');
ok(r.status === 403 && r.data.code === 'module_off', 'care packs switched off for SCP');
r = await priya('GET', '/api/import/log');
ok(r.status === 403, 'import switched off for SCP');
r = await priya('GET', '/api/batches');
ok(r.status === 200, 'batches on for SCP');
r = await priya('GET', '/api/admin/users');
ok(r.data.users.length === 1 && r.data.users[0].email === 'owner@example.com', 'SCP user list only has SCP logins');
r = await opc('POST', `/api/console/companies/${scpId}/users`, { name: 'Ravi', email: 'ravi@scp.example', role: 'Technician' });
ok(r.status === 200 && r.data.link, 'console adds 2nd SCP user');
const scpRaviToken = decodeURIComponent(r.data.link.split('token=')[1]);
r = await opc('POST', `/api/console/companies/${scpId}/users`, { name: 'Third', email: 'third@scp.example', role: 'Viewer' });
ok(r.status === 409 && /at most 2/.test(r.data.error), 'max users (2) enforced');
const scpRavi = client('Chrome on Android');
r = await scpRavi('POST', '/api/auth/invite/accept', { token: scpRaviToken, password: PW2, confirm: PW2 });
const scpRaviSetup = r.data;
r = await scpRavi('POST', '/api/auth/enroll', { setupToken: scpRaviSetup.setupToken, code: await totp(scpRaviSetup.secret) });
ok(r.status === 409 && r.data.code === 'seats_full', 'signed-in-at-once limit (1) blocks 2nd person');
r = await opc('GET', `/api/console/companies/${scpId}`);
ok(r.data.company.online === 1 && r.data.sessions.length === 1, 'console sees 1 of 1 seats in use');

console.log('Free trial company');
r = await opc('POST', '/api/console/companies', { company: { name: 'Trial Traders', code: 'TRL', plan: 'trial', maxUsers: 10, modules: ['batches'] }, admin: { name: 'Tara', email: 'tara@trl.example' } });
const trlId = r.data.company.id;
ok(r.status === 200 && r.data.company.plan === 'trial' && r.data.company.daysLeft === 30 && r.data.company.maxUsers === 3 && r.data.company.modules.length === 7, 'trial: 30 days, all modules, 3 users', r.data.company);
{ const tara = client('Chrome on Mac');
  const tok = decodeURIComponent(r.data.link.split('token=')[1]);
  r = await tara('POST', '/api/auth/invite/accept', { token: tok, password: PW2, confirm: PW2 });
  r = await enroll(tara, r.data);
  r = await tara('GET', '/api/auth/me');
  const bl = r.data.user.company.billing;
  ok(bl.plan === 'trial' && bl.access === 'open' && bl.daysLeft === 30 && bl.trialRmas === 50 && 'payment' in bl, 'trial company sees plan, days left and RMA allowance');
  r = await tara('POST', '/api/masters/customers', { name: 'Trial Customer' });
  const tc = r.data.customers.find((c) => c.name === 'Trial Customer').id;
  const tb = { customer_id: tc, customer_email: 'ops@trial.example', customer_company: 'x', customer_city: 'Delhi', printer_model: 'TE200', faulty_part: 'Platen', failure_description: 'worn' };
  for (let i = 0; i < 50; i++) await tara('POST', '/api/rma', { ticket: { ...tb, printer_sn: `TRL${String(i).padStart(4, '0')}` } });
  r = await tara('GET', '/api/bootstrap');
  ok(r.data.settings.trialRmasUsed === 50, 'trial: RMA count shown');
  r = await tara('POST', '/api/rma', { ticket: { ...tb, printer_sn: 'TRL9999' } });
  ok(r.status === 402 && r.data.code === 'trial_limit', 'trial: 51st RMA refused');
  r = await tara('POST', '/api/import/rma', { rows: [{ _row: 2, printer_sn: 'OLDTRL1', printer_model: 'TE200', customer_company: 'Old Co', faulty_part: 'Head', status: 'Closed', created_at: '15-03-2025' }], fileName: 'old.xlsx', dryRun: false });
  ok(r.data.imported === 1, 'trial: old records import', r.data);
  r = await opc('GET', `/api/console/companies/${trlId}`);
  ok(r.data.company.hotLead && r.data.company.importSignalAt > 0, 'trial import flags a hot lead in the console', r.data.company.importRows);
  r = await opc('POST', `/api/console/companies/${trlId}/remind`, {});
  ok(r.status === 200 && r.data.sent.length >= 1 && r.data.sent[0].to, 'console can email a payment reminder to the Admins', JSON.stringify(r.data));
  r = await opc('GET', '/api/console/log');
  ok(JSON.stringify(r.data).includes('payment_reminder_sent'), 'payment reminder is logged in the console', JSON.stringify(r.data).slice(0, 200));
  r = await opc('POST', `/api/console/companies/${trlId}/extend-trial`, { amount: 0 });
  ok(r.status === 422, 'extension needs the advance amount');
  r = await opc('POST', `/api/console/companies/${trlId}/extend-trial`, { amount: 5000, ref: 'UTR123' });
  ok(r.status === 200 && r.data.company.daysLeft === 45 && r.data.company.advanceAmount === 5000, 'trial extended 15 days against advance');
  r = await opc('POST', `/api/console/companies/${trlId}/extend-trial`, { amount: 5000 });
  ok(r.status === 409, 'only one extension');
  r = await opc('POST', `/api/console/companies/${trlId}/mark-paid`, { validUntil: '2000-01-01' });
  ok(r.status === 422, 'paid-until must be in the future');
  const ny = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
  r = await opc('POST', `/api/console/companies/${trlId}/mark-paid`, { validUntil: ny, amount: 15000, ref: 'INV-1' });
  ok(r.status === 200 && r.data.company.plan === 'paid' && r.data.company.validUntil === ny, 'marked as paid');
  r = await tara('POST', '/api/rma', { ticket: { ...tb, printer_sn: 'TRL9999' } });
  ok(r.status === 200, 'paid: no RMA limit');
  r = await opc('GET', `/api/console/companies/${trlId}`);
  ok(r.data.consoleLog.some((l) => l.action === 'trial_extended') && r.data.consoleLog.some((l) => l.action === 'company_paid' && /advance ₹5,000 adjusted/.test(l.detail)), 'extension and payment in console log'); }

console.log('Delete company');
r = await opc('GET', '/api/console/companies');
{ const list = r.data.companies || r.data; const inf = list.find((x) => x.code === 'INF');
  r = await opc('GET', `/api/console/companies/${inf.id}`);
  ok(r.data.transactions?.rmas > 0, 'console shows transaction counts');
  r = await opc('POST', `/api/console/companies/${inf.id}/delete`, { confirmCode: 'INF', code: '000000' });
  ok(r.status === 409 && r.data.code === 'has_transactions' && /RMA/.test(r.data.error), 'company with transactions cannot be deleted', r.data?.error);
  ok((await opc('GET', `/api/console/companies/${inf.id}`)).data.support?.open === false, 'console sees support access is off');
  r = await opc('GET', `/api/console/companies/${inf.id}/export`);
  ok(r.status === 403 && r.data.code === 'support_off', 'console download refused while support access is off', r.status);
  r = await opc('GET', `/api/console/companies/${inf.id}/export/file/company_logo`);
  ok(r.status === 403, 'console file download refused too');
  r = await owner('POST', '/api/privacy/support-access', { hours: 5 });
  ok(r.status === 422, 'support access: only 24 hours or off');
  r = await owner('POST', '/api/privacy/support-access', { hours: 24 });
  ok(r.status === 200 && r.data.supportUntil > Date.now() + 23 * 3600e3 && r.data.items[0].kind === 'support_on', 'Admin turns on support access for 24 hours');
  r = await owner('GET', '/api/dashboard');
  ok(r.data.privacy && r.data.privacy.supportUntil > Date.now(), 'dashboard privacy note knows support access is on');
  r = await opc('GET', `/api/console/companies/${inf.id}/export`);
  const ex = r.data;
  ok(r.status === 200 && ex.tables.tickets.length > 0 && ex.tables.customers && !JSON.stringify(ex).match(/zoho_(secret|refresh)|totp_enc|password_hash/), 'console data download has tables and no secrets', Object.keys(ex.tables || {}).join(','));
  if (ex.photos.length) {
    const pr = await opc('GET', `/api/console/companies/${inf.id}/export/photo/${ex.photos[0].id}`);
    ok(pr.status === 200, 'photo downloads in the export');
  }
  r = await opc('GET', `/api/console/companies/${inf.id}`);
  ok(r.data.consoleLog.some((l) => l.action === 'company_data_downloaded'), 'data download recorded in console log');
  r = await owner('GET', '/api/privacy');
  ok(r.data.items.some((i) => i.kind === 'provider_download' && /TrackMyRMA support/.test(i.who)), 'company Admins see the support download in Data activity');
  // Restore from a backup (console, support access on), with a restore point to undo it
  {
    const backup = { company: { id: inf.id, code: 'INF' }, exportedAt: ex.exportedAt, tables: ex.tables };
    const custBefore = ex.tables.customers.length;
    r = await owner('POST', '/api/masters/customers', { name: 'Added After Backup Ltd', city: 'Delhi' });
    ok(r.status === 200, 'customer added after the backup');
    r = await opc('POST', `/api/console/companies/${inf.id}/restore`, { preview: true, backup });
    const cr = (r.data.rows || []).find((x) => x.table === 'customers');
    ok(r.status === 200 && cr && cr.backup === custBefore && cr.now === custBefore + 1, 'restore preview compares the backup with today', JSON.stringify(r.data).slice(0, 300));
    r = await opc('POST', `/api/console/companies/${inf.id}/restore`, { preview: true, backup: { ...backup, company: { id: '00000000-0000-0000-0000-000000000000', code: 'XX' } } });
    ok(r.status === 422 && /another company/.test(r.data.error || ''), 'backup of another company refused');
    r = await opc('POST', `/api/console/companies/${inf.id}/restore`, { backup, confirm: 'WRONG' });
    ok(r.status === 422 && r.data.fields?.confirm, 'restore needs the company code typed');
    r = await opc('POST', `/api/console/companies/${inf.id}/restore`, { backup, confirm: 'inf', note: 'test' });
    ok(r.status === 200 && r.data.ok && r.data.lastPoint?.id, 'data restored, restore point kept', JSON.stringify(r.data).slice(0, 200));
    r = await owner('GET', '/api/bootstrap');
    const names = JSON.stringify(r.data);
    ok(!/Added After Backup Ltd/.test(names) && /Acme Logistics/.test(names), 'customer added after the backup is gone, older ones are back');
    r = await owner('GET', '/api/settings');
    ok(r.status === 200, 'settings still readable after restore');
    r = await opc('POST', `/api/console/companies/${inf.id}/restore/undo`, { confirm: 'INF' });
    ok(r.status === 200 && r.data.ok, 'restore undone from the restore point');
    r = await owner('GET', '/api/bootstrap');
    ok(/Added After Backup Ltd/.test(JSON.stringify(r.data)), 'undo brings back the data as it was before the restore');
    r = await owner('GET', '/api/privacy');
    ok(r.data.items.some((i) => i.kind === 'restore') && r.data.items.some((i) => i.kind === 'restore_undo'), 'company Admins see the restore and the undo in Data activity');
  }
  r = await owner('POST', '/api/privacy/support-access', { hours: 0 });
  ok(r.data.supportUntil === null, 'Admin turns support access off');
  r = await opc('GET', `/api/console/companies/${inf.id}/export`);
  ok(r.status === 403, 'console download refused again after it is turned off'); }
r = await opc('POST', '/api/console/companies', { company: { name: 'Temp Co', code: 'TMPC', ticketPrefix: 'TMP', maxUsers: 2, maxConcurrent: 1 }, admin: { name: 'Tina', email: 'tina@tmp.example' } });
const tmpId = r.data.company.id;
r = await opc('POST', `/api/console/companies/${tmpId}/delete`, { confirmCode: 'TMPC', code: '000000' });
ok(r.status === 409, 'active company cannot be deleted');
r = await opc('POST', `/api/console/companies/${tmpId}`, { name: 'Temp Co', ticketPrefix: 'TMP', maxUsers: 2, maxConcurrent: 1, active: false, suspendReason: 'Closing' });
r = await opc('POST', `/api/console/companies/${tmpId}/delete`, { confirmCode: 'WRONG', code: '000000' });
ok(r.status === 422 && r.data.fields?.confirmCode, 'delete needs the company code typed');
r = await opc('POST', `/api/console/companies/${tmpId}/delete`, { confirmCode: 'tmpc', code: '000000' });
ok(r.status === 422 && r.data.fields?.code, 'delete needs a correct authenticator code');
await new Promise((res) => setTimeout(res, 30000 - (Date.now() % 30000) + 300)); // next code window
r = await opc('POST', `/api/console/companies/${tmpId}/delete`, { confirmCode: 'tmpc', code: await totp(opSecret) });
ok(r.status === 200 && r.data.code === 'TMPC' && r.data.users === 1, 'suspended company deleted', r.data);
r = await opc('GET', `/api/console/companies/${tmpId}`);
ok(r.status === 404, 'deleted company is gone');
r = await opc('GET', '/api/console/log');
ok(JSON.stringify(r.data).includes('company_deleted'), 'deletion recorded in console log');
r = await opc('POST', '/api/console/companies', { company: { name: 'Temp Co again', code: 'TMPC', ticketPrefix: 'TMP', maxUsers: 2, maxConcurrent: 1 }, admin: { name: 'Tina', email: 'tina@tmp.example' } });
ok(r.status === 200, 'code and email free again after delete');
r = await priya('POST', '/api/auth/logout');
r = await enroll(scpRavi, scpRaviSetup);
ok(r.status === 200, 'seat free after logout → 2nd person signs in');
r = await login(priya, 'SCP', 'owner@example.com', PW2, scpSecret);
ok(r.status === 409 && r.data.code === 'seats_full', 'login refused while seat is taken');
r = await opc('POST', `/api/console/companies/${scpId}/signout-all`);
ok(r.status === 200 && r.data.ended === 1, 'console signs everyone out');
r = await scpRavi('GET', '/api/auth/me');
ok(r.status === 401, 'signed-out session ends');
const third = client('Firefox on Linux');
r = await login(third, 'SCP', 'owner@example.com', PW, ownerSecret);
ok(r.status === 401, 'INF password does not open SCP login');
r = await login(third, 'SCP', 'owner@example.com', PW2, scpSecret);
ok(r.status === 200 && r.data.user.company.code === 'SCP', 'SCP login with its own password + 2FA');
r = await owner('GET', '/api/auth/me');
ok(r.status === 200 && r.data.user.company.code === 'INF', 'INF session unaffected by SCP login');
const y = new Date(Date.now() - 86400000 + 19800000).toISOString().slice(0, 10);
r = await opc('POST', `/api/console/companies/${scpId}`, { name: 'Sister Concern Pvt Ltd', ticketPrefix: 'SCP', maxUsers: 2, maxConcurrent: 1, modules: ['batches'], validUntil: y });
ok(r.status === 200 && r.data.access === 'readonly' && !r.data.expired, 'access date passed: read-only grace, not locked');
ok(Array.isArray(r.data.modules) && r.data.modules.join() === 'batches', 'new module switched off in the console stays off', JSON.stringify(r.data.modules));
r = await third('GET', '/api/auth/me');
ok(r.status === 200 && r.data.user.company.billing.access === 'readonly' && r.data.user.company.billing.readOnlyUntil, 'read-only: still signed in, app told why');
r = await third('GET', '/api/rma');
ok(r.status === 200, 'read-only: can view');
r = await third('POST', '/api/masters/customers', { name: 'Blocked Co' });
ok(r.status === 403 && r.data.code === 'read_only', 'read-only: changes refused');
r = await third('POST', '/api/session/ping');
ok(r.status === 200, 'read-only: session keep-alive works');
const y8 = new Date(Date.now() - 8 * 86400000 + 19800000).toISOString().slice(0, 10);
r = await opc('POST', `/api/console/companies/${scpId}`, { name: 'Sister Concern Pvt Ltd', ticketPrefix: 'SCP', maxUsers: 2, maxConcurrent: 1, modules: ['batches'], validUntil: y8 });
ok(r.status === 200 && r.data.expired && r.data.access === 'ended', 'after 7 read-only days: locked');
r = await third('GET', '/api/auth/me');
ok(r.status === 401, 'expired company: session ended');
r = await third('POST', '/api/auth/login', { companyCode: 'SCP', email: 'owner@example.com', password: PW2 });
ok(r.status === 403 && /ended on/.test(r.data.error) && r.data.code === 'access_ended', 'expired company: login refused with clear message');
r = await opc('POST', '/api/console/payment', { payment: { payeeName: 'Infinite Solutions', bankName: 'HDFC Bank', accountNo: '50200012345678', ifsc: 'hdfc0001234', upiId: 'infinite@hdfcbank', priceNote: 'Unlimited ₹7,999/month + GST' } });
ok(r.status === 200 && r.data.payment.ifsc === 'HDFC0001234', 'console saves payment details');
r = await fetch(`${BASE}/api/setup`).then((x) => x.json());
ok(r.signin3d === true, 'sign-in 3D animation on by default');
r = await opc('POST', '/api/console/look', { signin3d: false });
ok(r.status === 200 && r.data.signin3d === false, 'console switches sign-in animation off');
r = await fetch(`${BASE}/api/setup`).then((x) => x.json());
ok(r.signin3d === false, 'sign-in page told animation is off');
r = await opc('POST', '/api/console/look', { signin3d: true });
ok(r.data.signin3d === true, 'console switches sign-in animation back on');
r = await fetch(`${BASE}/api/console/look`);
ok(r.status === 401 || r.status === 403, 'animation switch needs a console login');
r = await opc('POST', '/api/console/payment', { payment: { ifsc: 'BAD' } });
ok(r.status === 422 && r.data.fields?.ifsc, 'bad IFSC refused');
r = await third('POST', '/api/auth/login', { companyCode: 'SCP', email: 'owner@example.com', password: PW2 });
ok(r.status === 403 && r.data.payment?.upiId === 'infinite@hdfcbank', 'locked login shows how to pay');
r = await opc('POST', `/api/console/companies/${scpId}`, { name: 'Sister Concern Pvt Ltd', ticketPrefix: 'SCP', maxUsers: 2, maxConcurrent: 1, modules: ['batches'], validUntil: null, active: false, suspendReason: 'Renewal pending.' });
r = await third('POST', '/api/auth/login', { companyCode: 'SCP', email: 'owner@example.com', password: PW2 });
ok(r.status === 403 && /suspended\. Renewal pending/.test(r.data.error), 'suspended company: login refused with reason');
r = await opc('POST', `/api/console/companies/${scpId}`, { name: 'Sister Concern Pvt Ltd', ticketPrefix: 'SCP', maxUsers: 2, maxConcurrent: 1, modules: ['batches'], active: true });
r = await login(third, 'SCP', 'owner@example.com', PW2, scpSecret);
ok(r.status === 200, 'reactivated company: login works');
r = await opc('GET', `/api/console/companies/${scpId}`);
ok(r.data.consoleLog.some((l) => l.action === 'company_suspended') && r.data.log.some((l) => l.event === 'login_refused'), 'console and login logs record it');
r = await opc('POST', '/api/console/operators', { name: 'Op Two', email: 'op2@provider.example' });
ok(r.status === 200 && r.data.link.includes('/console/invite#token='), 'operator invite link');
const op2 = client('Safari on Mac');
r = await op2('POST', '/api/console/invite/accept', { token: decodeURIComponent(r.data.link.split('token=')[1]), password: PW2, confirm: PW2 });
r = await op2('POST', '/api/console/enroll', { setupToken: r.data.setupToken, code: await totp(r.data.secret) });
ok(r.status === 200, 'second operator enrolled');
const op2Id = (await opc('GET', '/api/console/operators')).data.operators.find((o) => o.email === 'op2@provider.example').id;
r = await opc('POST', `/api/console/operators/${op2Id}`, { disabled: true });
r = await op2('GET', '/api/console/companies');
ok(r.status === 401, 'disabled operator signed out');
r = await opc('POST', '/api/console/logout');
r = await opc('POST', '/api/console/login', { email: 'op@provider.example', password: PW });
r = await opc('POST', '/api/console/login/verify', { loginToken: r.data.loginToken, code: await totp(opSecret) });
ok(r.status === 200 && r.data.op.email === 'op@provider.example', 'operator logs in with password + 2FA');

console.log('Migration from the old Windows system');
const mig = async (method, path, payload, headers = {}, key = migKey) => {
  const isBin = payload instanceof Uint8Array;
  const res = await fetch(`${BASE}${path}`, { method, headers: { Authorization: `Bearer ${key}`, ...(isBin ? {} : payload ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: isBin ? payload : payload ? JSON.stringify(payload) : undefined });
  const text = method === 'HEAD' ? '' : await res.text();
  let data = null; try { data = JSON.parse(text); } catch { /* empty */ }
  return { status: res.status, data };
};
let migKey = 'rmk_nothing_valid_here_123456';
r = await mig('GET', '/api/migrate/status');
ok(r.status === 401, 'migration API needs a key');
r = await owner('POST', '/api/admin/migration-key');
ok(r.status === 200 && r.data.key.startsWith('rmk_'), 'Admin creates migration key');
migKey = r.data.key;
r = await owner('GET', '/api/admin/migration-key');
ok(r.data.active === true, 'key shows as active');
r = await mig('GET', '/api/migrate/status');
ok(r.status === 200 && r.data.company.code === 'INF', 'tool sees the right company');
r = await mig('POST', '/api/migrate/masters', { oems: [{ code: 'tsc', name: 'TSC Auto ID' }, { code: 'PTX', name: 'Printronix' }],
  products: [{ oem_code: 'PTX', code: 'IND', name: 'Industrial' }], models: [{ oem_code: 'PTX', product_code: 'IND', code: 'T6000', name: 'T6000e' }],
  customers: [{ code: 'OLD1', name: 'Old Customer Ltd', city: 'Pune' }, { name: 'Acme Logistics (Gurugram)' }], cpTypes: [{ name: '7 Year', duration_years: 7 }] });
ok(r.status === 200 && r.data.oems === 1 && r.data.products === 1 && r.data.models === 1 && r.data.customers === 1 && r.data.cpTypes === 1, 'masters moved; existing ones skipped');
const oldRows = [
  { ticket_no: 'INF-RMA-202405-0007', status: 'CLOSED', created_at: '2024-05-14T10:32:00', updated_at: '2024-06-01T09:00:00', closed_at: '2024-06-01T09:00:00',
    customer_company: 'Old Customer Ltd', printer_model: 'T6000', printer_sn: 'PTX 990011', faulty_part: 'Head', faulty_part_sn: 'HX-77', failure_description: 'Faded print',
    tph_mileage: 33.5, oem_rma_number: 'RMA-OLD-1', oem_rma_assign_date: '2024-05-16', batch_code: 'BATCH-202405-01', challan_number: 'DC-0099', is_imported: false },
  { ticket_no: 'INF-RMA-202410-0003', status: 'DISPATCHED_TO_OEM', created_at: '2024-10-02T15:00:00', customer_company: 'Walk-in', printer_sn: 'ZZ1', faulty_part: 'Cutter' },
  { ticket_no: '', status: 'OPEN' },
];
r = await mig('POST', '/api/migrate/tickets', { rows: oldRows });
ok(r.status === 200 && r.data.created === 2 && r.data.errors.length === 1, 'old RMAs moved with their numbers; bad row reported');
r = await mig('POST', '/api/migrate/tickets', { rows: oldRows.slice(0, 2) });
ok(r.data.created === 0 && r.data.skipped === 2, 'running again skips what is already there');
r = await owner('GET', '/api/rma?q=INF-RMA-202405-0007');
const oldT = r.data.rows.find((x) => x.ticket_no === 'INF-RMA-202405-0007');
r = await owner('GET', `/api/rma/${oldT?.id}`);
ok(oldT && r.data.ticket.status === 'CLOSED' && r.data.ticket.customer_id, 'migrated RMA visible, closed, linked to customer');
ok(new Date(r.data.ticket.created_at).toISOString().startsWith('2024-05-14T05:02') && r.data.events.some((e) => e.action === 'Migrated to cloud'), 'original date kept (IST) and history notes the move');
r = await mig('HEAD', '/api/migrate/photo', null, { 'X-Ticket-No': 'INF-RMA-202405-0007', 'X-Direction': 'INBOUND', 'X-File-Name': 'INF-RMA-202405-0007_IN_01.jpg' });
ok(r.status === 204, 'photo check: not uploaded yet');
r = await mig('POST', '/api/migrate/photo', JPEG, { 'Content-Type': 'image/jpeg', 'X-Ticket-No': 'INF-RMA-202405-0007', 'X-Direction': 'INBOUND', 'X-File-Name': 'INF-RMA-202405-0007_IN_01.jpg', 'X-Captured-At': '2024-05-14T10:40:00' });
ok(r.status === 200 && r.data.id, 'photo uploaded to migrated RMA');
r = await mig('HEAD', '/api/migrate/photo', null, { 'X-Ticket-No': 'INF-RMA-202405-0007', 'X-Direction': 'INBOUND', 'X-File-Name': 'INF-RMA-202405-0007_IN_01.jpg' });
ok(r.status === 200, 'photo check: already there');
r = await mig('POST', '/api/migrate/photo', JPEG, { 'Content-Type': 'image/jpeg', 'X-Ticket-No': 'INF-RMA-202405-0007', 'X-Direction': 'INBOUND', 'X-File-Name': 'INF-RMA-202405-0007_IN_01.jpg' });
ok(r.data.skipped === true, 'same photo again is skipped');
r = await mig('POST', '/api/migrate/photo', JPEG, { 'Content-Type': 'image/jpeg', 'X-Ticket-No': 'NOPE-1', 'X-Direction': 'INBOUND', 'X-File-Name': 'a.jpg' });
ok(r.status === 422, 'photo for unknown RMA refused');
r = await mig('POST', '/api/migrate/batches', { rows: [{ batch_code: 'BATCH-202405-01', batch_month: '2024-05', dispatch_date: '2024-05-20', total: 1 }] });
ok(r.data.created === 1, 'old OEM batch moved');
r = await mig('POST', '/api/migrate/carepacks', { rows: [{ invoice_number: 'IS-GST-2425-0100', line_set_index: 1, customer_name: 'Old Customer Ltd', invoice_date: '2024-04-10',
  oem_brand: 'Printronix', care_pack_type: '7 Year', printer_model: 'T6000', invoice_qty: 2, status: 'COMPLETE', po_number: 'PO-OLD-5', po_matched: true,
  oem_invoice_number: 'PTX-INV-1', oem_invoice_date: '2024-05-01', oem_paid: true, verified: true,
  devices: [{ serial_number: 'PTX990011', warranty_end: null }, { serial_number: 'PTX990012', warranty_end: '2028-04-09' }] }] });
ok(r.status === 200 && r.data.created === 1 && r.data.devices === 2, 'old care pack invoice with serials moved');
r = await owner('GET', '/api/carepack/serial?sn=PTX990011');
ok(r.data.device && r.data.device.warranty_end === '2031-04-10', 'cover end worked out from care pack type when missing');
r = await mig('POST', '/api/migrate/carepack-pdf', PDF, { 'Content-Type': 'application/pdf', 'X-Invoice': 'IS-GST-2425-0100', 'X-Set': '1', 'X-File-Name': 'PTX-INV-1.pdf' });
ok(r.status === 200 && r.data.ok, 'old OEM invoice PDF moved');
r = await mig('POST', '/api/migrate/tickets', { rows: [oldRows[0]] }, {}, migKey.slice(0, -2) + 'xx');
ok(r.status === 401, 'wrong key refused');
r = await mig('GET', '/api/migrate/status');
ok(r.data.counts.migratedTickets === 2 && r.data.counts.carePackDevices >= 2, 'status counts moved data');
r = await owner('DELETE', '/api/admin/migration-key');
r = await mig('GET', '/api/migrate/status');
ok(r.status === 401, 'cancelled key stops working');
if (process.env.KEEP_MIGRATION_KEY) {
  r = await owner('POST', '/api/admin/migration-key');
  writeFileSync(process.env.KEEP_MIGRATION_KEY, r.data.key);
}

// ---- Reminders on the company's own schedule, and OEM chasers ----
console.log('Reminders and OEM chasers');
{
  const daysAgo = (n) => new Date(Date.now() + 5.5 * 3600e3 - n * 86400e3).toISOString().slice(0, 10);
  r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'CHASE0001', faulty_part: 'Cutter', faulty_part_sn: 'CUT-77' } });
  const ct = r.data.ticket;
  ok(r.status === 200, 'RMA for chaser test created', JSON.stringify(r.data).slice(0, 200));
  r = await owner('POST', `/api/rma/${ct.id}/action`, { action: 'oem_rma', data: { oem_rma_number: 'CH-RMA-1' } });
  r = await owner('POST', '/api/batches', { ticketIds: [ct.id], dispatch_date: daysAgo(20), courier: 'Blue Dart', docket: 'BD-CH1' });
  ok(r.status === 200 && r.data.tickets[0].status === 'DISPATCHED_TO_OEM', 'sent to OEM 20 days ago', JSON.stringify(r.data).slice(0, 200));
  let sg = (await owner('GET', '/api/settings')).data;
  r = await owner('POST', '/api/settings', { ...(sg.settings || sg), staff_list_days: 3, staff_stuck_days: 5, oem_chase_rma_days: 0, oem_chase_part_days: 10 });
  ok(r.status === 200 && String(r.data.oem_chase_part_days) === '10' && String(r.data.staff_list_days) === '3', 'reminder days saved', JSON.stringify(r.data).slice(0, 200));
  r = await owner('POST', '/api/settings', { ...(sg.settings || sg), staff_list_days: -1, oem_chase_part_days: 500 });
  ok(r.status === 422 && r.data.fields.staff_list_days && r.data.fields.oem_chase_part_days, 'impossible day counts refused');
  r = await owner('GET', '/api/reminders/preview');
  const grp = (r.data.oemGroups || []).find((g) => g.rmas.some((x) => x.id === ct.id));
  ok(r.status === 200 && grp && grp.rmas.find((x) => x.id === ct.id).kind === 'oem_part' && grp.rmas.find((x) => x.id === ct.id).days === 20 && grp.to.includes('tsc_rma@tscprinters.com'),
    'preview: OEM chaser for the part, to the OEM addresses', JSON.stringify(r.data.oemGroups));
  ok(r.data.stuck.some((x) => x.id === ct.id && /At OEM, part not back \(20 days\)/.test(x.kind)), 'preview: staff told the RMA is stuck', JSON.stringify(r.data.stuck).slice(0, 300));
  // OEM addresses per OEM win over the company ones.
  r = await owner('POST', '/api/masters/oems', { code: 'BADM', name: 'Bad mail OEM', chase_to: 'not-an-email' });
  ok(r.status === 422 && r.data.fields.chase_to, 'bad OEM reminder address refused');

  const res = await fetch(`${BASE}/__scheduled?cron=30+3+*+*+*`);
  if (res.status !== 200) {
    console.log('  (skipping the scheduled send: start the server with scripts/dev-test.sh --test-scheduled)');
  } else {
    const { spawn } = await import('node:child_process');
    const { readFileSync } = await import('node:fs');
    const OUT = '/tmp/smtp-mock-chase.json';
    const mock = spawn('node', ['scripts/smtp-mock.mjs', '2527', OUT], { stdio: 'ignore' });
    await new Promise((x) => setTimeout(x, 600));
    try {
      r = await owner('PUT', '/api/settings/mail-sender', { mode: 'own', provider: 'other', host: 'localhost', port: 2527, security: 'none', username: 'service@demo.example', password: 'good-app-pass', fromName: 'Infinite Solutions', fallback: false });
      await fetch(`${BASE}/__scheduled?cron=30+3+*+*+*`);
      let m = [];
      for (let i = 0; i < 40 && !m.some((x) => /Subject: Reminder:/.test(x.raw)); i++) { await new Promise((x) => setTimeout(x, 500)); m = JSON.parse(readFileSync(OUT, 'utf8')); }
      ok(m.some((x) => /need attention/.test(x.raw) && x.from === 'service@demo.example'), 'staff reminder also sent through the company mailbox');
      const ch = m.find((x) => /Subject: Reminder: 1 RMA pending/.test(x.raw));
      ok(ch && ch.rcpt.includes('tsc_rma@tscprinters.com') && ch.rcpt.includes('boss@demo.example') && /CH-RMA-1/.test(Buffer.from((ch.raw.split('Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n')[1] || '').split('\r\n--')[0].replace(/\s/g, ''), 'base64').toString()),
        'chaser sent to the OEM (with Always Bcc) through own mailbox, lists the OEM RMA', m.map((x) => x.raw.slice(0, 200)));
      r = await owner('GET', `/api/rma/${ct.id}`);
      ok(JSON.stringify(r.data).includes('OEM reminder sent'), 'RMA history shows the OEM reminder');
      r = await owner('GET', '/api/reminders/preview');
      ok(!(r.data.oemGroups || []).some((g) => g.rmas.some((x) => x.id === ct.id)), 'not chased again before 10 days');
      await fetch(`${BASE}/__scheduled?cron=30+3+*+*+*`);
      await new Promise((x) => setTimeout(x, 6000));
      m = JSON.parse(readFileSync(OUT, 'utf8'));
      ok(m.filter((x) => /Subject: Reminder:/.test(x.raw)).length === 1, 'second run the same day sends no second chaser');
    } finally {
      mock.kill();
      await owner('DELETE', '/api/settings/mail-sender');
    }
  }
  sg = (await owner('GET', '/api/settings')).data;
  await owner('POST', '/api/settings', { ...(sg.settings || sg), staff_stuck_days: 0, oem_chase_part_days: 0 });
}

// ---- Conversions: models, parts and serials picked from Zoho (stand-in Zoho server) ----
console.log('Conversions with Zoho items and serials');
{
  const { spawn } = await import('node:child_process');
  const zmock = spawn('node', ['scripts/zoho-mock.mjs', '8798'], { stdio: 'ignore' });
  await new Promise((x) => setTimeout(x, 600));
  try {
    r = await owner('GET', '/api/conversions/zoho/items?q=T6204e');
    ok(r.status === 422 && /not set up|not connected/i.test(r.data.error || ''), 'Zoho pickers explain when Zoho is not connected', JSON.stringify(r.data));
    r = await owner('POST', '/api/settings/zoho', { dc: 'local', org_id: '422206824', client_id: 'cid', client_secret: 'csecret' });
    r = await owner('POST', '/api/settings/zoho/connect', { grant_code: 'good-code' });
    ok(r.status === 200 && /Mock Org/.test(r.data.message || ''), 'Zoho connected (stand-in)', JSON.stringify(r.data).slice(0, 200));
    r = await owner('GET', '/api/conversions/zoho/items?q=T6204e');
    const t62 = (r.data.items || [])[0];
    ok(r.status === 200 && t62?.sku === 'T6E2X4-F100-00' && t62.serialTracked, 'printer model found in Zoho by name', JSON.stringify(r.data));
    r = await owner('GET', '/api/conversions/zoho/items?q=P220355');
    const head = (r.data.items || [])[0];
    ok(head?.id === '2001', 'part found in Zoho by part code');
    r = await owner('GET', `/api/conversions/zoho/serials?item=${t62.id}`);
    ok(r.status === 200 && r.data.serials.length === 3 && r.data.serials.every((x) => !x.used), 'printer serials in Zoho stock listed', JSON.stringify(r.data));
    r = await owner('GET', '/api/conversions/zoho/serials?item=9999');
    ok(r.status === 403 && /ZohoInventory\.items\.READ/.test(r.data.error || ''), 'missing Zoho permission explained', JSON.stringify(r.data));
    r = await owner('POST', '/api/conversions', { conversion: { done_date: '2026-11-28', types: ['Model change', 'Resolution change', 'RFID added'] }, printers: [
      { printer_sn: 'T6EV3422506097', model_from: 'T6204e', model_to: 'T6304e', from_item: { id: t62.id, sku: t62.sku, name: t62.name }, to_item: { id: '1002', sku: 'T6E3X4-F101-00', name: 'Printronix Barcode Printer T6304e with Peel-Off Kit' },
        parts: [{ action: 'REPLACED', part: 'Print head', old_sn: '1T264101886', old_spec: '200 dpi', new_sn: '1T264101836', new_spec: '300 dpi', new_item: { id: head.id, sku: head.sku, name: head.name } }] }] });
    const zc = r.data.conversion;
    ok(r.status === 200 && zc.printers[0].from_item_sku === 'T6E2X4-F100-00' && zc.printers[0].parts[0].new_item_sku === 'P220355-001', 'Zoho items saved with the conversion', JSON.stringify(r.data).slice(0, 300));
    r = await owner('GET', `/api/conversions/zoho/serials?item=${head.id}`);
    ok(/fitted in T6EV3422506097/.test(r.data.serials.find((x) => x.sn === '1T264101836')?.used || ''), 'serial already fitted is marked in the Zoho list');
    r = await owner('GET', `/api/conversions/zoho/serials?item=${t62.id}`);
    ok(/printer in CNV-/.test(r.data.serials.find((x) => x.sn === 'T6EV3422506097')?.used || ''), 'printer already converted is marked in the Zoho list');

    // Write-back to Zoho as an inventory adjustment
    const adjUrl = `/api/conversions/${zc.id}/zoho-adjustment`;
    r = await owner('POST', adjUrl, {});
    ok(r.status === 422 && /write-back is off/i.test(r.data.error || ''), 'Zoho write-back is off by default', JSON.stringify(r.data));
    r = await owner('PUT', '/api/settings/zoho-writeback', { mode: 'test', testOrg: '' });
    ok(r.status === 422, 'test mode needs a test organisation');
    r = await owner('PUT', '/api/settings/zoho-writeback', { mode: 'test', testOrg: '422206824' });
    ok(r.status === 422 && /different/i.test(r.data.error || ''), 'test organisation cannot be the live one');
    r = await owner('POST', '/api/settings/zoho-writeback/locations', { mode: 'test', testOrg: '923718536' });
    ok(r.status === 200 && r.data.locations[0]?.name === 'Main Warehouse', 'Zoho locations listed', JSON.stringify(r.data));
    r = await owner('PUT', '/api/settings/zoho-writeback', { mode: 'test', testOrg: '923718536', locationId: '501', locationName: 'Main Warehouse' });
    ok(r.status === 200 && r.data.mode === 'test', 'write-back set to test organisation', JSON.stringify(r.data));
    r = await owner('POST', adjUrl, {});
    ok(r.status === 200 && !r.data.ok && r.data.problems.some((p) => /removed: not linked/.test(p)), 'preview flags a removed part with no Zoho item', JSON.stringify(r.data).slice(0, 400));
    r = await owner('POST', adjUrl, { post: true });
    ok(r.status === 422, 'cannot create while the preview has problems');
    const p0 = zc.printers[0];
    r = await owner('POST', `/api/conversions/${zc.id}`, { conversion: { done_date: '2026-11-28', types: ['Model change', 'Resolution change'] }, printers: [
      { printer_sn: p0.printer_sn, model_from: 'T6204e', model_to: 'T6304e', from_item: { id: t62.id, sku: t62.sku, name: t62.name }, to_item: { id: '1002', sku: 'T6E3X4-F101-00', name: 'T6304e' },
        parts: [{ action: 'REPLACED', part: 'Print head', old_sn: '1T264101886', old_spec: '200 dpi', new_sn: '1T264101836', new_spec: '300 dpi', old_item: { id: '2003', sku: 'P220354-001', name: '203 dpi head' }, new_item: { id: head.id, sku: head.sku, name: head.name } }] }] });
    ok(r.status === 200, 'removed head linked to its Zoho item', JSON.stringify(r.data).slice(0, 200));
    r = await owner('POST', adjUrl, {});
    const pl = r.data;
    const line = (sku) => (pl.lines || []).find((l) => l.sku === sku);
    ok(r.status === 200 && pl.ok && pl.lines.length === 4 && line('T6E2X4-F100-00').qty === -1 && line('T6E3X4-F101-00').qty === 1
      && line('P220355-001').serials[0] === '1T264101836' && line('P220354-001').serials[0] === '1T264101886' && pl.reason === 'PRINTER CONVERTED', 'preview: old model out, new model in, fitted head out, removed head in', JSON.stringify(pl).slice(0, 600));
    r = await owner('POST', adjUrl, { edits: [{ liveItemId: '2003', sign: 'in', serials: 'A1, A2' }] });
    ok(!r.data.ok && r.data.problems.some((p) => /1 serials needed, 2 given/.test(p)), 'edited serial count must match');
    r = await owner('POST', adjUrl, { edits: [{ liveItemId: '1001', sign: 'out', serials: 'NOTINSTOCK1' }] });
    ok(!r.data.ok && r.data.problems.some((p) => /not in Zoho stock: NOTINSTOCK1/.test(p)), 'serial going out must be in Zoho stock');
    const zcount = async () => (await (await fetch('http://127.0.0.1:8798/__adjustments')).json()).adjustments.length;
    r = await owner('POST', adjUrl, { request: true });
    ok(r.status === 200 && r.data.conversion.zoho_req_at && r.data.conversion.zoho_req_by && !r.data.conversion.zoho_adj_id && await zcount() === 0, 'sent for approval: waiting, nothing in Zoho yet', JSON.stringify(r.data.conversion || r.data).slice(0, 300));
    r = await owner('GET', '/api/conversions');
    ok(r.data.rows.find((x) => x.id === zc.id)?.zoho_req_at, 'list shows it is waiting for approval');
    r = await owner('POST', adjUrl, {});
    ok(r.status === 200 && r.data.request && !r.data.request.changed && r.data.ok, 'approver sees the waiting lines, unchanged', JSON.stringify(r.data.request));
    r = await owner('POST', adjUrl, { cancel: true, note: 'wrong head' });
    ok(r.status === 200 && !r.data.conversion.zoho_req_at && r.data.conversion.zoho_rej_note === 'wrong head' && await zcount() === 0, 'rejected with a reason, nothing sent to Zoho');
    r = await owner('POST', adjUrl, { request: true });
    r = await owner('PUT', '/api/settings/zoho-writeback', { mode: 'live' });
    r = await owner('POST', adjUrl, { post: true, confirm: 'LIVE' });
    ok(r.status === 409 && /changed after/.test(r.data.error || '') && await zcount() === 0, 'approval refused when things changed after the request', JSON.stringify(r.data));
    r = await owner('PUT', '/api/settings/zoho-writeback', { mode: 'test', testOrg: '923718536', locationId: '501', locationName: 'Main Warehouse' });
    r = await owner('POST', adjUrl, { post: true });
    ok(r.status === 200 && r.data.adjustment?.id && r.data.conversion.zoho_adj_mode === 'test' && r.data.conversion.zoho_adj_org === '923718536' && r.data.conversion.zoho_adj_status === 'adjusted', 'Admin approved: adjustment sent to the test organisation', JSON.stringify(r.data).slice(0, 300));
    r = await owner('POST', adjUrl, { refresh: true });
    ok(r.status === 200 && r.data.conversion.zoho_adj_status === 'adjusted' && r.data.conversion.status !== 'FINISHED', 'status read back; test organisation does not finish the conversion', JSON.stringify(r.data.conversion || r.data).slice(0, 200));
    const adj = (await (await fetch('http://127.0.0.1:8798/__adjustments')).json()).adjustments.at(-1);
    ok(adj?.org === '923718536' && adj.body.reason === 'PRINTER CONVERTED' && adj.body.location_id === '501' && adj.body.line_items.length === 4
      && adj.body.line_items.some((l) => l.item_id === '1002' && l.quantity_adjusted === 1 && l.serial_numbers[0] === 'T6EV3422506097'), 'Zoho received the right lines', JSON.stringify(adj).slice(0, 500));
    r = await owner('POST', adjUrl, { post: true });
    ok(r.status === 409, 'only one adjustment per conversion');
    r = await owner('DELETE', `/api/conversions/${zc.id}`);
    ok(r.status === 409, 'conversion written to Zoho cannot be deleted');
    // Live books: draft → email sent → approved in Zoho = Finished
    r = await owner('PUT', '/api/settings/zoho-writeback', { mode: 'live' });
    r = await owner('POST', '/api/conversions', { conversion: { done_date: '2026-12-01', types: ['Model change'] }, printers: [
      { printer_sn: 'T6EV3422511084', model_from: 'T6204e', model_to: 'T6304e', from_item: { id: t62.id, sku: t62.sku, name: t62.name }, to_item: { id: '1002', sku: 'T6E3X4-F101-00', name: 'T6304e' }, parts: [] }] });
    const lc = r.data.conversion;
    const liveUrl = `/api/conversions/${lc.id}/zoho-adjustment`;
    r = await owner('POST', liveUrl, { request: true });
    ok(r.status === 200 && r.data.conversion.zoho_req_mode === 'live', 'live conversion sent for approval');
    r = await owner('POST', `/api/conversions/${lc.id}/email/own`, { to: 'oem@example.com', cc: '', subject: 'Printer T6204e Printer Converted to T6304e_T6EV3422511084' });
    ok(r.status === 409 && /waiting for an Admin/.test(r.data.error || ''), 'OEM email waits until the Zoho adjustment is in Zoho', JSON.stringify(r.data).slice(0, 200));
    r = await owner('GET', `/api/conversions/${lc.id}/email`);
    ok(/waiting for an Admin/.test(r.data.zohoBlock || ''), 'email form says why it waits');
    r = await owner('POST', liveUrl, { post: true });
    ok(r.status === 422 && /LIVE/.test(r.data.error || ''), 'live books need typing LIVE');
    r = await owner('POST', liveUrl, { post: true, confirm: 'LIVE' });
    ok(r.status === 200 && r.data.conversion.zoho_adj_mode === 'live' && r.data.check?.ok === true && r.data.conversion.zoho_chk_ok === '1', 'Admin approved in live books; adjustment read back and matches', JSON.stringify(r.data.check || r.data).slice(0, 300));
    r = await owner('POST', `/api/conversions/${lc.id}/email/own`, { to: 'oem@example.com', cc: '', subject: 'Printer T6204e Printer Converted to T6304e_T6EV3422511084' });
    ok(r.status === 200 && r.data.conversion.status === 'FINISHED' && r.data.conversion.finished_at, 'checked adjustment + OEM email = Finished', JSON.stringify(r.data.conversion || r.data).slice(0, 300));
    ok((await (await fetch('http://127.0.0.1:8798/__adjustments')).json()).adjustments.at(-1).org === '422206824', 'live adjustment went to the live organisation');
    r = await owner('GET', '/api/conversions');
    ok(r.data.rows.find((x) => x.id === lc.id)?.zoho_adj_status === 'adjusted', 'list shows the Zoho status');
    r = await owner('GET', `/api/conversions/${lc.id}/email`);
    ok(r.status === 200 && 'from' in r.data, 'email defaults say which mailbox sends', JSON.stringify(r.data).slice(0, 200));

    // Vendors straight from Zoho
    r = await owner('GET', '/api/conversions/zoho/vendors?q=printronix');
    const zv = (r.data.vendors || [])[0];
    ok(r.status === 200 && zv?.name === 'Printronix India Pvt Ltd' && zv.gstin === '29AABCP1234Q1Z2' && !zv.localId, 'vendors found in Zoho', JSON.stringify(r.data));
    r = await owner('POST', '/api/conversions/vendors/zoho', { zohoId: zv.id });
    const lv = r.data.vendor;
    ok(r.status === 200 && lv?.name === 'Printronix India Pvt Ltd' && lv.gstin === '29AABCP1234Q1Z2' && lv.contact_name === 'Anil Kumar' && lv.email === 'anil@printronix.example' && lv.zoho_id === '6020', 'Zoho vendor added with GSTIN, contact, email', JSON.stringify(r.data.vendor));
    r = await owner('POST', '/api/conversions/vendors/zoho', { zohoId: zv.id });
    ok(r.data.vendor.id === lv.id && r.data.vendors.filter((v) => v.name === lv.name).length === 1, 'picking it again links the same vendor');
    r = await owner('GET', '/api/conversions/zoho/vendors?q=printronix');
    ok(r.data.vendors[0].localId === lv.id, 'Zoho list shows it is already in Vendors');

    // Customer from Zoho; purchase bill (supplier, bill no., date) from the printer serial
    r = await owner('GET', '/api/conversions/zoho/customers?q=garments');
    ok(r.status === 200 && r.data.customers?.[0]?.name === 'Sample Garments LLP' && r.data.customers[0].gstin === '09AAAPX0001A1ZH', 'customers searched in Zoho', JSON.stringify(r.data).slice(0, 200));
    if (r.data.customers?.[0]) {
      const cd = await owner('GET', `/api/conversions/zoho/customers?id=${r.data.customers[0].id}`);
      ok(cd.status === 200 && cd.data.customer?.name, 'customer details from Zoho', JSON.stringify(cd.data).slice(0, 200));
    }
    r = await owner('GET', '/api/conversions/zoho/serial-bill?item=1001&sn=T6EV3422511084');
    ok(r.status === 200 && r.data.found && r.data.bill.billNumber === 'AISPL/0236' && r.data.bill.date === '2026-12-12' && r.data.vendor?.name === 'Printronix India Pvt Ltd' && r.data.vendor.zoho_id === '6020',
      'printer serial -> Zoho purchase bill, supplier linked from Zoho', JSON.stringify(r.data).slice(0, 300));
    r = await owner('GET', '/api/conversions/zoho/serial-bill?item=1001&sn=T6EV3422603072');
    ok(r.data.found && r.data.bill.billNumber === 'AISPL/0101', 'serials written as text on the bill also match');
    r = await owner('GET', '/api/conversions/zoho/serial-bill?item=1001&sn=NOTONABILL');
    ok(r.status === 200 && r.data.found === false, 'serial not on any bill (opening stock): found false');

    // Auto send: saved conversion goes to Zoho, is read back and compared
    r = await owner('PUT', '/api/settings/zoho-writeback', { mode: 'live', auto: true, autoUsers: [] });
    ok(r.status === 422 && /Choose who/.test(r.data.error || ''), 'auto send needs a list of users');
    r = await owner('PUT', '/api/settings/zoho-writeback', { mode: 'live', auto: true, autoUsers: ['*'] });
    ok(r.status === 200 && r.data.auto === true && r.data.autoUsers[0] === '*', 'auto send switched on for everyone', JSON.stringify(r.data));
    r = await owner('POST', '/api/conversions', { conversion: { done_date: '2026-12-02', types: ['Model change'] }, printers: [
      { printer_sn: 'T6EV3422603072', model_from: 'T6204e', model_to: 'T6304e', vendor_id: lv.id, from_item: { id: t62.id, sku: t62.sku, name: t62.name }, to_item: { id: '1002', sku: 'T6E3X4-F101-00', name: 'T6304e' }, parts: [] }] });
    const ac = r.data.conversion;
    ok(r.status === 200 && r.data.auto?.sent === true && r.data.auto.check?.ok === true && ac.zoho_adj_id && /\(auto\)/.test(ac.zoho_adj_by) && ac.zoho_chk_ok === '1' && ac.printers[0].vendor_name === 'Printronix India Pvt Ltd',
      'saved conversion sent to Zoho automatically and checked', JSON.stringify(r.data.auto || r.data).slice(0, 400));
    r = await owner('GET', `/api/conversions/${ac.id}/email`);
    ok(r.data.zohoBlock === null, 'OEM email allowed once the adjustment matches');
    await fetch(`http://127.0.0.1:8798/__tamper?id=${ac.zoho_adj_id}&sn=T6EV3422603072`);
    r = await owner('POST', `/api/conversions/${ac.id}/zoho-adjustment`, { verify: true });
    ok(r.status === 200 && r.data.ok === false && r.data.notes.some((n) => /TAMPERED1/.test(n)), 'cross-check catches a serial changed in Zoho', JSON.stringify(r.data));
    r = await owner('POST', `/api/conversions/${ac.id}/email/own`, { to: 'oem@example.com', cc: '', subject: 'x' });
    ok(r.status === 409 && /does not match/.test(r.data.error || ''), 'OEM email blocked while Zoho does not match');
    r = await owner('POST', '/api/conversions', { conversion: { done_date: '2026-12-03', types: ['Model change'] }, printers: [
      { printer_sn: 'NOTINZOHO99', model_from: 'T6204e', model_to: 'T6304e', from_item: { id: t62.id, sku: t62.sku, name: t62.name }, to_item: { id: '1002', sku: 'T6E3X4-F101-00', name: 'T6304e' }, parts: [] }] });
    ok(r.status === 200 && r.data.auto?.sent === false && r.data.auto.problems.some((p) => /not in Zoho stock/.test(p)) && !r.data.conversion.zoho_adj_id && r.data.conversion.zoho_auto_note, 'auto send stops (nothing sent) when a stock check fails', JSON.stringify(r.data.auto || r.data).slice(0, 300));
    r = await owner('PUT', '/api/settings/zoho-writeback', { mode: 'live', auto: true, autoUsers: ['nobody'] });
    r = await owner('POST', '/api/conversions', { conversion: { done_date: '2026-12-04', types: ['Model change'] }, printers: [
      { printer_sn: 'T6EV3422999999', model_from: 'T6204e', model_to: 'T6304e', from_item: { id: t62.id, sku: t62.sku, name: t62.name }, to_item: { id: '1002', sku: 'T6E3X4-F101-00', name: 'T6304e' }, parts: [] }] });
    ok(r.status === 200 && !r.data.auto && !r.data.conversion.zoho_adj_id, 'user not on the auto list: nothing sent');
    await owner('PUT', '/api/settings/zoho-writeback', { mode: 'off' });

    // Backup to Zoho WorkDrive: daily data ZIP + new photos, and a Sunday full copy
    r = await owner('GET', '/api/settings/workdrive');
    ok(r.status === 200 && r.data.on === false, 'WorkDrive backup is off by default');
    r = await owner('PUT', '/api/settings/workdrive', { on: true, folder: '' });
    ok(r.status === 422, 'WorkDrive backup needs a folder');
    r = await owner('PUT', '/api/settings/workdrive', { on: true, folder: 'https://workdrive.zoho.in/home/abc/privatespace/folders/WDROOTFOLDER01' });
    ok(r.status === 200 && r.data.on && r.data.folderId === 'WDROOTFOLDER01', 'WorkDrive folder taken from its link', JSON.stringify(r.data));
    r = await owner('POST', '/api/settings/workdrive/run', {});
    const wr = r.data.result || {};
    const nodes = (await (await fetch('http://127.0.0.1:8798/__workdrive')).json()).nodes;
    const nm = (id) => nodes.find((n) => n.id === id)?.name;
    const pathOf = (n) => { const p = []; let x = n; while (x) { p.unshift(x.name); x = nodes.find((y) => y.id === x.parent); } return p.join('/'); };
    const zipNode = nodes.find((n) => !n.folder && /^data-INF-\d{4}-\d{2}-\d{2}\.zip$/.test(n.name));
    ok(r.status === 200 && wr.ok && wr.dataZip && zipNode && /^TrackMyRMA Backup\/INF - Infinite Solutions\/Daily\/\d{4}-\d{2}-\d{2}\/data-INF/.test(pathOf(zipNode)), 'daily data ZIP in TrackMyRMA Backup/<company>/Daily/<date>', JSON.stringify(wr) + ' ' + (zipNode ? pathOf(zipNode) : 'no zip'));
    const photosUp = nodes.filter((n) => !n.folder && nm(n.parent) === 'Photos and PDFs');
    ok(wr.uploaded > 0 && photosUp.length === wr.uploaded, 'photos and PDFs copied into the dated folder', `${wr.uploaded} / ${photosUp.length}`);
    r = await owner('POST', '/api/settings/workdrive/run', {});
    ok(r.data.result.ok && r.data.result.uploaded === 0 && !r.data.result.dataZip, 'second run the same day copies nothing again (incremental)', JSON.stringify(r.data.result));
    // WorkDrive full: backup pauses, Admins are told (once a day), nothing is marked as copied
    r = await owner('POST', '/api/masters/customers', { name: 'Full Drive Test Ltd' });
    await fetch('http://127.0.0.1:8798/__workdrive?full=1');
    await owner('PUT', '/api/settings/workdrive', { on: true, folder: 'WDROOTFOLDER02' }); // new folder: everything goes again
    r = await owner('POST', '/api/settings/workdrive/run', {});
    ok(r.status === 200 && r.data.result.ok === false && r.data.result.full === true && r.data.result.alert === true && /storage is full/i.test(r.data.result.error), 'WorkDrive full: backup stops and the Admin alert is raised', JSON.stringify(r.data.result));
    r = await owner('POST', '/api/settings/workdrive/run', {});
    ok(r.data.result.full === true && !r.data.result.alert, 'storage-full email at most once a day');
    r = await owner('GET', '/api/settings/workdrive');
    ok(r.data.last?.full === true, 'settings page shows WorkDrive is full');
    await fetch('http://127.0.0.1:8798/__workdrive?full=0');
    await owner('PUT', '/api/settings/workdrive', { on: false, folder: 'WDROOTFOLDER01' });
  } finally { zmock.kill(); }
}

// ---- OEM case emails → RMA updates (Zoho Mail + IMAP stand-ins) ----
console.log('OEM case emails');
{
  const { spawn } = await import('node:child_process');
  const zm = spawn('node', ['scripts/zoho-mock.mjs', '8798'], { stdio: 'ignore' });
  const im = spawn('node', ['scripts/imap-mock.mjs', '2143'], { stdio: 'ignore' });
  await new Promise((x) => setTimeout(x, 700));
  try {
    r = await owner('POST', '/api/rma', { ticket: { ...base, printer_model: 'T6304e', printer_sn: 'T6EV3422333130', faulty_part: 'Head', faulty_part_sn: 'TPH-MAIL-1' } });
    const m1 = r.data.ticket;
    r = await owner('POST', '/api/rma', { ticket: { ...base, printer_model: 'DA310', printer_sn: 'DA326110054', faulty_part: 'Head', faulty_part_sn: 'TPH-MAIL-2' } });
    const m2 = r.data.ticket;
    ok(m1?.id && m2?.id, 'two RMAs waiting for TSC case emails', JSON.stringify(r.data).slice(0, 200));
    r = await owner('POST', '/api/rma', { ticket: { ...base, printer_model: 'T6304e', printer_sn: 'T6EV9990001', faulty_part: 'Head', faulty_part_sn: 'TPH-MAIL-3' } });
    const m3 = r.data.ticket;
    r = await owner('POST', '/api/rma', { ticket: { ...base, printer_model: 'T6304e', printer_sn: 'T6EV9990001', faulty_part: 'Head', faulty_part_sn: 'TPH-MAIL-4' } });
    const m4 = r.data.ticket;
    ok(m3?.id && m4?.id, 'two open head RMAs for one printer', JSON.stringify(r.data).slice(0, 200));
    r = await owner('GET', '/api/settings/oem-mail');
    ok(r.status === 200 && r.data.on === false && r.data.daysIndia === 6, 'OEM emails off by default, 6 days from India', JSON.stringify(r.data).slice(0, 300));
    const tsc = (r.data.oems || []).find((o) => /TSC/i.test(o.code));
    ok(!!tsc, 'TSC listed for its service provider', JSON.stringify(r.data.oems));
    r = await owner('PUT', '/api/settings/oem-mail', { on: true, zohoOn: true, zohoFolder: 'RMA Emails', imapOn: true, imap: { host: 'imappro.zoho.com', user: 'jagdish@demo.example', pass: 'wrong-pass', folder: 'INBOX' },
      senders: 'sfcustomeremail.com, tscprinters.com', daysIndia: 6, daysAbroad: '', notifyCustomer: true, providers: { [tsc.id]: 'R-Logic' } });
    ok(r.status === 200 && r.data.on && r.data.imapHasPass && r.data.oems.find((o) => o.id === tsc.id).rma_provider === 'R-Logic', 'settings saved: both mailboxes, TSC sends by R-Logic', JSON.stringify(r.data).slice(0, 300));
    r = await owner('POST', '/api/oem-mail/check', {});
    ok(r.status === 200 && r.data.problems.some((p) => /did not accept the login/.test(p)) && r.data.updated >= 1, 'wrong mailbox password reported; Zoho mailbox still read', JSON.stringify(r.data));
    let t1 = (await owner('GET', `/api/rma/${m1.id}`)).data.ticket;
    ok(t1.oem_rma_number === '00774634' && t1.status === 'OEM_PART_SHIPPED' && t1.oem_ship_via === 'R-Logic', 'case number → OEM RMA #; "arrange by R-Logic" → part on the way', JSON.stringify(t1).slice(0, 300));
    let t2 = (await owner('GET', `/api/rma/${m2.id}`)).data.ticket;
    ok(t2.oem_rma_number === '00770681' && t2.status === 'OEM_PART_SHIPPED' && t2.oem_ship_via === 'FedEx' && t2.oem_awb === '860165053733' && /-12-10$/.test(t2.oem_ship_date || '') && /-12-16$/.test(t2.oem_eta || ''),
      'FedEx + AWB + dispatch date read; expected = +6 days', JSON.stringify(t2).slice(0, 400));
    // Re-use the app password already saved for the Sending mailbox (same address)
    r = await owner('PUT', '/api/settings/mail-sender', { mode: 'own', provider: 'other', host: 'localhost', port: 2526, security: 'none', username: 'jagdish@demo.example', password: 'good-app-pass', fromName: 'Sharma Printer Care', fallback: false });
    ok(r.status === 200, 'sending mailbox set to jagdish@', JSON.stringify(r.data).slice(0, 200));
    r = await owner('PUT', '/api/settings/oem-mail', { on: true, zohoOn: true, zohoFolder: 'RMA Emails', imapOn: true, imapUseSender: true, imap: { host: 'imappro.zoho.com', user: 'jagdish@demo.example', folder: 'INBOX' },
      senders: 'sfcustomeremail.com, tscprinters.com', daysIndia: 6, daysAbroad: '', notifyCustomer: true, providers: { [tsc.id]: 'R-Logic' } });
    ok(r.data.imapUseSender === true && r.data.senderUser === 'jagdish@demo.example', 'reader uses the Sending mailbox password', JSON.stringify(r.data).slice(0, 300));
    r = await owner('POST', '/api/oem-mail/check', {});
    ok(r.status === 200 && !r.data.problems.length && r.data.read === 2, 'jagdish@ mailbox read over IMAP (only new emails)', JSON.stringify(r.data));
    r = await owner('GET', '/api/oem-mail/log');
    const log = r.data.rows;
    ok(log.some((x) => x.result === 'no match' && x.case_no === '00779999') && log.some((x) => x.result === 'updated' && x.ticket_no === m2.ticket_no) && !log.some((x) => /Price list/.test(x.subject)),
      'email log: updates, unmatched case, unrelated email ignored', JSON.stringify(log.map((x) => [x.subject, x.result, x.detail])));
    r = await owner('POST', '/api/oem-mail/check', {});
    ok(r.data.read === 0, 'emails are read only once');
    r = await owner('POST', `/api/rma/${m2.id}/action`, { action: 'goods_received', data: { received_part_sn: 'TPH-NEW-2' } });
    ok(r.status === 200 && r.data.ticket.status === 'GOODS_RECEIVED_FROM_OEM', 'part on the way → received from OEM as usual', JSON.stringify(r.data).slice(0, 200));
    r = await owner('POST', `/api/rma/${m1.id}/action`, { action: 'oem_shipped', data: { oem_ship_via: 'R-Logic', oem_awb: 'RL 12345', oem_eta: '2026-12-22' } });
    ok(r.status === 200 && r.data.ticket.oem_awb === 'RL12345' && r.data.ticket.oem_eta === '2026-12-22', 'shipping details can be added by hand', JSON.stringify(r.data).slice(0, 200));
    // Two open RMAs for one printer: the email waits until a person chooses
    const amb = log.find((x) => x.case_no === '00788888');
    ok(amb?.result === 'check' && amb.choices.length === 2 && amb.choices.every((c) => [m3.id, m4.id].includes(c.id)), 'unclear email: both RMAs offered to choose from', JSON.stringify(amb));
    r = await owner('POST', '/api/oem-mail/assign', { key: amb.key, ticketId: m1.id });
    ok(r.status === 422 && /not T6EV9990001/.test(r.data.error || ''), 'cannot apply to an RMA of another printer', JSON.stringify(r.data));
    // m4 already carries another OEM RMA #: choosing it for this email replaces the number (old one kept in history)
    r = await owner('POST', `/api/rma/${m4.id}/action`, { action: 'oem_rma', data: { oem_rma_number: '42' } });
    ok(r.status === 200 && r.data.ticket.oem_rma_number === '42', 'm4 given another OEM RMA #', JSON.stringify(r.data).slice(0, 200));
    r = await owner('POST', '/api/oem-mail/assign', { key: amb.key, ticketId: m4.id });
    ok(r.status === 200 && r.data.rows.find((x) => x.key === amb.key)?.result === 'updated', 'chosen RMA updated from the log', JSON.stringify(r.data.rows?.find((x) => x.key === amb.key)));
    const t4 = (await owner('GET', `/api/rma/${m4.id}`)).data.ticket;
    ok(t4.oem_rma_number === '00788888' && t4.status === 'OEM_PART_SHIPPED' && t4.oem_ship_via === 'R-Logic', 'case and R-Logic applied to the chosen RMA', JSON.stringify(t4).slice(0, 200));
    r = await owner('POST', '/api/oem-mail/assign', { key: amb.key, ticketId: m3.id });
    ok(r.status === 409, 'an applied email cannot be applied again');
    const ev4 = (await owner('GET', `/api/rma/${m4.id}`)).data;
    ok(JSON.stringify(ev4).includes('42 → 00788888'), 'replaced OEM RMA # kept in the history', JSON.stringify(ev4.events || ev4).slice(0, 300));
    // An RMA saved with the case number without leading zeros (779999) matches the email's case 00779999
    r = await owner('POST', '/api/rma', { ticket: { ...base, printer_model: 'TE210', printer_sn: 'TEBT9999XX', faulty_part: 'Head', faulty_part_sn: 'TPH-MAIL-5' } });
    const m5 = r.data.ticket;
    r = await owner('POST', `/api/rma/${m5.id}/action`, { action: 'oem_rma', data: { oem_rma_number: '779999' } });
    ok(r.status === 200 && r.data.ticket.oem_rma_number === '779999', 'RMA saved with case number without zeros', JSON.stringify(r.data).slice(0, 200));
    r = await owner('GET', '/api/oem-mail/log');
    const z = r.data.rows.find((x) => x.case_no === '00779999');
    ok(z && !['check', 'no match'].includes(z.result) && z.ticket_id === m5.id && !z.choices.length, 'waiting email re-checked: 779999 = 00779999, nothing left to choose', JSON.stringify(z));
    ok((await owner('GET', `/api/rma/${m5.id}`)).data.ticket.oem_rma_number === '779999', 'zeros-only difference does not change the saved number');
    r = await owner('GET', '/api/oem-mail/status');
    ok(r.status === 200 && r.data.last?.at, 'staff page status (last check) available');
    r = await owner('GET', '/api/settings');
    ok(r.data.oem_mail === true, 'menu shows OEM emails while reading is on', JSON.stringify(r.data).slice(0, 100));
    r = await owner('PUT', '/api/settings/oem-mail', { on: false, zohoOn: true, zohoFolder: 'RMA Emails', imapOn: false, imap: { host: 'imappro.zoho.com', user: 'jagdish@demo.example', folder: 'INBOX' }, daysIndia: 6, daysAbroad: '' });
    ok(r.data.on === false, 'turned off again');
    // Delivery challans → RMAs (off by default; preview changes nothing; undo)
    r = await owner('GET', '/api/settings/dc-read');
    ok(r.status === 200 && r.data.on === false, 'challan reading is off by default', JSON.stringify(r.data));
    r = await owner('PUT', '/api/settings/dc-read', { on: false, notifyTo: 'not-an-email' });
    ok(r.status === 422, 'bad notify address refused');
    await fetch(`${BASE}/__scheduled?cron=0+3+*+*+*`); await new Promise((x) => setTimeout(x, 1200));
    ok((await owner('GET', `/api/rma/${t1.id}`)).data.ticket.status === 'OEM_PART_SHIPPED', 'switched off: the 8:30 run changes nothing');
    r = await owner('POST', '/api/oem-mail/dc-read', { preview: true, days: 10 });
    const pv = r.data;
    ok(r.status === 200 && pv.preview && pv.rows.some((x) => x.caseNo === '774634' && x.result === 'closed') && pv.rows.some((x) => x.caseNo === '770681'),
      'preview: both RMA numbers on the DC found; the one with the new head would close', JSON.stringify(pv).slice(0, 600));
    ok(pv.rows.some((x) => x.dc === 'DC-TEST-0002' && x.result === 'check') && !pv.rows.some((x) => x.dc === 'DC-TEST-0003'), 'DC without RMA numbers flagged; draft DC ignored');
    let tt = (await owner('GET', `/api/rma/${t1.id}`)).data.ticket;
    ok(tt.status === 'OEM_PART_SHIPPED' && !tt.challan_number, 'preview changed nothing', JSON.stringify(tt).slice(0, 200));
    ok((await owner('GET', '/api/auto-changes')).data.rows.length === 0, 'preview left no undo entries');
    r = await owner('POST', '/api/oem-mail/dc-read', { days: 10 });
    tt = (await owner('GET', `/api/rma/${t1.id}`)).data.ticket;
    ok(r.status === 200 && ['CLOSED', 'CLOSED_RETURNED'].includes(tt.status) && tt.challan_number === 'DC-TEST-0001' && /5TDCTEST1/.test(tt.received_part_sn || '') && /Blue Dart/.test(tt.dispatch_docket || ''),
      'read now: received with the new head, dispatched on the DC (courier from reference), closed', JSON.stringify(tt).slice(0, 400));
    r = await owner('GET', '/api/auto-changes');
    const ac = r.data.rows.find((x) => x.ticket_id === t1.id);
    ok(ac && !ac.undone_at, 'automatic change listed', JSON.stringify(r.data.rows).slice(0, 300));
    r = await owner('POST', `/api/auto-changes/${ac.id}/undo`, {});
    tt = (await owner('GET', `/api/rma/${t1.id}`)).data.ticket;
    ok(r.status === 200 && tt.status === 'OEM_PART_SHIPPED' && !tt.challan_number, 'undo puts the RMA back', JSON.stringify({ r: r.data, s: tt.status }).slice(0, 300));
    r = await owner('POST', `/api/auto-changes/${ac.id}/undo`, {});
    ok(r.status === 409, 'cannot undo twice');
    // Daily automation report (off by default)
    await owner('DELETE', '/api/settings/mail-sender');
    r = await owner('GET', '/api/settings/digest');
    ok(r.status === 200 && r.data.on === false, 'daily report off by default');
    r = await owner('PUT', '/api/settings/digest', { on: true, to: '' });
    ok(r.status === 422, 'report on needs an address');
    r = await owner('PUT', '/api/settings/digest', { on: true, to: 'sanjay@demo.example, jagdish@demo.example' });
    ok(r.status === 200 && r.data.to.length === 2, 'report recipients saved', JSON.stringify(r.data));
    r = await owner('POST', '/api/settings/digest/test', {});
    ok(r.status === 200 && r.data.sent + (r.data.errors || []).length === 2, 'test report goes to both (sent, or the local mail error shown)', JSON.stringify(r.data));
    r = await owner('GET', '/api/settings/digest');
    ok(r.data.last?.at > 0, 'report send recorded', JSON.stringify(r.data.last));
    await owner('PUT', '/api/settings/digest', { on: false, to: 'sanjay@demo.example, jagdish@demo.example' });
    await owner('DELETE', '/api/settings/mail-sender');
  } finally { zm.kill(); im.kill(); }
}

// ---- Standard warranty from Zoho sales invoices + Zoho customers ----
console.log('Standard warranty');
{
  const { spawn } = await import('node:child_process');
  const zm = spawn('node', ['scripts/zoho-mock.mjs', '8798'], { stdio: 'ignore' });
  await new Promise((x) => setTimeout(x, 700));
  try {
    const mk = (sn, part, extra = {}) => owner('POST', '/api/rma', { ticket: { ...base, printer_sn: sn, faulty_part: part, faulty_part_sn: `P-${sn}-${part.slice(0, 3)}`, ...extra } });
    r = await owner('GET', '/api/settings/warranty');
    ok(r.status === 200 && r.data.on === false && r.data.rules.printerMonths === 12 && r.data.rules.headKm === 25, 'standard warranty off by default; 12 months, head 25 km', JSON.stringify(r.data));
    r = await mk('WARROLD01', 'Main board');
    ok(r.status === 200, 'while off, RMAs are raised as before', JSON.stringify(r.data).slice(0, 200));
    r = await owner('PUT', '/api/settings/warranty', { on: true, rules: { printerMonths: 12, bluebirdMonths: 12, headMonths: 12, headKm: 25, platenKm: 25, adaptorMonths: 3 } });
    ok(r.data.on === true, 'turned on');
    r = await owner('GET', '/api/settings');
    ok(r.data.warranty_on === true, 'RMA form knows the warranty check is on');
    r = await owner('POST', '/api/warranty/sync', {});
    ok(r.status === 200 && r.data.invoices === 2 && r.data.serials === 5 && r.data.finished, 'sales invoices of the last 13 months read from Zoho: serials on invoice lines', JSON.stringify(r.data));
    r = await owner('POST', '/api/warranty/sync', {});
    ok(r.data.invoices === 0, 'invoices are read once');
    await fetch(`${BASE}/__scheduled?cron=30+2+*+*+*`); await new Promise((x) => setTimeout(x, 1500));
    r = await owner('GET', '/api/settings/warranty');
    ok(r.data.last?.by === 'schedule' && r.data.last.finished, 'daily 8 am invoice read runs on its own', JSON.stringify(r.data.last));
    r = await owner('GET', '/api/warranty/check?sn=WARR0001&part=Head&tph=12000');
    ok(r.data.found && r.data.cover.ok && r.data.sale.invoice_no === 'IS-GST-2627-0101' && r.data.sale.customer_name === 'Sharma Printer Care', 'head at 12 km within a year: covered', JSON.stringify(r.data));
    r = await owner('GET', '/api/warranty/check?sn=WARR0001&part=Head&tph=30000');
    ok(r.data.found && !r.data.cover.ok && /30\.0 km/.test(r.data.cover.reasons.join(' ')), 'head over 25 km: not covered');
    r = await owner('GET', '/api/warranty/check?sn=WARR0001&part=Head');
    ok(!r.data.cover.ok && /TPH mileage/.test(r.data.cover.reasons.join(' ')), 'head needs the TPH mileage');
    // Spare print head (the head's own serial on a sales invoice): 3 months or 25 km, whichever is earlier
    r = await owner('GET', '/api/warranty/check?sn=WARRLATE1&part=Head&psn=TPHSPARE2&tph=10000');
    ok(r.data.found && r.data.spareHead && r.data.cover.ok && /Spare print head: 25 km or 3 months/.test(r.data.cover.rule), 'spare head sold 40 days ago, 10 km: covered', JSON.stringify(r.data));
    r = await owner('GET', '/api/warranty/check?sn=WARRLATE1&part=Head&psn=TPHSPARE2&tph=26000');
    ok(r.data.spareHead && !r.data.cover.ok && /spare head warranty covers up to 25 km/.test(r.data.cover.reasons.join(' ')), 'spare head over 25 km: not covered', JSON.stringify(r.data));
    r = await owner('GET', '/api/warranty/check?sn=WARR0002&part=Head&psn=TPHSPARE1&tph=5000');
    ok(r.data.spareHead && !r.data.cover.ok && /ended/.test(r.data.cover.reasons.join(' ')), 'spare head sold 100 days ago: past 3 months, not covered (printer still in its year)', JSON.stringify(r.data));
    r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'WARR0002', faulty_part: 'Head', faulty_part_sn: 'TPHSPARE1', tph_mileage: 5000 } });
    ok(r.status === 409 && /spare print head out of warranty/.test(r.data.error || ''), 'RMA for an expired spare head is blocked', JSON.stringify(r.data));
    // Invoice terms & conditions (off by default)
    r = await owner('GET', '/api/warranty/check?sn=WARR0001&part=Head&tph=5000&hd=1');
    ok(r.data.cover.ok && !r.data.terms, 'terms checks off by default: ticks change nothing', JSON.stringify(r.data));
    r = await owner('PUT', '/api/settings/warranty', { on: true, terms: true, rules: { printerMonths: 12, bluebirdMonths: 12, headMonths: 12, headKm: 25, platenKm: 25, adaptorMonths: 3, spareHeadMonths: 3, spareHeadKm: 25 } });
    ok(r.data.terms === true, 'terms checks turned on', JSON.stringify(r.data).slice(0, 200));
    r = await owner('GET', '/api/warranty/check?sn=WARR0001&part=Head&tph=5000&hd=1');
    ok(r.data.terms && !r.data.cover.ok && /white spots/.test(r.data.cover.reasons.join(' ')), 'head with white spots / scratches: not covered', JSON.stringify(r.data));
    r = await owner('GET', '/api/warranty/check?sn=WARR0001&part=Main%20board&opened=1');
    ok(!r.data.cover.ok && /unauthorised/.test(r.data.cover.reasons.join(' ')), 'printer opened by an unauthorised company: void', JSON.stringify(r.data));
    r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'WARR0001', faulty_part: 'Main board', faulty_part_sn: 'MB-TC-1', tc_label: 1 } });
    ok(r.status === 409 && /serial number label/.test(r.data.error || ''), 'serial label missing: RMA blocked', JSON.stringify(r.data));
    r = await mk('WARR0002', 'Main board');
    ok(r.status === 200 && r.data.ticket.cover_type === 'standard' && r.data.ticket.tc_opened === 0, 'terms answered "no": RMA raised and answers recorded', JSON.stringify(r.data).slice(0, 300));
    const tl = (await owner("GET", `/api/rma/${r.data.ticket.id}/track`)).data;
    {
      const tv = await (await fetch(`${BASE}/api/track/${tl.token}`)).json().catch(() => ({}));
      ok(/manufacturing defects only/.test(tv.terms || JSON.stringify(tv)), 'customer status page shows the warranty terms line', JSON.stringify(tv).slice(0, 300));
    }
    await owner('PUT', '/api/settings/warranty', { on: true, terms: false, rules: { printerMonths: 12, bluebirdMonths: 12, headMonths: 12, headKm: 25, platenKm: 25, adaptorMonths: 3, spareHeadMonths: 3, spareHeadKm: 25 } });
    r = await mk('WARR0002', 'Cutter');
    ok(r.status === 200 && r.data.ticket.cover_type === 'standard' && r.data.ticket.warranty_invoice_no === 'IS-GST-2627-0101' && r.data.ticket.warranty_end, 'RMA under standard warranty records invoice and end date', JSON.stringify(r.data).slice(0, 300));
    r = await mk('WARROLD01', 'Cutter');
    ok(r.status === 409, 'sold 500 days ago (older than the first read): blocked until the invoice is checked', JSON.stringify(r.data));
    r = await owner('GET', '/api/warranty/check?sn=WARROLD01&part=Cutter&invoice=IS-GST-2526-0900');
    ok(r.data.found && !r.data.cover.ok && /ended on/.test(r.data.cover.reasons[0] || ''), 'its invoice shows the warranty ended', JSON.stringify(r.data));
    r = await mk('WARROLD01', 'Cutter');
    ok(r.status === 409 && /ended on/.test(r.data.error || ''), 'out of warranty: RMA blocked', JSON.stringify(r.data));
    r = await mk('BBEF5010001', 'Display', { printer_model: 'EF501', physical_damage: 1 });
    ok(r.status === 409 && /Breakage/.test(r.data.error || ''), 'BlueBird with breakage: blocked', JSON.stringify(r.data));
    r = await mk('BBEF5010001', 'Display', { printer_model: 'EF501' });
    ok(r.status === 200 && r.data.ticket.cover_type === 'standard', 'BlueBird without breakage: covered', JSON.stringify(r.data).slice(0, 200));
    r = await mk('WARRLATE1', 'Main board');
    ok(r.status === 409 && /Zoho sales invoices/.test(r.data.error || ''), 'serial not yet in the register: blocked with a hint', JSON.stringify(r.data));
    r = await owner('GET', '/api/warranty/check?sn=WARRLATE1&part=Main%20board&invoice=IS-GST-2627-0103');
    ok(r.data.found && r.data.cover.ok, 'invoice number typed: invoice read from Zoho, covered', JSON.stringify(r.data));
    r = await mk('WARRLATE1', 'Main board');
    ok(r.status === 200, 'then the RMA can be raised');
    r = await owner('GET', '/api/warranty/check?sn=WARRLATE1&invoice=IS-GST-2627-0101');
    ok(r.data.found, 'register remembers it');
    r = await owner('GET', '/api/warranty/check?sn=NOPE123&invoice=IS-GST-2627-0101');
    ok(!r.data.found && /does not list serial/.test(r.data.problem || ''), 'invoice without that serial explained');
    r = await owner('GET', '/api/zoho/customers?q=verma');
    ok(r.status === 200 && r.data.customers.length === 1 && r.data.customers[0].id === '6002', 'customers searched in Zoho', JSON.stringify(r.data));
    r = await owner('POST', '/api/zoho/customers/import', { id: '6002' });
    ok(r.status === 200 && !r.data.existed && r.data.customer.name === 'Verma Retail Pvt Ltd' && r.data.customer.gstin === '07ABCDE1234F1Z5' && r.data.customer.email === 'ravi@verma.example', 'Zoho customer added to the customer list', JSON.stringify(r.data));
    r = await owner('POST', '/api/zoho/customers/import', { id: '6002' });
    ok(r.data.existed === true, 'already in the list: not added twice');
    const vcust = r.data.customer;
    r = await owner('GET', `/api/warranty/customer-devices?customer=${vcust.id}`);
    ok(r.status === 200 && r.data.zohoFound && r.data.devices.some((d) => d.serial === 'BBEF5010001' && d.bluebird && d.invoice_date) && r.data.devices.some((d) => d.serial === 'WARRLATE1'),
      "customer's purchases from Zoho: serial, item, invoice date; BlueBird marked", JSON.stringify(r.data));
    r = await owner('GET', '/api/warranty/check?sn=BBEF5010001&part=Display');
    ok(r.data.customer?.name === 'Verma Retail Pvt Ltd' && r.data.cover.bluebird, 'invoice customer matched to the customer list; BlueBird recognised', JSON.stringify(r.data));
    r = await owner('PUT', '/api/settings/warranty', { on: false, rules: { printerMonths: 12, bluebirdMonths: 12, headMonths: 12, headKm: 25, platenKm: 25, adaptorMonths: 3 } });
    ok(r.data.on === false, 'turned off again');
  } finally { zm.kill(); }
}

// ---- Care pack import ----
console.log('Care pack import');
{
  const rows = [
    { _row: 2, invoice_number: 'DEMO/INV/0001', customer_name: 'Import Test Co', printer_model: 'TE210', care_pack_type: '2 Year Care Pack', serial_number: 'CPIMP0001', warranty_end: '31-12-2027' },
    { _row: 3, invoice_number: 'DEMO/INV/0001', customer_name: 'Import Test Co', printer_model: 'TE210', care_pack_type: '2 Year Care Pack', serial_number: 'CPIMP0002', warranty_end: '2027-12-31' },
    { _row: 4, invoice_number: 'DEMO/INV/0002', customer_name: 'Import Test Co', printer_model: 'T6304e', care_pack_type: '3 Year Care Pack', serial_number: 'CPIMP0003', warranty_end: '15-Mar-2028' },
    { _row: 5, invoice_number: 'DEMO/INV/0002', serial_number: 'CPIMP0004', warranty_end: 'soon' },
  ];
  r = await owner('POST', '/api/import/carepacks', { rows, dryRun: true });
  ok(r.status === 200 && r.data.invoices === 2 && r.data.devices === 3 && r.data.errors === 1, 'care pack import check: 2 invoices, 3 serials, bad date reported', JSON.stringify(r.data));
  r = await owner('POST', '/api/import/carepacks', { rows });
  ok(r.status === 200 && r.data.devices === 3, 'care packs imported', JSON.stringify(r.data));
  r = await owner('POST', '/api/import/carepacks', { rows });
  ok(r.data.devices === 0 && r.data.duplicates === 3, 'importing again skips the same serials', JSON.stringify(r.data));
  r = await owner('GET', '/api/carepack/registry?q=CPIMP');
  ok(r.data.length === 3 && r.data.some((x) => x.serial_number === 'CPIMP0003' && x.warranty_end === '2028-03-15'), 'imported serials in the care pack register', JSON.stringify(r.data).slice(0, 300));
  r = await ravi('POST', '/api/import/carepacks', { rows });
  ok(r.status === 403 || r.status === 401, 'care pack import is for Admins and Managers');
}

// ---- Customer repair page (public) ----
console.log('Customer repair page');
{
  const pub = client('Customer phone');
  r = await pub('GET', '/api/repair/info');
  ok(r.status === 200 && r.data.open === false, 'repair page closed by default (no add-on, nothing on the main screen)', JSON.stringify(r.data));
  r = await pub('POST', '/api/repair/code', { email: 'buyer@cust.example' });
  ok(r.status === 404, 'closed page refuses codes');
  r = await owner('GET', '/api/settings/repair');
  ok(r.status === 200 && r.data.allowed === false, 'not in the plan: Admin sees it is an add-on');
  r = await owner('PUT', '/api/settings/repair', { on: true, notify: 'a@b.example' });
  ok(r.status === 403, 'cannot open the page without the add-on');
  // Operator adds the add-on and sets the main screen company
  const cos = (await opc('GET', '/api/console/companies')).data.companies;
  const inf = cos.find((c) => c.code === 'INF');
  r = await opc('POST', `/api/console/companies/${inf.id}`, { name: inf.name, ticketPrefix: inf.ticketPrefix, maxUsers: inf.maxUsers, maxConcurrent: inf.maxConcurrent,
    validUntil: inf.validUntil || null, idleMinutes: inf.idleMinutes, emailDomains: inf.emailDomains, contactEmail: inf.contactEmail, modules: [...inf.modules, 'repair'] });
  ok(r.status === 200 && r.data.company?.modules?.includes('repair') !== false, 'operator adds the repair add-on', JSON.stringify(r.data).slice(0, 200));
  r = await opc('POST', '/api/console/look', { repairMain: inf.id });
  ok(r.status === 200 && r.data.repairMain === inf.id, 'operator puts INF on the main screen', JSON.stringify(r.data));
  r = await pub('GET', '/api/repair/info');
  ok(r.data.open === false, 'still closed until the company opens it');
  // The owner's session must pick up the new module: sign in again is not needed for the check below (server reads modules per session)
  r = await owner('GET', '/api/settings/repair');
  const allowedNow = r.data.allowed;
  r = await owner('PUT', '/api/settings/repair', { on: true, notify: '' });
  ok(!allowedNow || r.status === 422, 'opening needs an address for the copies', JSON.stringify(r.data));
  r = await owner('PUT', '/api/settings/repair', { on: true, notify: 'sanjay@demo.example', fee: 101, upi: '' });
  ok(r.status === 422 && r.data.fields?.upi, 'a fee needs a UPI ID', JSON.stringify(r.data));
  r = await owner('PUT', '/api/settings/repair', { on: true, notify: 'sanjay@demo.example', fee: 101, upi: 'not a upi' });
  ok(r.status === 422 && r.data.fields?.upi, 'bad UPI ID refused');
  r = await owner('PUT', '/api/settings/repair', { on: true, notify: 'sanjay@demo.example, jagdish@demo.example', promo: 'Need spares? Visit our website.', fee: 100, upi: 'infinite.test@okbank', payee: 'Infinite Solutions', verify: true });
  ok(r.status === 200 && r.data.on === true && r.data.notify.length === 2 && r.data.fee === 100 && r.data.gst === 18, 'Admin opens the repair page with a ₹100 + 18% GST fee', JSON.stringify(r.data));
  r = await pub('GET', '/api/repair/info');
  ok(r.data.open === true && r.data.companyName && r.data.fee === 100 && r.data.gst === 18 && r.data.upi === 'infinite.test@okbank' && /adjustable/.test(r.data.feeNote || ''), 'main screen /repair now open, fee and UPI ID shown', JSON.stringify(r.data));
  ok(r.data.signInCard === true, 'sign-in card shown: company picked in the console');
  r = await pub('GET', '/api/repair/info?c=inf');
  ok(r.data.open === true && !r.data.signInCard, '/repair/inf open too, no sign-in card for a direct link');
  r = await pub('GET', '/api/repair/info?c=scp');
  ok(r.data.open === false, 'a company without the add-on stays closed');
  // Email code
  r = await pub('POST', '/api/repair/code', { email: 'not-an-email' });
  ok(r.status === 422, 'bad email refused');
  r = await pub('POST', '/api/repair/code', { email: 'Buyer@Cust.example' });
  ok(r.status === 200 && /^\d{6}$/.test(r.data.devCode || ''), 'code sent', JSON.stringify(r.data));
  const code = r.data.devCode;
  r = await pub('POST', '/api/repair/code', { email: 'buyer@cust.example' });
  ok(r.status === 429, 'second code within a minute refused');
  r = await pub('POST', '/api/repair/start', { email: 'buyer@cust.example', code: '000000', name: 'Rakesh', phone: '9876543210' });
  ok(r.status === 422 && r.data.fields?.code, 'wrong code refused');
  r = await pub('POST', '/api/repair/start', { email: 'buyer@cust.example', code, name: 'Rakesh', phone: '98' });
  ok(r.status === 422 && r.data.fields?.phone, 'mobile needed');
  r = await pub('POST', '/api/repair/start', { email: 'buyer@cust.example', code, name: 'Rakesh Kumar', phone: '+91 98765 43210', company: 'holo', problem: 'White lines on labels' });
  ok(r.status === 200 && r.data.token, 'email confirmed, session started', JSON.stringify(r.data));
  const tok = r.data.token;
  const H = { 'X-Repair-Token': tok };
  r = await pub('POST', '/api/repair/start', { email: 'buyer@cust.example', code, name: 'Rakesh', phone: '9876543210' });
  ok(r.status === 422, 'a code works once');
  // Serial-first flow: serial + email -> code -> printer checked; company filled only for that customer's email
  r = await owner('POST', '/api/masters/customers', { name: 'Import Test Co', city: 'Noida', email: 'stores@importtest.example', contact_name: 'Meena', phone: '9811122233' });
  ok(r.status === 200 || r.status === 201, 'customer with email for the prefill test', JSON.stringify(r.data).slice(0, 200));
  await new Promise((res) => setTimeout(res, 61000));
  r = await pub('POST', '/api/repair/code', { serial: 'x', email: 'other@gmail.com' });
  ok(r.status === 422 && r.data.fields?.serial, 'serial needed before the code');
  r = await pub('POST', '/api/repair/code', { serial: 'CPIMP0001', email: 'other@gmail.com' });
  const c2 = r.data.devCode;
  r = await pub('POST', '/api/repair/start', { serial: 'CPIMP0001', email: 'other@gmail.com', code: c2 });
  ok(r.status === 200 && r.data.token && r.data.cover?.kind === 'covered' && r.data.prefill?.company === 'Import Test Co' && !r.data.prefill.phone && !r.data.prefill.contact,
    'other email: printer found, company filled, contact phone kept private', JSON.stringify(r.data));
  const t2 = r.data.token;
  r = await pub('POST', '/api/repair/submit', { items: [{ group: 'g', serial: 'CPIMP0001' }] }, { headers: { 'X-Repair-Token': t2 } });
  ok(r.status === 422 && /name and mobile/.test(r.data.fields?.items || ''), 'name and mobile needed before sending');
  r = await pub('POST', '/api/repair/profile', { name: 'Om', phone: '12' }, { headers: { 'X-Repair-Token': t2 } });
  ok(r.status === 422 && r.data.fields?.phone, 'profile checks the mobile');
  r = await pub('POST', '/api/repair/profile', { name: 'Om', phone: '9876500000', company: 'Om Traders', city: 'Delhi', pin: '1100', gstin: '07ABC' }, { headers: { 'X-Repair-Token': t2 } });
  ok(r.status === 422 && r.data.fields?.pin && r.data.fields?.gstin, 'PIN code and GSTIN format checked', JSON.stringify(r.data));
  r = await pub('POST', '/api/repair/profile', { name: 'Om', phone: '9876500000', company: 'Om Traders' }, { headers: { 'X-Repair-Token': t2 } });
  ok(r.status === 422 && r.data.fields?.city && r.data.fields?.pin, 'city and PIN code needed');
  r = await pub('POST', '/api/repair/profile', { name: 'Om', phone: '9876500000', company: 'Om Traders', gstin: '07aabcu9603r1zx', address: 'B-12, Okhla Phase 2', city: 'New Delhi', pin: '110020', consent: true }, { headers: { 'X-Repair-Token': t2 } });
  ok(r.status === 200, 'profile saved with GSTIN, address and consent', JSON.stringify(r.data));
  r = await pub('POST', '/api/repair/submit', { items: [{ serial: 'CPIMP0001' }] }, { headers: { 'X-Repair-Token': t2 } });
  ok(r.status === 200 && r.data.ref, 'request with full details sent', JSON.stringify(r.data).slice(0, 200));
  {
    const res = await owner('GET', '/api/settings/repair/contacts.csv', undefined, { raw: true }).catch(() => null);
    const txt = res ? await res.text() : '';
    ok(res?.status === 200 && /GSTIN/.test(txt) && txt.includes('07AABCU9603R1ZX') && txt.includes('Delhi') && /"Yes"/.test(txt), 'contacts CSV with GSTIN, state from GSTIN and consent', txt.slice(0, 300));
  }
  r = await pub('POST', '/api/repair/code', { serial: 'CPIMP0001', email: 'raj@importtest.example' });
  const c3 = r.data.devCode;
  r = await pub('POST', '/api/repair/start', { serial: 'cpimp0001', email: 'raj@importtest.example', code: c3 });
  ok(r.status === 200 && r.data.prefill?.match && r.data.prefill.company === 'Import Test Co' && r.data.prefill.phone === '9811122233' && r.data.serial === 'CPIMP0001',
    'customer\'s own company domain: company details filled', JSON.stringify(r.data));
  // Email code switched off (default): serial + email start the request straight away; company filled for anyone
  r = await owner('GET', '/api/settings/repair');
  r = await owner('PUT', '/api/settings/repair', { ...r.data, verify: false });
  ok(r.status === 200 && r.data.verify === false, 'Admin switches the email code off', JSON.stringify(r.data).slice(0, 200));
  r = await pub('GET', '/api/repair/info');
  ok(r.data.verify === false, 'page says no code needed');
  r = await pub('POST', '/api/repair/start', { serial: 'CPIMP0001', email: 'walkin@gmail.com', website: 'spam' });
  ok(r.status === 400, 'bot (hidden field) refused');
  r = await pub('POST', '/api/repair/start', { serial: 'CPIMP0001', email: 'walkin@gmail.com' });
  ok(r.status === 200 && r.data.token && r.data.prefill?.match && r.data.prefill.company === 'Import Test Co' && !r.data.prefill.phone && !r.data.prefill.contact,
    'no code: printer found, company filled, contact phone kept private', JSON.stringify(r.data));
  r = await pub('POST', '/api/repair/start', { serial: 'CPIMP0001', email: '' });
  ok(r.status === 200 && r.data.token, 'no code: email optional', JSON.stringify(r.data).slice(0, 200));
  for (const bad of ['<script>alert(1)</script>', "AB12'; DROP TABLE rma;--", 'ABC"><img src=x onerror=1>', '../../etc/passwd', 'A'.repeat(60)]) {
    r = await pub('POST', '/api/repair/start', { serial: bad, email: '' });
    ok(r.status === 422 && r.data.fields?.serial, `serial with code refused: ${bad.slice(0, 20)}`);
  }
  r = await pub('POST', '/api/repair/start', { serial: 'CPIMP0001', email: '', company: '<b>x</b>' });
  r = await pub('POST', '/api/repair/profile', { name: 'Om <script>', phone: '9876500000', company: '<img src=x>Acme', city: 'Pune', pin: '411001' }, { headers: { 'X-Repair-Token': r.data.token } });
  ok(r.status === 200, 'profile with angle brackets saved (brackets stripped)');
  r = await pub('POST', '/api/repair/start', { serial: 'CPIMP0001', email: 'bad@' });
  ok(r.status === 422 && r.data.fields?.email, 'a typed email must look right');
  r = await owner('GET', '/api/settings/repair');
  let r2 = await owner('PUT', '/api/settings/repair', { ...r.data, siteOnly: true, siteUrl: 'javascript:alert(1)' });
  ok(r2.status === 422 && r2.data.fields?.siteUrl, 'website address must be https');
  r2 = await owner('PUT', '/api/settings/repair', { ...r.data, siteOnly: true, siteUrl: 'https://www.infinitesolutions.co.in/pages/rma', sites: 'https://www.buytscprinters.com/x, bad host' });
  ok(r2.status === 200 && r2.data.sites === 'buytscprinters.com', 'website-first saved', JSON.stringify(r2.data).slice(0, 300));
  r2 = await pub('GET', '/api/repair/info');
  ok(r2.data.signInCard === false, 'website-first hides the sign-in card');
  ok(r2.data.siteOnly && r2.data.siteUrl.endsWith('/pages/rma') && r2.data.sites.includes('infinitesolutions.co.in') && r2.data.sites.includes('buytscprinters.com'), 'page told where to send direct visitors', JSON.stringify(r2.data));
  r2 = await owner('PUT', '/api/settings/repair', { ...r.data, siteOnly: false, video: 'https://evil.example/watch?v=zpc7qSTh2zE' });
  ok(r2.status === 422 && r2.data.fields?.video, 'video must be a YouTube link');
  r2 = await owner('PUT', '/api/settings/repair', { ...r.data, siteOnly: false, video: 'https://youtu.be/zpc7qSTh2zE?si=GpZmwAAcvvtyDKl9' });
  ok(r2.status === 200 && r2.data.video === 'zpc7qSTh2zE', 'YouTube link saved as its id', JSON.stringify(r2.data.video));
  r2 = await pub('GET', '/api/repair/info');
  ok(r2.data.video === 'zpc7qSTh2zE', 'repair page gets the video');
  await owner('PUT', '/api/settings/repair', { ...r.data, siteOnly: false });
  r = await owner('GET', '/api/settings/repair');
  await owner('PUT', '/api/settings/repair', { ...r.data, verify: true });
  r = await pub('POST', '/api/repair/start', { serial: 'CPIMP0001', email: '' });
  ok(r.status === 422 && r.data.fields?.email, 'with the code switched on, email is needed');
  // Upload: one ZIP (group z1, named with a serial) with the config page; loose photos (group p1) with the label
  r = await pub('POST', '/api/repair/photo', JPEG, { headers: { ...H, 'X-Group': 'z1', 'X-File-Name': 'rcfg.jpg', 'Content-Type': 'image/jpeg' } });
  ok(r.status === 200 && r.data.id, 'photo uploaded', JSON.stringify(r.data));
  await pub('POST', '/api/repair/photo', JPEG, { headers: { ...H, 'X-Group': 'z1', 'X-File-Name': 'head.jpg', 'Content-Type': 'image/jpeg' } });
  await pub('POST', '/api/repair/photo', JPEG, { headers: { ...H, 'X-Group': 'p1', 'X-File-Name': 'label.jpg', 'Content-Type': 'image/jpeg' } });
  r = await pub('POST', '/api/repair/photo', new TextEncoder().encode('not a photo'), { headers: { ...H, 'X-Group': 'p1', 'X-File-Name': 'x.jpg', 'Content-Type': 'image/jpeg' } });
  ok(r.status === 422, 'non-photo refused');
  r = await pub('POST', '/api/repair/photo', JPEG, { headers: { 'X-Repair-Token': 'bad', 'X-Group': 'p1', 'X-File-Name': 'a.jpg', 'Content-Type': 'image/jpeg' } });
  ok(r.status === 401, 'upload needs the session');
  r = await pub('POST', '/api/repair/read', { group: 'z1', nameSerial: 'RPZIP0001' }, { headers: H });
  ok(r.status === 200 && r.data.serial === 'RPZIP0001' && r.data.hasConfig && r.data.cover.kind === 'notfound' && !JSON.stringify(r.data).includes('Import Test'),
    'ZIP read: config page found, serial from the name, not found in records', JSON.stringify(r.data));
  r = await pub('POST', '/api/repair/read', { group: 'p1', nameSerial: '' }, { headers: H });
  ok(r.status === 200 && r.data.serial === 'CPIMP0001' && r.data.readSerial === 'CPIMP0001' && !r.data.hasConfig && r.data.cover.kind === 'covered' && r.data.cover.company === 'Import Test Co' && r.data.cover.to === '2027-12-31',
    'photo read: serial from the label, care pack found with company and cover dates', JSON.stringify(r.data));
  r = await pub('POST', '/api/repair/check', { serial: 'CPIMP0003' }, { headers: H });
  ok(r.data.kind === 'covered', 'edited serial re-checked', JSON.stringify(r.data));
  // Send
  const before = (await owner('GET', '/api/drafts')).data.drafts.length;
  r = await pub('POST', '/api/repair/submit', { items: [{ group: 'z1', serial: 'RPZIP0001' }, { group: 'p1', serial: 'CPIMP0001' }] }, { headers: H });
  ok(r.status === 422 && /₹118/.test(r.data.fields?.payment || ''), 'printer not bought from us: fee must be paid first', JSON.stringify(r.data));
  r = await pub('POST', '/api/repair/submit', { items: [{ group: 'z1', serial: 'RPZIP0001' }, { group: 'p1', serial: 'CPIMP0001' }], payment: { utr: '4123 4567 8901' } }, { headers: H });
  ok(r.status === 200 && r.data.fee?.total === 118 && r.data.fee.utr === '412345678901' && /^REQ-\d{4}-000[12]$/.test(r.data.ref) && r.data.printers.length === 2 && r.data.email === 'buyer@cust.example', 'request sent: reference and list', JSON.stringify(r.data));
  const ref = r.data.ref;
  r = await owner('GET', '/api/drafts');
  ok(r.data.drafts.filter((d) => d.rq_ref === ref).length === 1 && r.data.drafts.length === before + 1, 'covered printer is a draft RMA, the unknown one is not', JSON.stringify(r.data.drafts.map((d) => d.printer_sn)));
  r = await owner('GET', '/api/paid-repairs/requests');
  const pr = r.data.rows.find((d) => d.ref === ref);
  ok(pr?.sn === 'RPZIP0001' && pr.fee === '118' && pr.photos.length === 2 && pr.cover.kind === 'notfound', 'the unknown printer waits under Paid repairs, with its photos and fee', JSON.stringify(r.data).slice(0, 300));
  r = await owner('GET', '/api/drafts/count');
  ok(r.data.paid >= 1, 'menu count for paid requests');
  r = await owner('POST', `/api/paid-repairs/requests/${pr.id}/to-draft`);
  ok(r.status === 200, 'request moved to Draft RMAs');
  r = await owner('GET', '/api/drafts');
  const ds = r.data.drafts.filter((d) => d.rq_ref === ref);
  ok(ds.length === 2 && r.data.drafts.length === before + 2, 'two draft RMAs made', JSON.stringify(ds.map((d) => [d.printer_sn, d.faulty_part, d.rq_flags])));
  const dz = ds.find((d) => d.printer_sn === 'RPZIP0001'); const dp = ds.find((d) => d.printer_sn === 'CPIMP0001');
  ok(dz.rq_fee === '118' && dz.rq_utr === '412345678901' && /confirm payment/.test(dz.rq_flags) && !dp.rq_fee, 'fee and UTR on the non-customer draft only', JSON.stringify([dz.rq_fee, dz.rq_utr, dp.rq_fee]));
  ok(dz.photos.length === 2 && dz.config?.read?.non_reset_m === 4200 && dz.faulty_part === 'Print head' && /not found/i.test(dz.rq_flags || ''), 'ZIP draft: photos, config values, part from the words, flagged not found', JSON.stringify(dz).slice(0, 500));
  ok(dp.photos.length === 1 && /No configuration page/.test(dp.rq_flags || '') && dp.rq_phone && dp.rq_company === 'holo', 'photo draft: customer details kept, missing config page flagged', JSON.stringify(dp).slice(0, 400));
  r = await pub('POST', '/api/repair/submit', { items: [{ group: 'p1', serial: 'CPIMP0001' }] }, { headers: H });
  ok(r.status === 409, 'a request is sent once');
  // Admin pauses: page closes at once
  r = await owner('PUT', '/api/settings/repair', { on: false, notify: 'sanjay@demo.example, jagdish@demo.example' });
  r = await pub('GET', '/api/repair/info');
  ok(r.data.open === false, 'paused: page closed');
  // Operator removes the add-on: closed even if the company had it open
  await owner('PUT', '/api/settings/repair', { on: true, notify: 'sanjay@demo.example' });
  r = await opc('POST', `/api/console/companies/${inf.id}`, { name: inf.name, ticketPrefix: inf.ticketPrefix, maxUsers: inf.maxUsers, maxConcurrent: inf.maxConcurrent,
    validUntil: inf.validUntil || null, idleMinutes: inf.idleMinutes, emailDomains: inf.emailDomains, contactEmail: inf.contactEmail, modules: inf.modules });
  r = await pub('GET', '/api/repair/info');
  ok(r.data.open === false, 'add-on removed in the console: page closed');
  await opc('POST', '/api/console/look', { repairMain: '' });
}

// ---- Reports and charts ----
console.log('Reports and charts');
{
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  r = await owner('GET', `/api/reports/data?from=2020-01-01&to=${today}`);
  ok(r.status === 200 && r.data.total > 0 && r.data.failures.models.length && r.data.summary.months.length, 'report data: failures, summary', JSON.stringify(r.data).slice(0, 300));
  ok(r.data.failures.repeats.some((x) => x.n >= 2), 'repeat failures found (printer with 2+ RMAs)', JSON.stringify(r.data.failures.repeats.slice(0, 3)));
  ok(r.data.heads.total > 0 && r.data.heads.hist.length === 7 && typeof r.data.heads.spare === 'number', 'print head report: claims, km buckets, spare heads', JSON.stringify(r.data.heads).slice(0, 300));
  ok(r.data.warranty.blocked >= 1 && r.data.warranty.reasons.length >= 1 && r.data.warranty.standard >= 1, 'warranty report: standard cover and blocked reasons', JSON.stringify(r.data.warranty).slice(0, 400));
  ok(r.data.customers.length && r.data.customers[0].rmas >= 1, 'customer report', JSON.stringify(r.data.customers.slice(0, 2)));
  ok(r.data.conversions.rows.length >= 1 && r.data.conversions.pairs.length >= 1, 'conversions report', JSON.stringify(r.data.conversions).slice(0, 300));
  ok(r.data.hasSales && r.data.failures.models.some((m) => m.sold !== null), 'units sold read from the sales register', JSON.stringify(r.data.failures.models.slice(0, 4)));
  ok(r.data.turnaround.steps.length === 5 && r.data.turnaround.oems.length >= 1, 'OEM turnaround: steps and OEMs', JSON.stringify(r.data.turnaround).slice(0, 300));
  ok(r.data.staff.length >= 1 && r.data.staff.some((x) => x.updates > 0), 'staff activity', JSON.stringify(r.data.staff.slice(0, 3)));
  r = await owner('GET', '/api/reports/now?days=90');
  ok(r.status === 200 && r.data.ageing.buckets.length === 5 && r.data.ageing.rows.length >= 1 && r.data.days === 90, 'ageing of open RMAs', JSON.stringify(r.data.ageing).slice(0, 300));
  ok(Array.isArray(r.data.late.parts) && Array.isArray(r.data.late.atOem) && Array.isArray(r.data.late.noOemRma), 'late from OEM lists', JSON.stringify(r.data.late).slice(0, 300));
  ok(Array.isArray(r.data.ending.rows) && Array.isArray(r.data.renewals.rows), 'warranty ending and care pack renewals', JSON.stringify({ e: r.data.ending.rows.slice(0, 2), r: r.data.renewals.rows.slice(0, 2) }));
  ok(r.data.ending.rows.every((x) => !/head/i.test(x.item || '')), 'spare heads left out of warranty ending');
  r = await ravi('GET', '/api/reports/now');
  ok(r.status === 403 || r.status === 401, 'today reports are for Admins and Managers');
  r = await owner('GET', '/api/reports/data?from=2026-12-10&to=2026-12-01');
  ok(r.status === 422, 'start after end is refused');
  r = await ravi('GET', '/api/reports/data');
  ok(r.status === 403 || r.status === 401, 'reports are for Admins and Managers', JSON.stringify(r.data).slice(0, 100));
  r = await owner('GET', '/api/dashboard/charts');
  ok(r.status === 200 && r.data.months.length === 6 && r.data.stages.length === 6 && typeof r.data.kpi.open === 'number', 'dashboard charts', JSON.stringify(r.data).slice(0, 300));
  r = await owner('PUT', '/api/reports/settings', { monthly: true });
  ok(r.status === 200 && r.data.monthlyMail === true, 'monthly summary email turned on');
  r = await owner('GET', '/api/reports/data');
  ok(r.data.monthlyMail === true, 'setting kept');
  await owner('PUT', '/api/reports/settings', { monthly: false });
}

// ---- Voice / text commands (Claude + Sarvam stand-ins) ----
console.log('Voice and text commands');
{
  const { spawn } = await import('node:child_process');
  const amock = spawn('node', ['scripts/assist-mock.mjs', '8799'], { stdio: 'ignore' });
  await new Promise((x) => setTimeout(x, 600));
  try {
    r = await owner('GET', '/api/assist/status');
    ok(r.status === 200 && r.data.on === false, 'commands are off by default', JSON.stringify(r.data));
    r = await owner('POST', '/api/assist', { text: 'TEBT25370458 ka head kharab hai, RMA bana do' });
    ok(r.status === 422 && /off/.test(r.data.error || ''), 'command refused while off');
    r = await owner('PUT', '/api/settings/assist', { on: true, limit: 50 });
    ok(r.status === 200 && r.data.on && r.data.claudeReady && r.data.sttReady && r.data.limit === 50, 'Admin turns commands on', JSON.stringify(r.data));
    r = await owner('GET', '/api/assist/status');
    ok(r.data.on === true && r.data.stt === true, 'command bar and voice available');
    r = await owner('POST', '/api/assist', { text: 'TEBT25370458 ka head kharab hai, RMA bana do', via: 'voice' });
    ok(r.status === 200 && r.data.kind === 'prefill' && r.data.prefill.printer_sn === 'TEBT25370458' && r.data.prefill.faulty_part === 'Head' && r.data.path === '/rma/new'
      && r.data.fields.some(([k, v]) => k === 'Model (from history)' && v === 'TE310'), 'new RMA: form filled from history, nothing created', JSON.stringify(r.data).slice(0, 400));
    ok(Array.isArray(r.data.warnings), 'new RMA card carries warnings');
    r = await owner('POST', '/api/assist', { text: 'saare pending RMAs dikhao' });
    ok(r.status === 200 && r.data.kind === 'list' && r.data.rows.length > 0 && r.data.rows[0].ticket_no, 'list of pending RMAs', JSON.stringify(r.data).slice(0, 300));
    r = await owner('POST', '/api/assist', { text: 'printer TEBT25370458 ki history' });
    ok(r.data.kind === 'navigate' && r.data.path === '/devices/TEBT25370458', 'printer history opens');
    r = await owner('POST', '/api/rma', { ticket: { ...base, printer_sn: 'VOICE00001', faulty_part: 'Cutter', faulty_part_sn: 'CUT-V1' } });
    const vt = r.data.ticket;
    ok(r.status === 200 && vt?.ticket_no, 'RMA for the command test', JSON.stringify(r.data).slice(0, 200));
    r = await owner('POST', '/api/assist', { text: `RMA ${vt.ticket_no} ka OEM RMA number VX-77 daal do` });
    ok(r.status === 200 && r.data.kind === 'confirm' && r.data.confirm.url === `/api/rma/${vt.id}/action` && r.data.confirm.body.action === 'oem_rma' && r.data.confirm.body.data.oem_rma_number === 'VX-77', 'OEM RMA number: confirm card', JSON.stringify(r.data).slice(0, 400));
    let t0 = await owner('GET', `/api/rma/${vt.id}`);
    ok(!t0.data.ticket.oem_rma_number, 'nothing changed before Confirm');
    const logId = r.data.logId;
    r = await owner(r.data.confirm.method, r.data.confirm.url, r.data.confirm.body);
    ok(r.status === 200 && r.data.ticket.oem_rma_number === 'VX-77', 'Confirm uses the normal RMA step', JSON.stringify(r.data).slice(0, 200));
    r = await owner('POST', '/api/assist/done', { id: logId, result: 'confirmed' });
    ok(r.status === 200, 'command marked done in the log');
    const tail = vt.ticket_no.slice(-4);
    r = await owner('POST', '/api/assist', { text: `RMA ${Number(tail)} ka OEM RMA number VX-78 daal do` });
    ok(r.data.kind === 'message' && /not possible/.test(r.data.text || ''), 'short RMA number found; step not possible in this status explained', JSON.stringify(r.data).slice(0, 300));
    r = await owner('POST', '/api/assist', { text: 'aaj mausam kaisa hai' });
    ok(r.data.kind === 'message' && r.data.action === 'unknown', 'unrelated command explained, nothing done');
    r = await owner('POST', '/api/assist/stt', new Uint8Array(4000).fill(7), { headers: { 'Content-Type': 'audio/webm' } });
    ok(r.status === 200 && /RMA bana do/.test(r.data.text), 'speech turned into text (Sarvam stand-in)', JSON.stringify(r.data));
    r = await owner('POST', '/api/assist/stt', new Uint8Array(10), { headers: { 'Content-Type': 'audio/webm' } });
    ok(r.status === 422, 'empty recording refused');
    r = await owner('GET', '/api/settings/assist');
    ok(r.data.used >= 6, 'commands counted for the monthly limit', JSON.stringify(r.data));
    r = await owner('PUT', '/api/settings/assist', { on: true, limit: 10 });
    for (let i = 0; i < 6; i++) r = await owner('POST', '/api/assist', { text: 'printer TEBT25370458 ki history' });
    ok(r.status === 429 && /limit/.test(r.data.error || ''), 'monthly limit stops more commands', JSON.stringify(r.data));
    r = await owner('PUT', '/api/settings/assist', { on: false, limit: 500 });
    ok(r.data.on === false, 'turned off again');
  } finally { amock.kill(); }
}

console.log('Recovery and reset');
r = await owner('POST', '/api/auth/logout');
const phone = client('Chrome on Android');
let a = await phone('POST', '/api/auth/login', { companyCode: 'INF', email: 'owner@example.com', password: PW });
r = await phone('POST', '/api/auth/login/verify', { loginToken: a.data.loginToken, recoveryCode: ownerRecovery[0] });
ok(r.status === 200 && r.data.user.recoveryLeft === 9, 'recovery code login, 9 left');
r = await phone('POST', '/api/auth/logout');
a = await phone('POST', '/api/auth/login', { companyCode: 'INF', email: 'owner@example.com', password: PW });
r = await phone('POST', '/api/auth/login/verify', { loginToken: a.data.loginToken, recoveryCode: ownerRecovery[0] });
ok(r.status === 401, 'used recovery code rejected');
r = await phone('POST', '/api/auth/forgot', { companyCode: 'INF', email: 'owner@example.com' });
ok(r.status === 200, 'forgot password answers ok');
a = await phone('POST', '/api/auth/login', { companyCode: 'INF', email: 'owner@example.com', password: PW });
await phone('POST', '/api/auth/login/verify', { loginToken: a.data.loginToken, recoveryCode: ownerRecovery[1] });
r = await phone('GET', '/api/admin/login-log');
{ const rows = r.data.rows || r.data.log || r.data;
  ok(Array.isArray(rows) && rows.some((e) => e.event === 'email_failed' && /reset: Email is not set up/.test(e.detail || '')), 'failed reset email is shown to Admins with the reason', JSON.stringify(r.data).slice(0, 200)); }
r = await phone('POST', '/api/auth/forgot', { companyCode: 'INF', email: 'owner@example.com' });
r = await phone('GET', '/api/admin/login-log');
{ const rows = r.data.rows || r.data.log || r.data;
  ok(rows.some((e) => e.event === 'reset_skipped' && /within 2 minutes/.test(e.detail || '')), 'skipped reset is shown to Admins with the reason'); }

console.log('Self sign-up (new company on the free trial)');
{
  const sign = client('Signup browser');
  let x = await sign('POST', '/api/signup', { companyName: '', name: '', email: 'bad' });
  ok(x.status === 422 && x.data.fields?.companyName && x.data.fields?.email, 'sign-up checks required fields');
  x = await sign('POST', '/api/signup', { companyName: 'Bot Co', name: 'Bot', email: 'bot@example.com', website: 'http://spam' });
  ok(x.status === 200, 'honeypot answers ok without creating');
  x = await sign('POST', '/api/signup', { companyName: 'Acme Print Services', name: 'Asha Rao', email: 'asha@acmeprint.example', phone: '9810000000' });
  ok(x.status === 200 && x.data.company.code === 'APS' && x.data.devLink?.includes('/invite#token='), 'sign-up creates company with suggested code', JSON.stringify(x.data));
  const tok = decodeURIComponent(x.data.devLink.split('token=')[1]);
  x = await sign('POST', '/api/signup', { companyName: 'acme print services', name: 'Other', email: 'other@example.com' });
  ok(x.status === 409 && x.data.fields?.companyName, 'same company name refused');
  x = await sign('POST', '/api/signup', { companyName: 'Another Co', code: 'APS', name: 'Other', email: 'other@example.com' });
  ok(x.status === 409 && x.data.fields?.code, 'taken company code refused');
  x = await sign('POST', '/api/auth/invite/check', { token: tok });
  ok(x.status === 200 && x.data.company.code === 'APS', 'sign-up link opens the invite for the new company');
  x = await sign('POST', '/api/auth/invite/accept', { token: tok, password: PW2, confirm: PW2 });
  x = await enroll(sign, x.data);
  ok(x.status === 200 && x.data.user.role === 'Admin', 'person who signed up is the Admin with 2FA');
  x = await sign('GET', '/api/auth/me');
  ok(x.data.user?.company?.billing?.plan === 'trial', 'new company is on the free trial', JSON.stringify(x.data).slice(0, 300));
console.log('Plan & billing (online payment)');
  {
  const RZP_SECRET = process.env.RZP_SECRET || '';
  const RZP_WEBHOOK = process.env.RZP_WEBHOOK || '';
  let x = await sign('GET', '/api/billing');
  ok(x.status === 200 && x.data.plans.length === 3 && x.data.options.length === 6, 'billing lists 3 plans × month/year', JSON.stringify(x.data).slice(0, 200));
  const biz = x.data.options.find((o) => o.plan === 'business' && o.period === 'year');
  ok(biz.base === 39990 && biz.gst === 7198 && biz.total === 47188, 'yearly = 10 months, plus 18% GST', JSON.stringify(biz));
    if (!RZP_SECRET) {
    ok(x && (await sign('GET', '/api/billing')).data.online === false, 'without Razorpay keys, billing shows bank / UPI details');
    x = await sign('POST', '/api/billing/order', { plan: 'business', period: 'year' });
    ok(x.status === 503, 'no online order without Razorpay keys');
  } else {
    x = await sign('POST', '/api/billing/order', { plan: 'nope', period: 'year' });
    ok(x.status === 422, 'unknown plan refused');
    x = await sign('POST', '/api/billing/order', { plan: 'business', period: 'year' });
    ok(x.status === 200 && x.data.orderId && x.data.amount === 4718800 && x.data.keyId, 'order created for the GST-inclusive amount', JSON.stringify(x.data));
    const orderId = x.data.orderId;
    x = await sign('POST', '/api/billing/verify', { razorpay_order_id: orderId, razorpay_payment_id: 'pay_TEST1', razorpay_signature: 'bad' });
    ok(x.status === 400, 'payment with a wrong signature is refused');
    const sig = createHmac('sha256', RZP_SECRET).update(`${orderId}|pay_TEST1`).digest('hex');
    x = await sign('POST', '/api/billing/verify', { razorpay_order_id: orderId, razorpay_payment_id: 'pay_TEST1', razorpay_signature: sig });
    ok(x.status === 200 && x.data.validUntil > new Date(Date.now() + 360 * 86400e3).toISOString().slice(0, 10), 'verified payment extends access by a year', JSON.stringify(x.data));
    x = await sign('GET', '/api/billing');
    ok(x.data.history.length === 1 && x.data.planId === 'business' && x.data.maxUsers === 10 && x.data.access.plan === 'paid', 'payment recorded; plan and login limit set', JSON.stringify(x.data).slice(0, 300));
    const hook = JSON.stringify({ event: 'order.paid', payload: { payment: { entity: { id: 'pay_TEST1', order_id: orderId } }, order: { entity: { id: orderId } } } });
    const anon2 = client('Razorpay');
    x = await anon2('POST', '/api/billing/webhook', JSON.parse(hook), { headers: { 'X-Razorpay-Signature': 'bad' } });
    ok(x.status === 400, 'webhook with a wrong signature is refused');
    const wsig = createHmac('sha256', RZP_WEBHOOK).update(hook).digest('hex');
    const res = await fetch(`${BASE}/api/billing/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': wsig }, body: hook });
    ok(res.status === 200, 'signed webhook accepted');
    x = await sign('GET', '/api/billing');
    ok(x.data.history.length === 1, 'webhook for an already-confirmed payment changes nothing');
    x = await opc('GET', '/api/console/log');
    ok(JSON.stringify(x.data).includes('company_paid_online'), 'online payment shows in the console log');
  }
}
  x = await sign('POST', '/api/signup', { companyName: 'Third Co', name: 'T', email: 't@example.com' });
  ok(x.status === 429, 'fourth sign-up from one network is limited', x.status);
}

console.log('Offsite backup');
{
  let x = await opc('GET', '/api/console/offsite');
  ok(x.status === 200 && typeof x.data.ready === 'boolean', 'console shows offsite backup status');
  const S3 = process.env.S3_MOCK || '';
  if (!x.data.ready) {
    x = await opc('POST', '/api/console/offsite/run', {});
    ok(x.status === 409, 'run refused until storage is set up');
  } else if (S3) {
    await fetch(`${S3}/__dump`, { method: 'DELETE' });
    ok(x.data.encrypted, 'offsite: encryption on');
    x = await owner('GET', '/api/rma');
    x = await opc('POST', '/api/console/offsite/run', {});
    const st = x.data.status;
    ok(x.status === 200 && st.ok && st.snapshots === st.companies && st.companies >= 2 && st.uploaded >= 3 && st.pending === 0, 'offsite run: every company + photos and PDFs copied', JSON.stringify(st).slice(0, 400));
    const keys = await (await fetch(`${S3}/__dump`)).json();
    ok(keys.some((k) => /^directory\/\d{4}-\d{2}-\d{2}\.json\.gz\.enc$/.test(k.key)) && keys.some((k) => /\/data\/.*\.json\.gz\.enc$/.test(k.key)) && keys.some((k) => /\/photos\/[\w-]+\.jpg\.enc$/.test(k.key)) && keys.some((k) => /\/photos\/[\w-]+\.pdf\.enc$/.test(k.key)) && keys.some((k) => /\/files\/batch_challan_/.test(k.key)) && keys.some((k) => /\/files\/cp-oem-\d+\.pdf\.enc$/.test(k.key)), 'offsite layout: directory, data, photos, PDFs, files — all encrypted', keys.map((k) => k.key).slice(0, 12));
    ok(keys.every((k) => k.type === 'application/octet-stream'), 'nothing readable without the passphrase');
    x = await phone('GET', '/api/privacy');
    ok(x.data?.items?.some((i) => i.kind === 'offsite_data') && x.data.items.some((i) => i.kind === 'offsite_files' && i.n >= 1), 'nightly backup shows in Data activity', x.status);
    const before = keys.length;
    x = await opc('POST', '/api/console/offsite/run', {});
    ok(x.data.status.uploaded === 0 && (await (await fetch(`${S3}/__dump`)).json()).length === before, 'second run the same day uploads nothing again');
    await fetch(`${S3}/__dump`, { method: 'DELETE' });
    x = await opc('POST', '/api/console/offsite/run', {});
    ok(/missing from the bucket/.test(x.data.status.errors[0] || '') && (await (await fetch(`${S3}/__dump`)).json()).length === before, 'emptied bucket noticed and everything uploaded again', x.data.status.errors);
    x = await opc('GET', '/api/console/offsite');
    ok(x.data.status.lastCompleteAt && x.data.target.endsWith('/test-bucket'), 'status shows last complete copy');
    x = await opc('GET', '/api/console/log');
    ok(JSON.stringify(x.data).includes('offsite_backup'), 'console log records the run');
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
