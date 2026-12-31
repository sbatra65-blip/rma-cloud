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
// Excel-style part lines: removed and added are separate lists of { item (Zoho), part no. (SKU), serial }.
const newLine = (x = {}) => ({ key: key(), item: noItem, sn: '', part: '', spec: '', source_vendor_id: '', ...x });
const isHeadName = (t) => /print\s*head|printhead|\bhead\b|ph-mh|p22035[4-8]/i.test(t) && !/cable|sensor|bracket|cleaner/i.test(t);
// Kind of part, from the Zoho item (or the name saved before Zoho was linked).
const partKind = (l) => {
  const t = `${l.item.name || ''} ${l.item.sku || ''} ${l.part || ''}`;
  if (isHeadName(t)) return 'Print head';
  if (/rfid/i.test(t)) return 'RFID module';
  return (l.part || l.item.name || '').slice(0, 60);
};
const specOf = (l) => {
  if (l.spec) return l.spec;
  const m = String(l.item.name || '').match(/(\d{3})\s*dpi/i);
  if (m) return `${m[1]} dpi`;
  return /rfid/i.test(l.item.name || '') ? 'RFID' : '';
};
const blankLine = (l) => !l.item.id && !l.sn.trim() && !l.part;
// Lines → saved parts: a removed and an added line of the same kind become one "replaced" part.
function linesToParts(removed, added) {
  const out = []; const used = new Set();
  const adds = added.filter((l) => !blankLine(l));
  for (const r of removed.filter((l) => !blankLine(l))) {
    const k = partKind(r);
    const a = adds.find((x) => !used.has(x.key) && partKind(x) === k);
    if (a) {
      used.add(a.key);
      out.push({ action: 'REPLACED', part: k, old_sn: r.sn, old_spec: specOf(r), old_item: r.item, new_sn: a.sn, new_spec: specOf(a), new_item: a.item, source_vendor_id: a.source_vendor_id || '' });
    } else out.push({ action: 'REMOVED', part: k, old_sn: r.sn, old_spec: specOf(r), old_item: r.item, new_sn: '', new_spec: '', new_item: noItem, source_vendor_id: '' });
  }
  for (const a of adds.filter((x) => !used.has(x.key))) out.push({ action: 'ADDED', part: partKind(a), old_sn: '', old_spec: '', old_item: noItem, new_sn: a.sn, new_spec: specOf(a), new_item: a.item, source_vendor_id: a.source_vendor_id || '' });
  return out;
}
function partsToLines(parts) {
  const removed = []; const added = [];
  for (const x of parts) {
    if (x.action !== 'ADDED') removed.push(newLine({ item: itemOf(x.old_item_id, x.old_item_sku, x.old_item_name), sn: x.old_sn || '', part: x.part, spec: x.old_spec || '' }));
    if (x.action !== 'REMOVED') added.push(newLine({ item: itemOf(x.new_item_id, x.new_item_sku, x.new_item_name), sn: x.new_sn || '', part: x.part, spec: x.new_spec || '', source_vendor_id: x.source_vendor_id || '' }));
  }
  return { removed: removed.length ? removed : [newLine()], added: added.length ? added : [newLine()] };
}
// One row per printer: what it was, parts out, what it became, parts in (each part: item, part no., serial).
function sheetRows(c) {
  return c.printers.map((p, i) => {
    const { removed, added } = partsToLines(p.parts);
    const col = (ls, f) => ls.filter((l) => !blankLine(l)).map(f);
    const name = (l) => l.item.name || [l.part, l.spec].filter(Boolean).join(' ');
    return {
      n: i + 1, sn: p.printer_sn, customer: p.customer_name || '',
      fromName: p.from_item_name || p.model_from || '', fromSku: p.from_item_sku || '',
      toName: p.to_item_name || p.model_to || '', toSku: p.to_item_sku || '',
      out: { item: col(removed, name), pn: col(removed, (l) => l.item.sku || ''), sn: col(removed, (l) => l.sn) },
      in: { item: col(added, name), pn: col(added, (l) => l.item.sku || ''), sn: col(added, (l) => l.sn) },
    };
  });
}
const SHEET_HEAD = ['#', 'Printer S/N', 'Item', 'Part No.', 'Removed: Item', 'Removed: Part No.', 'Removed: Part Serial No.', 'Converted to item', 'Part No.', 'Added: Item', 'Added: Part No.', 'Added: Part Serial No.', 'Customer'];
function ConversionSheet({ c }) {
  const rows = sheetRows(c);
  const lines = (a, mono) => (a.length ? a.map((t, k) => <div key={k} className={mono ? 'mono' : ''}>{t || '—'}</div>) : <span className="muted">—</span>);
  async function download() {
    const blob = await writeTable({ sheet: 'Conversion sheet', title: `Printer conversion ${c.conv_no}`, subtitle: `Done ${fmtDate(c.done_date)}${c.types.length ? ` · ${c.types.join(', ')}` : ''}`, headers: SHEET_HEAD,
      rows: rows.map((r) => [r.n, r.sn, r.fromName, r.fromSku, r.out.item.join('\n'), r.out.pn.join('\n'), r.out.sn.join('\n'), r.toName, r.toSku, r.in.item.join('\n'), r.in.pn.join('\n'), r.in.sn.join('\n'), r.customer]),
      widths: [5, 18, 28, 16, 30, 16, 20, 28, 16, 30, 16, 20, 22] });
    downloadBlob(blob, `${c.conv_no}-sheet.xlsx`);
  }
  return (
    <section className="panel">
      <div className="spread"><h2>Conversion sheet</h2><button type="button" className="btn ghost small" onClick={download}><Icon name="download" size={16} /> Download Excel</button></div>
      <div className="tablewrap"><table className="data cvsummary">
        <thead>
          <tr><th rowSpan={2}>#</th><th rowSpan={2}>Printer S/N</th><th colSpan={2} className="cv-out">Before</th><th colSpan={3} className="cv-out">Parts removed</th><th colSpan={2} className="cv-in">Converted to</th><th colSpan={3} className="cv-in">Parts added</th></tr>
          <tr><th>Item</th><th>Part No.</th><th>Item</th><th>Part No.</th><th>Part Serial No.</th><th>Item</th><th>Part No.</th><th>Item</th><th>Part No.</th><th>Part Serial No.</th></tr>
        </thead>
        <tbody>{rows.map((r) => (
          <tr key={r.n} className={`pr-${r.n % 2 ? 'a' : 'b'}`}><td>{r.n}</td><td className="mono"><Link to={`/devices/${encodeURIComponent(r.sn)}`}>{r.sn}</Link></td>
            <td>{r.fromName || '—'}</td><td className="mono">{r.fromSku || '—'}</td>
            <td>{lines(r.out.item)}</td><td>{lines(r.out.pn, true)}</td><td>{lines(r.out.sn, true)}</td>
            <td>{r.toName || '—'}</td><td className="mono">{r.toSku || '—'}</td>
            <td>{lines(r.in.item)}</td><td>{lines(r.in.pn, true)}</td><td>{lines(r.in.sn, true)}</td></tr>))}</tbody>
      </table></div>
    </section>
  );
}

const newPrinter = (x = {}) => ({ key: key(), printer_sn: '', model_from: '', model_to: '', model_to_id: '', customer_name: '', vendor_id: '', purchase_invoice_no: '', purchase_invoice_date: '', from_item: noItem, to_item: noItem, removed: [newLine()], added: [newLine()], ...x });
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
  const [conv, setConv] = useState({ done_date: todayISO(), types: [], oem_ref: '', notes: '', customer_zoho_id: '', customer_name: '', customer_gstin: '', customer_place: '' });
  const [custInfo, setCustInfo] = useState(null); // full Zoho details of the chosen customer
  const [billNote, setBillNote] = useState({}); // printer key -> { tone, text } from the Zoho purchase bill lookup
  const [printers, setPrinters] = useState([newPrinter()]);
  const [vendors, setVendors] = useState(boot.masters.vendors || []);
  const [loaded, setLoaded] = useState(!id);
  const [errors, setErrors] = useState({});
  const [checks, setChecks] = useState([]);
  const [busy, setBusy] = useState(false);
  const [addVendor, setAddVendor] = useState(null); // { onDone }
  const [zohoVendor, setZohoVendor] = useState(null); // { onDone }
  const [addModel, setAddModel] = useState(null);
  const models = useMemo(() => (boot.masters.models || []).filter((m) => m.active).map((m) => ({ id: m.id, label: m.code, sub: m.name })), [boot.masters.models]);

  useEffect(() => {
    if (!id) return;
    get(`/api/conversions/${id}`).then((r) => {
      const c = r.conversion;
      setConv({ done_date: c.done_date, types: c.types, oem_ref: c.oem_ref || '', notes: c.notes || '',
        customer_zoho_id: c.customer_zoho_id || '', customer_name: c.customer_name || c.printers?.[0]?.customer_name || '', customer_gstin: c.customer_gstin || '', customer_place: c.customer_place || '' });
      setPrinters(c.printers.map((p) => newPrinter({
        printer_sn: p.printer_sn, model_from: p.model_from || '', model_to: p.model_to || '', model_to_id: p.model_to_id || '', customer_name: p.customer_name || '',
        vendor_id: p.vendor_id || '', purchase_invoice_no: p.purchase_invoice_no || '', purchase_invoice_date: p.purchase_invoice_date || '',
        from_item: itemOf(p.from_item_id, p.from_item_sku, p.from_item_name), to_item: itemOf(p.to_item_id, p.to_item_sku, p.to_item_name),
        ...partsToLines(p.parts),
      })));
      setLoaded(true);
    }).catch((e) => toast(e.message, true));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const payload = () => ({
    conversion: conv,
    printers: printers.map(({ key: _k, removed, added, ...p }) => ({ ...p, parts: linesToParts(removed, added) })),
  });
  // Warnings (never blocking): not in register, model differs, converted before, open RMA, part serial already used.
  const checkKey = JSON.stringify(printers.map((p) => [p.printer_sn, p.model_from, p.model_to, p.added.map((x) => x.sn)]));
  useEffect(() => {
    if (!printers.some((p) => p.printer_sn.trim().length >= 3)) { setChecks([]); return undefined; }
    const t = setTimeout(() => post('/api/conversions/check', { ...payload(), id: id || 0 }).then((r) => setChecks(r.printers)).catch(() => {}), 500);
    return () => clearTimeout(t);
  }, [checkKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const setP = (k, patch) => setPrinters((ps) => ps.map((p) => (p.key === k ? { ...p, ...patch } : p)));
  const setLine = (pk, side, lk, patch) => setPrinters((ps) => ps.map((p) => (p.key === pk ? { ...p, [side]: p[side].map((l) => (l.key === lk ? { ...l, ...patch } : l)) } : p)));
  const addLine = (pk, side) => setPrinters((ps) => ps.map((p) => (p.key === pk ? { ...p, [side]: [...p[side], newLine()] } : p)));
  const delLine = (pk, side, lk) => setPrinters((ps) => ps.map((p) => (p.key === pk ? { ...p, [side]: p[side].length > 1 ? p[side].filter((l) => l.key !== lk) : [newLine()] } : p)));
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
        vendor_id: x.vendor_id || r.purchase?.vendor_id || '',
        purchase_invoice_no: x.purchase_invoice_no || r.purchase?.purchase_invoice_no || '',
        purchase_invoice_date: x.purchase_invoice_date || r.purchase?.purchase_invoice_date || '',
      })));
    } catch { /* lookup is a convenience */ }
  }
  // Printer serial picked: purchase bill from Zoho gives the supplier, bill number and date.
  async function billFor(p, sn) {
    if (!p.from_item.id || !sn) return;
    setBillNote((b) => ({ ...b, [p.key]: { tone: 'muted', text: 'Finding the purchase bill in Zoho…' } }));
    try {
      const r = await get(`/api/conversions/zoho/serial-bill?item=${encodeURIComponent(p.from_item.id)}&sn=${encodeURIComponent(sn)}`);
      if (!r.found) { setBillNote((b) => ({ ...b, [p.key]: { tone: 'warn-text', text: 'No purchase bill with this serial in Zoho (opening stock?). Enter the supplier and invoice by hand.' } })); lookup({ ...p, printer_sn: sn }); return; }
      if (r.vendors) setVendors(r.vendors);
      setPrinters((ps) => ps.map((x) => (x.key !== p.key ? x : { ...x, vendor_id: r.vendor?.id || x.vendor_id, purchase_invoice_no: r.bill.billNumber || x.purchase_invoice_no, purchase_invoice_date: r.bill.date || x.purchase_invoice_date })));
      setBillNote((b) => ({ ...b, [p.key]: { tone: 'ok-text', text: `From Zoho bill ${r.bill.billNumber}${r.bill.date ? ` of ${fmtDate(r.bill.date)}` : ''}: ${r.bill.vendorName}` } }));
    } catch (e) { setBillNote((b) => ({ ...b, [p.key]: { tone: 'err-text', text: e.message } })); lookup({ ...p, printer_sn: sn }); }
  }
  function addPrinter() {
    const last = printers[printers.length - 1];
    // A new printer copies the models, supplier, invoice and part pattern of the one above (serials left empty).
    setPrinters((ps) => [...ps, newPrinter(last ? {
      model_from: last.model_from, model_to: last.model_to, model_to_id: last.model_to_id, vendor_id: last.vendor_id,
      purchase_invoice_no: last.purchase_invoice_no, purchase_invoice_date: last.purchase_invoice_date, from_item: last.from_item, to_item: last.to_item,
      removed: last.removed.map((l) => newLine({ item: l.item, part: l.part, spec: l.spec })),
      added: last.added.map((l) => newLine({ item: l.item, part: l.part, spec: l.spec, source_vendor_id: l.source_vendor_id })),
    } : {})]);
  }
  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setErrors({});
    try {
      const r = await post(id ? `/api/conversions/${id}` : '/api/conversions', payload());
      const a = r.auto;
      if (a?.sent) toast(`${r.conversion.conv_no} saved and sent to Zoho (${a.adjustment.ref || a.adjustment.id}). ${a.check?.ok ? 'Checked: Zoho matches the conversion.' : a.check?.notes?.length ? 'Check: Zoho does NOT match, see Zoho stock.' : ''}`, a.check && !a.check.ok);
      else if (a && a.sent === false) toast(`${r.conversion.conv_no} saved. Not sent to Zoho: ${a.error || a.problems?.[0] || 'a check failed'}`, true);
      else if (a?.checked) toast(`${r.conversion.conv_no} saved. ${a.checked.ok ? 'Zoho adjustment still matches.' : 'The Zoho adjustment no longer matches this conversion, see Zoho stock.'}`, a.checked.ok === false);
      else toast(`${r.conversion.conv_no} saved`);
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
      <button type="button" className="btn zoho small" title="Find the vendor in Zoho Books" aria-label={`Find ${label} in Zoho`} onClick={() => setZohoVendor({ onDone: (v) => onChange(v.id) })}><Icon name="search" size={16} /> Zoho</button>
      <button type="button" className="iconbtn" title="Add a new vendor by hand" aria-label={`Add a new vendor for ${label}`} onClick={() => setAddVendor({ onDone: (v) => onChange(v.id) })}><Icon name="plus" size={18} /></button>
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
        <h2>Customer</h2>
        <p className="small muted" style={{ marginTop: 0 }}>All printers on this conversion go to this customer. Details come from Zoho Books.</p>
        <ZohoCustomerPick value={conv} info={custInfo} error={errors.customer}
          onPick={(c) => { setCustInfo(c); setConv((x) => ({ ...x, customer_zoho_id: c.id, customer_name: c.name, customer_gstin: c.gstin || '', customer_place: [c.city, c.state].filter(Boolean).join(', ') })); }}
          onClear={() => { setCustInfo(null); setConv((x) => ({ ...x, customer_zoho_id: '', customer_name: '', customer_gstin: '', customer_place: '' })); }} />
      </section>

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
          <section className={`panel convprinter pr-${i % 2 ? 'b' : 'a'}`} key={p.key}>
            <div className="spread">
              <h2>Printer {i + 1}</h2>
              {printers.length > 1 && <button type="button" className="iconbtn" aria-label={`Remove printer ${i + 1}`} title="Remove this printer" onClick={() => setPrinters((ps) => ps.filter((x) => x.key !== p.key))}><Icon name="x" size={18} /></button>}
            </div>
            <div className="fields">
              <Field label="1. Original model (Zoho)" required error={errors[`p${i}.model_from`]} hint="Type part of the name or part code, e.g. T6204e" className="wide">
                <ZohoItemPick item={p.from_item} label={`original model of printer ${i + 1}`} onPick={(it) => setP(p.key, { from_item: it, model_from: it.id ? shortModel(it.name) : p.model_from })} />
              </Field>
              {!p.from_item.id && p.model_from && <Field label="Original model (typed earlier)" hint="Not linked to Zoho: choose the Zoho model above">
                <Suggest value={p.model_from} onChange={(v) => setP(p.key, { model_from: v })} options={models} onPick={(o) => setP(p.key, { model_from: o.label })} />
              </Field>}
              <Field label="2. Printer serial (Zoho stock)" required error={errors[`p${i}.printer_sn`]} hint={p.from_item.id ? 'Click the box to pick from the serials of this model in Zoho stock' : 'Choose the original model first'} className="wide">
                <ZohoSerialPick autoLoad itemId={p.from_item.id} value={p.printer_sn} label={`serial of printer ${i + 1}`}
                  onChange={(v) => setP(p.key, { printer_sn: v })} onPick={(v) => { setP(p.key, { printer_sn: v }); billFor(p, v); }} onBlur={() => { if (!p.vendor_id) lookup(p); }} />
              </Field>
            </div>
            <div className="cvbuy">
              <div className="cvbuy-h">3. Purchase (from the Zoho bill of this serial){billNote[p.key] && <span className={`small ${billNote[p.key].tone}`} style={{ marginLeft: 8, fontWeight: 400 }}>{billNote[p.key].text}</span>}</div>
              <div className="fields">
                <Field label="Supplier (bought from)" error={errors[`p${i}.vendor_id`]}>{vendorSelect(p.vendor_id, (v) => setP(p.key, { vendor_id: v }), `supplier of printer ${i + 1}`)}</Field>
                <Field label="Purchase invoice no."><input type="text" value={p.purchase_invoice_no} onChange={(e) => setP(p.key, { purchase_invoice_no: e.target.value })} /></Field>
                <Field label="Invoice date" error={errors[`p${i}.purchase_invoice_date`]}><input type="date" value={p.purchase_invoice_date} max={todayISO()} onChange={(e) => setP(p.key, { purchase_invoice_date: e.target.value })} /></Field>
              </div>
            </div>
            <div className="fields">
              <Field label="4. Converted to model (Zoho)" required={conv.types.includes('Model change')} error={errors[`p${i}.model_to`]} className="wide"
                hint={p.printer_sn ? <>Same printer serial goes into the new model: <b className="mono">{p.printer_sn}</b></> : 'Leave empty if the model did not change'}>
                <ZohoItemPick item={p.to_item} label={`converted model of printer ${i + 1}`} onPick={(it) => {
                  const short = it.id ? shortModel(it.name) : '';
                  const m = models.find((o) => o.label.toUpperCase() === short.toUpperCase());
                  setP(p.key, { to_item: it, ...(it.id ? { model_to: m ? m.label : short, model_to_id: m ? m.id : '' } : { model_to: '', model_to_id: '' }) });
                }} />
              </Field>
              {!p.to_item.id && p.model_to && <Field label="Converted to model (typed earlier)" hint="Not linked to Zoho: choose the Zoho model above">
                <Suggest value={p.model_to} onChange={(v) => setP(p.key, { model_to: v, model_to_id: '' })} options={models} onPick={(o) => setP(p.key, { model_to: o.label, model_to_id: o.id })} />
              </Field>}
            </div>
            {ck?.notes?.length > 0 && <div className="dupnotes" style={{ margin: '4px 0 10px' }}>{ck.notes.map((n, k) => <div key={k} className={n.tone}>{n.text}</div>)}</div>}

            {errors[`p${i}.parts`] && <div className="formerror" style={{ marginBottom: 8 }}>{errors[`p${i}.parts`]}</div>}
            <div className="cvsheet">
              {[['removed', 'Parts removed', 'out'], ['added', 'Parts added', 'in']].map(([side, title, tone]) => (
                <div key={side} className={`cvside ${tone}`}>
                  <div className="cvside-h">{title}</div>
                  <table className="cvlines">
                    <thead><tr><th>Item (Zoho)</th><th style={{ width: '20%' }}>Part No.</th><th style={{ width: '32%' }}>Part Serial No.</th><th style={{ width: 40 }} aria-label="Remove" /></tr></thead>
                    <tbody>{p[side].map((l, n) => (
                      <tr key={l.key}>
                        <td><ZohoItemPick item={l.item} small label={`${side === 'removed' ? 'part removed' : 'part added'} ${n + 1} of printer ${i + 1}`} onPick={(it) => setLine(p.key, side, l.key, { item: it, spec: '', ...(it.id ? { part: '' } : {}) })} />
                          {!l.item.id && l.part && <div className="small muted">{l.part}{l.spec ? ` · ${l.spec}` : ''} (not linked to Zoho)</div>}</td>
                        <td className="mono small">{l.item.sku || <span className="muted">—</span>}</td>
                        <td>{side === 'added'
                          ? <ZohoSerialPick itemId={l.item.id} value={l.sn} label={`serial of part added ${n + 1}`} onChange={(v) => setLine(p.key, side, l.key, { sn: v })} onPick={(v) => setLine(p.key, side, l.key, { sn: v })} />
                          : <input type="text" className="upper mono" aria-label={`serial of part removed ${n + 1}`} value={l.sn} onChange={(e) => setLine(p.key, side, l.key, { sn: e.target.value.toUpperCase() })} />}</td>
                        <td><button type="button" className="iconbtn" aria-label={`Remove line ${n + 1}`} title="Remove this line" onClick={() => delLine(p.key, side, l.key)}><Icon name="x" size={16} /></button></td>
                      </tr>))}</tbody>
                  </table>
                  <button type="button" className="btn ghost small" style={{ marginTop: 6 }} onClick={() => addLine(p.key, side)}><Icon name="plus" size={16} /> {side === 'removed' ? 'Add part removed' : 'Add part added'}</button>
                </div>
              ))}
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

      {zohoVendor && <ZohoVendorDialog onClose={() => setZohoVendor(null)} onSaved={(v, list) => { setVendors(list); zohoVendor.onDone(v); setZohoVendor(null); reloadBoot?.(); toast(`${v.name} picked from Zoho`); }} />}
      {addVendor && <VendorDialog onClose={() => setAddVendor(null)} onSaved={(v, list) => { setVendors(list); addVendor.onDone(v); setAddVendor(null); reloadBoot?.(); toast(`${v.name} added to vendors`); }} />}
      {addModel && <EditDialog kind="models" record={{ active: true }} masters={boot.masters} onClose={() => setAddModel(null)}
        onSaved={async (rec) => { await reloadBoot(); addModel.onDone(rec?.code || ''); setAddModel(null); toast('Model added'); }} />}
    </form>
  );
}

// Customer from Zoho Books: search, pick, show the details from Zoho.
function ZohoCustomerPick({ value, info, error, onPick, onClear }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [details, setDetails] = useState(info);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => { setDetails(info); }, [info]);
  // Editing: load the saved customer's details from Zoho once.
  useEffect(() => {
    if (!value.customer_zoho_id || details) return;
    get(`/api/conversions/zoho/customers?id=${encodeURIComponent(value.customer_zoho_id)}`).then((r) => setDetails(r.customer)).catch(() => {});
  }, [value.customer_zoho_id]); // eslint-disable-line react-hooks/exhaustive-deps
  function search(text) {
    setQ(text);
    clearTimeout(timer.current);
    if (text.trim().length < 2) { setList(null); setNote(''); return; }
    timer.current = setTimeout(async () => {
      setBusy('search'); setNote('');
      try { const r = await get(`/api/conversions/zoho/customers?q=${encodeURIComponent(text.trim())}`); setList(r.customers); if (!r.customers.length) setNote('No customer with that name in Zoho'); }
      catch (e) { setList(null); setNote(e.message); } finally { setBusy(''); }
    }, 350);
  }
  async function pick(c) {
    setBusy(c.id);
    try { const r = await get(`/api/conversions/zoho/customers?id=${encodeURIComponent(c.id)}`); setList(null); setQ(''); onPick(r.customer); }
    catch (e) { setNote(e.message); } finally { setBusy(''); }
  }
  if (value.customer_name) {
    const d = details || {};
    return (
      <div className="custcard">
        <div className="spread"><b>{value.customer_name}</b><button type="button" className="btn ghost small" onClick={onClear}>Change</button></div>
        <div className="small muted">{[value.customer_gstin && `GSTIN ${value.customer_gstin}`, d.address, d.city || value.customer_place, d.state, d.postal].filter(Boolean).join(' · ') || (value.customer_zoho_id ? 'Loading details from Zoho…' : 'Not linked to Zoho')}</div>
        {(d.contactName || d.email || d.phone) && <div className="small">{[d.contactName, d.email, d.phone].filter(Boolean).join(' · ')}</div>}
      </div>
    );
  }
  return (
    <div>
      <Field label="Search customer in Zoho" error={error}><input type="search" value={q} onChange={(e) => search(e.target.value)} placeholder="Type at least 2 letters of the name…" autoComplete="off" /></Field>
      {busy === 'search' && <p className="small muted" style={{ margin: '4px 0 0' }}>Searching Zoho…</p>}
      {note && <p className={`small ${/permission|grant|not set up|not connected/i.test(note) ? 'err-text' : 'muted'}`} style={{ margin: '4px 0 0' }}>{note}</p>}
      {list?.length > 0 && <ul className="zv-list">{list.map((c) => (
        <li key={c.id}><button type="button" disabled={!!busy} onClick={() => pick(c)}>
          <b>{c.name}</b><small className="muted">{[c.gstin && `GSTIN ${c.gstin}`, c.email, c.phone].filter(Boolean).join(' · ') || '—'}</small>
          {busy === c.id && <small>Loading…</small>}
        </button></li>))}</ul>}
    </div>
  );
}

// Pick a supplier from Zoho Books: name, GSTIN, contact, email and phone come with it.
function ZohoVendorDialog({ onClose, onSaved }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  function search(text) {
    setQ(text);
    clearTimeout(timer.current);
    if (text.trim().length < 2) { setList(null); setNote(''); return; }
    timer.current = setTimeout(async () => {
      setBusy('search'); setNote('');
      try { const r = await get(`/api/conversions/zoho/vendors?q=${encodeURIComponent(text.trim())}`); setList(r.vendors); if (!r.vendors.length) setNote('No vendor with that name in Zoho'); }
      catch (e) { setList(null); setNote(e.message); } finally { setBusy(''); }
    }, 350);
  }
  async function pick(v) {
    setBusy(v.id);
    try { const r = await post('/api/conversions/vendors/zoho', { zohoId: v.id }); onSaved(r.vendor, r.vendors); }
    catch (e) { setNote(e.message); setBusy(''); }
  }
  return (
    <Dialog open onClose={onClose} title="Find vendor in Zoho">
      <div className="stack">
        <Field label="Vendor name or GSTIN"><input type="search" value={q} onChange={(e) => search(e.target.value)} autoFocus placeholder="Type at least 2 letters…" /></Field>
        {busy === 'search' && <p className="small muted" style={{ margin: 0 }}>Searching Zoho…</p>}
        {note && <p className={`small ${/permission|grant|not set up|not connected/i.test(note) ? 'err-text' : 'muted'}`} style={{ margin: 0 }}>{note}</p>}
        {list?.length > 0 && <ul className="zv-list">{list.map((v) => (
          <li key={v.id}><button type="button" disabled={!!busy} onClick={() => pick(v)}>
            <b>{v.name}{v.localId ? <span className="pill" style={{ marginLeft: 8 }}>In vendors</span> : null}</b>
            <small className="muted">{[v.gstin && `GSTIN ${v.gstin}`, v.email, v.phone].filter(Boolean).join(' · ') || 'No GSTIN or contact in Zoho'}</small>
            {busy === v.id && <small>Adding…</small>}
          </button></li>))}</ul>}
        <p className="small muted" style={{ margin: 0 }}>The vendor is added to Masters → Vendors with its GSTIN, contact, email and phone from Zoho. If it is already there, only empty fields are filled.</p>
        <div className="row end"><button type="button" className="btn ghost" onClick={onClose}>Close</button></div>
      </div>
    </Dialog>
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
      <ConversionSheet c={c} />

      {c.printers.map((p, i) => {
        const ck = data.check?.printers?.[i];
        return (
          <section className={`panel convprinter pr-${i % 2 ? 'b' : 'a'}`} key={p.id}>
            <div className="spread"><h2>Printer {i + 1} · <Link to={`/devices/${encodeURIComponent(p.printer_sn)}`} className="mono">{p.printer_sn}</Link></h2>
              <b>{p.model_from}{p.model_to ? ` → ${p.model_to}` : ''}</b></div>
            <dl className="cfgvals small">
              <div><dt>Customer</dt><dd>{p.customer_name || '—'}</dd></div>
              <div><dt>Supplier</dt><dd>{p.vendor_name || '—'}</dd></div>
              <div><dt>Purchase invoice</dt><dd>{p.purchase_invoice_no || '—'}</dd></div>
              <div><dt>Invoice date</dt><dd>{p.purchase_invoice_date ? fmtDate(p.purchase_invoice_date) : '—'}</dd></div>
            </dl>
            {ck?.notes?.length > 0 && <div className="dupnotes" style={{ marginTop: 8 }}>{ck.notes.map((n, k) => <div key={k} className={n.tone}>{n.text}</div>)}</div>}
          </section>
        );
      })}

      {can.edit(user) && <ZohoAdjPanel user={user} conv={c} onChanged={setData} />}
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
  const [autoOn, setAutoOn] = useState(false);
  useEffect(() => { get('/api/settings/zoho-writeback').then((w) => { setMode(w.mode); setAutoOn(!!w.auto); }).catch(() => setMode('off')); }, []);
  const waiting = !!conv.zoho_req_at && !conv.zoho_adj_id;
  useEffect(() => { if (waiting && mode && mode !== 'off' && !plan) preview(); }, [waiting, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  const call = async (what, b, done) => {
    setBusy(what);
    try { const r = await post(url, b); done(r); } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  };
  let chkNotes = [];
  try { chkNotes = JSON.parse(conv.zoho_chk_notes || '[]'); } catch { chkNotes = []; }
  const checkBox = conv.zoho_chk_at ? (conv.zoho_chk_ok === '1'
    ? <div className="notice zchk">Checked against this conversion {fmtDate(new Date(conv.zoho_chk_at).toISOString().slice(0, 10))}: Zoho matches (reference, date, items, quantities and serials). The OEM email can go.</div>
    : <div className="formerror zchk"><b>Zoho does not match this conversion</b> (checked {fmtDate(new Date(conv.zoho_chk_at).toISOString().slice(0, 10))}):{chkNotes.map((n, i) => <div key={i}>{n}</div>)}<div className="small">Correct it in Zoho (or here), then press Check against Zoho. The OEM email waits until it matches.</div></div>)
    : <p className="small muted zchk">Not checked against this conversion yet.</p>;
  if (conv.zoho_adj_id) {
    const [zl, zt] = zLabel(conv.zoho_adj_status);
    return <section className="panel"><div className="spread"><h2>Zoho stock</h2><span className={`pill ${zt}`}>{zl}</span></div>
      <p className="small muted">Inventory adjustment <b className="mono">{conv.zoho_adj_ref || conv.zoho_adj_id}</b> · {conv.zoho_adj_mode === 'live' ? 'live books' : 'TEST organisation'} {conv.zoho_adj_org} · {/\(auto\)$/.test(conv.zoho_adj_by || '') ? <>sent automatically on save by {conv.zoho_adj_by.replace(/ \(auto\)$/, '')}</> : <>approved and sent by {conv.zoho_adj_by}</>} · {fmtDate(new Date(conv.zoho_adj_at).toISOString().slice(0, 10))}{conv.zoho_req_by && conv.zoho_req_by !== conv.zoho_adj_by ? ` · prepared by ${conv.zoho_req_by}` : ''}.</p>
      {conv.zoho_adj_status !== 'adjusted' && <p className="small">Zoho has not adjusted the stock yet. Open it in Zoho (Items → Inventory Adjustments), then press <b>Check Zoho status</b>.</p>}
      {conv.zoho_adj_status === 'adjusted' && conv.zoho_adj_mode !== 'live' && <p className="small muted">Test organisation only, so this does not count towards Finished.</p>}
      <p className="small muted">Any correction is made in Zoho; TrackMyRMA never changes or deletes it.</p>
      {checkBox}
      <div className="row" style={{ marginTop: 8 }}>
        <button type="button" className="btn zoho small" disabled={busy === 'verify'} onClick={() => call('verify', { verify: true }, (r) => { get(`/api/conversions/${conv.id}`).then(onChanged).catch(() => {}); toast(r.ok ? 'Zoho matches the conversion' : `Zoho does not match: ${r.notes[0]}`, !r.ok); })}>{busy === 'verify' ? 'Checking…' : 'Check against Zoho'}</button>
        <button type="button" className="btn zoho small" disabled={busy === 'refresh'} onClick={() => call('refresh', { refresh: true }, (r) => { onChanged(r); toast(r.gone ? 'The adjustment is no longer in Zoho. You can prepare it again.' : 'Zoho status updated'); })}>{busy === 'refresh' ? 'Checking…' : 'Check Zoho status'}</button></div></section>;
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
        : <p className="small muted">One inventory adjustment, reason PRINTER CONVERTED: old model and fitted parts go out, new model and removed parts come in, with their serials. {autoOn ? 'Saving the conversion sends it to Zoho automatically for users on the auto list; otherwise an Admin approves it here.' : 'It goes to Zoho only after an Admin approves it here.'}</p>}
      {conv.zoho_auto_note && !waiting && <div className="formerror zchk"><b>Not sent to Zoho automatically</b> ({fmtDate(new Date(conv.zoho_auto_at).toISOString().slice(0, 10))}): {conv.zoho_auto_note} Fix it and save the conversion again, or send it for approval below.</div>}
      {conv.zoho_rej_at && !waiting && <p className="small warn-text">Last request withdrawn / rejected by {conv.zoho_rej_by}{conv.zoho_rej_note ? `: ${conv.zoho_rej_note}` : ''}.</p>}
      {!plan && <div className="row" style={{ marginTop: 8 }}><button type="button" className="btn zoho" disabled={busy === 'plan'} onClick={preview}>{busy === 'plan' ? 'Checking Zoho…' : waiting ? 'Show lines' : 'Preview Zoho adjustment'}</button></div>}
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
          <button type="button" className="btn zoho" disabled={busy === 'plan'} onClick={preview}>{busy === 'plan' ? 'Checking…' : 'Check again'}</button>
          {!waiting && <button type="button" className={`btn ${admin ? 'ghost' : 'primary'}`} disabled={!plan.ok || busy === 'request'} onClick={() => call('request', { request: true, edits: editList() }, (r) => { setPlan(null); onChanged(r); toast('Sent for approval'); })}>{busy === 'request' ? 'Sending…' : 'Send for approval'}</button>}
          {admin && <>
            {plan.mode === 'live' && <Field label="Type LIVE to confirm"><input type="text" value={confirmLive} onChange={(e) => setConfirmLive(e.target.value)} style={{ width: 110 }} /></Field>}
            <button type="button" className="btn zoho" disabled={!plan.ok || plan.request?.changed || busy === 'post' || !liveOk} onClick={approve}>{busy === 'post' ? 'Sending…' : plan.mode === 'live' ? 'Approve and send to Zoho' : 'Approve and send to test organisation'}</button>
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
  const [block, setBlock] = useState(null);
  const timer = useRef(null);
  useEffect(() => {
    get(`/api/conversions/${conv.id}/email`).then((d) => { setF({ to: d.to, cc: d.cc, subject: d.subject, intro: d.intro, closing: d.closing, lastTo: d.lastTo, bcc: d.bcc || [], from: d.from || '' }); setBlock(d.zohoBlock || null); }).catch((e) => toast(e.message, true));
  }, [conv.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // The OEM email waits for the Zoho adjustment (when write-back is on): refresh the reason when the Zoho state changes.
  useEffect(() => { get(`/api/conversions/${conv.id}/email`).then((d) => setBlock(d.zohoBlock || null)).catch(() => {}); }, [conv.zoho_adj_id, conv.zoho_chk_at, conv.zoho_chk_ok, conv.zoho_req_at]); // eslint-disable-line react-hooks/exhaustive-deps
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
        {conv.email_sent_at && <span className="small muted">Sent {conv.email_count}× · last by {conv.email_sent_by} {conv.email_how === 'own' ? '(marked as sent from own mail program)' : conv.email_how === 'mailbox' ? 'from the company mailbox' : "from TrackMyRMA's sender"} to {conv.email_to}</span>}</div>
      {errors.form && <div className="formerror">{errors.form}</div>}
      {block && <div className="formerror" style={{ marginBottom: 8 }}><b>Zoho first:</b> {block}</div>}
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
        <button type="button" className="btn primary" disabled={!!busy || !built || !!block} onClick={send}><Icon name="mail" size={18} /> {busy === 'Sending…' ? busy : f.from ? (conv.email_sent_at ? 'Send again from my mailbox' : 'Send from my mailbox') : (conv.email_sent_at ? 'Send again from the app' : 'Send from the app')}</button>
        <button type="button" className="btn ghost" disabled={!built} onClick={copy}>Copy email</button>
        <button type="button" className="btn ghost" disabled={!built} onClick={eml}><Icon name="download" size={18} /> Open in my mailbox (.eml)</button>
        <button type="button" className="btn ghost" disabled={!!busy || !!block} onClick={markOwn}>I sent it from my mail program</button>
      </div>
      <p className="small muted" style={{ marginTop: 6 }}>{f.from ? <>From the app: sent from <b>{f.from}</b> (Company settings → Sending mailbox). If that mailbox fails, nothing is sent and you see the error.</> : <>From the app: sent as "{'{your company}'} via TrackMyRMA", replies come to your company email. Set a sending mailbox in Company settings to send from your own address.</>} From your own mail program: open the .eml (or paste the copied email), send it, then press "I sent it from my mail program".</p>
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
function ZohoSerialPick({ itemId, value, onChange, onPick, onBlur, label, autoLoad }) {
  const [state, setState] = useState({ list: null, err: '', busy: false });
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setState({ list: serialCache.get(itemId) || null, err: '', busy: false });
    // Printer serials: load the Zoho stock list as soon as the model is chosen (shown when the box is clicked).
    if (autoLoad && itemId && !serialCache.has(itemId)) {
      setState({ list: null, err: '', busy: true });
      get(`/api/conversions/zoho/serials?item=${encodeURIComponent(itemId)}`).then((r) => { serialCache.set(itemId, r.serials); setState({ list: r.serials, err: '', busy: false }); })
        .catch((e) => setState({ list: null, err: e.message, busy: false }));
    }
  }, [itemId]); // eslint-disable-line react-hooks/exhaustive-deps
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
        {itemId && <button type="button" className="btn zoho small" onClick={() => load(!!state.list)} disabled={state.busy} title="Serials of this item in Zoho stock">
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
