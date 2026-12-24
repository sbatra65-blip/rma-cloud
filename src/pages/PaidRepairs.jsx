// Paid repairs: out-of-warranty jobs the customer pays for. Own list, own numbers and own reports, never counted as
// warranty RMAs. Server: worker/paidrepairs.js.
import { useEffect, useMemo, useState } from 'react';
import { api, compressImage, del, downloadBlob, get, isPdf, post, qs } from '../api.js';
import { writeTable } from '../excel.js';
import { Dialog, Empty, ErrorPanel, Field, Icon, Link, Skeleton, Status, can, fmtDate, fmtMs, navigate, query, todayISO, useLoad, useToast } from '../ui.jsx';
import PhotoViewer from './PhotoViewer.jsx';

const API = '/api/paid-repairs';
const FLOW = ['CHECK', 'ESTIMATE', 'REPAIR', 'READY', 'DELIVERED'];
const LABEL = { CHECK: 'Checking', ESTIMATE: 'Waiting for approval', REPAIR: 'In repair', READY: 'Ready to deliver', DELIVERED: 'Delivered', DECLINED: 'Returned unrepaired' };
// Stage colours are the ones RMAs use, so they work in light and dark.
const TONE = { CHECK: 'OPEN', ESTIMATE: 'AWAITING_OEM_RMA', REPAIR: 'DISPATCHED_TO_OEM', READY: 'GOODS_RECEIVED_FROM_OEM', DELIVERED: 'CLOSED', DECLINED: 'CLOSED_RETURNED' };
const rs = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const istDay = (ms) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);
const daysOpen = (j) => Math.max(0, Math.round((Date.parse(j.closed_on || todayISO()) - Date.parse(j.opened_on)) / 864e5));
const printerUrl = (sn) => `/paid-repairs/printer/${encodeURIComponent(sn)}`;
const Stage = ({ s }) => <Status s={TONE[s]} label={LABEL[s]} />;
function Pay({ j }) {
  const m = j.money;
  if (!j.inv_no) return m.paid ? <span className="pill accent">Advance {rs(m.paid)}</span> : <span className="pill">Not billed</span>;
  return m.due ? <span className="pill warn">Due {rs(m.due)}</span> : <span className="pill ok">Paid</span>;
}
const Note = ({ tone = '', icon = 'alert', children }) => <div className={`pd-note ${tone}`}><Icon name={icon} size={18} /><span>{children}</span></div>;

function Tabs({ tab, requests }) {
  return (
    <div className="tabs" role="tablist">
      {[['jobs', 'Jobs'], ['requests', `Requests${requests === undefined ? '' : ` (${requests})`}`], ['report', 'Report']].map(([k, l]) => (
        <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => navigate(k === 'jobs' ? '/paid-repairs' : `/paid-repairs?tab=${k}`)}>{l}</button>))}
    </div>
  );
}

// ---------------------------------------------------------------- list, requests, report
export default function PaidRepairs({ user, onChange }) {
  const tab = ['requests', 'report'].includes(query().tab) ? query().tab : 'jobs';
  const [data, reload, error] = useLoad(() => get(API), []);
  const edit = can.edit(user);
  if (error) return <ErrorPanel error={error} retry={reload} />;
  return (
    <>
      <div className="page-head">
        <div><h1>Paid repairs</h1><p className="muted">Out-of-warranty jobs the customer pays for. Kept apart from warranty RMAs.</p></div>
        {edit && <Link to="/paid-repairs/new" className="btn primary"><Icon name="plus" size={18} /> New paid repair</Link>}
      </div>
      <Tabs tab={tab} requests={edit ? data?.requests : undefined} />
      {!data ? <Skeleton rows={5} /> : tab === 'requests' ? <Requests user={user} onDone={() => { reload(); onChange?.(); }} /> : tab === 'report' ? <Report /> : <Jobs rows={data.rows} edit={edit} />}
    </>
  );
}

const VIEWS = [['', 'All open', (j) => !j.closed_on], ['CHECK', 'To check', (j) => j.status === 'CHECK'], ['ESTIMATE', 'Waiting for approval', (j) => j.status === 'ESTIMATE'],
  ['REPAIR', 'In repair', (j) => j.status === 'REPAIR'], ['READY', 'Ready', (j) => j.status === 'READY'], ['due', 'Payment due', (j) => j.money.due > 0], ['all', 'All', () => true]];
function Jobs({ rows, edit }) {
  const [view, setView] = useState('');
  const [q, setQ] = useState('');
  const bare = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const k = q.trim().toLowerCase();
  const list = rows.filter(VIEWS.find((v) => v[0] === view)[2])
    .filter((j) => !k || [j.job_no, j.customer, j.sn, j.model, j.inv_no, j.pi_no, j.person, j.phone].join(' ').toLowerCase().includes(k) || (bare(k).length > 2 && bare(j.sn).includes(bare(k))));
  if (!rows.length) {
    return <section className="panel"><Empty icon="card" title="No paid repairs yet" action={edit ? <Link to="/paid-repairs/new" className="btn primary">New paid repair</Link> : null}>
      When a printer is out of warranty, start its repair here.</Empty></section>;
  }
  return (
    <>
      <div className="views scroll-sm" role="group" aria-label="Views" style={{ margin: '12px 0' }}>
        {VIEWS.map(([v, l, f]) => <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>{l} <span className="count">{rows.filter(f).length}</span></button>)}
      </div>
      <div className="filterbar"><div className="search"><Icon name="search" size={18} />
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search job, serial, customer, invoice" aria-label="Search paid repairs" /></div></div>
      {!list.length ? <section className="panel"><Empty icon="card" title="No jobs here">Pick another view or clear the search.</Empty></section> : (
        <>
          <div className="tlist mobile-only">{list.map((j) => (
            <Link key={j.id} className="tcard" to={`/paid-repairs/${j.id}`} data-s={TONE[j.status]}>
              <div className="top"><span className="no">{j.job_no}</span><Stage s={j.status} /></div>
              <h3>{j.customer}</h3><span className="meta">{j.model} · {j.sn}</span>
              <div className="top"><span className="meta">{j.lines.length ? `${rs(j.money.total)} with GST` : 'No estimate yet'}</span><Pay j={j} /></div>
            </Link>))}</div>
          <div className="tablewrap desktop-only"><table className="data">
            <thead><tr><th>Job</th><th>Customer</th><th>Printer</th><th>Came from</th><th>Stage</th><th className="pd-r">Amount</th><th>Payment</th><th className="pd-r">Age</th></tr></thead>
            <tbody>{list.map((j) => (
              <tr key={j.id} className="clickable" onClick={() => navigate(`/paid-repairs/${j.id}`)}>
                <td className="nowrap"><Link className="mono" to={`/paid-repairs/${j.id}`} >{j.job_no}</Link></td>
                <td style={{ fontWeight: 600 }}>{j.customer}<div className="tiny muted">{j.city}</div></td>
                <td>{j.model}<div className="tiny muted mono">{j.sn}</div></td>
                <td>{j.src_label}</td><td><Stage s={j.status} /></td>
                <td className="pd-r">{j.lines.length ? rs(j.money.total) : '—'}</td><td><Pay j={j} /></td>
                <td className="pd-r nowrap">{j.closed_on ? fmtDate(j.closed_on) : `${daysOpen(j)} d`}</td>
              </tr>))}</tbody>
          </table></div>
        </>
      )}
    </>
  );
}

function Requests({ user, onDone }) {
  const toast = useToast();
  const [data, reload, error] = useLoad(() => (can.edit(user) ? get(`${API}/requests`) : Promise.resolve({ rows: [] })), []);
  const [busy, setBusy] = useState(0);
  const [view, setView] = useState(null);
  if (error) return <ErrorPanel error={error} retry={reload} />;
  if (!data) return <Skeleton rows={3} />;
  async function act(r, what) {
    setBusy(r.id);
    try {
      const x = await post(`${API}/requests/${r.id}/${what}`);
      onDone();
      if (what === 'accept') { toast(`${r.ref || r.sn} is now ${x.job_no}`); navigate(`/paid-repairs/${x.id}`); } else { toast('Moved to Draft RMAs'); await reload(); }
    } catch (e) { toast(e.message, true); } finally { setBusy(0); }
  }
  return (
    <>
      <p className="muted small" style={{ margin: '12px 0' }}>Printers sent on your website's Raise an RMA page come here when their warranty is over or the serial is not in your records. Printers still covered go to Draft RMAs. A request not accepted in 30 days is removed.</p>
      {!data.rows.length ? <section className="panel"><Empty icon="check" title="No requests waiting">Accepted requests are in Jobs.</Empty></section> : data.rows.map((r) => (
        <section key={r.id} className="panel pd-req">
          <div><span className="mono small">{r.ref}</span><h3>{r.customer}</h3>
            <div className="small muted">{[r.person, r.phone, r.city, fmtMs(r.at)].filter(Boolean).join(' · ')}</div>
            {r.photos.length > 0 && <div className="row tight" style={{ marginTop: 6 }}><button type="button" className="btn ghost small" onClick={() => setView({ r, i: 0 })}><Icon name="camera" size={16} /> {r.photos.length} photo{r.photos.length === 1 ? '' : 's'}</button></div>}</div>
          <div><b>{r.model || 'Model not known'}</b> <Link to={printerUrl(r.sn)} className="mono small">{r.sn}</Link>
            <div className="small" style={{ margin: '4px 0 6px' }}>{r.problem || 'No problem written'}</div>
            <span className={`pill ${r.cover.kind === 'ended' ? 'warn' : ''}`}>{r.cover.text}</span>
            {r.fee && <div className="small" style={{ marginTop: 6 }}><span className="pill warn">Fee ₹{r.fee}</span> {r.utr ? `UTR ${r.utr}` : 'see the screenshot'}, confirm it was received</div>}</div>
          <div className="row tight">
            <button type="button" className="btn primary small" disabled={!!busy} onClick={() => act(r, 'accept')}>{busy === r.id ? 'Working…' : 'Accept as paid repair'}</button>
            <button type="button" className="btn ghost small" disabled={!!busy} onClick={() => act(r, 'to-draft')}>Move to Draft RMAs</button>
          </div>
        </section>))}
      <PhotoViewer photos={view ? view.r.photos : []} index={view ? view.i : null} onIndex={(i) => setView({ ...view, i })} onClose={() => setView(null)} srcOf={(p) => `/api/drafts/photos/${p.id}`} />
    </>
  );
}

// ---------------------------------------------------------------- new job
const BLANK = { sn: '', gstin: '', customer: '', person: '', phone: '', email: '', address: '', city: '', state: '', pin: '', model: '', got: '', problem: '' };
const CUST = { name: 'customer', person: 'person', phone: 'phone', email: 'email', gstin: 'gstin', address: 'address', city: 'city', state: 'state', pin: 'pin' };
const custFields = (c) => Object.fromEntries(Object.entries(CUST).filter(([k]) => c?.[k]).map(([k, f]) => [f, String(c[k])]));

export function PaidNew({ onChange }) {
  const toast = useToast();
  const [f, setF] = useState(() => {
    // From "Start paid repair" on the New RMA form.
    try { const p = JSON.parse(sessionStorage.getItem('paid-prefill') || 'null'); sessionStorage.removeItem('paid-prefill'); return { ...BLANK, ...(p || {}) }; } catch { return { ...BLANK }; }
  });
  const [errors, setErrors] = useState({});
  const [known, setKnown] = useState(null); // { printer } or { customer }
  const [busy, setBusy] = useState('');
  const set = (k) => (e) => { const v = e.target.value; setF((x) => ({ ...x, [k]: v, ...(k === 'gstin' || k === 'customer' ? { zohoId: '' } : {}) })); setErrors((x) => ({ ...x, [k]: '' })); };
  const fill = (o) => { setF((x) => ({ ...x, ...Object.fromEntries(Object.entries(o).filter(([, v]) => v)) })); setErrors({}); };

  async function checkPrinter(sn = f.sn) {
    if (!String(sn).trim()) { setErrors({ sn: 'Enter the serial number' }); return; }
    setBusy('sn');
    try {
      const r = await get(`${API}/serial?${qs({ sn })}`);
      setKnown({ printer: r });
      fill({ sn: r.sn, model: r.model, ...custFields(r.customer), ...(r.customer?.zohoId ? { zohoId: r.customer.zohoId } : {}) });
    } catch (e) { setErrors(e.fields || {}); if (!e.fields?.sn) toast(e.message, true); } finally { setBusy(''); }
  }
  async function checkCustomer() {
    if (!f.gstin.trim()) { setErrors({ gstin: 'Enter the GSTIN' }); return; }
    setBusy('gstin');
    try {
      const r = await get(`${API}/customer?${qs({ gstin: f.gstin })}`);
      setKnown({ customer: r });
      if (r.found) fill({ ...custFields(r.customer), gstin: r.gstin, zohoId: r.customer.zohoId || '' });
      else setF((x) => ({ ...x, gstin: r.gstin, state: x.state || r.state }));
    } catch (e) { setErrors(e.fields || {}); if (!e.fields?.gstin) toast(e.message, true); } finally { setBusy(''); }
  }
  useEffect(() => { if (query().sn) { setF((x) => ({ ...x, sn: query().sn })); checkPrinter(query().sn); } else if (f.sn) checkPrinter(f.sn); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function save(e) {
    e.preventDefault();
    setBusy('save');
    try {
      const r = await post(API, f);
      toast(`${r.job_no} saved. ${r.message}.`);
      onChange?.();
      navigate(`/paid-repairs/${r.id}`, { replace: true });
    } catch (x) {
      setErrors({ ...(x.fields || {}), form: Object.keys(x.fields || {}).length ? 'Please fix the highlighted fields.' : x.message, openJob: x.data?.openJob });
      window.scrollTo({ top: 0, behavior: 'smooth' });
      setBusy('');
    }
  }
  const F = (k, label, props = {}, field = {}) => <Field label={label} error={errors[k]} {...field}><input type="text" value={f[k]} onChange={set(k)} autoComplete="off" {...props} /></Field>;
  const p = known?.printer; const c = known?.customer;
  return (
    <form onSubmit={save} noValidate>
      <div className="page-head"><div><Link to="/paid-repairs" className="small muted" style={{ textDecoration: 'none' }}>← Paid repairs</Link>
        <h1>New paid repair</h1><p className="muted">Check the printer or the customer first. What we already know fills itself.</p></div></div>
      {errors.form && <div className="formerror" role="alert" style={{ marginBottom: 14 }}>{errors.form}{errors.openJob && <> <Link to={`/paid-repairs/${errors.openJob}`}>Open that job</Link></>}</div>}
      <section className="panel formsec">
        <div className="section-title"><i>1</i><h2>Do we know them?</h2></div>
        <div className="pd-ways">
          <div className="stack">{F('sn', 'Printer serial number', { className: 'upper', onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); checkPrinter(); } } }, { required: true })}
            <button type="button" className="btn ghost" disabled={busy === 'sn'} onClick={() => checkPrinter()}><Icon name="printer" size={18} /> {busy === 'sn' ? 'Checking…' : 'Check printer'}</button></div>
          <div className="stack">{F('gstin', 'Customer GSTIN', { className: 'upper', maxLength: 15, onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); checkCustomer(); } } })}
            <button type="button" className="btn ghost" disabled={busy === 'gstin'} onClick={checkCustomer}><Icon name="search" size={18} /> {busy === 'gstin' ? 'Looking in Zoho…' : 'Check customer in Zoho'}</button></div>
        </div>
        <div className="stack" aria-live="polite" style={{ marginTop: known ? 12 : 0 }}>
          {p && <KnownPrinter p={p} />}
          {c && (c.found ? (
            <div className="pd-box">
              <Note tone="ok" icon="check">{c.zoho ? 'Existing customer in Zoho Books.' : 'In your customer list.'} Their details are filled in below.</Note>
              <dl className="kv"><dt>Company</dt><dd>{c.customer.name}</dd><dt>GSTIN</dt><dd className="mono">{c.gstin}</dd><dt>Address</dt><dd>{[c.customer.address, c.customer.city, c.customer.state, c.customer.pin].filter(Boolean).join(', ') || '—'}</dd></dl>
              {c.printers.length > 0 && <div><b className="small">Their printers in our records</b><div className="row tight" style={{ marginTop: 6 }}>
                {c.printers.map((x) => <button key={x.sn} type="button" className="chip" onClick={() => { fill({ sn: x.sn }); checkPrinter(x.sn); }}>{x.model ? `${x.model} ` : ''}<span className="mono">{x.sn}</span></button>)}</div></div>}
            </div>
          ) : c.zoho ? <Note icon="user">Not in Zoho Books, so this is a new customer from {c.state}. Fill the details below. The customer is added to Zoho when you make the PI.</Note>
            : <Note>The GSTIN is right ({c.state}), but Zoho Books could not be checked. {c.note}</Note>)}
        </div>
      </section>
      <section className="panel formsec">
        <div className="section-title"><i>2</i><h2>Customer</h2></div>
        <div className="fields">
          {F('customer', 'Company', {}, { required: true })}{F('person', 'Contact person', {}, { required: true })}
          {F('phone', 'Mobile', { type: 'tel' }, { required: true })}{F('email', 'Email', { type: 'email' }, { hint: 'The estimate goes here' })}
          {F('address', 'Address', {}, { className: 'wide' })}{F('city', 'City')}{F('state', 'State')}{F('pin', 'PIN code', { inputMode: 'numeric', maxLength: 6 })}
        </div>
      </section>
      <section className="panel formsec">
        <div className="section-title"><i>3</i><h2>Printer and problem</h2></div>
        <div className="fields">
          {F('model', 'Model', {}, { required: true })}{F('got', 'What came with it', { placeholder: 'Power cable, ribbon, box' })}
          <Field label="Problem" required error={errors.problem} className="wide"><textarea value={f.problem} onChange={set('problem')} maxLength={1000} /></Field>
        </div>
      </section>
      <div className="savebar"><Link to="/paid-repairs" className="btn ghost">Cancel</Link><button className="btn primary" disabled={!!busy}>{busy === 'save' ? 'Saving…' : 'Save and open job'}</button></div>
    </form>
  );
}

function KnownPrinter({ p }) {
  const covered = ['covered', 'warranty'].includes(p.cover.kind);
  return (
    <>
      {covered && <Note>This printer is still covered ({p.cover.text}). Raise a warranty RMA, unless the damage is not covered.</Note>}
      {p.openJob && <Note>This printer already has an open paid repair, <Link to={`/paid-repairs/${p.openJob.id}`} className="mono">{p.openJob.job_no}</Link>. Add the new problem there.</Note>}
      {!p.known ? <Note icon="printer">First time we see <span className="mono">{p.sn}</span>. It is saved as a new printer when you save this job.</Note> : (
        <div className="pd-box">
          <Note tone="ok" icon="check">This printer is already in our records. It is not added again, this repair is added to its record.</Note>
          <dl className="kv">
            <dt>Printer</dt><dd>{p.model} <span className="mono">{p.sn}</span></dd>
            {p.customer?.name && <><dt>Customer</dt><dd>{p.customer.name}</dd></>}
            <dt>In our records from</dt><dd>{p.from.text}{p.from.date ? ` · ${fmtDate(p.from.date)}` : ''}</dd>
            <dt>Cover</dt><dd>{p.cover.text}</dd>
            <dt>Earlier repairs</dt><dd>{p.jobs.length ? `${p.jobs.length} paid` : 'No paid repair yet'}{p.rmas ? `, ${p.rmas} under warranty` : ''}</dd>
          </dl>
          {p.jobs.length > 0 && <div className="pd-scroll"><table className="pd-lines"><thead><tr><th>Paid repair</th><th>Problem</th><th>Stage</th></tr></thead><tbody>
            {p.jobs.map((j) => <tr key={j.id}><td><Link className="mono small" to={`/paid-repairs/${j.id}`}>{j.job_no}</Link><div className="tiny muted">{fmtDate(j.opened_on)}</div></td><td>{j.problem}</td><td><Stage s={j.status} /></td></tr>)}</tbody></table></div>}
          <Link className="small" to={printerUrl(p.sn)}>Open this printer's record</Link>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- one job
export function PaidDetail({ user, boot, id }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('details');
  const [dlg, setDlg] = useState('');
  const load = () => get(`${API}/${id}`).then(setData).catch(setError);
  useEffect(() => { load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <ErrorPanel error={error} retry={() => { setError(null); load(); }} />;
  if (!data) return <Skeleton rows={6} />;
  const j = data.job; const m = j.money; const edit = can.edit(user);
  const done = (d, msg) => { if (d?.job) setData(d); setDlg(''); if (msg) toast(msg); };
  const step = async (s, body, msg) => { try { done(await post(`${API}/${j.id}/step`, { step: s, ...body }), msg); } catch (e) { toast(e.message, true); } };
  const at = FLOW.indexOf(j.status);
  const B = (label, on, cls = 'primary', icon) => <button type="button" className={`btn ${cls}`} onClick={on}>{icon && <Icon name={icon} size={18} />} {label}</button>;
  const payBtn = <button type="button" className="btn ghost" onClick={() => setDlg('pay')}>Record payment</button>;
  const next = {
    CHECK: ['Write down the fault and make the estimate', 'Add the parts and the service charge below, then send it to the customer.', B('Send estimate', () => setDlg('send'), 'primary', 'mail')],
    ESTIMATE: ['Wait for the customer\'s approval', 'The repair stays locked until you record how they approved.', <>{B('Customer said no', () => setDlg('decline'), 'ghost')}{B('Record approval', () => setDlg('approve'), 'primary', 'check')}</>],
    REPAIR: ['Repair and test it', 'Mark it ready once it prints well.', B('Mark ready', () => step('ready', {}, 'Marked ready'), 'primary', 'check')],
    READY: j.inv_no ? ['Hand it over', m.due ? `${rs(m.due)} is still due. You can deliver now and collect later.` : 'Fully paid.', <>{m.due > 0 && payBtn}{B('Mark delivered', () => setDlg('deliver'), 'primary', 'truck')}</>]
      : j.pi_no ? ['Collect the payment and bill it', `${j.pi_no} is in Zoho Books. ${rs(m.left)} to collect against it.`, <>{m.left > 0 && payBtn}{B('Add invoice', () => setDlg('invoice'), 'primary', 'file')}</>]
        : ['Make the PI', 'Enter the final amount. The PI is made in Zoho Books after the customer check.', <>{B('Invoice without PI', () => setDlg('invoice'), 'ghost')}{B('Make PI in Zoho', () => setDlg('pi'), 'primary', 'file')}</>],
    DELIVERED: m.due > 0 ? ['Collect the payment', `${rs(m.due)} is due since ${fmtDate(j.closed_on)}.`, B('Record payment', () => setDlg('pay'), 'primary', 'card')] : null,
  }[j.status];

  function print() {
    document.documentElement.classList.add('print-receipt');
    const off = () => { document.documentElement.classList.remove('print-receipt'); window.removeEventListener('afterprint', off); };
    window.addEventListener('afterprint', off);
    window.print();
  }
  async function track() {
    try { const r = await post(`${API}/${j.id}/track-email`); toast(`Status link sent to ${r.to}`); load(); } catch (e) { toast(e.message, true); }
  }
  return (
    <>
      <Receipt j={j} boot={boot} user={user} />
      <div className="page-head">
        <div><Link to="/paid-repairs" className="small muted" style={{ textDecoration: 'none' }}>← Paid repairs</Link>
          <h1 className="mono" style={{ fontSize: '1.35rem' }}>{j.job_no}</h1>
          <p className="row tight" style={{ marginTop: 6 }}><Stage s={j.status} /> <Pay j={j} /> <b className="small">{j.customer}</b><span className="muted small">{j.model} · opened {fmtDate(j.opened_on)}</span></p></div>
        <div className="row head-actions noprint">
          <button type="button" className="btn ghost small" onClick={print}><Icon name="printer" size={16} /> Print receipt</button>
          {edit && <button type="button" className="btn ghost small" onClick={track}><Icon name="mail" size={16} /> Send tracking email</button>}
        </div>
      </div>
      <section className="panel">
        {at >= 0 && <div data-s={TONE[j.status]}>
          <div className="stepper" aria-hidden="true">{FLOW.map((s, i) => <i key={s} className={`${i <= at ? 'done' : ''} ${i === at && at < 4 ? 'now' : ''}`} />)}</div>
          <div className="steplabels" aria-label={`Step ${at + 1} of 5`}><span>Checking</span><span>Approval</span><span>Repair</span><span>Ready</span><span>Delivered</span></div></div>}
        {next && edit ? <div className="nextstep" style={{ marginTop: 16 }}><div><h2>{next[0]}</h2><p>{next[1]}</p></div><div className="row" style={{ gap: 8 }}>{next[2]}</div></div>
          : !next && <p style={{ marginTop: at < 0 ? 0 : 14 }}><b>{j.status === 'DECLINED' ? 'Returned to the customer unrepaired.' : 'Finished and fully paid.'}</b></p>}
      </section>
      <div className="tabs noprint" role="tablist" style={{ marginTop: 14 }}>
        {[['details', 'Details'], ['photos', `Photos (${data.photos.length})`], ['history', 'History']].map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{l}</button>)}</div>

      {tab === 'photos' && <Photos job={j} photos={data.photos} user={user} reload={load} />}
      {tab === 'history' && <section className="panel"><ul className="events">{data.events.map((e) => <li key={e.id}><span><b>{e.action}</b>{e.detail ? ` · ${e.detail}` : ''}<div className="tiny muted">{fmtMs(e.at, true)} · {e.by_name}</div></span></li>)}</ul></section>}
      {tab === 'details' && <>
        <section className="panel">
          <div className="spread"><h2 style={{ margin: 0 }}>Estimate</h2>
            {edit && ['ESTIMATE', 'REPAIR'].includes(j.status) && <button type="button" className="btn ghost small" onClick={() => setDlg('revise')}><Icon name="edit" size={16} /> Change estimate</button>}</div>
          {j.status === 'CHECK' && edit ? <EstimateForm key={j.updated_at} job={j} gst={data.gst} onSaved={(d) => done(d, 'Estimate saved')} /> : <EstimateView j={j} gst={data.gst} />}
          {j.ap_by ? <Note tone="ok" icon="check">Approved by {j.ap_by} on {fmtDate(j.ap_on)}. {j.ap_how}{j.ap_ref ? <> <span className="mono">{j.ap_ref}</span></> : null}.</Note>
            : j.status === 'DECLINED' ? <Note icon="x">Returned unrepaired. {j.decline_why}</Note> : <Note icon="lock">No repair and no bill until the customer approves this estimate.</Note>}
        </section>
        <section className="panel">
          <div className="spread"><h2 style={{ margin: 0 }}>Work done on this printer</h2>
            {edit && !j.closed_on && <button type="button" className="btn ghost small" onClick={() => setDlg('activity')}><Icon name="plus" size={16} /> Add activity</button>}</div>
          {j.acts.length ? <ul className="events" style={{ marginTop: 12 }}>{j.acts.map((a) => <li key={a.id}><span>{a.what}<div className="tiny muted">{fmtDate(a.on_date)} · {a.by_name}</div></span></li>)}</ul>
            : <p className="muted small" style={{ marginTop: 8 }}>Nothing written yet. Every check, part change and test goes here and stays on the printer's record.</p>}
          <Link className="small" to={printerUrl(j.sn)}>Open this printer's record{data.earlier ? ` (${data.earlier} more paid repair${data.earlier === 1 ? '' : 's'})` : ''}</Link>
        </section>
        <div className="grid2" style={{ marginTop: 14 }}>
          <section className="panel">
            <div className="spread"><h2 style={{ margin: 0 }}>Customer and printer</h2>{edit && <button type="button" className="btn ghost small" onClick={() => setDlg('edit')}><Icon name="edit" size={16} /> Edit</button>}</div>
            <dl className="kv" style={{ marginTop: 12 }}>
              <dt>Company</dt><dd>{j.customer} {j.zoho_customer_id && <span className="pill ok">In Zoho</span>}</dd><dt>GSTIN</dt><dd className="mono">{j.gstin || '—'}</dd>
              <dt>Contact</dt><dd>{[j.person, j.phone].filter(Boolean).join(' · ') || '—'}</dd><dt>Email</dt><dd>{j.email || '—'}</dd>
              <dt>Address</dt><dd>{[j.address, j.city, j.state, j.pin].filter(Boolean).join(', ') || '—'}</dd><dt>Model</dt><dd>{j.model || '—'}</dd>
              <dt>Serial</dt><dd><Link className="mono" to={printerUrl(j.sn)}>{j.sn}</Link></dd><dt>Cover</dt><dd>{j.cover}</dd><dt>Problem</dt><dd>{j.problem || '—'}</dd>
              {j.got && <><dt>Came with</dt><dd>{j.got}</dd></>}<dt>Came from</dt><dd>{j.src_label}{j.req_ref ? ` · ${j.req_ref}` : ''}</dd>
            </dl>
          </section>
          <section className="panel"><h2>Bill and payment</h2>
            <dl className="kv">
              <dt>PI</dt><dd>{j.pi_no ? <><span className="mono">{j.pi_no}</span> · {fmtDate(j.pi_on)}</> : 'Not made yet'}</dd>
              <dt>Invoice</dt><dd>{j.inv_no ? <><span className="mono">{j.inv_no}</span> · {fmtDate(j.inv_on)}</> : 'Not billed yet'}</dd>
              <dt>Total</dt><dd>{j.lines.length ? rs(m.total) : '—'}</dd><dt>Received</dt><dd>{rs(m.paid)}</dd><dt>Due</dt><dd>{j.inv_no ? rs(m.due) : '—'}</dd>
              {j.higher_ok && <><dt>Higher amount</dt><dd>{j.higher_ok}</dd></>}{j.docket && <><dt>Docket</dt><dd>{j.docket}</dd></>}
            </dl>
            {j.payments.length > 0 && <table className="pd-lines" style={{ marginTop: 12 }}><tbody>{j.payments.map((p) => (
              <tr key={p.id}><td>{fmtDate(p.on_date)}</td><td>{p.mode}{p.ref ? <div className="tiny muted mono">{p.ref}</div> : null}</td><td className="pd-r">{rs(p.amount)}</td>
                {can.manage(user) && <td style={{ width: 44 }}><button type="button" className="iconbtn" aria-label={`Remove payment of ${rs(p.amount)}`} onClick={() => setDlg({ remove: p })}><Icon name="x" size={16} /></button></td>}</tr>))}</tbody></table>}
            {edit && j.ap_on && m.left > 0 && <button type="button" className="btn ghost small" style={{ marginTop: 12 }} onClick={() => setDlg('pay')}><Icon name="plus" size={16} /> {j.inv_no || j.pi_no ? 'Record payment' : 'Record advance'}</button>}
          </section>
        </div>
        {can.manage(user) && !j.pi_no && !j.inv_no && !j.payments.length && <p style={{ marginTop: 14 }}><button type="button" className="linkbtn small" onClick={() => setDlg('delete')}>Delete this job</button></p>}
      </>}

      {dlg === 'send' && <SendDialog job={j} onClose={() => setDlg('')} onDone={(d, msg) => done(d, msg)} />}
      {dlg === 'pi' && <PiDialog job={j} onClose={() => setDlg('')} onDone={(d) => done(d, d.pi.linked ? `${d.pi.number} was already in Zoho Books and is linked` : `${d.pi.number} made in Zoho Books${d.pi.customerAdded ? ', customer added' : ''}`)} onRefresh={load} />}
      {dlg === 'edit' && <EditDialog job={j} onClose={() => setDlg('')} onDone={(d) => done(d, 'Saved')} />}
      {dlg === 'approve' && <StepDialog job={j} step="approve" title="Record approval" save="Save approval" msg="Approved. The repair can start." start={{ how: 'Purchase order', ref: '', by: j.person || '', on: todayISO() }} onClose={() => setDlg('')} onDone={done}
        note="Add the PO or a screenshot under Photos." fields={(F, v) => <>
          {F('how', 'How did they approve?', { options: data.approvals })}{F('ref', v.how === 'Purchase order' ? 'PO number' : 'Reference', {}, { required: v.how === 'Purchase order' })}{F('by', 'Approved by', {}, { required: true })}{F('on', 'Date', { type: 'date', max: todayISO() })}</>} />}
      {dlg === 'decline' && <StepDialog job={j} step="decline" title="Customer said no" save="Return unrepaired" msg="Closed as returned unrepaired" start={{ why: '' }} onClose={() => setDlg('')} onDone={done}
        note="It stays in the report, so you can see how many estimates were refused." fields={(F) => F('why', 'Reason', { placeholder: 'Estimate too high' }, { required: true })} />}
      {dlg === 'activity' && <StepDialog job={j} step="activity" title="Add activity" save="Save activity" msg="Saved on this job and on the printer's record" start={{ what: '', on: todayISO() }} onClose={() => setDlg('')} onDone={done}
        fields={(F) => <>{F('what', 'What did you do?', { area: true, placeholder: 'Print head cleaned and tested' }, { required: true })}{F('on', 'Date', { type: 'date', max: todayISO() })}</>} />}
      {dlg === 'pay' && <StepDialog job={j} step="payment" title={j.inv_no || j.pi_no ? 'Record payment' : 'Record advance'} save="Save payment" msg="Payment recorded" start={{ amount: j.inv_no || j.pi_no ? m.left : '', mode: 'UPI', ref: '', on: todayISO() }} onClose={() => setDlg('')} onDone={done}
        note={`${rs(m.left)} is left to pay.`} fields={(F) => <>{F('amount', 'Amount', { type: 'number', min: 0, step: '0.01' }, { required: true })}{F('mode', 'Paid by', { options: data.modes })}{F('ref', 'UTR or cheque number')}{F('on', 'Date', { type: 'date', max: todayISO() })}</>} />}
      {dlg === 'invoice' && <StepDialog job={j} step="invoice" title="Add invoice" save="Save invoice" msg="Invoice added" start={{ no: '', on: todayISO(), ...(j.pi_no ? {} : { final: m.sub, higherOk: '' }) }} onClose={() => setDlg('')} onDone={done}
        note={j.pi_no ? `Total ${rs(m.total)} with GST, as on ${j.pi_no}.` : 'Make the invoice in Zoho Books, then enter its number here.'} fields={(F, v) => <>
          {!j.pi_no && F('final', 'Final amount before GST', { type: 'number', min: 0, step: '0.01' }, { required: true, hint: `Customer approved ${rs(j.ap_amount)}` })}
          {!j.pi_no && Number(v.final) > j.ap_amount && F('higherOk', 'Who agreed to the higher amount, and how?', { placeholder: 'Rakesh, on WhatsApp today' }, { required: true })}
          {F('no', 'Invoice number', { className: 'upper' }, { required: true, hint: 'From Zoho Books' })}{F('on', 'Invoice date', { type: 'date', max: todayISO() })}</>} />}
      {dlg === 'deliver' && <StepDialog job={j} step="deliver" title="Mark delivered" save="Mark delivered" msg={m.due ? `Delivered. ${rs(m.due)} still due.` : 'Delivered'} start={{ docket: '' }} onClose={() => setDlg('')} onDone={done}
        fields={(F) => F('docket', 'Courier docket or who took it', { placeholder: 'Blue Dart number, or name' })} />}
      {dlg === 'revise' && <StepDialog job={j} step="revise" title="Change estimate" save="Change estimate" msg="You can change the estimate now" start={{}} onClose={() => setDlg('')} onDone={done}
        fields={() => <p>{j.ap_by ? `${j.ap_by} approved the old estimate. After the change you need a new approval before the repair goes on.` : 'The job goes back to Checking. Send the new estimate when it is ready.'}</p>} />}
      {dlg.remove && <StepDialog job={j} step="paymentRemove" title="Remove this payment entry?" save="Remove entry" danger msg="Payment entry removed" start={{ paymentId: dlg.remove.id }} onClose={() => setDlg('')} onDone={done}
        fields={() => <p>{rs(dlg.remove.amount)} by {dlg.remove.mode}, dated {fmtDate(dlg.remove.on_date)}. The removal shows in the history.</p>} />}
      <Dialog open={dlg === 'delete'} onClose={() => setDlg('')} title={`Delete ${j.job_no}?`}>
        <p>The job, its photos and its history are deleted for good, and the printer's record will no longer show it.</p>
        <div className="row end"><button type="button" className="btn ghost" onClick={() => setDlg('')}>Keep</button>
          <button type="button" className="btn danger" onClick={async () => { try { await del(`${API}/${j.id}`); toast(`${j.job_no} deleted`); navigate('/paid-repairs', { replace: true }); } catch (e) { toast(e.message, true); } }}>Delete job</button></div>
      </Dialog>
    </>
  );
}

// A small form in a dialog that runs one step of the job.
function StepDialog({ job, step, title, save, msg, note, start, fields, onClose, onDone, danger }) {
  const [v, setV] = useState(start);
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const F = (k, label, { options, area, ...props } = {}, field = {}) => {
    const p = { value: v[k], onChange: (e) => { setV((x) => ({ ...x, [k]: e.target.value })); setErrors((x) => ({ ...x, [k]: '' })); }, ...props };
    return <Field key={k} label={label} error={errors[k]} {...field}>{options ? <select {...p}>{options.map((o) => <option key={o}>{o}</option>)}</select> : area ? <textarea {...p} maxLength={500} /> : <input type="text" autoComplete="off" {...p} />}</Field>;
  };
  async function submit(e) {
    e.preventDefault(); setBusy(true);
    try { onDone(await post(`${API}/${job.id}/step`, { ...v, step }), msg); } catch (x) { setErrors({ ...(x.fields || {}), form: Object.keys(x.fields || {}).length ? '' : x.message }); setBusy(false); }
  }
  return (
    <Dialog open onClose={onClose} title={title}>
      <form className="stack" onSubmit={submit} noValidate>
        {errors.form && <div className="formerror" role="alert">{errors.form}</div>}
        {fields(F, v)}
        {note && <p className="muted small">{note}</p>}
        <div className="row end"><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy}>{busy ? 'Saving…' : save}</button></div>
      </form>
    </Dialog>
  );
}

const sum = (lines) => Math.round(lines.reduce((s, l) => s + (Number(l.qty) || 0) * (Number(l.rate) || 0), 0) * 100) / 100;
function Totals({ base, gst, span, extra }) {
  const t = Math.round((base * (100 + gst)) / 100);
  return <tfoot>{[['Subtotal', base], [`GST ${gst}%`, Math.round((t - base) * 100) / 100], ['Total', t]].map(([k, n]) => <tr key={k}><td colSpan={span}>{k}</td><td className="pd-r">{rs(n)}</td>{extra && <td />}</tr>)}</tfoot>;
}
function EstimateView({ j, gst }) {
  return (
    <>
      <p style={{ margin: '8px 0 10px', whiteSpace: 'pre-wrap' }}>{j.found || 'Fault not written yet'}</p>
      {j.lines.length > 0 && <div className="pd-scroll"><table className="pd-lines"><thead><tr><th>Part or service</th><th className="pd-r">Qty</th><th className="pd-r">Rate</th><th className="pd-r">Amount</th></tr></thead>
        <tbody>{j.lines.map((l) => <tr key={l.id}><td>{l.descr}</td><td className="pd-r">{l.qty}</td><td className="pd-r">{rs(l.rate)}</td><td className="pd-r">{rs(l.qty * l.rate)}</td></tr>)}</tbody><Totals base={sum(j.lines)} gst={gst} span={3} /></table></div>}
    </>
  );
}
function EstimateForm({ job, gst, onSaved }) {
  const blank = () => ({ descr: '', qty: 1, rate: '' });
  const [found, setFound] = useState(job.found || '');
  const [lines, setLines] = useState(job.lines.length ? job.lines.map(({ descr, qty, rate }) => ({ descr, qty, rate })) : [blank()]);
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const set = (i, k) => (e) => { const v = e.target.value; setLines((ls) => ls.map((l, n) => (n === i ? { ...l, [k]: v } : l))); setErrors({}); };
  const inp = (i, k, props) => { const bad = errors[`${k[0]}${i}`]; return <><input value={lines[i][k]} onChange={set(i, k)} aria-invalid={!!bad} {...props} />{bad && <span className="tiny err-text">{bad}</span>}</>; };
  async function save(e) {
    e.preventDefault(); setBusy(true);
    try { onSaved(await post(`${API}/${job.id}/estimate`, { found, lines })); } catch (x) { setErrors({ ...(x.fields || {}), form: Object.keys(x.fields || {}).length ? '' : x.message }); setBusy(false); }
  }
  return (
    <form onSubmit={save} noValidate style={{ marginTop: 10 }}>
      {errors.form && <div className="formerror" role="alert">{errors.form}</div>}
      <Field label="What we found"><textarea value={found} maxLength={1000} onChange={(e) => setFound(e.target.value)} /></Field>
      <table className="pd-lines edit" style={{ marginTop: 12 }}><thead><tr><th>Part or service</th><th>Qty</th><th>Rate</th><th className="pd-r">Amount</th><th /></tr></thead>
        <tbody>{lines.map((l, i) => (
          <tr key={i}><td>{inp(i, 'descr', { type: 'text', placeholder: 'Print head, service charge', 'aria-label': 'Part or service' })}</td><td className="q">{inp(i, 'qty', { type: 'number', min: 1, 'aria-label': 'Quantity' })}</td>
            <td className="a">{inp(i, 'rate', { type: 'number', min: 0, step: '0.01', placeholder: 'Rate', 'aria-label': 'Rate' })}</td><td className="pd-r amt">{rs((Number(l.qty) || 0) * (Number(l.rate) || 0))}</td>
            <td><button type="button" className="iconbtn" aria-label="Remove line" onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, n) => n !== i) : [blank()]))}><Icon name="x" size={18} /></button></td></tr>))}</tbody>
        <Totals base={sum(lines)} gst={gst} span={3} extra /></table>
      <div className="row" style={{ marginTop: 8 }}><button type="button" className="btn ghost small" onClick={() => setLines((ls) => [...ls, blank()])}><Icon name="plus" size={16} /> Add line</button>
        <button className="btn small" disabled={busy}>{busy ? 'Saving…' : 'Save estimate'}</button></div>
    </form>
  );
}

function SendDialog({ job, onClose, onDone }) {
  const [mail, setMail] = useState(null);
  const [to, setTo] = useState('');
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState('');
  useEffect(() => { get(`${API}/${job.id}/estimate-mail`).then((m) => { setMail(m); setTo(m.to); }).catch((e) => setErrors({ form: e.fields?.lines ? 'Add at least one part or service with a rate, and press Save estimate first.' : e.message })); }, [job.id]);
  async function send(how) {
    setBusy(how);
    try { onDone(await post(`${API}/${job.id}/send-estimate`, how === 'other' ? { how } : { to }), how === 'other' ? 'Estimate marked as given' : `Estimate sent to ${to}`); } catch (e) { setErrors({ ...(e.fields || {}), form: e.fields?.to ? '' : e.message }); setBusy(''); }
  }
  return (
    <Dialog open onClose={onClose} title="Send estimate" wide>
      <div className="stack">
        {errors.form && <div className="formerror" role="alert">{errors.form}</div>}
        {mail && <>
          <Field label="To" required error={errors.to}><input type="email" value={to} onChange={(e) => { setTo(e.target.value); setErrors({}); }} /></Field>
          <p className="small"><b>Subject:</b> {mail.subject}</p>
          <div className="convpreview" aria-label="Email preview"><div dangerouslySetInnerHTML={{ __html: mail.html }} /></div>
          <p className="muted small">It goes from your company's own mailbox. Replies come back there.</p>
          <div className="row end"><button type="button" className="btn ghost" disabled={!!busy} onClick={() => send('other')}>I gave it another way</button>
            <button type="button" className="btn primary" disabled={!!busy || !to.trim()} onClick={() => send('app')}><Icon name="mail" size={18} /> {busy === 'app' ? 'Sending…' : 'Send estimate'}</button></div>
        </>}
        {!mail && !errors.form && <Skeleton rows={3} />}
      </div>
    </Dialog>
  );
}

function PiDialog({ job, onClose, onDone, onRefresh }) {
  const [info, setInfo] = useState(null);
  const [f, setF] = useState({ final: '', higherOk: '', name: job.customer, gstin: job.gstin || '', noGst: false, address: job.address || '', city: job.city || '', pin: job.pin || '', state: job.state || '', phone: job.phone || '', email: job.email || '', checked: false });
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  useEffect(() => { get(`${API}/${job.id}/pi`).then((r) => { setInfo(r); setF((x) => ({ ...x, final: r.base, state: r.states.find((s) => s.toLowerCase() === x.state.toLowerCase()) || '' })); }).catch((e) => setErrors({ form: e.message })); }, [job.id]);
  const set = (k) => (e) => { const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value; setF((x) => ({ ...x, [k]: v, ...(k === 'checked' ? {} : ['name', 'gstin', 'address', 'state', 'noGst'].includes(k) ? { checked: false } : {}) })); setErrors((x) => ({ ...x, [k]: '', form: '' })); };
  const F = (k, label, props = {}, field = {}) => <Field label={label} error={errors[k]} {...field}><input type="text" autoComplete="off" value={f[k]} onChange={set(k)} {...props} /></Field>;
  async function submit(e) {
    e.preventDefault(); setBusy(true);
    try {
      const { final, higherOk, ...customer } = f;
      onDone(await post(`${API}/${job.id}/pi`, { final, higherOk, ...(info.found ? {} : { customer }) }));
    } catch (x) { setErrors({ ...(x.fields || {}), form: Object.keys(x.fields || {}).length ? '' : x.message }); setBusy(false); if (!x.fields || !Object.keys(x.fields).length) onRefresh(); }
  }
  const n = Number(f.final) || 0; const total = Math.round((n * (100 + (info?.gst || 18))) / 100); const tax = Math.round((total - n) * 100) / 100;
  const state = info?.found ? info.found.state : f.state;
  const home = state && info && state.toLowerCase() === info.home.name.toLowerCase();
  return (
    <Dialog open onClose={onClose} title="Make PI in Zoho" wide>
      <form className="stack" onSubmit={submit} noValidate>
        {errors.form && <div className="formerror" role="alert">{errors.form}</div>}
        {!info ? !errors.form && <Skeleton rows={4} /> : <>
          {F('final', 'Final amount before GST', { type: 'number', min: 0, step: '0.01' }, { required: true, hint: `Customer approved ${rs(info.approved)}` })}
          {n > info.approved && <><Note icon="lock">This is more than the customer approved. Take their yes first.</Note>
            {F('higherOk', 'Who agreed to the higher amount, and how?', { placeholder: 'Rakesh, on WhatsApp today' }, { required: true })}</>}
          {info.found ? (
            <div className="pd-box"><Note tone="ok" icon="check">Existing customer in Zoho Books{info.found.by === 'name' ? ', found by the company name' : ''}</Note>
              <dl className="kv"><dt>Company</dt><dd>{info.found.name}</dd><dt>GSTIN</dt><dd className="mono">{info.found.gstin || 'No GST number'}</dd><dt>Address</dt><dd>{[info.found.address, info.found.city, info.found.pin].filter(Boolean).join(', ') || '—'}</dd><dt>State</dt><dd>{info.found.state || '—'}</dd></dl></div>
          ) : (
            <div className="pd-box"><Note icon="user">Not in Zoho Books. Take the company details from their GST certificate. The customer is added to Zoho Books with the PI.</Note>
              <div className="fields">
                {F('gstin', 'GSTIN', { className: 'upper', maxLength: 15, disabled: f.noGst }, { required: !f.noGst })}
                <label className="check" style={{ alignSelf: 'end' }}><input type="checkbox" checked={f.noGst} onChange={set('noGst')} /> Customer has no GST number</label>
                {F('name', 'Company name for the bill', {}, { required: true, className: 'wide' })}{F('address', 'Billing address', {}, { required: true, className: 'wide' })}
                {F('city', 'City')}{F('pin', 'PIN code', { inputMode: 'numeric', maxLength: 6 }, { required: true })}
                <Field label="State" required error={errors.state}><select value={f.state} onChange={set('state')}><option value="">Choose</option>{info.states.map((s) => <option key={s}>{s}</option>)}</select></Field>
                {F('phone', 'Mobile', { type: 'tel' }, { required: true })}{F('email', 'Email', { type: 'email' })}
                <div className={`field wide ${errors.checked ? 'invalid' : ''}`}><label className="check"><input type="checkbox" checked={f.checked} onChange={set('checked')} /> {f.noGst ? 'I have checked these details with the customer' : 'The name and address match their GST certificate'}</label>
                  {errors.checked && <span className="error" role="alert">{errors.checked}</span>}</div>
              </div></div>
          )}
          <dl className="kv">{!state ? <><dt>GST {info.gst}%</dt><dd>{rs(tax)}</dd></> : home ? <><dt>CGST {info.gst / 2}% + SGST {info.gst / 2}%</dt><dd>{rs(tax)}</dd></> : <><dt>IGST {info.gst}%</dt><dd>{rs(tax)}</dd></>}<dt>PI total</dt><dd>{rs(total)}</dd></dl>
          <p className="muted small">The PI number comes from Zoho Books. The PI is saved there as a draft, so you can look at it and send it from Zoho.</p>
          <div className="row end"><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy}>{busy ? 'Making the PI…' : info.found ? 'Make PI' : 'Add customer and make PI'}</button></div>
        </>}
      </form>
    </Dialog>
  );
}

function EditDialog({ job, onClose, onDone }) {
  const keys = ['customer', 'gstin', 'person', 'phone', 'email', 'address', 'city', 'state', 'pin', 'model', 'sn', 'got', 'problem'];
  const [f, setF] = useState(Object.fromEntries(keys.map((k) => [k, job[k] || ''])));
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const F = (k, label, props = {}, field = {}) => <Field label={label} error={errors[k]} {...field}><input type="text" autoComplete="off" value={f[k]} onChange={(e) => { setF({ ...f, [k]: e.target.value }); setErrors({}); }} {...props} /></Field>;
  async function submit(e) {
    e.preventDefault(); setBusy(true);
    try { onDone(await post(`${API}/${job.id}`, f)); } catch (x) { setErrors({ ...(x.fields || {}), form: Object.keys(x.fields || {}).length ? '' : x.message }); setBusy(false); }
  }
  return (
    <Dialog open onClose={onClose} title="Customer and printer" wide>
      <form className="stack" onSubmit={submit} noValidate>
        {errors.form && <div className="formerror" role="alert">{errors.form}</div>}
        <div className="fields">
          {F('customer', 'Company', { disabled: !!job.pi_no }, { required: true })}{F('gstin', 'GSTIN', { className: 'upper', maxLength: 15, disabled: !!job.pi_no })}{F('person', 'Contact person', {}, { required: true })}{F('phone', 'Mobile', { type: 'tel' }, { required: true })}
          {F('email', 'Email', { type: 'email' })}{F('address', 'Address', {}, { className: 'wide' })}{F('city', 'City')}{F('state', 'State')}{F('pin', 'PIN code', { inputMode: 'numeric', maxLength: 6 })}
          {F('model', 'Model', {}, { required: true })}{F('sn', 'Serial number', { className: 'upper', disabled: job.status !== 'CHECK' }, { hint: job.status !== 'CHECK' ? 'Fixed once the estimate is sent' : undefined })}{F('got', 'What came with it')}
          <Field label="Problem" required error={errors.problem} className="wide"><textarea value={f.problem} maxLength={1000} onChange={(e) => setF({ ...f, problem: e.target.value })} /></Field>
        </div>
        <div className="row end"><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></div>
      </form>
    </Dialog>
  );
}

function Photos({ job, photos, user, reload }) {
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const [view, setView] = useState(null);
  const pics = photos.filter((p) => p.mime !== 'application/pdf');
  const mayRemove = can.edit(user) && (!job.closed_on || user.role === 'Admin');
  async function add(e) {
    const files = [...e.target.files]; e.target.value = '';
    let ok = 0;
    for (const file of files) {
      setBusy(`Adding ${ok + 1} of ${files.length}…`);
      try {
        const pdf = isPdf(file);
        if (!pdf && !/^image\//.test(file.type) && !/\.(jpe?g|png|webp|heic|heif)$/i.test(file.name)) throw new Error(`${file.name}: only photos or PDF files`);
        await api('POST', `${API}/${job.id}/photos`, pdf ? file : await compressImage(file), { headers: { 'X-File-Name': encodeURIComponent(pdf ? file.name : file.name.replace(/\.(heic|heif|webp|png)$/i, '.jpg')), 'Content-Type': pdf ? 'application/pdf' : 'image/jpeg' } });
        ok++;
      } catch (x) { toast(x.message, true); }
    }
    setBusy('');
    if (ok) { toast(`${ok} file${ok === 1 ? '' : 's'} added`); await reload(); }
  }
  async function remove(p) { try { await del(`${API}/photos/${p.id}`); setView(null); toast('Removed'); await reload(); } catch (e) { toast(e.message, true); } }
  return (
    <section className="panel">
      <div className="spread"><p className="muted small" style={{ margin: 0 }}>Photos the customer sent, photos your team takes, the PO.</p>
        {can.edit(user) && <label className="btn ghost small" style={{ cursor: 'pointer' }}><Icon name="camera" size={16} /> {busy || 'Add photos or PDF'}<input type="file" accept="image/*,application/pdf" multiple hidden disabled={!!busy} onChange={add} /></label>}</div>
      {photos.length ? <div className="photos" style={{ marginTop: 12 }}>{photos.map((p) => (p.mime === 'application/pdf'
        ? <span key={p.id} className="pd-pdf"><a className="photo pdf" href={`${API}/photos/${p.id}`} target="_blank" rel="noopener" title={p.name}><Icon name="file" size={28} /><span className="pname">{p.name}</span></a>
          {mayRemove && <button type="button" className="iconbtn" aria-label={`Remove ${p.name}`} onClick={() => remove(p)}><Icon name="trash" size={16} /></button>}</span>
        : <button key={p.id} type="button" className="photo" onClick={() => setView(pics.indexOf(p))} aria-label={`View ${p.name}`}><img src={`${API}/photos/${p.id}`} alt="" loading="lazy" /></button>))}</div>
        : <p className="muted small" style={{ marginTop: 10 }}>No photos yet.</p>}
      <PhotoViewer photos={pics} index={view} onIndex={setView} onClose={() => setView(null)} srcOf={(p) => `${API}/photos/${p.id}`}
        actions={mayRemove ? (p) => <button type="button" className="btn ghost small" onClick={() => remove(p)}><Icon name="trash" size={16} /> Remove</button> : undefined} />
    </section>
  );
}

// Printed for the customer: what came in, and the estimate once there is one. Hidden on screen.
function Receipt({ j, boot, user }) {
  const s = boot?.settings || {};
  const row = (k, v) => v && <tr key={k}><th>{k}</th><td>{v}</td></tr>;
  return (
    <div className="pd-receipt" aria-hidden="true">
      <h1>Repair receipt {j.job_no}</h1>
      <p>{fmtDate(j.opened_on)}{s.company_phone ? ` · ${user.company.name}, ${s.company_phone}` : ''}</p>
      <table><tbody>{[row('Customer', j.customer), row('Contact', [j.person, j.phone].filter(Boolean).join(', ')), row('Printer', j.model), row('Serial number', j.sn), row('Problem', j.problem), row('Came with it', j.got), row('Stage', LABEL[j.status]),
        row('What we found', j.found), row('PI', j.pi_no), row('Invoice', j.inv_no)]}</tbody></table>
      {j.lines.length > 0 && <table className="amt"><thead><tr><th>Part or service</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead><tbody>{j.lines.map((l) => <tr key={l.id}><td>{l.descr}</td><td>{l.qty}</td><td>{rs(l.rate)}</td><td>{rs(l.qty * l.rate)}</td></tr>)}
        <tr><td colSpan={3}>Total with GST</td><td>{rs(j.money.total)}</td></tr>{j.money.paid > 0 && <tr><td colSpan={3}>Received</td><td>{rs(j.money.paid)}</td></tr>}</tbody></table>}
      <p>This is a chargeable repair. Work starts after your approval of the estimate.</p>
      <div className="sign"><span>Customer's signature</span><span>For {user.company.name}</span></div>
    </div>
  );
}

// ---------------------------------------------------------------- one printer's record
export function PaidPrinter({ user, sn }) {
  const [d, reload, error] = useLoad(() => get(`${API}/printer?${qs({ sn })}`), [sn]);
  if (error) return <ErrorPanel error={error} retry={reload} />;
  if (!d) return <Skeleton rows={5} />;
  const open = d.jobs.find((j) => !j.closed_on);
  return (
    <>
      <div className="page-head"><div><Link to="/paid-repairs" className="small muted noprint" style={{ textDecoration: 'none' }}>← Paid repairs</Link><h1 className="mono" style={{ fontSize: '1.35rem' }}>{d.sn}</h1><p className="muted">{[d.model, d.customer].filter(Boolean).join(' · ')}</p></div>
        <div className="row noprint"><button type="button" className="btn ghost" onClick={() => window.print()}><Icon name="printer" size={18} /> Print</button>
          {can.edit(user) && (open ? <Link className="btn primary" to={`/paid-repairs/${open.id}`}>Open {open.job_no}</Link> : <Link className="btn primary" to={`/paid-repairs/new?sn=${encodeURIComponent(d.sn)}`}><Icon name="plus" size={18} /> New repair on this printer</Link>)}</div></div>
      <PrinterRecord d={d} />
    </>
  );
}
function PrinterRecord({ d }) {
  const all = [...d.jobs.map((j) => ({ on: j.opened_on, j })), ...d.rmas.map((t) => ({ on: istDay(t.created_at), t }))].sort((a, b) => (a.on < b.on ? 1 : a.on > b.on ? -1 : 0));
  return (
    <>
      <section className="panel"><dl className="kv"><dt>Printer</dt><dd>{d.model} <span className="mono">{d.sn}</span></dd><dt>Customer</dt><dd>{d.customer || '—'}</dd>
        <dt>In our records from</dt><dd>{d.from ? `${d.from.text}${d.from.date ? ` · ${fmtDate(d.from.date)}` : ''}` : 'Not in our records'}</dd><dt>Cover</dt><dd>{d.cover.text}</dd>
        <dt>Repairs</dt><dd>{d.jobs.length} paid, {d.rmas.length} under warranty</dd></dl></section>
      {!all.length && <section className="panel"><p><b>No repair on this serial yet.</b></p><p className="muted small">Check the number, or start a paid repair.</p></section>}
      {all.map(({ on, j, t }) => (j ? (
        <section key={`j${j.id}`} className="panel">
          <div className="spread"><h2 style={{ margin: 0 }}><Link className="mono" to={`/paid-repairs/${j.id}`}>{j.job_no}</Link></h2><span className="row tight"><Stage s={j.status} /><span className="muted small">{fmtDate(on)}</span></span></div>
          <dl className="kv" style={{ marginTop: 12 }}><dt>Reason</dt><dd>{j.problem || '—'}</dd><dt>What we found</dt><dd>{j.found || '—'}</dd><dt>Parts and service</dt><dd>{j.lines.map((l) => l.descr).join(', ') || '—'}</dd></dl>
          {j.acts.length ? <ul className="events" style={{ marginTop: 14 }}>{j.acts.map((a) => <li key={a.id}><span><b>{a.what}</b><div className="tiny muted">{fmtDate(a.on_date)}</div></span></li>)}</ul> : <p className="muted small" style={{ marginTop: 10 }}>No work written.</p>}
        </section>
      ) : (
        <section key={`t${t.id}`} className="panel">
          <div className="spread"><h2 style={{ margin: 0 }}><Link className="mono" to={`/rma/${t.id}`}>{t.ticket_no}</Link></h2><span className="row tight"><span className="pill accent">Warranty RMA</span><Status s={t.status} label={t.status_label} /><span className="muted small">{fmtDate(on)}</span></span></div>
          <dl className="kv" style={{ marginTop: 12 }}><dt>Reason</dt><dd>{t.failure_description || '—'}</dd><dt>Part</dt><dd>{t.faulty_part || '—'}{t.received_part_sn ? <> · new serial <span className="mono">{t.received_part_sn}</span></> : null}</dd></dl>
        </section>)))}
    </>
  );
}

// ---------------------------------------------------------------- reports
const finishedOn = (j) => (j.status === 'DECLINED' ? '' : j.ready_on || '');
const monthName = (m, style = 'long') => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-IN', { month: style, year: 'numeric' });
const work = (j) => j.acts.map((a) => a.what).join('\n') || j.lines.map((l) => l.descr).join(', ');

function Report() {
  const [data, reload, error] = useLoad(() => get(`${API}/report`), []);
  const [rep, setRep] = useState('sum');
  const [range, setRange] = useState(() => { const t = todayISO(); const y = Number(t.slice(0, 4)) - (t.slice(5, 7) < '04' ? 1 : 0); return { from: `${y}-04-01`, to: t }; });
  const [sn, setSn] = useState('');
  const [one, setOne] = useState(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const rows = data?.rows || [];
  const months = useMemo(() => {
    const m = {};
    const at = (d) => { const k = d.slice(0, 7); return (m[k] ||= { m: k, got: [], done: [], back: [], billed: 0 }); };
    for (const j of rows) {
      at(j.opened_on).got.push(j);
      if (finishedOn(j)) at(finishedOn(j)).done.push(j);
      if (j.status === 'DECLINED') at(j.closed_on).back.push(j);
      if (j.inv_on) at(j.inv_on).billed += j.money.sub;
    }
    return Object.values(m).sort((a, b) => (a.m < b.m ? 1 : -1));
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <ErrorPanel error={error} retry={reload} />;
  if (!data) return <Skeleton rows={5} />;
  const inRange = rows.filter((j) => j.opened_on >= range.from && j.opened_on <= range.to);

  async function show(s = sn) {
    if (!s.trim()) return;
    try { setOne(await get(`${API}/printer?${qs({ sn: s })}`)); } catch (e) { toast(e.fields?.sn || e.message, true); }
  }
  async function excel() {
    setBusy(true);
    try {
      let t;
      if (rep === 'mon') {
        t = { sheet: 'Month by month', title: 'Paid repairs, month by month', subtitle: `Repairs finished in each month · generated ${fmtDate(todayISO())}`, headers: ['Month', 'Job', 'Printer serial', 'Model', 'Customer', 'Reason', 'What we found', 'What we did', 'Finished', 'Billed before GST'],
          rows: months.flatMap((x) => [[`${monthName(x.m)}: came in ${x.got.length}, repaired ${x.done.length}, returned unrepaired ${x.back.length}`, '', '', '', '', '', '', '', '', x.billed || ''],
            ...x.done.map((j) => ['', j.job_no, j.sn, j.model || '', j.customer, j.problem || '', j.found || '', work(j), finishedOn(j), j.inv_no ? j.money.sub : ''])]), widths: [44, 18, 18, 18, 26, 30, 30, 40, 12, 16] };
      } else if (rep === 'one') {
        if (!one) { toast('Choose a printer first', true); return; }
        t = { sheet: 'Printer history', title: `Repair history of ${one.sn}`, subtitle: [one.model, one.customer].filter(Boolean).join(' · '), headers: ['Number', 'Type', 'Date', 'Reason', 'What we found', 'Parts and service', 'What we did', 'Stage'],
          rows: [...one.jobs.map((j) => [j.job_no, 'Paid', j.opened_on, j.problem || '', j.found || '', j.lines.map((l) => l.descr).join(', '), j.acts.map((a) => `${a.on_date}: ${a.what}`).join('\n'), LABEL[j.status]]),
            ...one.rmas.map((r) => [r.ticket_no, 'Warranty', istDay(r.created_at), r.failure_description || '', '', r.faulty_part || '', '', r.status_label])], widths: [22, 10, 12, 32, 32, 32, 46, 18] };
      } else {
        t = { sheet: 'Paid repairs', title: 'Paid repairs', subtitle: `Received ${fmtDate(range.from)} to ${fmtDate(range.to)} · ${inRange.length} jobs · generated ${fmtDate(todayISO())}`,
          headers: ['Job', 'Received', 'Customer', 'GSTIN', 'City', 'Model', 'Serial', 'Cover', 'Problem', 'What we found', 'What we did', 'Stage', 'Approval', 'Approved on', 'PI', 'Invoice', 'Invoice date', 'Before GST', 'Total', 'Received', 'Due', 'Closed'],
          rows: inRange.map((j) => [j.job_no, j.opened_on, j.customer, j.gstin || '', j.city || '', j.model || '', j.sn, j.cover || '', j.problem || '', j.found || '', work(j), LABEL[j.status], [j.ap_how, j.ap_ref].filter(Boolean).join(' '), j.ap_on || '', j.pi_no || '', j.inv_no || '', j.inv_on || '',
            j.lines.length ? j.money.sub : '', j.lines.length ? j.money.total : '', j.money.paid || '', j.inv_no ? j.money.due : '', j.closed_on || '']), widths: [18, 12, 26, 18, 14, 18, 18, 26, 28, 28, 36, 16, 24, 12, 18, 18, 12, 12, 12, 12, 12, 12] };
      }
      downloadBlob(await writeTable(t), `Paid_repairs_${{ sum: 'summary', mon: 'monthly', one: one?.sn || 'printer' }[rep]}_${todayISO()}.xlsx`.replace(/[^\w.-]/g, '_'));
    } catch (e) { toast(e.message, true); } finally { setBusy(false); }
  }
  return (
    <>
      <div className="spread noprint" style={{ margin: '12px 0', flexWrap: 'wrap', gap: 10 }}>
        <div className="reptabs" role="tablist" aria-label="Reports" style={{ margin: 0 }}>{[['sum', 'Summary'], ['mon', 'Month by month'], ['one', 'One printer']].map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={rep === k} className={rep === k ? 'on' : ''} onClick={() => setRep(k)}>{l}</button>)}</div>
        <button type="button" className="btn primary small" disabled={busy} onClick={excel}><Icon name="download" size={16} /> {busy ? 'Preparing…' : 'Export to Excel'}</button></div>
      <p className="muted small" style={{ marginBottom: 12 }}>Paid jobs only. Warranty RMAs keep their own reports and are not counted here.</p>
      {rep === 'sum' && <Summary rows={inRange} range={range} setRange={setRange} />}
      {rep === 'mon' && <Monthly months={months} />}
      {rep === 'one' && <>
        <form className="panel pd-pick noprint" onSubmit={(e) => { e.preventDefault(); show(); }}>
          <Field label="Printer serial number"><input type="text" className="upper" list="pd-sns" value={sn} autoComplete="off" onChange={(e) => setSn(e.target.value)} /></Field>
          <datalist id="pd-sns">{[...new Map(rows.map((j) => [j.sn_norm, j])).values()].map((j) => <option key={j.id} value={j.sn}>{`${j.model || ''}, ${j.customer}`}</option>)}</datalist>
          <button className="btn ghost">Show history</button>{one && <button type="button" className="btn ghost" onClick={() => window.print()}><Icon name="printer" size={18} /> Print</button>}</form>
        {one ? <PrinterRecord d={one} /> : <p className="muted small">Type a serial, or pick one from the list.</p>}</>}
    </>
  );
}
function Bars({ data, f }) {
  const max = Math.max(1, ...data.map((x) => x[1]));
  return data.length ? <div className="pd-bars">{data.map(([k, v]) => <div key={k}><span>{k}</span><span><i style={{ width: `${(v / max) * 100}%` }} /></span><b>{f(v)}</b></div>)}</div> : <p className="muted small">Nothing in this period.</p>;
}
function Summary({ rows, range, setRange }) {
  const t = (f) => rows.reduce((s, j) => s + f(j), 0);
  const billed = {}; const models = {};
  for (const j of rows) { models[j.model || 'Not set'] = (models[j.model || 'Not set'] || 0) + 1; const k = j.opened_on.slice(0, 7); billed[k] = (billed[k] || 0) + (j.inv_no ? j.money.sub : 0); }
  const answered = rows.filter((j) => j.ap_by || j.status === 'DECLINED');
  const set = (k) => (e) => { const v = e.target.value; if (v) setRange((r) => { const n = { ...r, [k]: v }; return n.from > n.to ? { from: v, to: v } : n; }); };
  return (
    <>
      <section className="panel pd-pick noprint"><Field label="Received from"><input type="date" value={range.from} onChange={set('from')} /></Field><Field label="To"><input type="date" value={range.to} onChange={set('to')} /></Field></section>
      <div className="kpis"><div><span>Jobs received</span><b>{rows.length}</b></div><div><span>Billed, before GST</span><b>{rs(t((j) => (j.inv_no ? j.money.sub : 0)))}</b></div><div><span>Received, with GST</span><b>{rs(t((j) => j.money.paid))}</b></div>
        <div><span>Payment due</span><b style={{ color: 'var(--text-warning, var(--amber))' }}>{rs(t((j) => j.money.due))}</b></div><div><span>Estimates approved</span><b>{answered.length ? `${answered.filter((j) => j.ap_by).length} of ${answered.length}` : '—'}</b></div></div>
      <div className="chgrid"><section className="panel"><h2>Billed, by month received</h2><Bars data={Object.entries(billed).sort().map(([k, v]) => [monthName(k, 'short'), v])} f={rs} /></section>
        <section className="panel"><h2>Jobs by model</h2><Bars data={Object.entries(models).sort((a, b) => b[1] - a[1]).slice(0, 12)} f={(v) => v} /></section></div>
      {rows.length > 0 && <div className="tablewrap"><table className="data"><thead><tr><th>Job</th><th>Received</th><th>Customer</th><th>Model / serial</th><th>Stage</th><th>Approval</th><th>PI / invoice</th><th className="pd-r">Total</th><th className="pd-r">Paid</th><th className="pd-r">Due</th></tr></thead>
        <tbody>{rows.map((j) => <tr key={j.id}><td className="nowrap"><Link className="mono" to={`/paid-repairs/${j.id}`}>{j.job_no}</Link></td><td className="nowrap">{fmtDate(j.opened_on)}</td><td>{j.customer}</td><td>{j.model}<div className="tiny muted mono">{j.sn}</div></td><td><Stage s={j.status} /></td><td>{j.ap_ref || j.ap_how || '—'}</td>
          <td className="mono">{[j.pi_no, j.inv_no].filter(Boolean).map((x) => <div key={x}>{x}</div>)}{!j.pi_no && !j.inv_no && '—'}</td><td className="pd-r">{j.lines.length ? rs(j.money.total) : '—'}</td><td className="pd-r">{rs(j.money.paid)}</td><td className="pd-r">{j.inv_no ? rs(j.money.due) : '—'}</td></tr>)}</tbody></table></div>}
    </>
  );
}
function Monthly({ months }) {
  if (!months.length) return <section className="panel"><Empty icon="chart" title="Nothing to show yet">The first paid repair starts this report.</Empty></section>;
  return (
    <>
      <div className="tablewrap" style={{ marginBottom: 14 }}><table className="data"><thead><tr><th>Month</th><th className="pd-r">Came in</th><th className="pd-r">Repaired</th><th className="pd-r">Returned unrepaired</th><th className="pd-r">Billed, before GST</th></tr></thead>
        <tbody>{months.map((x) => <tr key={x.m}><td><b>{monthName(x.m)}</b></td><td className="pd-r">{x.got.length}</td><td className="pd-r"><b>{x.done.length}</b></td><td className="pd-r">{x.back.length}</td><td className="pd-r">{rs(x.billed)}</td></tr>)}</tbody></table></div>
      {months.map((x) => <section key={x.m} className="panel"><h2>{monthName(x.m)}: what was repaired</h2>
        {x.done.length ? <div className="pd-scroll"><table className="pd-lines"><thead><tr><th>Printer</th><th>Customer</th><th>Reason</th><th>What we did</th></tr></thead><tbody>{x.done.map((j) => (
          <tr key={j.id}><td><Link className="mono small" to={printerUrl(j.sn)}>{j.sn}</Link><div className="tiny muted">{j.model}</div></td><td>{j.customer}</td><td>{j.problem}</td><td style={{ whiteSpace: 'pre-line' }}>{work(j)}</td></tr>))}</tbody></table></div>
          : <p className="muted small">No repair finished in this month.</p>}</section>)}
    </>
  );
}
