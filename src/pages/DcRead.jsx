// Delivery challans → RMAs (Automations) and the list of automatic changes with Undo (Activity).
import { useEffect, useState } from 'react';
import { api, get, post } from '../api.js';
import { Link, fmtMs, useToast } from '../ui.jsx';

const RESULT = { closed: ['ok', 'Will close'], updated: ['ok', 'Will update'], 'no change': ['', 'No change'], 'done before': ['', 'Done before'], check: ['warn', 'Check'], 'no match': ['warn', 'No RMA'], error: ['bad', 'Error'] };

export function DcReadPanel({ zoho }) {
  const toast = useToast();
  const [c, setC] = useState(null);
  const [busy, setBusy] = useState('');
  const [res, setRes] = useState(null);
  const [days, setDays] = useState(10);
  const load = () => get('/api/settings/dc-read').then(setC).catch(() => {});
  useEffect(() => { load(); }, []);
  if (!c) return null;
  async function save() {
    setBusy('save');
    try { setC(await api('PUT', '/api/settings/dc-read', { on: c.on, notifyTo: c.notifyTo })); toast('Saved'); } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  async function run(preview) {
    if (!preview && !window.confirm('Apply the delivery challans now? Matching RMAs will be received, dispatched and closed. Each change can be undone on the Activity page.')) return;
    setBusy(preview ? 'preview' : 'run');
    try {
      const r = await post('/api/oem-mail/dc-read', { preview, days });
      setRes({ ...r, preview });
      if (!preview) { toast(`${r.closed ?? r.closedList?.length ?? 0} RMA${(r.closedList?.length || 0) === 1 ? '' : 's'} closed · ${r.check} to check`); load(); }
    } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  const L = c.last;
  return (
    <section className="panel">
      <div className="spread"><h2>Delivery challans → RMAs</h2><span className={`pill ${c.on ? 'ok' : ''}`}>{c.on ? 'On' : 'Off'}</span></div>
      <p className="muted small">Every day at 8:30 am, TrackMyRMA reads new delivery challans in Zoho Books. For each OEM RMA number written on a challan
        (“RMA No. 772839, 772841 …”, or per line “Printer S/No … RMA Head / New Head S/No … RMA No …”) the RMA is marked received (with the replacement serial), dispatched on that challan and closed.
        A value that differs from the RMA is never overwritten — it is listed to check. Every change can be undone on the <a href="/activity#auto">Activity</a> page.
        The list of RMAs closed goes by email to the address below.</p>
      {!zoho && <p className="err-text small">Connect Zoho Books first (Company settings → Zoho & care packs), with ZohoBooks.deliverychallans.READ in the scope.</p>}
      <label className="check"><input type="checkbox" checked={c.on} onChange={(e) => setC({ ...c, on: e.target.checked })} /> Read delivery challans every day at 8:30 am</label>
      <label className="field" style={{ maxWidth: 420, marginTop: 8 }}><span>Send the daily list to</span>
        <input type="email" value={c.notifyTo || ''} placeholder={c.notifyDefault || 'rma@yourcompany.com'} onChange={(e) => setC({ ...c, notifyTo: e.target.value })} />
        <small className="muted">Empty: the sending mailbox{c.notifyDefault ? ` (${c.notifyDefault})` : ''}.</small></label>
      <div className="row" style={{ gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" className="btn primary" disabled={busy === 'save'} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
        <label className="small muted">Challans from the last <select value={days} onChange={(e) => setDays(Number(e.target.value))}>{[3, 7, 10, 20, 30].map((n) => <option key={n} value={n}>{n} days</option>)}</select></label>
        <button type="button" className="btn ghost" disabled={!zoho || !!busy} onClick={() => run(true)}>{busy === 'preview' ? 'Reading…' : 'Preview (changes nothing)'}</button>
        <button type="button" className="btn ghost" disabled={!zoho || !!busy} onClick={() => run(false)}>{busy === 'run' ? 'Applying…' : 'Read challans now'}</button>
      </div>
      {L && <p className="muted small" style={{ marginTop: 8 }}>Last run {fmtMs(L.at, true)} by {L.by}: {L.challans} challan{L.challans === 1 ? '' : 's'}, {L.rmas} RMA number{L.rmas === 1 ? '' : 's'}, {L.closed} closed, {L.check} to check.</p>}
      {res && (
        <div style={{ marginTop: 12 }}>
          <p className="small"><b>{res.preview ? 'Preview — nothing was changed.' : 'Applied.'}</b> {res.challans} challan{res.challans === 1 ? '' : 's'} with RMA numbers, {res.rmas} RMA number{res.rmas === 1 ? '' : 's'}: {res.closedList?.length || 0} {res.preview ? 'would close' : 'closed'}, {res.check} to check.</p>
          {res.rows?.length ? <div className="tablewrap"><table className="data"><thead><tr><th>DC</th><th>OEM RMA</th><th>RMA</th><th>Result</th><th>Detail</th></tr></thead>
            <tbody>{res.rows.map((r, i) => { const [cls, txt] = RESULT[r.result] || ['', r.result]; return (
              <tr key={i}><td className="nowrap">{r.dc}<div className="tiny muted">{r.customer}</div></td><td className="mono">{r.caseNo || '—'}</td>
                <td>{r.ticket_id ? <Link to={`/rma/${r.ticket_id}`} className="mono">{r.ticket_no}</Link> : '—'}</td>
                <td><span className={`pill ${cls}`}>{res.preview ? txt : txt.replace('Will close', 'Closed').replace('Will update', 'Updated')}</span></td><td className="small">{r.detail}</td></tr>); })}</tbody></table></div>
            : <p className="muted small">No delivery challans with RMA numbers in this period.</p>}
        </div>
      )}
    </section>
  );
}

export function AutoChanges({ admin }) {
  const toast = useToast();
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState(0);
  const load = () => get('/api/auto-changes?limit=200').then((r) => setRows(r.rows)).catch(() => setRows([]));
  useEffect(() => { load(); }, []);
  async function undo(r) {
    if (!window.confirm(`Undo this automatic change on ${r.ticket_no}? Its values from before the change are put back.`)) return;
    setBusy(r.id);
    try { const x = await post(`/api/auto-changes/${r.id}/undo`, {}); toast(`${x.ticket_no}: undone${x.restored?.length ? ` (${x.restored.length} field${x.restored.length === 1 ? '' : 's'})` : ''}`); load(); }
    catch (e) { toast(e.message, true); } finally { setBusy(0); }
  }
  return (
    <section className="panel" id="auto">
      <h2>Automatic changes</h2>
      <p className="muted small">RMAs changed by the delivery challan check and by provider shipment mails. Undo puts the RMA back as it was before that change (only if nobody changed it since).</p>
      {!rows ? <p className="muted small">Loading…</p> : !rows.length ? <p className="muted small">No automatic changes yet.</p> : (
        <div className="tablewrap"><table className="data"><thead><tr><th>When</th><th>RMA</th><th>From</th><th></th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}><td className="nowrap">{fmtMs(r.at, true)}</td><td><Link to={`/rma/${r.ticket_id}`} className="mono">{r.ticket_no}</Link></td>
              <td className="small">{r.source}{r.ref ? ` · ${r.ref}` : ''}</td>
              <td>{r.undone_at ? <span className="muted small">Undone {fmtMs(r.undone_at, true)} by {r.undone_by}</span>
                : admin ? <button type="button" className="btn ghost small" disabled={busy === r.id} onClick={() => undo(r)}>{busy === r.id ? 'Undoing…' : 'Undo'}</button> : null}</td></tr>))}</tbody></table></div>
      )}
    </section>
  );
}

// Daily automation report at 9 am: switch, recipients, send a test now.
export function DigestPanel() {
  const toast = useToast();
  const [c, setC] = useState(null);
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => { get('/api/settings/digest').then((x) => { setC(x); setTo(x.to.join(', ')); }).catch(() => {}); }, []);
  if (!c) return null;
  async function save() {
    setBusy('save');
    try { const x = await api('PUT', '/api/settings/digest', { on: c.on, to }); setC(x); setTo(x.to.join(', ')); toast('Saved'); } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  async function test() {
    setBusy('test');
    try {
      await api('PUT', '/api/settings/digest', { on: c.on, to });
      const r = await post('/api/settings/digest/test', {});
      toast(r.skipped ? 'Add an email address first' : r.errors?.length ? `Sent ${r.sent}; failed: ${r.errors.join('; ')}` : `Sent to ${r.sent} address${r.sent === 1 ? '' : 'es'}`, !!r.errors?.length || r.skipped);
    } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  return (
    <section className="panel">
      <div className="spread"><h2>Daily automation report</h2><span className={`pill ${c.on ? 'ok' : ''}`}>{c.on ? 'On' : 'Off'}</span></div>
      <p className="muted small">Every morning at 9 am: one email listing each automatic job (sales invoices, OEM case emails, delivery challans, emails sent, warranty blocks)
        with its last run, and everything that failed or needs a look (emails not matched, challans to correct, failed emails, late parts).</p>
      <label className="check"><input type="checkbox" checked={c.on} onChange={(e) => setC({ ...c, on: e.target.checked })} /> Send the report every day at 9 am</label>
      <label className="field" style={{ maxWidth: 560, marginTop: 8 }}><span>Send to (comma separated)</span>
        <input type="text" value={to} placeholder="you@company.com, colleague@company.com" onChange={(e) => setTo(e.target.value)} /></label>
      <div className="row" style={{ gap: 8, marginTop: 10 }}>
        <button type="button" className="btn primary" disabled={!!busy} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
        <button type="button" className="btn ghost" disabled={!!busy} onClick={test}>{busy === 'test' ? 'Sending…' : 'Send a test now'}</button>
      </div>
      {c.last && <p className="muted small" style={{ marginTop: 8 }}>Last sent {fmtMs(c.last.at, true)}: {c.last.ok ? 'OK' : `failed — ${c.last.error}`}</p>}
    </section>
  );
}

// Customer repair page: open / pause, who gets the copies, and the links to share. Only if TrackMyRMA added it to the plan.
export function RepairPagePanel({ code }) {
  const toast = useToast();
  const [c, setC] = useState(null);
  const [notify, setNotify] = useState('');
  const [helpTo, setHelpTo] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { get('/api/settings/repair').then((x) => { setC(x); setNotify((x.notify || []).join(', ')); setHelpTo((x.helpTo || []).join(', ')); }).catch(() => setC({ allowed: false })); }, []);
  if (!c) return null;
  const origin = window.location.origin;
  const link = `${origin}/repair/${String(code || '').toLowerCase()}`;
  async function save() {
    setBusy(true);
    try { const x = await api('PUT', '/api/settings/repair', { on: c.on, notify, helpTo, promo: c.promo, fee: c.fee, gst: c.gst, upi: c.upi, payee: c.payee, bank: c.bank, feeNote: c.feeNote, verify: !!c.verify, video: c.videoText !== undefined ? c.videoText : (c.video || ''), siteOnly: !!c.siteOnly, siteUrl: c.siteUrl || '', sites: c.sites || '' }); setC({ ...x, allowed: true }); setNotify(x.notify.join(', ')); setHelpTo((x.helpTo || []).join(', ')); toast('Saved'); }
    catch (e) { toast(e.fields ? Object.values(e.fields).join(' ') : e.message, true); } finally { setBusy(false); }
  }
  return (
    <section className="panel">
      <div className="spread"><h2>Customer repair page</h2>{c.allowed && <span className={`pill ${c.on ? 'ok' : ''}`}>{c.on ? 'Open' : 'Paused'}</span>}</div>
      {!c.allowed ? <p className="muted small">Customers send photos or one ZIP per printer; each printer arrives here as a draft RMA, and they and you get an email.
        This add-on is not part of your plan yet — ask TrackMyRMA to switch it on.</p> : (
        <>
          <p className="muted small">Customers send photos or one ZIP per printer (named with the serial) without a login. They confirm their email with a code; serials are read from
            the photos and checked against your care packs and Zoho sales invoices (the page never shows who bought a printer). Each printer becomes a <a href="/drafts">draft RMA</a>.
            The customer and the addresses below get an email listing the serials.</p>
          {!c.bulkOn && <p className="err-text small">Switch on "Bulk RMA from photos" first — requests arrive as draft RMAs.</p>}
          <label className="check"><input type="checkbox" checked={c.on} onChange={(e) => setC({ ...c, on: e.target.checked })} /> Page open for customers</label>
          <label className="field" style={{ maxWidth: 560, marginTop: 8 }}><span>Send a copy of each request to (comma separated)</span>
            <input type="text" value={notify} placeholder="you@company.com, service@company.com" onChange={(e) => setNotify(e.target.value)} /></label>
          <label className="field" style={{ maxWidth: 560 }}><span>Website help page "Book service" bookings go to <small className="muted">(comma separated · empty = the addresses above)</small></span>
            <input type="text" value={helpTo} placeholder="jagdish@company.com or support@company.com" onChange={(e) => setHelpTo(e.target.value)} />
            <small className="muted">Sent from your sending mailbox; replying goes straight to the customer.</small></label>
          <label className="field" style={{ maxWidth: 560 }}><span>One line at the end of the customer's email <small className="muted">(optional)</small></span>
            <input type="text" maxLength={200} value={c.promo || ''} placeholder="Need spares or a care pack? Visit our website." onChange={(e) => setC({ ...c, promo: e.target.value })} /></label>
          <fieldset style={{ border: 0, padding: 0, margin: '6px 0 0' }}><legend className="small"><b>Processing fee for printers not bought from you</b> <span className="muted">(0 = no fee)</span></legend>
            <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
              <label className="field" style={{ width: 120 }}><span>Fee per printer (₹)</span><input type="number" min="0" step="1" value={c.fee ?? 0} onChange={(e) => setC({ ...c, fee: e.target.value })} /></label>
              <label className="field" style={{ width: 100 }}><span>+ GST %</span><input type="number" min="0" max="28" step="1" value={c.gst ?? 18} onChange={(e) => setC({ ...c, gst: e.target.value })} /></label>
              <label className="field" style={{ width: 240 }}><span>Your UPI ID</span><input type="text" value={c.upi || ''} placeholder="name@bank" autoComplete="off" onChange={(e) => setC({ ...c, upi: e.target.value })} /></label>
              <label className="field" style={{ width: 240 }}><span>Name shown in the UPI app</span><input type="text" value={c.payee || ''} placeholder="Your company" onChange={(e) => setC({ ...c, payee: e.target.value })} /></label>
            </div>
            <label className="field" style={{ maxWidth: 560 }}><span>How-to video <small className="muted">(YouTube link · shown in the Video tab)</small></span>
              <input type="url" value={c.video ? `https://youtu.be/${c.video}` : (c.videoText || '')} placeholder="https://youtu.be/…"
                onChange={(e) => setC({ ...c, video: '', videoText: e.target.value.trim() })} /></label>
            <label className="check"><input type="checkbox" checked={!!c.siteOnly} onChange={(e) => setC({ ...c, siteOnly: e.target.checked })} /> Customers must start from my website <small className="muted">(bookmarks and forwarded links open your website RMA page first)</small></label>
            <label className="field" style={{ maxWidth: 560 }}><span>Website RMA page</span>
              <input type="url" value={c.siteUrl || ''} placeholder="https://www.infinitesolutions.co.in/pages/rma" onChange={(e) => setC({ ...c, siteUrl: e.target.value.trim() })} /></label>
            <label className="field" style={{ maxWidth: 560 }}><span>Other websites allowed to send customers <small className="muted">(comma separated)</small></span>
              <input type="text" value={c.sites || ''} placeholder="buytscprinters.com" onChange={(e) => setC({ ...c, sites: e.target.value })} /></label>
            <label className="check"><input type="checkbox" checked={!!c.verify} onChange={(e) => setC({ ...c, verify: e.target.checked })} /> Ask customers for an email code first <small className="muted">(stops fake requests; off = serial and email only)</small></label>
            <label className="field" style={{ maxWidth: 560 }}><span>Bank details for a transfer <small className="muted">(optional · shown with the fee)</small></span>
              <textarea rows={2} maxLength={300} value={c.bank || ''} placeholder="Account name, bank, account number, IFSC" onChange={(e) => setC({ ...c, bank: e.target.value })} /></label>
            <label className="field" style={{ maxWidth: 560 }}><span>Note under the fee <small className="muted">(optional)</small></span>
              <input type="text" maxLength={300} value={c.feeNote || ''} placeholder="₹100 is adjusted against your next purchase from us." onChange={(e) => setC({ ...c, feeNote: e.target.value })} /></label>
            <p className="muted small" style={{ margin: 0 }}>Only customers whose printer is not found in your records see it. They get a UPI QR with the amount (fee + GST) filled in, then give the UTR or a payment screenshot. The draft shows it so you can confirm the payment before accepting.</p>
          </fieldset>
          <div className="row" style={{ gap: 8, marginTop: 10 }}><button type="button" className="btn primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button></div>
          <p className="small" style={{ marginTop: 10 }}>Link for your website: <a href={link} target="_blank" rel="noreferrer" className="mono">{link}</a> · Guide: <a href={`${link}/help`} target="_blank" rel="noreferrer">{link}/help</a></p>
          <p className="muted small">{c.requests ? `${c.requests} request${c.requests === 1 ? '' : 's'} so far${c.lastRequest ? `, last ${fmtMs(c.lastRequest, true)}` : ''}.` : 'No requests yet.'}</p>
          {c.requests > 0 && <p className="small"><a className="btn ghost small" href="/api/settings/repair/contacts.csv" download>Download customer contacts (CSV)</a>
            <span className="muted"> Company, GSTIN, address, mobile, email and whether they agreed to updates and new product launches.</span></p>}
        </>
      )}
    </section>
  );
}
