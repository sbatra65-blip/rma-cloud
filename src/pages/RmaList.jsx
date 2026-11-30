import { useEffect, useRef, useState } from 'react';
import { get, post, qs } from '../api.js';
import { BULK_EXCEL_MAX, bulkOemExcel, loadOemTemplate, sendOemEmailFor } from '../oemBulk.js';
import { Dialog, Empty, RECEIVED_STAGES, ErrorPanel, Field, Icon, Link, ShowToggle, Skeleton, Status, ageDays, can, fmtMs, navigate, query, useShow, useToast } from '../ui.jsx';

// Saved views: one click for the lists people ask for most. "Active only / All" applies on top.
const VIEWS = [
  ['', 'All RMAs'],
  ['late', 'At OEM over 30 days'],
  ['mine', 'Raised by me'],
  ['heads', 'Head limit overridden'],
  ['closedmonth', 'Closed this month'],
];

export default function RmaList({ user, boot }) {
  // Bulk RMA from photo zips: shortcut on top of the list (same switches as the menu item).
  const bulkOn = boot.settings?.bulk_photos !== false && can.edit(user) && user.bulkPhotos !== false;
  const [drafts, setDrafts] = useState(0);
  useEffect(() => { if (bulkOn) get('/api/drafts/count').then((r) => setDrafts(r.n || 0)).catch(() => {}); }, [bulkOn]);
  const toast = useToast();
  const q0 = query();
  const [show] = useShow();
  const [f, setF] = useState({ q: q0.q || '', status: q0.status || '', view: q0.view || '', category: q0.category || '' });
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [sel, setSel] = useState(() => new Set());
  const [closing, setClosing] = useState(false);
  const [tick, setTick] = useState(0);
  const cats = (boot.masters.categories || []).filter((c) => c.active);
  // Tick RMAs to download their OEM Excel files together (anyone who can edit), or to close them (Manager/Admin).
  const bulk = can.edit(user);
  const canClose = can.manage(user);
  const [xl, setXl] = useState('');
  const [mailing, setMailing] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      history.replaceState({}, '', `/rma?${qs(f)}`);
      get(`/api/rma?${qs({ ...f, show, limit: 500 })}`).then((r) => { setData(r); setError(null); }).catch(setError);
    }, f.q ? 250 : 0);
    return () => clearTimeout(t);
  }, [f, show, tick]);
  useEffect(() => { setSel(new Set()); }, [f, show]);

  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  const toggle = (id) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const rows = data?.rows || [];
  const allOn = rows.length > 0 && rows.every((t) => sel.has(t.id));
  const openSel = rows.filter((t) => sel.has(t.id) && !t.closed_at).map((t) => t.id);
  async function oemExcel() {
    const ids = rows.filter((t) => sel.has(t.id)).map((t) => t.id);
    if (ids.length > BULK_EXCEL_MAX) toast(`Only ${BULK_EXCEL_MAX} RMAs at a time — the first ${BULK_EXCEL_MAX} ticked are included.`, true);
    setXl('Starting…');
    try {
      const r = await bulkOemExcel(ids, user.company?.name, (i, n) => setXl(`Building ${i} of ${n}…`));
      toast(`${r.name} downloaded — ${r.done} OEM Excel file${r.done === 1 ? '' : 's'} and a summary list${r.failed.length ? `. ${r.failed.length} could not be made` : ''}`, !!r.failed.length);
      setTick((n) => n + 1);
    } catch (e) { toast(`Could not build the OEM Excel files: ${e.message}`, true); } finally { setXl(''); }
  }
  const filtered = f.q || f.status || f.view || f.category;
  return (
    <>
      <div className="page-head">
        <div><h1>RMAs</h1><p className="muted">{data ? `${data.rows.length}${data.more ? '+' : ''} ${show === 'active' && !f.status && f.view !== 'closedmonth' ? 'active' : 'shown'}` : 'Loading…'}</p></div>
        <div className="row head-actions">
          <Link to="/devices" className="btn ghost" aria-label="Device history"><Icon name="history" size={18} /> <span>Device history</span></Link>
          <Link to="/reports" className="btn ghost" aria-label="Export"><Icon name="download" size={18} /> <span>Export</span></Link>
          {bulkOn && drafts > 0 && <Link to="/drafts" className="btn ghost" aria-label={`Draft RMAs (${drafts})`}><Icon name="edit" size={18} /> <span>Drafts ({drafts})</span></Link>}
          {bulkOn && <Link to="/rma/bulk" className="btn ghost" aria-label="Upload photo zips" title="Upload zips of photos, one per printer named with its serial — each becomes a draft RMA"><Icon name="upload" size={18} /> <span>Upload photo zips</span></Link>}
          {can.edit(user) && <Link to="/rma/new" className="btn primary wide-only"><Icon name="plus" size={18} /> New RMA</Link>}
        </div>
      </div>

      <div className="spread" style={{ gap: 10, marginBottom: 12, alignItems: 'center' }}>
        <ShowToggle />
        <span className="muted small">{show === 'active' ? 'Hiding RMAs sent back to the customer or closed' : 'Showing every RMA, including completed'}</span>
      </div>
      <div className="views scroll-sm" role="group" aria-label="Saved views" style={{ marginBottom: 12 }}>
        {VIEWS.map(([k, label]) => <button key={k || 'all'} type="button" aria-pressed={!f.status && f.view === k} onClick={() => setF((x) => ({ ...x, status: '', view: k }))}>{label}</button>)}
      </div>

      <div className="filterbar">
        <div className="search">
          <Icon name="search" size={18} />
          <input type="search" placeholder="Search RMA, serial, customer, part…" value={f.q} onChange={(e) => set('q', e.target.value)} aria-label="Search RMAs" />
        </div>
        <label className="small filter">Stage
          <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value, view: '' })}>
            <option value="">Any</option>
            {boot.statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
        </label>
        {cats.length > 1 && (
          <label className="small filter">Device
            <select value={f.category} onChange={(e) => set('category', e.target.value)}>
              <option value="">All devices</option>
              {cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
        )}
      </div>

      {bulk && sel.size > 0 && (
        <div className="selbar" role="region" aria-label="Selected RMAs">
          <b>{sel.size} selected</b>
          <button type="button" className="linkbtn" onClick={() => setSel(new Set())}>Clear</button>
          <button type="button" className="btn primary small" style={{ marginLeft: 'auto' }} disabled={!!xl} onClick={oemExcel}
            title="One ZIP: each RMA's OEM Excel form (with its photos) plus a summary list"><Icon name="download" size={16} /> {xl || `OEM Excel (${sel.size})`}</button>
          <button type="button" className="btn primary small" disabled={!!xl} onClick={() => setMailing(true)}
            title="Send each ticked RMA its own OEM email with its Excel, one after another"><Icon name="mail" size={16} /> Email OEM ({sel.size})</button>
          {canClose && <button type="button" className="btn ghost small" disabled={!openSel.length || !!xl} onClick={() => setClosing(true)}><Icon name="check" size={16} /> Close selected</button>}
        </div>
      )}

      {error && <ErrorPanel error={error} />}
      {!data ? <Skeleton rows={6} /> : !data.rows.length ? (
        <Empty title={filtered ? 'No matching RMAs' : show === 'active' ? 'No active RMAs' : 'No RMAs yet'}>
          {filtered ? 'Try a different search, view or stage.' : show === 'active' ? 'Everything is sent back or closed. Choose “All” to see them.' : 'Raise a new RMA when a faulty part comes in.'}
        </Empty>
      ) : (
        <>
          <div className="tlist mobile-only stagger">
            {data.rows.map((t) => (
              <div key={t.id} className={`tcard-wrap ${bulk ? 'has-check' : ''}`}>
                {bulk && <input type="checkbox" className="tcheck" checked={sel.has(t.id)} onChange={() => toggle(t.id)} aria-label={`Select ${t.ticket_no}`} />}
                <Link to={`/rma/${t.id}`} className="tcard" data-s={t.status}>
                  <div className="top"><span className="no">{t.ticket_no}</span><Status s={t.status} /></div>
                  <h3>{t.customer_company || '—'}</h3>
                  <span className="meta">{[t.category !== 'Printer' ? t.category : null, t.printer_model, t.printer_sn].filter(Boolean).join(' · ')}</span>
                  <span className="meta">{t.faulty_part || '—'}{t.oem_rma_number ? ` · OEM ${t.oem_rma_number}` : ''} · {ageDays(t.created_at)}d old</span>
                  <SnPair t={t} />
                </Link>
              </div>
            ))}
          </div>
          <div className="tablewrap desktop-only">
            <table className="data stagger-rows">
              <thead><tr>
                {bulk && <th style={{ width: 36 }}><input type="checkbox" checked={allOn} disabled={!rows.length} aria-label="Select all shown"
                  onChange={() => setSel(allOn ? new Set() : new Set(rows.map((t) => t.id)))} /></th>}
                <th>RMA</th><th>Customer</th><th>Device</th><th>Part · serial sent → received</th><th>Stage</th><th>OEM RMA</th><th>Photos</th><th style={{ textAlign: 'right' }}>Age</th></tr></thead>
              <tbody>
                {data.rows.map((t, ri) => {
                  const age = ageDays(t.created_at);
                  return (
                    <tr key={t.id} onClick={(e) => { if (!['A', 'INPUT'].includes(e.target.tagName)) navigate(`/rma/${t.id}`); }} style={{ cursor: 'pointer', '--row': ri }} className={sel.has(t.id) ? 'selected' : ''}>
                      {bulk && <td><input type="checkbox" checked={sel.has(t.id)} onChange={() => toggle(t.id)} aria-label={`Select ${t.ticket_no}`} /></td>}
                      <td className="nowrap"><Link to={`/rma/${t.id}`} className="mono">{t.ticket_no}</Link>{t.is_imported ? <div className="tiny muted">Imported</div> : null}</td>
                      <td style={{ fontWeight: 600 }}>{t.customer_company || '—'}<div className="tiny muted" style={{ fontWeight: 500 }}>{t.customer_city}</div></td>
                      <td>{t.printer_model || '—'}<div className="tiny muted mono">{t.printer_sn}{t.category && t.category !== 'Printer' ? ` · ${t.category}` : ''}</div></td>
                      <td>{t.faulty_part || '—'}{t.head_override_reason ? <span className="pill warn" style={{ marginLeft: 6 }} title={t.head_override_reason}>Head limit</span> : null}
                        <SnPair t={t} /></td>
                      <td><Status s={t.status} /></td>
                      <td className="mono" style={{ color: 'var(--text-2)' }}>{t.oem_rma_number || '—'}</td>
                      <td className="num">{t.inbound_photos}{t.outbound_photos ? ` / ${t.outbound_photos}` : ''}</td>
                      <td className="nowrap num" style={{ textAlign: 'right', fontWeight: 600, color: age > 30 && !t.closed_at ? 'var(--rust)' : undefined }}>
                        {t.closed_at ? <span className="muted" style={{ fontWeight: 500 }}>{fmtMs(t.closed_at)}</span> : `${age} d`}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {data.more && <p className="muted small" style={{ marginTop: 10 }}>Showing the newest 500. Search or filter to narrow down, or use Reports.</p>}
          {bulk && <p className="muted small desktop-only" style={{ marginTop: 10 }}>Tip: tick RMAs and press “OEM Excel” to download all their OEM forms in one go (pick Stage “Open” for the ones still to send).{canClose ? ' To clear old finished RMAs, pick Stage “Dispatched to customer”, tick the box at the top, then Close selected.' : ''}</p>}
        </>
      )}
      {mailing && <BulkEmail rows={(data?.rows || []).filter((t) => sel.has(t.id))} onClose={(sent) => { setMailing(false); if (sent) { setSel(new Set()); setTick((n) => n + 1); } }} />}
      {closing && <BulkClose ids={openSel} rows={data?.rows || []} onClose={() => setClosing(false)}
        onDone={(r) => { setClosing(false); setSel(new Set()); setTick((n) => n + 1); toast(`${r.closed} RMA${r.closed === 1 ? '' : 's'} closed${r.skipped.length ? `, ${r.skipped.length} already closed` : ''}`); }} />}
    </>
  );
}

// Faulty part serial sent to the OEM → serial of the part received back.
function SnPair({ t }) {
  if (!t.faulty_part_sn && !t.received_part_sn && !RECEIVED_STAGES.includes(t.status)) return null;
  return (
    <div className="snpair">
      {t.faulty_part_sn || '—'}
      {RECEIVED_STAGES.includes(t.status) && <><span className="arrow" aria-label="received">→</span>
        {t.received_part_sn ? <span className="new">{t.received_part_sn}</span> : <span style={{ color: 'var(--amber)', fontFamily: 'var(--font)' }}>received serial missing</span>}</>}
      {t.part_sn_note && <span className="pill warn" style={{ marginLeft: 6, fontFamily: 'var(--font)' }} title={t.part_sn_note}>Serial differs</span>}
    </div>
  );
}

function BulkClose({ ids, rows, onClose, onDone }) {
  const [type, setType] = useState('close');
  const [remarks, setRemarks] = useState('');
  const [err, setErr] = useState({});
  const [busy, setBusy] = useState(false);
  const byStage = {};
  for (const t of rows) if (ids.includes(t.id)) byStage[t.status_label || t.status] = (byStage[t.status_label || t.status] || 0) + 1;
  async function go(e) {
    e.preventDefault();
    setBusy(true);
    try { onDone(await post('/api/rma/bulk-close', { ids, type, remarks })); } catch (x) { setErr({ form: Object.keys(x.fields || {}).length ? null : x.message, ...(x.fields || {}) }); } finally { setBusy(false); }
  }
  return (
    <Dialog open onClose={onClose} title={`Close ${ids.length} RMA${ids.length === 1 ? '' : 's'}`}>
      <form className="stack" onSubmit={go} noValidate>
        {err.form && <div className="formerror">{err.form}</div>}
        <p className="small">{Object.entries(byStage).map(([s, n]) => `${n} ${s}`).join(' · ')}. They move to Closed and drop out of “Active only”. Each RMA's history records the bulk close with your name.</p>
        <Field label="Close as">
          <select value={type} onChange={(e) => setType(e.target.value)}>
            <option value="close">Closed — repaired / replaced</option>
            <option value="close_returned">Closed — returned without repair</option>
          </select>
        </Field>
        <Field label="Remark" required error={err.remarks} hint="Saved on every RMA closed">
          <input type="text" maxLength={500} value={remarks} onChange={(e) => setRemarks(e.target.value)} placeholder="e.g. Delivered to customer; old RMAs closed" />
        </Field>
        <div className="row end">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Closing…' : `Close ${ids.length}`}</button>
        </div>
      </form>
    </Dialog>
  );
}

// Email the OEM for several RMAs: one email per RMA (its own subject, message and OEM Excel with photos), sent one
// after another so each is checked and recorded on its RMA. The company's "Always Bcc" is added to every email.
const BULK_MAIL_MAX = 50;
const GAP_MS = 1200; // pause between emails, well inside the mail service's sending rate
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function BulkEmail({ rows, onClose }) {
  const toast = useToast();
  const [ctx, setCtx] = useState(null);
  const [f, setF] = useState({ to: '', cc: '' });
  const [skipSent, setSkipSent] = useState(true);
  const [state, setState] = useState({}); // id → { s: 'sending' | 'sent' | 'failed' | 'skipped', error }
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const stop = useRef(false);
  const list = rows.slice(0, BULK_MAIL_MAX);
  useEffect(() => {
    if (!list.length) return;
    get(`/api/rma/${list[0].id}/email`).then((c) => { setCtx(c); setF({ to: c.to.join(', '), cc: c.cc.join(', ') }); }).catch((e) => setError(e.message));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const already = list.filter((t) => t.oem_email_sent_at);
  const todo = list.filter((t) => !(skipSent && t.oem_email_sent_at) && state[t.id]?.s !== 'sent');
  const sentN = list.filter((t) => state[t.id]?.s === 'sent').length;
  const failedN = list.filter((t) => state[t.id]?.s === 'failed').length;
  const doneAny = sentN + failedN > 0;
  const emails = (v) => v.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);

  async function run(only) {
    const to = emails(f.to);
    const bad = [...to, ...emails(f.cc)].find((e) => !/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(e));
    if (!to.length) { setError('Enter at least one OEM email address in To.'); return; }
    if (bad) { setError(`Not a valid email: ${bad}`); return; }
    setError('');
    setRunning(true);
    stop.current = false;
    let template;
    try { template = await loadOemTemplate(); } catch (e) { setError(`Could not load the OEM Excel template: ${e.message}`); setRunning(false); return; }
    const queue = only || todo;
    for (let i = 0; i < queue.length; i++) {
      if (stop.current) break;
      const t = queue[i];
      setState((s) => ({ ...s, [t.id]: { s: 'sending' } }));
      try {
        await sendOemEmailFor(t.id, template, { to: f.to, cc: f.cc });
        setState((s) => ({ ...s, [t.id]: { s: 'sent' } }));
      } catch (e) {
        setState((s) => ({ ...s, [t.id]: { s: 'failed', error: e.message } }));
      }
      if (i < queue.length - 1 && !stop.current) await pause(GAP_MS);
    }
    setRunning(false);
  }

  const pill = (t) => {
    const st = state[t.id];
    if (st?.s === 'sending') return <span className="pill">Sending…</span>;
    if (st?.s === 'sent') return <span className="pill ok">Sent</span>;
    if (st?.s === 'failed') return <span className="pill bad" title={st.error}>Failed</span>;
    if (skipSent && t.oem_email_sent_at) return <span className="pill">Already emailed — skipped</span>;
    return <span className="pill warn">To send</span>;
  };

  return (
    <Dialog open onClose={() => { if (!running) onClose(sentN > 0); }} title={`Email the OEM — ${list.length} RMA${list.length === 1 ? '' : 's'} selected`} wide>
      <div className="stack">
        {rows.length > BULK_MAIL_MAX && <div className="warnbox">Only {BULK_MAIL_MAX} RMAs at a time — the first {BULK_MAIL_MAX} ticked are included.</div>}
        <p className="small muted" style={{ margin: 0 }}>Each RMA gets <b>its own email</b> with its subject, message and OEM Excel (with photos), sent one after another — the same email as "Email to OEM" on the RMA. Each RMA is marked as emailed and moves to "Awaiting OEM RMA".</p>
        {error && <div className="formerror">{error}</div>}
        {!ctx && !error ? <Skeleton rows={2} /> : (
          <div className="fields">
            <Field label="To" required hint="OEM addresses — separate several with commas" className="wide"><input type="text" value={f.to} disabled={running} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
            <Field label="Cc" className="wide"><input type="text" value={f.cc} disabled={running} onChange={(e) => setF({ ...f, cc: e.target.value })} /></Field>
            <div className="wide small">
              <b>Bcc (always):</b>{' '}
              {ctx?.bcc?.length ? <span className="mono">{ctx.bcc.join(', ')}</span> : <span style={{ color: 'var(--amber)' }}>none set — an Admin can add it in Company settings → Email to the OEM → Always Bcc</span>}
            </div>
          </div>
        )}
        {already.length > 0 && <label className="check small"><input type="checkbox" checked={skipSent} disabled={running} onChange={(e) => setSkipSent(e.target.checked)} /> Skip the {already.length} RMA{already.length === 1 ? '' : 's'} already emailed to the OEM</label>}
        <div className="mailrows">
          {list.map((t) => (
            <div key={t.id} className="mailrow">
              <span className="mono"><b>{t.ticket_no}</b></span>
              <span className="small muted">{t.customer_company} · {[t.printer_model, t.printer_sn, t.faulty_part].filter(Boolean).join(' · ')}{!t.inbound_photos ? ' · no photos' : ''}</span>
              {pill(t)}
              {state[t.id]?.s === 'failed' && <span className="small" style={{ gridColumn: '1 / -1', color: 'var(--rust)' }}>{state[t.id].error}</span>}
            </div>
          ))}
        </div>
        {doneAny && <p className="small" style={{ margin: 0 }}><b>{sentN}</b> sent{failedN ? <>, <b style={{ color: 'var(--rust)' }}>{failedN} failed</b></> : ''}{running ? '…' : '.'}</p>}
        <div className="row end">
          {running ? <button type="button" className="btn ghost" onClick={() => { stop.current = true; toast('Stopping after the email being sent now'); }}>Stop</button>
            : <button type="button" className="btn ghost" onClick={() => onClose(sentN > 0)}>{doneAny ? 'Close' : 'Cancel'}</button>}
          {!running && failedN > 0 && <button type="button" className="btn" onClick={() => run(list.filter((t) => state[t.id]?.s === 'failed'))}>Retry {failedN} failed</button>}
          {!running && todo.length > 0 && <button type="button" className="btn primary" disabled={!ctx} onClick={() => run()}><Icon name="mail" size={18} /> Send {todo.length} email{todo.length === 1 ? '' : 's'}</button>}
          {running && <span className="small muted">Sending {sentN + failedN + 1} of {sentN + failedN + list.filter((t) => state[t.id]?.s === 'sending').length + todo.filter((t) => !state[t.id]).length}…</span>}
        </div>
      </div>
    </Dialog>
  );
}
