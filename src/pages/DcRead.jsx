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
