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
const STATUS = { DONE: ['Done — email not sent', 'warn'], SENT: ['Email sent', 'ok'], FINISHED: ['Finished', 'ok'], CLOSED: ['Closed', ''] };
const ZSTATUS = { draft: ['Draft in Zoho', 'warn'], pending_approval: ['Waiting for approval in Zoho', 'warn'], approved: ['Approved in Zoho', 'warn'], adjusted: ['Adjusted in Zoho', 'ok'], rejected: ['Rejected in Zoho', 'bad'] };
const zLabel = (s) => ZSTATUS[s] || [s ? `Zoho: ${s}` : 'Zoho status unknown', 'warn'];
// What is still needed before a conversion is Finished (email sent + adjusted in the live Zoho books).
const missing = (c) => (c.status === 'CLOSED' || c.status === 'FINISHED' ? [] : [
  ...(c.email_sent_at ? [] : ['email']),
  ...(c.zoho_adj_status === 'adjusted' && c.zoho_adj_mode === 'live' ? [] : [c.zoho_req_at && !c.zoho_adj_status ? 'Admin approval for Zoho' : c.zoho_adj_status && c.zoho_adj_mode === 'live' ? 'Zoho status' : 'Zoho']),
]);
let seq = 0;
const key = () => `k${++seq}`;
const noItem = { id: '', sku: '', name: '' };
const newPart = (x = {}) => ({ key: key(), action: 'REPLACED', part: 'Print head', old_sn: '', old_spec: '', new_sn: '', new_spec: '', source_vendor_id: '', old_item: noItem, new_item: noItem, ...x });
const newPrinter = (x = {}) => ({ key: key(), printer_sn: '', model_from: '', model_to: '', model_to_id: '', customer_name: '', vendor_id: '', purchase_invoice_no: '', purchase_invoice_date: '', from_item: noItem, to_item: noItem, parts: [], ...x });
const itemOf = (id, sku, name) => (id ? { id, sku: sku || '', name: name || '' } : noItem);
// Short model name from a Zoho item name, e.g. "Printronix Barcode Printer T6204e PART # T6E2X4-F100-00" → "T6204e".
const shortModel = (name) => (String(name || '').match(/\b(?:[A-Z]{1,3}\d{3,4}[A-Z]{0,2}e?)\b/) || [''])[0] || String(name || '').slice(0, 60);
const toB64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });

function Pill({ s }) {
  const [label, tone] = STATUS[s] || [s, ''];
  return <span className={`pill ${tone}`}>{label}</span>;
}

// ---------------------------------------------------------------- list
export default function Conversions({ user }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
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
      <label className="check" style={{ marginBottom: 10 }}><input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} /> Only unfinished{data ? ` (${data.rows.filter((c) => missing(c).length).length})` : ''}</label>
      {!data ? <Skeleton rows={4} /> : !data.rows.length ? (
        <section className="panel"><Empty icon="printer" title={q ? 'Nothing found' : 'No conversions yet'}
          action={!q && can.edit(user) ? <Link to="/conversions/new" className="btn primary">New conversion</Link> : null}>
          {q ? 'Try another serial or name.' : 'Record a printer upgrade here and send the details to the OEM.'}</Empty></section>
      ) : (
        <div className="tablewrap"><table className="data">
          <thead><tr><th>Number</th><th>Done</th><th>Printers</th><th>Model</th><th>Supplier</th><th>What was done</th><th>Status</th></tr></thead>
          <tbody>{data.rows.filter((c) => !open || missing(c).length).map((c) => (
            <tr key={c.id} className="clickable" onClick={() => navigate(`/conversions/${c.id}`)}>
              <td className="mono"><Link to={`/conversions/${c.id}`}>{c.conv_no}</Link></td>
              <td>{fmtDate(c.done_date)}</td>
              <td><b>{c.printers}</b> <span className="small muted mono">{c.serials.slice(0, 2).join(', ')}{c.serials.length > 2 ? '…' : ''}</span></td>
              <td>{c.models.join('; ')}</td>
              <td className="small">{c.vendors.join(', ') || '—'}</td>
              <td className="small">{c.types.join(', ')}</td>
              <td><Pill s={c.status} />{missing(c).length > 0 && <div className="small muted">Needs {missing(c).join(' + ')}</div>}</td>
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
        from_item: itemOf(p.from_item_id, p.from_item_sku, p.from_item_name), to_item: itemOf(p.to_item_id, p.to_item_sku, p.to_item_name),
        parts: p.parts.map((x) => newPart({ action: x.action, part: x.part, old_sn: x.old_sn || '', old_spec: x.old_spec || '', new_sn: x.new_sn || '', new_spec: x.new_spec || '', source_vendor_id: x.source_vendor_id || '',
          old_item: itemOf(x.old_item_id, x.old_item_sku, x.old_item_name), new_item: itemOf(x.new_item_id, x.new_item_sku, x.new_item_name) })),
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
      purchase_invoice_no: last.purchase_invoice_no, purchase_invoice_date: last.purchase_invoice_date, from_item: last.from_item, to_item: last.to_item,
      parts: last.parts.map((x) => newPart({ action: x.action, part: x.part, old_spec: x.old_spec, new_spec: x.new_spec, source_vendor_id: x.source_vendor_id, old_item: x.old_item, new_item: x.new_item })),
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
              <Field label="Original model in Zoho" hint="Type part of the name or part code, e.g. T6204e" className="wide">
                <ZohoItemPick item={p.from_item} label={`original model of printer ${i + 1}`} onPick={(it) => setP(p.key, { from_item: it, model_from: it.id ? shortModel(it.name) : p.model_from })} />
              </Field>
              <Field label="Printer serial" required error={errors[`p${i}.printer_sn`]} hint={p.from_item.id ? 'Pick from Zoho stock or type it' : 'Choose the Zoho model above to pick from stock'}>
                <ZohoSerialPick itemId={p.from_item.id} value={p.printer_sn} label={`serial of printer ${i + 1}`}
                  onChange={(v) => setP(p.key, { printer_sn: v })} onPick={(v) => { setP(p.key, { printer_sn: v }); setTimeout(() => lookup({ ...p, printer_sn: v }), 0); }} onBlur={() => lookup(p)} />
              </Field>
              <Field label="Customer" hint="From the care pack register"><input type="text" value={p.customer_name} onChange={(e) => setP(p.key, { customer_name: e.target.value })} /></Field>
              <Field label="Original model" required error={errors[`p${i}.model_from`]}>
                <Suggest value={p.model_from} onChange={(v) => setP(p.key, { model_from: v })} options={models} onPick={(o) => setP(p.key, { model_from: o.label })} />
              </Field>
              <Field label="Converted to model in Zoho" hint="Optional: the Zoho item it becomes">
                <ZohoItemPick item={p.to_item} label={`converted model of printer ${i + 1}`} onPick={(it) => {
                  const short = it.id ? shortModel(it.name) : '';
                  const m = models.find((o) => o.label.toUpperCase() === short.toUpperCase());
                  setP(p.key, { to_item: it, ...(it.id ? { model_to: m ? m.label : short, model_to_id: m ? m.id : '' } : {}) });
                }} />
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
                  <div className="cp-f cp-wide"><span>{x.action === 'REMOVED' ? 'Part removed (Zoho item)' : 'Old part (Zoho item)'}</span>
                    <ZohoItemPick item={x.old_item} small label={`old ${x.part || 'part'} of printer ${i + 1}`} onPick={(it) => setPart(p.key, x.key, { old_item: it })} /></div>
                  <label className="cp-f"><span>{x.action === 'REMOVED' ? 'Serial of part removed' : 'Old part serial'}</span><input type="text" className="upper mono" value={x.old_sn} onChange={(e) => setPart(p.key, x.key, { old_sn: e.target.value.toUpperCase() })} /></label>
                  <label className="cp-f"><span>Old spec</span><input type="text" placeholder="e.g. 200 dpi" value={x.old_spec} onChange={(e) => setPart(p.key, x.key, { old_spec: e.target.value })} /></label>
                </>}
                {x.action !== 'REMOVED' && <>
                  <div className="cp-f cp-wide"><span>{x.action === 'ADDED' ? 'Part added (Zoho item)' : 'New part (Zoho item)'}</span>
                    <ZohoItemPick item={x.new_item} small label={`new ${x.part || 'part'} of printer ${i + 1}`} onPick={(it) => setPart(p.key, x.key, { new_item: it })} /></div>
                  <div className="cp-f"><span>{x.action === 'ADDED' ? 'Serial of part added' : 'New part serial'}</span>
                    <ZohoSerialPick itemId={x.new_item.id} value={x.new_sn} label={`serial of new ${x.part || 'part'}`} onChange={(v) => setPart(p.key, x.key, { new_sn: v })} onPick={(v) => setPart(p.key, x.key, { new_sn: v })} /></div>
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
              <tbody>{p.parts.map((x) => <tr key={x.id}><td>{x.part}{(x.new_item_sku || x.old_item_sku) && <div className="small muted mono">{[x.old_item_sku, x.new_item_sku].filter(Boolean).join(' → ')}</div>}</td><td>{x.action.toLowerCase()}</td><td className="mono">{spec(x.old_sn, x.old_spec)}</td><td className="mono">{spec(x.new_sn, x.new_spec)}</td><td>{x.source_name || '—'}</td></tr>)}</tbody>
            </table></div>}
            {ck?.notes?.length > 0 && <div className="dupnotes" style={{ marginTop: 8 }}>{ck.notes.map((n, k) => <div key={k} className={n.tone}>{n.text}</div>)}</div>}
          </section>
        );
      })}

      {can.edit(user) && <EmailPanel conv={c} onChanged={setData} />}
      {can.edit(user) && <ZohoAdjPanel user={user} conv={c} onChanged={setData} />}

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

// Write this conversion to Zoho as one inventory adjustment. Staff prepare it; an Admin approves it here,
// and only then is it sent to Zoho (Zoho Books has no approval step for adjustments).
function ZohoAdjPanel({ user, conv, onChanged }) {
  const toast = useToast();
  const [mode, setMode] = useState(null);
  const [plan, setPlan] = useState(null);
  const [edits, setEdits] = useState({});
  const [confirmLive, setConfirmLive] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const url = `/api/conversions/${conv.id}/zoho-adjustment`;
  useEffect(() => { get('/api/settings/zoho-writeback').then((w) => setMode(w.mode)).catch(() => setMode('off')); }, []);
  const waiting = !!conv.zoho_req_at && !conv.zoho_adj_id;
  useEffect(() => { if (waiting && mode && mode !== 'off' && !plan) preview(); }, [waiting, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  const call = async (what, b, done) => {
    setBusy(what);
    try { const r = await post(url, b); done(r); } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  };
  if (conv.zoho_adj_id) {
    const [zl, zt] = zLabel(conv.zoho_adj_status);
    return <section className="panel"><div className="spread"><h2>Zoho stock</h2><span className={`pill ${zt}`}>{zl}</span></div>
      <p className="small muted">Inventory adjustment <b className="mono">{conv.zoho_adj_ref || conv.zoho_adj_id}</b> · {conv.zoho_adj_mode === 'live' ? 'live books' : 'TEST organisation'} {conv.zoho_adj_org} · approved and sent by {conv.zoho_adj_by} · {fmtDate(new Date(conv.zoho_adj_at).toISOString().slice(0, 10))}{conv.zoho_req_by && conv.zoho_req_by !== conv.zoho_adj_by ? ` · prepared by ${conv.zoho_req_by}` : ''}.</p>
      {conv.zoho_adj_status !== 'adjusted' && <p className="small">Zoho has not adjusted the stock yet. Open it in Zoho (Items → Inventory Adjustments), then press <b>Check Zoho status</b>.</p>}
      {conv.zoho_adj_status === 'adjusted' && conv.zoho_adj_mode !== 'live' && <p className="small muted">Test organisation only, so this does not count towards Finished.</p>}
      <p className="small muted">Any correction is made in Zoho; TrackMyRMA never changes or deletes it.</p>
      <div className="row" style={{ marginTop: 8 }}><button type="button" className="btn ghost small" disabled={busy === 'refresh'} onClick={() => call('refresh', { refresh: true }, (r) => { onChanged(r); toast(r.gone ? 'The adjustment is no longer in Zoho. You can prepare it again.' : 'Zoho status updated'); })}>{busy === 'refresh' ? 'Checking…' : 'Check Zoho status'}</button></div></section>;
  }
  if (!mode || mode === 'off') return null;
  const key = (l) => `${l.liveItemId}|${l.sign}`;
  const editList = () => Object.entries(edits).map(([k, serials]) => { const [liveItemId, sign] = k.split('|'); return { liveItemId, sign, serials }; });
  function preview() { call('plan', waiting ? {} : { edits: editList() }, setPlan); }
  const admin = can.admin(user);
  const liveOk = plan?.mode !== 'live' || confirmLive === 'LIVE';
  const approve = () => call('post', { post: true, edits: editList(), confirm: confirmLive }, (r) => {
    toast(r.adjustment.status === 'adjusted' ? `Approved. Adjustment ${r.adjustment.ref || r.adjustment.id} is in Zoho and stock is updated.` : `Sent to Zoho as ${r.adjustment.status || 'unknown status'}.`); setPlan(null); onChanged(r);
  });
  return (
    <section className="panel">
      <div className="spread"><h2>Zoho stock</h2>
        <span className={`pill ${waiting ? 'warn' : ''}`}>{waiting ? 'Waiting for approval' : mode === 'live' ? 'Live books' : 'Test organisation'}</span></div>
      {waiting
        ? <p className="small">Prepared by <b>{conv.zoho_req_by}</b> on {fmtDate(new Date(conv.zoho_req_at).toISOString().slice(0, 10))}. Nothing is in Zoho yet. {admin ? 'Check the lines, then approve to send it to Zoho.' : 'An Admin approves it before it goes to Zoho.'}</p>
        : <p className="small muted">One inventory adjustment, reason PRINTER CONVERTED: old model and fitted parts go out, new model and removed parts come in, with their serials. It goes to Zoho only after an Admin approves it here.</p>}
      {conv.zoho_rej_at && !waiting && <p className="small warn-text">Last request withdrawn / rejected by {conv.zoho_rej_by}{conv.zoho_rej_note ? `: ${conv.zoho_rej_note}` : ''}.</p>}
      {!plan && <div className="row" style={{ marginTop: 8 }}><button type="button" className="btn ghost" disabled={busy === 'plan'} onClick={preview}>{busy === 'plan' ? 'Checking Zoho…' : waiting ? 'Show lines' : 'Preview Zoho adjustment'}</button></div>}
      {plan && <>
        <p className="small" style={{ marginTop: 8 }}>Date <b>{fmtDate(plan.date)}</b> · reference <b className="mono">{plan.reference}</b>{plan.location ? <> · {plan.location}</> : null} · {plan.mode === 'live' ? 'live books' : 'TEST organisation'}<br /><span className="muted">{plan.description}</span></p>
        <div className="tablewrap"><table className="data">
          <thead><tr><th>Item</th><th>Qty</th><th>Serials{waiting ? '' : ' (you can correct them)'}</th></tr></thead>
          <tbody>{plan.lines.map((l) => <tr key={key(l)}><td><b className="mono">{l.sku || '—'}</b><div className="small muted">{l.name}</div></td>
            <td className={l.qty < 0 ? 'err-text' : 'ok-text'}><b>{l.qty > 0 ? `+${l.qty}` : l.qty}</b></td>
            <td>{waiting ? <span className="mono">{l.serials.join(', ')}</span>
              : <textarea rows={Math.min(4, Math.max(1, l.serials.length))} className="mono" value={edits[key(l)] ?? l.serials.join(', ')} onChange={(e) => setEdits({ ...edits, [key(l)]: e.target.value })} />}</td></tr>)}</tbody>
        </table></div>
        {plan.request?.changed && <div className="formerror" style={{ marginTop: 8 }}>The conversion or the Zoho setting changed after it was sent for approval. Withdraw it and prepare it again.</div>}
        {plan.problems.length > 0 && <div className="formerror" style={{ marginTop: 8 }}>{plan.problems.map((p, i) => <div key={i}>{p}</div>)}</div>}
        {plan.ok && !plan.request?.changed && <div className="notice" style={{ marginTop: 8 }}>All checks passed against Zoho stock.</div>}
        <div className="row" style={{ marginTop: 10, alignItems: 'flex-end' }}>
          <button type="button" className="btn ghost" disabled={busy === 'plan'} onClick={preview}>{busy === 'plan' ? 'Checking…' : 'Check again'}</button>
          {!waiting && <button type="button" className={`btn ${admin ? 'ghost' : 'primary'}`} disabled={!plan.ok || busy === 'request'} onClick={() => call('request', { request: true, edits: editList() }, (r) => { setPlan(null); onChanged(r); toast('Sent for approval'); })}>{busy === 'request' ? 'Sending…' : 'Send for approval'}</button>}
          {admin && <>
            {plan.mode === 'live' && <Field label="Type LIVE to confirm"><input type="text" value={confirmLive} onChange={(e) => setConfirmLive(e.target.value)} style={{ width: 110 }} /></Field>}
            <button type="button" className="btn primary" disabled={!plan.ok || plan.request?.changed || busy === 'post' || !liveOk} onClick={approve}>{busy === 'post' ? 'Sending…' : plan.mode === 'live' ? 'Approve and send to Zoho' : 'Approve and send to test organisation'}</button>
          </>}
        </div>
        {waiting && <div className="row" style={{ marginTop: 10, alignItems: 'flex-end' }}>
          <Field label={admin ? 'Reason (optional)' : 'Note (optional)'}><input type="text" value={note} onChange={(e) => setNote(e.target.value)} style={{ width: 260 }} /></Field>
          <button type="button" className="btn ghost" disabled={busy === 'cancel'} onClick={() => call('cancel', { cancel: true, note }, (r) => { setPlan(null); setNote(''); onChanged(r); toast(admin ? 'Rejected. Nothing was sent to Zoho.' : 'Withdrawn'); })}>{admin ? 'Reject' : 'Withdraw'}</button>
        </div>}
      </>}
    </section>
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
    get(`/api/conversions/${conv.id}/email`).then((d) => setF({ to: d.to, cc: d.cc, subject: d.subject, intro: d.intro, closing: d.closing, lastTo: d.lastTo, bcc: d.bcc || [], from: d.from || '' })).catch((e) => toast(e.message, true));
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
      {f.from && <p className="small" style={{ margin: '4px 0 8px' }}>From <b className="mono">{f.from}</b> · replies go to {f.from}</p>}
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
      <p className="small muted" style={{ marginTop: 6 }}>{f.from ? <>From the app: sent from <b>{f.from}</b> (Company settings → Sending mailbox). If that mailbox fails, nothing is sent and you see the error.</> : <>From the app: sent as "{'{your company}'} via TrackMyRMA", replies come to your company email. Set a sending mailbox in Company settings to send from your own address.</>} From your own mail program: open the .eml (or paste the copied email), send it, then press "I sent it from my mailbox".</p>
    </section>
  );
}

// ---------------------------------------------------------------- Zoho pickers (read only)
// Type-ahead over the company's Zoho items (needs Zoho Books connected in Company settings).
function ZohoItemPick({ item, onPick, label, small }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState([]);
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  function search(text) {
    setQ(text);
    clearTimeout(timer.current);
    if (text.trim().length < 2) { setList([]); setNote(''); return; }
    timer.current = setTimeout(async () => {
      setNote('Searching Zoho…');
      try { const r = await get(`/api/conversions/zoho/items?q=${encodeURIComponent(text.trim())}`); setList(r.items); setNote(r.items.length ? '' : 'Nothing found in Zoho'); setOpen(true); }
      catch (e) { setList([]); setNote(e.message); }
    }, 350);
  }
  if (item?.id) {
    return (
      <div className={`zpick-chosen${small ? ' small' : ''}`}>
        <span title={item.name}><b className="mono">{item.sku || '—'}</b> {item.name}</span>
        <button type="button" className="linkbtn" aria-label={`Change ${label}`} onClick={() => onPick(noItem)}>Change</button>
      </div>
    );
  }
  return (
    <div className="suggest">
      <input type="search" value={q} placeholder="Search Zoho items…" aria-label={`Search Zoho for ${label}`} autoComplete="off"
        onChange={(e) => search(e.target.value)} onFocus={() => list.length && setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)} />
      {note && <small className={/Zoho (connection|is not)|grant|permission|not set up|not connected/i.test(note) ? 'err-text' : 'muted'}>{note}</small>}
      {open && list.length > 0 && (
        <ul role="listbox">
          {list.map((o) => (
            <li key={o.id}><button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { onPick({ id: o.id, sku: o.sku, name: o.name }); setQ(''); setOpen(false); }}>
              <span>{o.name}</span><small className="mono">{o.sku || 'no part code'}{o.serialTracked ? '' : ' · serials not tracked'}</small>
            </button></li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Serial input with a list of the Zoho item's serials in stock. Typing filters the list; any serial can still be typed.
const serialCache = new Map();
function ZohoSerialPick({ itemId, value, onChange, onPick, onBlur, label }) {
  const [state, setState] = useState({ list: null, err: '', busy: false });
  const [open, setOpen] = useState(false);
  useEffect(() => { setState({ list: serialCache.get(itemId) || null, err: '', busy: false }); }, [itemId]);
  async function load(force) {
    if (!itemId) return;
    if (!force && serialCache.has(itemId)) { setState({ list: serialCache.get(itemId), err: '', busy: false }); setOpen(true); return; }
    setState((x) => ({ ...x, busy: true, err: '' }));
    try { const r = await get(`/api/conversions/zoho/serials?item=${encodeURIComponent(itemId)}`); serialCache.set(itemId, r.serials); setState({ list: r.serials, err: '', busy: false }); setOpen(true); }
    catch (e) { setState({ list: null, err: e.message, busy: false }); }
  }
  const q = String(value || '').trim().toUpperCase();
  const shown = (state.list || []).filter((x) => !q || x.sn.toUpperCase().includes(q)).slice(0, 40);
  return (
    <div className="suggest zserial">
      <div className="row tight" style={{ flexWrap: 'nowrap' }}>
        <input type="text" className="upper mono" value={value} aria-label={label} autoComplete="off"
          onChange={(e) => { onChange(e.target.value.toUpperCase()); if (state.list) setOpen(true); }}
          onFocus={() => state.list && setOpen(true)} onBlur={() => { setTimeout(() => setOpen(false), 150); onBlur?.(); }} />
        {itemId && <button type="button" className="btn ghost small" onClick={() => load(!!state.list)} disabled={state.busy} title="Serials of this item in Zoho stock">
          {state.busy ? 'Loading…' : state.list ? `In stock (${state.list.length})` : 'Zoho stock'}</button>}
      </div>
      {state.err && <small className="err-text">{state.err}</small>}
      {open && state.list && (
        <ul role="listbox">
          {shown.length === 0 && <li className="muted small" style={{ padding: 8 }}>{state.list.length ? 'No serial in stock matches' : 'No serials of this item in Zoho stock'}</li>}
          {shown.map((x) => (
            <li key={x.sn}><button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { onPick(x.sn.toUpperCase()); setOpen(false); }}>
              <span className="mono">{x.sn}</span>{x.used && <small className="warn-text">Already used: {x.used}</small>}
            </button></li>
          ))}
        </ul>
      )}
    </div>
  );
}
