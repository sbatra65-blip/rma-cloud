// OEM case emails read by TrackMyRMA (for staff who update RMAs, e.g. the RMA coordinator).
// Shows every email read, what it changed, and lets the person choose the RMA when an email fits several.
import { useEffect, useState } from 'react';
import { get, post } from '../api.js';
import { Icon, Link, useToast } from '../ui.jsx';

export default function OemEmails({ embedded = false }) {
  const toast = useToast();
  const [rows, setRows] = useState(null);
  const [cfg, setCfg] = useState(null);
  const [pick, setPick] = useState({});
  const [busy, setBusy] = useState('');
  const [only, setOnly] = useState(false);
  const load = () => get('/api/oem-mail/log').then((r) => setRows(r.rows)).catch((e) => toast(e.message, true));
  useEffect(() => { load(); get('/api/oem-mail/status').then(setCfg).catch(() => {}); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function check() {
    setBusy('check');
    try {
      const r = await post('/api/oem-mail/check', {});
      toast(`Read ${r.read} new email${r.read === 1 ? '' : 's'} · ${r.updated} RMA update${r.updated === 1 ? '' : 's'}${r.problems?.length ? ` · ${r.problems.join(' ')}` : ''}`, !!r.problems?.length);
      load(); get('/api/oem-mail/status').then(setCfg).catch(() => {});
    } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  async function assign(key) {
    if (!pick[key]) { toast('Choose the RMA first', true); return; }
    setBusy(`a${key}`);
    try { const r = await post('/api/oem-mail/assign', { key, ticketId: pick[key] }); setRows(r.rows); toast('Applied to the chosen RMA'); }
    catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  const todo = (rows || []).filter((r) => ['check', 'no match', 'error'].includes(r.result));
  const list = only ? todo : rows || [];
  const L = cfg?.last;
  return (
    <>
      {!embedded && <div className="page-head"><div><h1>OEM emails</h1><p className="muted">Case emails from the OEM, read every hour 10 am – 6 pm (Mon–Sat). Matching RMAs get the OEM RMA number, courier and expected date.</p></div></div>}
      <section className="panel" id="oem">
        {embedded && <h2>OEM case emails</h2>}
        <div className="spread">
          <div className="small muted">{L ? <>Last check {new Date(L.at).toLocaleString('en-IN')}: {L.read} new email{L.read === 1 ? '' : 's'}, {L.updated} RMA update{L.updated === 1 ? '' : 's'}.{L.problems?.length ? <span className="warn-text"> {L.problems.join(' ')}</span> : null}</> : 'Not checked yet.'}</div>
          <button type="button" className="btn ghost small" disabled={busy === 'check'} onClick={check}><Icon name="mail" size={16} /> {busy === 'check' ? 'Reading…' : 'Check now'}</button>
        </div>
        <label className="check" style={{ marginTop: 8 }}><input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} /> Only emails that need you ({todo.length})</label>
        {!rows ? <p className="muted">Loading…</p> : (
          <div className="tablewrap" style={{ marginTop: 8 }}><table className="data">
            <thead><tr><th>Read</th><th>Email</th><th>From</th><th>RMA</th><th>Result</th></tr></thead>
            <tbody>{list.length ? list.map((r) => (
              <tr key={r.key}>
                <td className="small">{new Date(r.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
                <td className="small">{r.subject}</td>
                <td className="small">{r.source}</td>
                <td>{r.ticket_id ? <Link to={`/rma/${r.ticket_id}`} className="mono">{r.ticket_no}</Link> : '—'}</td>
                <td className={`small ${r.result === 'updated' ? 'ok-text' : ['check', 'no match', 'error'].includes(r.result) ? 'warn-text' : 'muted'}`}><b>{r.result}</b> {r.detail}
                  {r.choices?.length > 0 && <div className="row" style={{ marginTop: 6, gap: 6 }}>
                    <select aria-label="Choose the RMA for this email" value={pick[r.key] || ''} onChange={(e) => setPick({ ...pick, [r.key]: e.target.value })} style={{ maxWidth: 360 }}>
                      <option value="">Choose RMA…</option>
                      {r.choices.map((c) => <option key={c.id} value={c.id}>{c.ticket_no} · {c.faulty_part || 'part'} · {new Date(c.created_at).toLocaleDateString('en-IN')}{c.oem_rma_number ? ` · OEM RMA ${c.oem_rma_number}` : ''}</option>)}
                    </select>
                    <button type="button" className="btn primary small" disabled={busy === `a${r.key}`} onClick={() => assign(r.key)}>{busy === `a${r.key}` ? 'Applying…' : 'Apply'}</button>
                  </div>}
                  {(() => { const c = r.choices?.find((x) => String(x.id) === String(pick[r.key])); return c?.oem_rma_number && r.case_no ? <div className="muted small" style={{ marginTop: 4 }}>Its OEM RMA {c.oem_rma_number} will be replaced by case {r.case_no}.</div> : null; })()}</td>
              </tr>)) : <tr><td colSpan={5} className="muted">{only ? 'Nothing needs you.' : 'No emails read yet.'}</td></tr>}</tbody>
          </table></div>
        )}
      </section>
    </>
  );
}
