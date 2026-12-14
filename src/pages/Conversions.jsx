// Printer conversions / upgrades: model change (T6204e → T6304e), new head resolution, RFID module, parts added /
// removed / replaced — and the notification email to the OEM in the same format as before.
// Care pack / warranty is not changed; the printer's device history shows the conversion.
import { useEffect, useMemo, useRef, useState } from 'react';
import { del, downloadBlob, get, post } from '../api.js';
import { writeTable } from '../excel.js';
import { Dialog, Empty, ErrorPanel, Field, Icon, Link, Skeleton, can, fmtDate, navigate, todayISO, useToast } from '../ui.jsx';
import { EditDialog } from './Masters.jsx';
import { Suggest } from './RmaForm.jsx';

const TYPES = ['Model change', 'Resolution change', 'RFID added', 'RFID removed', 'Part replaced', 'Part added', 'Part removed', 'Other'];
const PARTS = ['Print head', 'RFID module', 'Main board', 'Power supply', 'Platen roller', 'Cutter', 'Peeler', 'Front panel', 'Other'];
const ACTIONS = [['REPLACED', 'Replaced'], ['ADDED', 'Added'], ['REMOVED', 'Removed']];
const STATUS = { DONE: ['Done — email not sent', 'warn'], SENT: ['Email sent', 'ok'], CLOSED: ['Closed', ''] };
let seq = 0;
const key = () => `k${++seq}`;
const newPart = (x = {}) => ({ key: key(), action: 'REPLACED', part: 'Print head', old_sn: '', old_spec: '', new_sn: '', new_spec: '', source_vendor_id: '', ...x });
const newPrinter = (x = {}) => ({ key: key(), printer_sn: '', model_from: '', model_to: '', model_to_id: '', customer_name: '', vendor_id: '', purchase_invoice_no: '', purchase_invoice_date: '', parts: [], ...x });
const toB64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });

function Pill({ s }) {
  const [label, tone] = STATUS[s] || [s, ''];
  return <span className={`pill ${tone}`}>{label}</span>;
}

// ---------------------------------------------------------------- list
export default function Conversions({ user }) {
  const [q, setQ] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    const t = setTimeout(() => get(`/api/conversions${q ? `?q=${encodeURIComponent(q)}` : ''}`).then(setData).catch(setError), q ? 300 : 0);
    return () => clearTimeout(t);
  }, [q]);
  if (error) return <ErrorPanel error={error} />;
  return (
    <>
      <div className="page-head">
        <div><h1>Conversions</h1><p className="muted">Printer upgrades after sale — model change, head resolution, RFID, parts — and the email to the OEM.</p></div>
        {can.edit(user) && <Link to="/conversions/new" className="btn primary"><Icon name="plus" size={18} /> New conversion</Link>}
      </div>
      <div className="search" style={{ marginBottom: 12 }}><Icon name="search" size={18} />
        <input type="search" placeholder="Search number, printer / head / RFID serial, model, supplier, customer" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {!data ? <Skeleton rows={4} /> : !data.rows.length ? (
        <section className="panel"><Empty icon="printer" title={q ? 'Nothing found' : 'No conversions yet'}
          action={!q && can.edit(user) ? <Link to="/conversions/new" className="btn primary">New conversion</Link> : null}>
          {q ? 'Try another serial or name.' : 'Record a printer upgrade here and send the details to the OEM.'}</Empty></section>
      ) : (
        <div className="tablewrap"><table className="data">
          <thead><tr><th>Number</th><th>Done</th><th>Printers</th><th>Model</th><th>Supplier</th><th>What was done</th><th>Status</th></tr></thead>
          <tbody>{data.rows.map((c) => (
            <tr key={c.id} className="clickable" onClick={() => navigate(`/conversions/${c.id}`)}>
              <td className="mono"><Link to={`/conversions/${c.id}`}>{c.conv_no}</Link></td>
              <td>{fmtDate(c.done_date)}</td>
              <td><b>{c.printers}</b> <span className="small muted mono">{c.serials.slice(0, 2).join(', ')}{c.serials.length > 2 ? '…' : ''}</span></td>
              <td>{c.models.join('; ')}</td>
              <td className="small">{c.vendors.join(', ') || '—'}</td>
              <td className="small">{c.types.join(', ')}</td>
              <td><Pill s={c.status} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- new / edit
export function ConversionForm({ user, boot, reloadBoot, id }) {
  const toast = useToast();
  const [conv, setConv] = useState({ done_date: todayISO(), types: [], oem_ref: '', notes: '' });
  const [printers, setPrinters] = useState([newPrinter({ parts: [] })]);
  const [vendors, setVendors] = useState(boot.masters.vendors || []);
  const [loaded, setLoaded] = useState(!id);
  const [errors, setErrors] = useState({});
  const [checks, setChecks] = useState([]);
  const [busy, setBusy] = useState(false);
  const [addVendor, setAddVendor] = useState(null); // { onDone }
  const [addModel, setAddModel] = useState(null);
  const models = useMemo(() => (boot.masters.models || []).filter((m) => m.active).map((m) => ({ id: m.id, label: m.code, sub: m.name })), [boot.masters.models]);

  useEffect(() => {
    if (!id) return;
    get(`/api/conversions/${id}`).then((r) => {
      const c = r.conversion;
      setConv({ done_date: c.done_date, types: c.types, oem_ref: c.oem_ref || '', notes: c.notes || '' });
      setPrinters(c.printers.map((p) => newPrinter({
        printer_sn: p.printer_sn, model_from: p.model_from || '', model_to: p.model_to || '', model_to_id: p.model_to_id || '', customer_name: p.customer_name || '',
        vendor_id: p.vendor_id || '', purchase_invoice_no: p.purchase_invoice_no || '', purchase_invoice_date: p.purchase_invoice_date || '',
        parts: p.parts.map((x) => newPart({ action: x.action, part: x.part, old_sn: x.old_sn || '', old_spec: x.old_spec || '', new_sn: x.new_sn || '', new_spec: x.new_spec || '', source_vendor_id: x.source_vendor_id || '' })),
      })));
      setLoaded(true);
    }).catch((e) => toast(e.message, true));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const payload = () => ({
    conversion: conv,
    printers: printers.map(({ key: _k, parts, ...p }) => ({ ...p, parts: parts.map(({ key: _x, ...x }) => x) })),
  });
  // Warnings (never blocking): not in register, model differs, converted before, open RMA, part serial already used.
  const checkKey = JSON.stringify(printers.map((p) => [p.printer_sn, p.model_from, p.model_to, p.parts.map((x) => x.new_sn)]));
  useEffect(() => {
    if (!printers.some((p) => p.printer_sn.trim().length >= 3)) { setChecks([]); return undefined; }
    const t = setTimeout(() => post('/api/conversions/check', { ...payload(), id: id || 0 }).then((r) => setChecks(r.printers)).catch(() => {}), 500);
    return () => clearTimeout(t);
  }, [checkKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const setP = (k, patch) => setPrinters((ps) => ps.map((p) => (p.key === k ? { ...p, ...patch } : p)));
  const setPart = (pk, xk, patch) => setPrinters((ps) => ps.map((p) => (p.key === pk ? { ...p, parts: p.parts.map((x) => (x.key === xk ? { ...x, ...patch } : x)) } : p)));
  const toggleType = (t) => setConv((c) => ({ ...c, types: c.types.includes(t) ? c.types.filter((x) => x !== t) : [...c.types, t] }));

  // Serial typed: fill the original model, customer and the supplier / invoice entered for it before.
  async function lookup(p) {
    const sn = p.printer_sn.trim();
    if (sn.length < 3) return;
    try {
      const r = await get(`/api/conversions/serial?sn=${encodeURIComponent(sn)}`);
      setPrinters((ps) => ps.map((x) => (x.key !== p.key ? x : {
        ...x,
        model_from: x.model_from || r.model || '',
        customer_name: x.customer_name || r.customer || '',
        vendor_id: x.vendor_id || r.purchase?.vendor_id || '',
        purchase_invoice_no: x.purchase_invoice_no || r.purchase?.purchase_invoice_no || '',
        purchase_invoice_date: x.purchase_invoice_date || r.purchase?.purchase_invoice_date || '',
      })));
    } catch { /* lookup is a convenience */ }
  }
  function addPrinter() {
    const last = printers[printers.length - 1];
    // A new printer copies the models, supplier, invoice and part pattern of the one above (serials left empty).
    setPrinters((ps) => [...ps, newPrinter(last ? {
      model_from: last.model_from, model_to: last.model_to, model_to_id: last.model_to_id, vendor_id: last.vendor_id,
      purchase_invoice_no: last.purchase_invoice_no, purchase_invoice_date: last.purchase_invoice_date,
      parts: last.parts.map((x) => newPart({ action: x.action, part: x.part, old_spec: x.old_spec, new_spec: x.new_spec, source_vendor_id: x.source_vendor_id })),
    } : {})]);
  }
  function quick(p, kind) {
    if (kind === 'head') {
      setP(p.key, { parts: [...p.parts, newPart({ action: 'REPLACED', part: 'Print head', old_spec: '200 dpi', new_spec: '300 dpi' })] });
      if (!conv.types.includes('Resolution change')) toggleType('Resolution change');
    } else if (kind === 'rfid') {
      setP(p.key, { parts: [...p.parts, newPart({ action: 'ADDED', part: 'RFID module', new_spec: 'RFID' })] });
      if (!conv.types.includes('RFID added')) toggleType('RFID added');
    } else setP(p.key, { parts: [...p.parts, newPart({ part: '' })] });
  }

  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setErrors({});
    try {
      const r = await post(id ? `/api/conversions/${id}` : '/api/conversions', payload());
      toast(`${r.conversion.conv_no} saved`);
      navigate(`/conversions/${r.conversion.id}`, { replace: true });
    } catch (err) {
      setErrors({ form: err.message, ...(err.fields || {}) });
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally { setBusy(false); }
  }

  if (!loaded) return <Skeleton rows={6} />;
  const vendorSelect = (value, onChange, label) => (
    <div className="row tight" style={{ flexWrap: 'nowrap' }}>
      <select aria-label={label} value={value || ''} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : '')}>
        <option value="">Choose…</option>
        {vendors.filter((v) => v.active || v.id === value).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
      </select>
      <button type="button" className="iconbtn" title="Add a new vendor" aria-label={`Add a new vendor for ${label}`} onClick={() => setAddVendor({ onDone: (v) => onChange(v.id) })}><Icon name="plus" size={18} /></button>
    </div>
  );

  return (
    <form onSubmit={save} noValidate>
      <div className="page-head">
        <div>
          <Link to={id ? `/conversions/${id}` : '/conversions'} className="small muted" style={{ textDecoration: 'none' }}>← Conversions</Link>
          <h1>{id ? 'Edit conversion' : 'New conversion'}</h1>
          <p className="muted">Care pack and warranty are not changed. The printers' history will show this conversion and the new part serials.</p>
        </div>
      </div>
      {errors.form && <div className="formerror" style={{ marginBottom: 12 }}>{errors.form}</div>}

      <section className="panel">
        <h2>What was done</h2>
        <div className="fields">
          <Field label="Date done" required error={errors.done_date}><input type="date" value={conv.done_date} max={todayISO()} onChange={(e) => setConv({ ...conv, done_date: e.target.value })} /></Field>
          <Field label="OEM approval / reference" hint="Optional"><input type="text" value={conv.oem_ref} onChange={(e) => setConv({ ...conv, oem_ref: e.target.value })} /></Field>
        </div>
        <Field label="Type" required error={errors.types}>
          <div className="views" role="group" aria-label="What was done">
            {TYPES.map((t) => <button type="button" key={t} aria-pressed={conv.types.includes(t)} onClick={() => toggleType(t)}>{t}</button>)}
          </div>
        </Field>
        <Field label="Notes" hint="Optional, kept with the record (not in the email)"><textarea rows={2} value={conv.notes} onChange={(e) => setConv({ ...conv, notes: e.target.value })} /></Field>
      </section>

      {printers.map((p, i) => {
        const ck = checks[i];
        return (
          <section className="panel convprinter" key={p.key}>
            <div className="spread">
              <h2>Printer {i + 1}</h2>
              {printers.length > 1 && <button type="button" className="iconbtn" aria-label={`Remove printer ${i + 1}`} title="Remove this printer" onClick={() => setPrinters((ps) => ps.filter((x) => x.key !== p.key))}><Icon name="x" size={18} /></button>}
            </div>
            <div className="fields">
              <Field label="Printer serial" required error={errors[`p${i}.printer_sn`]}>
                <input type="text" className="upper mono" value={p.printer_sn} onChange={(e) => setP(p.key, { printer_sn: e.target.value.toUpperCase() })} onBlur={() => lookup(p)} />
              </Field>
              <Field label="Customer" hint="From the care pack register"><input type="text" value={p.customer_name} onChange={(e) => setP(p.key, { customer_name: e.target.value })} /></Field>
              <Field label="Original model" required error={errors[`p${i}.model_from`]}>
                <Suggest value={p.model_from} onChange={(v) => setP(p.key, { model_from: v })} options={models} onPick={(o) => setP(p.key, { model_from: o.label })} />
              </Field>
              <Field label="Converted to model" required={conv.types.includes('Model change')} error={errors[`p${i}.model_to`]}
                hint={can.manage(user) ? <button type="button" className="linkbtn" onClick={() => setAddModel({ onDone: (code) => setP(p.key, { model_to: code }) })}>Add a new model</button> : 'Leave empty if the model did not change'}>
                <Suggest value={p.model_to} onChange={(v) => setP(p.key, { model_to: v, model_to_id: '' })} options={models} onPick={(o) => setP(p.key, { model_to: o.label, model_to_id: o.id })} />
              </Field>
              <Field label="Supplier (bought from)" error={errors[`p${i}.vendor_id`]}>{vendorSelect(p.vendor_id, (v) => setP(p.key, { vendor_id: v }), `supplier of printer ${i + 1}`)}</Field>
              <Field label="Purchase invoice no."><input type="text" value={p.purchase_invoice_no} onChange={(e) => setP(p.key, { purchase_invoice_no: e.target.value })} /></Field>
              <Field label="Invoice date" error={errors[`p${i}.purchase_invoice_date`]}><input type="date" value={p.purchase_invoice_date} max={todayISO()} onChange={(e) => setP(p.key, { purchase_invoice_date: e.target.value })} /></Field>
            </div>
            {ck?.notes?.length > 0 && <div className="dupnotes" style={{ margin: '4px 0 10px' }}>{ck.notes.map((n, k) => <div key={k} className={n.tone}>{n.text}</div>)}</div>}

            <h3 className="small" style={{ margin: '10px 0 6px' }}>Parts changed</h3>
            {errors[`p${i}.parts`] && <div className="formerror" style={{ marginBottom: 8 }}>{errors[`p${i}.parts`]}</div>}
            {p.parts.map((x) => (
              <div className="convpart" key={x.key}>
                <label className="cp-f"><span>Action</span><select value={x.action} onChange={(e) => setPart(p.key, x.key, { action: e.target.value })}>{ACTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
                <div className="cp-f"><span>Part</span><Suggest value={x.part} onChange={(v) => setPart(p.key, x.key, { part: v })} options={PARTS.map((o) => ({ id: o, label: o }))} onPick={(o) => setPart(p.key, x.key, { part: o.label })} placeholder="Part" /></div>
                {x.action !== 'REMOVED' ? <div className="cp-f cp-wide"><span>Part source</span>{vendorSelect(x.source_vendor_id, (v) => setPart(p.key, x.key, { source_vendor_id: v }), `source of ${x.part || 'part'}`)}</div> : <div className="cp-wide" />}
                <button type="button" className="iconbtn cp-del" aria-label={`Remove ${x.part || 'part'}`} title="Remove this part" onClick={() => setP(p.key, { parts: p.parts.filter((y) => y.key !== x.key) })}><Icon name="trash" size={18} /></button>
                {x.action !== 'ADDED' && <>
                  <label className="cp-f"><span>{x.action === 'REMOVED' ? 'Serial of part removed' : 'Old part serial'}</span><input type="text" className="upper mono" value={x.old_sn} onChange={(e) => setPart(p.key, x.key, { old_sn: e.target.value.toUpperCase() })} /></label>
                  <label className="cp-f"><span>Old spec</span><input type="text" placeholder="e.g. 200 dpi" value={x.old_spec} onChange={(e) => setPart(p.key, x.key, { old_spec: e.target.value })} /></label>
                </>}
                {x.action !== 'REMOVED' && <>
                  <label className="cp-f"><span>{x.action === 'ADDED' ? 'Serial of part added' : 'New part serial'}</span><input type="text" className="upper mono" value={x.new_sn} onChange={(e) => setPart(p.key, x.key, { new_sn: e.target.value.toUpperCase() })} /></label>
                  <label className="cp-f"><span>New spec</span><input type="text" placeholder={x.action === 'ADDED' ? 'e.g. RFID' : 'e.g. 300 dpi'} value={x.new_spec} onChange={(e) => setPart(p.key, x.key, { new_spec: e.target.value })} /></label>
                </>}
              </div>
            ))}
            <div className="row tight" style={{ marginTop: 8 }}>
              <button type="button" className="btn ghost small" onClick={() => quick(p, 'head')}>+ Head change (200 → 300 dpi)</button>
              <button type="button" className="btn ghost small" onClick={() => quick(p, 'rfid')}>+ RFID module</button>
              <button type="button" className="btn ghost small" onClick={() => quick(p, 'part')}>+ Other part</button>
            </div>
          </section>
        );
      })}
      <div className="row" style={{ marginBottom: 16 }}>
        <button type="button" className="btn ghost" onClick={addPrinter}><Icon name="plus" size={18} /> Add another printer</button>
        <span className="small muted">A new printer copies the models, supplier, invoice and parts of the one above — then type its serials.</span>
      </div>
      <div className="savebar">
        <Link to={id ? `/conversions/${id}` : '/conversions'} className="btn ghost">Cancel</Link>
        <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : id ? 'Save changes' : 'Save conversion'}</button>
      </div>

      {addVendor && <VendorDialog onClose={() => setAddVendor(null)} onSaved={(v, list) => { setVendors(list); addVendor.onDone(v); setAddVendor(null); reloadBoot?.(); toast(`${v.name} added to vendors`); }} />}
      {addModel && <EditDialog kind="models" record={{ active: true }} masters={boot.masters} onClose={() => setAddModel(null)}
        onSaved={async (rec) => { await reloadBoot(); addModel.onDone(rec?.code || ''); setAddModel(null); toast('Model added'); }} />}
    </form>
  );
}

function VendorDialog({ onClose, onSaved }) {
  const [f, setF] = useState({ name: '', gstin: '', contact_name: '', email: '', phone: '' });
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  async function save(e) {
    e.preventDefault();
    e.stopPropagation();
    setBusy(true);
    try {
      const r = await post('/api/conversions/vendors', { record: f });
      onSaved(r.vendor, r.vendors);
    } catch (err) { setErrors({ form: Object.keys(err.fields || {}).length ? null : err.message, ...(err.fields || {}) }); } finally { setBusy(false); }
  }
  return (
    <Dialog open onClose={onClose} title="Add vendor">
      <div className="stack">
        {errors.form && <div className="formerror">{errors.form}</div>}
        <p className="small muted" style={{ margin: 0 }}>A company you buy printers or parts from. It is added to Masters → Vendors.</p>
        <div className="fields">
          <Field label="Name" required error={errors.name} className="wide"><input type="text" value={f.name} onChange={set('name')} autoFocus /></Field>
          <Field label="GSTIN" error={errors.gstin}><input type="text" className="upper" value={f.gstin} onChange={set('gstin')} /></Field>
          <Field label="Contact name"><input type="text" value={f.contact_name} onChange={set('contact_name')} /></Field>
          <Field label="Email" error={errors.email}><input type="email" value={f.email} onChange={set('email')} /></Field>
          <Field label="Phone"><input type="tel" value={f.phone} onChange={set('phone')} /></Field>
        </div>
        <div className="row end">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Add vendor'}</button>
        </div>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- detail + email
export function ConversionDetail({ user, id }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [confirmDel, setConfirmDel] = useState(false);
  const [ack, setAck] = useState('');
  const load = () => get(`/api/conversions/${id}`).then(setData).catch(setError);
  useEffect(() => { load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <ErrorPanel error={error} retry={load} />;
  if (!data) return <Skeleton rows={6} />;
  const c = data.conversion;
  const spec = (sn, s) => (sn ? `${sn}${s ? ` (${s})` : ''}` : '—');

  async function remove() {
    try { await del(`/api/conversions/${c.id}`); toast(`${c.conv_no} deleted`); navigate('/conversions', { replace: true }); } catch (e) { toast(e.message, true); }
  }
  async function saveAck() {
    try { setData(await post(`/api/conversions/${c.id}/ack`, { ack_ref: ack })); toast('Closed'); } catch (e) { toast(e.message, true); }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <Link to="/conversions" className="small muted" style={{ textDecoration: 'none' }}>← Conversions</Link>
          <h1 className="mono">{c.conv_no}</h1>
          <p className="muted">Done {fmtDate(c.done_date)} · entered by {c.created_by} · {c.types.join(', ')}{c.oem_ref ? ` · OEM ref ${c.oem_ref}` : ''}</p>
        </div>
        <div className="row head-actions">
          <Pill s={c.status} />
          {can.edit(user) && <Link to={`/conversions/${c.id}/edit`} className="btn ghost"><Icon name="edit" size={18} /> <span>Edit</span></Link>}
          {can.manage(user) && <button type="button" className="btn ghost" onClick={() => setConfirmDel(true)}><Icon name="trash" size={18} /> <span>Delete</span></button>}
        </div>
      </div>
      {c.notes && <p className="panel small" style={{ whiteSpace: 'pre-wrap' }}>{c.notes}</p>}

      {c.printers.map((p, i) => {
        const ck = data.check?.printers?.[i];
        return (
          <section className="panel" key={p.id}>
            <div className="spread"><h2>Printer {i + 1} · <Link to={`/devices/${encodeURIComponent(p.printer_sn)}`} className="mono">{p.printer_sn}</Link></h2>
              <b>{p.model_from}{p.model_to ? ` → ${p.model_to}` : ''}</b></div>
            <dl className="cfgvals small">
              <div><dt>Customer</dt><dd>{p.customer_name || '—'}</dd></div>
              <div><dt>Supplier</dt><dd>{p.vendor_name || '—'}</dd></div>
              <div><dt>Purchase invoice</dt><dd>{p.purchase_invoice_no || '—'}</dd></div>
              <div><dt>Invoice date</dt><dd>{p.purchase_invoice_date ? fmtDate(p.purchase_invoice_date) : '—'}</dd></div>
            </dl>
            {p.parts.length > 0 && <div className="tablewrap" style={{ marginTop: 10 }}><table className="data">
              <thead><tr><th>Part</th><th>Action</th><th>Old part</th><th>New part</th><th>Source</th></tr></thead>
              <tbody>{p.parts.map((x) => <tr key={x.id}><td>{x.part}</td><td>{x.action.toLowerCase()}</td><td className="mono">{spec(x.old_sn, x.old_spec)}</td><td className="mono">{spec(x.new_sn, x.new_spec)}</td><td>{x.source_name || '—'}</td></tr>)}</tbody>
            </table></div>}
            {ck?.notes?.length > 0 && <div className="dupnotes" style={{ marginTop: 8 }}>{ck.notes.map((n, k) => <div key={k} className={n.tone}>{n.text}</div>)}</div>}
          </section>
        );
      })}

      {can.edit(user) && <EmailPanel conv={c} onChanged={setData} />}

      {can.edit(user) && c.status !== 'CLOSED' && c.email_sent_at && (
        <section className="panel">
          <h2>OEM acknowledgement</h2>
          <div className="row"><input type="text" placeholder="OEM reply / reference" value={ack} onChange={(e) => setAck(e.target.value)} style={{ flex: '1 1 240px' }} />
            <button type="button" className="btn" disabled={!ack.trim()} onClick={saveAck}>Save and close</button></div>
        </section>
      )}
      {c.ack_ref && <p className="small muted">OEM acknowledgement: <b>{c.ack_ref}</b> · {c.ack_by}</p>}

      <Dialog open={confirmDel} onClose={() => setConfirmDel(false)} title={`Delete ${c.conv_no}?`}>
        <p>The conversion record is deleted. The printers' history will no longer show it.{c.email_sent_at ? ' The email already sent to the OEM is not affected.' : ''}</p>
        <div className="row end"><button type="button" className="btn ghost" onClick={() => setConfirmDel(false)}>Keep</button><button type="button" className="btn danger" onClick={remove}>Delete conversion</button></div>
      </Dialog>
    </>
  );
}

function EmailPanel({ conv, onChanged }) {
  const toast = useToast();
  const [f, setF] = useState(null);
  const [html, setHtml] = useState('');
  const [built, setBuilt] = useState(null);
  const [excel, setExcel] = useState(true);
  const [busy, setBusy] = useState('');
  const [errors, setErrors] = useState({});
  const timer = useRef(null);
  useEffect(() => {
    get(`/api/conversions/${conv.id}/email`).then((d) => setF({ to: d.to, cc: d.cc, subject: d.subject, intro: d.intro, closing: d.closing, lastTo: d.lastTo, bcc: d.bcc || [] })).catch((e) => toast(e.message, true));
  }, [conv.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!f) return undefined;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => post(`/api/conversions/${conv.id}/email/preview`, { intro: f.intro, closing: f.closing }).then((b) => { setHtml(b.html); setBuilt(b); }).catch(() => {}), 300);
    return () => clearTimeout(timer.current);
  }, [f?.intro, f?.closing, conv.updated_at]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!f) return <section className="panel"><Skeleton rows={3} /></section>;
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  async function excelFile() {
    return writeTable({ sheet: 'Conversion', title: f.subject, subtitle: `${conv.conv_no} · ${fmtDate(conv.done_date)}`, headers: built.cols, rows: built.rows,
      widths: built.cols.map((h) => Math.max(14, Math.min(30, h.length + 4))) });
  }
  async function send() {
    setBusy('Sending…');
    setErrors({});
    try {
      const excelBase64 = excel && built ? await toB64(new Blob([await excelFile()])) : undefined;
      const r = await post(`/api/conversions/${conv.id}/email/send`, { ...f, excelBase64 });
      onChanged(r);
      toast(`Email sent to ${f.to}${f.cc ? ` (cc ${f.cc})` : ''}${r.via === 'own' ? ' from your email account' : ''}${r.warning ? `. Note: ${r.warning}` : ''}`);
    } catch (e) { setErrors({ form: e.message, ...(e.fields || {}) }); } finally { setBusy(''); }
  }
  // For your own mailbox: an .eml file opens as a ready-to-send message in Outlook / Apple Mail (table included).
  async function eml() {
    const b64 = (s) => btoa(unescape(encodeURIComponent(s)));
    const wrap = (s) => s.replace(/.{1,76}/g, '$&\r\n');
    const head = [`To: ${f.to}`, f.cc ? `Cc: ${f.cc}` : null, f.bcc?.length ? `Bcc: ${f.bcc.join(', ')}` : null, `Subject: =?UTF-8?B?${b64(f.subject)}?=`, 'X-Unsent: 1', 'MIME-Version: 1.0'].filter(Boolean);
    const htmlPart = ['Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap(b64(`<html><body>${html}</body></html>`))].join('\r\n');
    let body;
    if (excel && built) {
      const bnd = `tmr${Date.now()}`;
      const x = await toB64(new Blob([await excelFile()]));
      body = [...head, `Content-Type: multipart/mixed; boundary="${bnd}"`, '', `--${bnd}`, htmlPart, `--${bnd}`,
        `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; name="${conv.conv_no}.xlsx"`,
        'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${conv.conv_no}.xlsx"`, '', wrap(x), `--${bnd}--`, ''].join('\r\n');
    } else body = [...head, htmlPart].join('\r\n');
    downloadBlob(new Blob([body], { type: 'message/rfc822' }), `${conv.conv_no}.eml`);
  }
  async function copy() {
    try {
      if (window.ClipboardItem) {
        await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([built?.text || ''], { type: 'text/plain' }) })]);
      } else await navigator.clipboard.writeText(built?.text || '');
      toast('Email copied — paste it into a new message in your mailbox');
    } catch (e) { toast(`Could not copy: ${e.message}`, true); }
  }
  async function markOwn() {
    setBusy('Saving…');
    try { onChanged(await post(`/api/conversions/${conv.id}/email/own`, f)); toast('Marked as sent from your mailbox'); } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }

  return (
    <section className="panel">
      <div className="spread"><h2>Email to the OEM</h2>
        {conv.email_sent_at && <span className="small muted">Sent {conv.email_count}× · last by {conv.email_sent_by} {conv.email_how === 'own' ? 'from own mailbox' : 'from the app'} to {conv.email_to}</span>}</div>
      {errors.form && <div className="formerror">{errors.form}</div>}
      <div className="fields">
        <Field label="To" error={errors.to} hint={f.lastTo ? 'Same as the last conversion email — add more with a comma' : 'Separate addresses with commas'} className="wide"><input type="text" value={f.to} onChange={set('to')} /></Field>
        <Field label="CC" className="wide"><input type="text" value={f.cc} onChange={set('cc')} /></Field>
        {f.bcc?.length > 0 && <p className="small muted wide" style={{ margin: 0 }}><b>Bcc (always, when sent from the app):</b> <span className="mono">{f.bcc.join(', ')}</span></p>}
        <Field label="Subject" error={errors.subject} className="wide"><input type="text" value={f.subject} onChange={set('subject')} /></Field>
        <Field label="Message above the table" className="wide"><textarea rows={4} value={f.intro} onChange={set('intro')} /></Field>
        <Field label="Signature" hint="Remembered for your next conversion email" className="wide"><textarea rows={3} value={f.closing} onChange={set('closing')} /></Field>
      </div>
      <label className="check"><input type="checkbox" checked={excel} onChange={(e) => setExcel(e.target.checked)} /> Attach the table as Excel ({conv.conv_no}.xlsx)</label>
      <div className="convpreview" aria-label="Email preview">{html ? <div dangerouslySetInnerHTML={{ __html: html }} /> : <Skeleton rows={2} />}</div>
      <div className="row" style={{ marginTop: 12 }}>
        <button type="button" className="btn primary" disabled={!!busy || !built} onClick={send}><Icon name="mail" size={18} /> {busy === 'Sending…' ? busy : conv.email_sent_at ? 'Send again from the app' : 'Send from the app'}</button>
        <button type="button" className="btn ghost" disabled={!built} onClick={copy}>Copy email</button>
        <button type="button" className="btn ghost" disabled={!built} onClick={eml}><Icon name="download" size={18} /> Open in my mailbox (.eml)</button>
        <button type="button" className="btn ghost" disabled={!!busy} onClick={markOwn}>I sent it from my mailbox</button>
      </div>
      <p className="small muted" style={{ marginTop: 6 }}>From the app: sent as "{'{your company}'} via TrackMyRMA", replies come to your company email. From your mailbox: open the .eml (or paste the copied email), send it, then press "I sent it from my mailbox".</p>
    </section>
  );
}
