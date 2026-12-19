// Customer repair page (public, no login):
//   /repair            the service centre set for the main screen
//   /repair/<code>     a particular service centre
//   /repair/help       how to prepare photos and ZIP files (printable as a PDF)
// Steps: your details (email code) → photos / one ZIP per printer → check the serials we read → sent.
// Each printer becomes a draft RMA that the service team reviews; the customer and the team get an email.
import { useEffect, useRef, useState } from 'react';
import { api, get, post } from '../api.js';
import { Icon } from '../ui.jsx';

const IMG = /\.(jpe?g|png|webp|heic|heif)$/i;
const MAX_ZIP_MB = 150;
const MAX_PRINTERS = 50;
const snFromName = (name) => String(name || '').split(/[\\/]/).pop().replace(/\.zip$/i, '').replace(/\s*\(\d+\)\s*$/, '').replace(/\s*-\s*copy$/i, '')
  .toUpperCase().replace(/[^A-Z0-9-]/g, '');
const looksLikeSerial = (s) => /^[A-Z0-9-]{6,30}$/.test(s) && /\d/.test(s) && /[A-Z]/.test(s);
const KIND = { covered: 'ok', warranty: 'ok', ended: 'warn', notfound: 'warn', unknown: 'bad' };

// Photos are shrunk to JPEG (≤ 2000 px) in the browser: faster upload, and location data in the photo is dropped.
async function toJpeg(blob, name) {
  const bmp = await createImageBitmap(blob).catch(() => null);
  if (!bmp) throw new Error(`${name}: this photo can't be read. Use JPG or PNG (on iPhone: Settings → Camera → Formats → Most Compatible).`);
  const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.86));
}
async function zipPhotos(file) {
  if (file.size > MAX_ZIP_MB * 1024 * 1024) throw new Error(`${file.name} is larger than ${MAX_ZIP_MB} MB`);
  const { default: JSZip } = await import('jszip');
  let zip;
  try { zip = await JSZip.loadAsync(file); } catch { throw new Error(`${file.name} could not be opened. Make the ZIP again.`); }
  const entries = Object.values(zip.files).filter((e) => !e.dir && !/(^|\/)__MACOSX\//.test(e.name) && !/(^|\/)\./.test(e.name) && IMG.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const out = [];
  for (const e of entries.slice(0, 40)) out.push({ name: e.name.split('/').pop(), blob: new Blob([await e.async('arraybuffer')]) });
  return out;
}

export default function Repair({ path }) {
  const parts = path.split('/').filter(Boolean); // ['repair', code?]
  const help = parts[1] === 'help' || parts[2] === 'help';
  const slug = parts[1] && parts[1] !== 'help' ? parts[1].toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) : '';
  const [info, setInfo] = useState(null);
  useEffect(() => {
    document.title = help ? 'How to send printers for repair' : 'Send printers for repair';
    get(`/api/repair/info${slug ? `?c=${slug}` : ''}`).then((i) => {
      // "Customers must start from my website": a bookmark, typed address or forwarded link goes to the website RMA page first.
      if (i.open && i.siteOnly && i.siteUrl && !help && !cameFromSite(i.sites)) { window.location.replace(i.siteUrl); return; }
      setInfo(i);
    }).catch(() => setInfo({ open: false }));
  }, [slug, help]);
  return (
    <div className="repairpage">
      <header className="rp-head">
        <span className="rp-mark"><Icon name="printer" size={22} /></span>
        <div><b>{help ? 'How to send printers for repair' : 'Send printers for repair'}</b>
          {info?.companyName && <div className="muted small">{info.companyName} · service</div>}</div>
      </header>
      <main id="main">
        {!info ? <p className="muted">Loading…</p>
          : help ? <HelpGuide slug={slug} full video={info.video} />
            : !info.open ? <section className="rp-card"><h1>This page isn't available</h1><p>Please contact your service provider to send printers for repair.</p></section>
              : <Flow slug={slug} companyName={info.companyName} video={info.video || ''} verify={!!info.verify} pay={info.fee > 0 && info.upi ? { fee: info.fee, gst: info.gst ?? 18, upi: info.upi, payee: info.payee, bank: info.bank, note: info.feeNote } : null} />}
      </main>
      <p className="rp-foot">Powered by <a href="https://www.trackmyrma.com">TrackMyRMA</a> · <a href="/privacy">Privacy</a></p>
    </div>
  );
}

function Steps({ at }) {
  const s = ['Your details', 'Photos', 'Check serials', 'Done'];
  return <ol className="rp-steps">{s.map((t, i) => <li key={t} className={i <= at ? 'on' : ''} aria-current={i === at ? 'step' : undefined}>{i + 1} {t}</li>)}</ol>;
}

function Flow({ slug, companyName, pay, verify, video }) {
  const q = slug ? `?c=${slug}` : '';
  const [step, setStep] = useState(0);
  const [token, setToken] = useState('');
  const [who, setWho] = useState({ serial: '', name: '', email: '', code: '', phone: '', company: '', problem: '', website: '', token: '' });
  const [printers, setPrinters] = useState([]); // { key, label, nameSerial, files: [{name, blob}], read?, serial?, cover? }
  const [done, setDone] = useState(null);
  return (
    <>
      <Steps at={step} />
      <div className="rp-grid">
        <section className="rp-card">
          {step === 0 && <Details q={q} verify={verify} who={who} setWho={setWho} onStarted={(t, sns) => {
            setToken(t);
            const list = (Array.isArray(sns) ? sns : [sns]).filter(Boolean);
            if (!printers.length) setPrinters((list.length ? list : ['']).map((sn, k) => ({ key: `p${Date.now()}${k}`, label: sn || 'Printer 1', nameSerial: sn || '', files: [] })));
            setStep(1);
          }} />}
          {step === 1 && <Photos q={q} token={token} printers={printers} setPrinters={setPrinters} onRead={() => setStep(2)} onRestart={() => { setToken(''); setWho((w) => ({ ...w, token: '', code: '' })); setStep(0); }} />}
          {step === 2 && <Check q={q} token={token} pay={pay} printers={printers} setPrinters={setPrinters} onBack={() => setStep(1)} onSent={(r) => { setDone(r); setStep(3); }} />}
          {step === 3 && done && <Done r={done} companyName={companyName} onMore={() => { setPrinters([]); setDone(null); setToken(''); setWho((w) => ({ ...w, code: '', token: '', serial: '', found: null })); setStep(0); }} />}
        </section>
        {step < 3 && <aside className="rp-help"><HelpGuide slug={slug} video={video} /></aside>}
      </div>
    </>
  );
}

const dmyR = (iso) => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10).split('-').reverse().join('-') : '—');
// One row per serial: company it was sold to, cover type, from and to dates, status.
function SerialTable({ rows, onRemove, onRecheck }) {
  if (!rows.length) return null;
  return (
    <div className="rp-tablewrap">
      <table className="rp-table">
        <thead><tr><th>Serial</th><th>Company</th><th>Cover from – to</th><th>Status</th>{(onRemove || onRecheck) && <th aria-label="Actions" />}</tr></thead>
        <tbody>{rows.map((x) => {
          const c = x.cover || {};
          const st = c.kind === 'covered' || c.kind === 'warranty' ? ['ok', 'Covered'] : c.kind === 'ended' ? ['warn', 'Ended'] : c.kind === 'notfound' ? ['', 'Not found'] : ['', '—'];
          return (
            <tr key={x.serial}>
              <td className="mono">{x.serial}</td>
              <td>{c.company || '—'}</td>
              <td>{c.from || c.to ? <span className="nowrap">{dmyR(c.from)} – {dmyR(c.to)}</span> : '—'}
                <div className="tiny muted">{c.type || (c.kind === 'notfound' ? 'Not in our records' : '')}</div></td>
              <td><span className={`pill ${st[0]}`}>{st[1]}</span></td>
              {(onRemove || onRecheck) && <td className="nowrap">
                {onRecheck && x.removable !== false && <button type="button" className="linkbtn" onClick={() => onRecheck(x.serial)} aria-label={`Recheck ${x.serial}`}><Icon name="refresh" size={14} /></button>}
                {onRemove && x.removable !== false && <button type="button" className="linkbtn" onClick={() => onRemove(x.serial)}>Remove</button>}</td>}
            </tr>);
        })}</tbody>
      </table>
    </div>
  );
}

// State from the first two digits of a GSTIN.
const GST_ST = { '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi',
  '08': 'Rajasthan', '09': 'Uttar Pradesh', 10: 'Bihar', 11: 'Sikkim', 12: 'Arunachal Pradesh', 13: 'Nagaland', 14: 'Manipur', 15: 'Mizoram', 16: 'Tripura',
  17: 'Meghalaya', 18: 'Assam', 19: 'West Bengal', 20: 'Jharkhand', 21: 'Odisha', 22: 'Chhattisgarh', 23: 'Madhya Pradesh', 24: 'Gujarat',
  26: 'Dadra and Nagar Haveli and Daman and Diu', 27: 'Maharashtra', 29: 'Karnataka', 30: 'Goa', 31: 'Lakshadweep', 32: 'Kerala', 33: 'Tamil Nadu',
  34: 'Puducherry', 35: 'Andaman and Nicobar Islands', 36: 'Telangana', 37: 'Andhra Pradesh', 38: 'Ladakh' };
const gstState = (g) => (String(g || '').length >= 2 ? GST_ST[String(g).slice(0, 2)] || '' : '');

function cameFromSite(sites) {
  try {
    if (sessionStorage.getItem('rp-ok') === '1') return true;
    const u = new URL(window.location.href);
    // A link from the website may carry ?src=web; drop it from the address so a bookmark is the plain page.
    const tagged = u.searchParams.get('src') === 'web';
    if (tagged) { u.searchParams.delete('src'); window.history.replaceState(null, '', u.pathname + (u.search || '') + u.hash); }
    const ref = document.referrer ? new URL(document.referrer).hostname.replace(/^www\./, '').toLowerCase() : '';
    const fromSite = !!ref && (ref === window.location.hostname.replace(/^www\./, '') || (sites || []).some((h) => ref === h || ref.endsWith(`.${h}`)));
    // Sent to the website once already in this tab (some sites and phones hide where a visitor came from): never loop.
    const bounced = Date.now() - Number(sessionStorage.getItem('rp-bounce') || 0) < 30 * 60000;
    const ok = tagged || fromSite || bounced;
    if (ok) sessionStorage.setItem('rp-ok', '1'); // reloads and the Help link keep working in this tab
    else sessionStorage.setItem('rp-bounce', String(Date.now()));
    return ok;
  } catch { return true; }
}

function Details({ q, verify, who, setWho, onStarted }) {
  // Serial number first, then the emailed code; the printer is checked against our records
  // and, when the email belongs to that customer, the company details are filled in.
  const [errs, setErrs] = useState({});
  const [busy, setBusy] = useState('');
  const [stage, setStage] = useState(who.token ? 'me' : 'id');
  const [msg, setMsg] = useState('');
  const [found, setFound] = useState(who.found || null);
  const set = (k) => (e) => { setWho({ ...who, [k]: e.target.value }); setErrs({ ...errs, [k]: '' }); };
  async function sendCode(e) {
    e?.preventDefault(); setMsg('');
    if (!verify) { verify0(); return; }
    setBusy('code');
    try {
      await post(`/api/repair/code${q}`, { serial: who.serial, email: who.email, website: who.website });
      setStage('code'); setMsg(`We sent a 6-digit code to ${who.email}. It can take a minute; check spam too.`);
    } catch (x) { setErrs(x.fields || { email: x.message }); } finally { setBusy(''); }
  }
  async function verify0(e) {
    e?.preventDefault(); setBusy('verify');
    try {
      const r = await post(`/api/repair/start${q}`, { email: who.email, code: who.code, serial: who.serial, website: who.website });
      const p = r.prefill || {};
      const f = { cover: r.cover, match: !!p.match };
      setFound(f);
      setWho((w) => ({ ...w, token: r.token, serial: r.serial || w.serial, found: f,
        company: w.company || (p.match ? p.company : ''), name: w.name || (p.match ? p.contact : ''), phone: w.phone || (p.match ? p.phone : ''),
        gstin: w.gstin || p.gstin || '', address: w.address || p.address || '', city: w.city || p.city || '', state: w.state || p.state || '', pin: w.pin || p.pin || '' }));
      setStage('me');
    } catch (x) {
      if (x.fields?.serial || x.fields?.email) setStage('id');
      setErrs(x.fields || { code: x.message });
    } finally { setBusy(''); }
  }
  async function save(e) {
    e.preventDefault(); setBusy('save');
    try {
      await api('POST', `/api/repair/profile${q}`, { name: who.name, phone: who.phone, company: who.company, problem: who.problem, email: who.email,
        gstin: who.gstin, address: who.address, city: who.city, state: who.state || gstState(who.gstin), pin: who.pin, consent: !!who.consent }, { headers: { 'X-Repair-Token': who.token } });
      onStarted(who.token, [who.serial]);
    } catch (x) {
      if (x.status === 401 || x.status === 409) { setWho((w) => ({ ...w, token: '', code: '' })); setStage('id'); setMsg(x.message); }
      else setErrs(x.fields || { name: x.message });
    } finally { setBusy(''); }
  }
  const F = ({ k, label, hint, children }) => (
    <label className="rp-field"><span>{label}{hint && <small> {hint}</small>}</span>{children}{errs[k] && <em className="err-text" role="alert">{errs[k]}</em>}</label>);
  if (stage === 'id') return (
    <form onSubmit={sendCode} noValidate>
      <h1>Printer serial number</h1>
      <p className="muted small">Start with the serial number on the printer label (back or bottom). Sending more than one printer? Add their photos or ZIP files in the photos step.</p>
      <input type="text" name="website" value={who.website} onChange={set('website')} tabIndex={-1} autoComplete="off" className="hp" aria-hidden="true" />
      {F({ k: 'serial', label: 'Serial number', children: <input value={who.serial} onChange={(e) => { setWho({ ...who, serial: e.target.value.toUpperCase().replace(/[^A-Z0-9\-/.]/g, '').slice(0, 40) }); setErrs({ ...errs, serial: '' }); }} autoCapitalize="characters" spellCheck={false} className="mono" placeholder="e.g. TEBT25301453" maxLength={40} pattern="[A-Za-z0-9\-/.]{4,40}" inputMode="text" required /> })}
      {F({ k: 'email', label: 'Your email', hint: verify ? '(we send a code to confirm it)' : '(optional · for updates on this repair)', children: <input type="email" value={who.email} onChange={set('email')} autoComplete="email" required={verify} /> })}
      {msg && <p className="small warn-text" role="status">{msg}</p>}
      <button className="btn rp-go" disabled={!!busy || !who.serial || (verify && !who.email)}>{verify ? (busy ? 'Sending code…' : 'Send code') : (busy ? 'Checking…' : 'Continue')}</button>
      <p className="muted small" style={{ marginTop: 10 }}><Icon name="lock" size={14} /> Your photos and details are used only for this repair. <a href="/privacy">Privacy</a></p>
    </form>
  );
  if (stage === 'code') return (
    <form onSubmit={verify0} noValidate>
      <h1>Enter the code</h1>
      {msg && <p className="small ok-text" role="status">{msg}</p>}
      <p className="small">Serial <b className="mono">{who.serial}</b> · {who.email} <button type="button" className="linkbtn" onClick={() => { setStage('id'); setMsg(''); }}>Change</button></p>
      {F({ k: 'code', label: '6-digit code from the email', children: <input inputMode="numeric" maxLength={6} value={who.code} onChange={set('code')} autoComplete="one-time-code" autoFocus style={{ maxWidth: 160, letterSpacing: '0.3em' }} /> })}
      <div className="row tight">
        <button className="btn rp-go" disabled={!!busy || who.code.length !== 6}>{busy === 'verify' ? 'Checking…' : 'Verify'}</button>
        <button type="button" className="btn ghost" disabled={!!busy} onClick={sendCode}>{busy === 'code' ? 'Sending…' : 'Send again'}</button>
      </div>
    </form>
  );
  const pill = found?.cover?.kind;
  return (
    <form onSubmit={save} noValidate>
      <h1>Your details</h1>
      <p className="small">Serial <b className="mono">{who.serial}</b>{' '}
        {pill && <span className={`pill ${pill === 'covered' || pill === 'warranty' ? 'ok' : pill === 'ended' ? 'warn' : ''}`}>{found.cover.text}</span>}</p>
      {found?.match && <p className="small ok-text" role="status"><Icon name="check" size={14} /> We found this printer in our records and filled in your company. Change anything that is not right.</p>}
      <SerialTable rows={[{ serial: who.serial, cover: found?.cover, removable: false }]} />
      <p className="small"><button type="button" className="linkbtn" onClick={() => {
        setWho((w) => ({ ...w, serial: '', token: '', code: '', found: null, extra: [] })); setFound(null); setStage('id'); setMsg('');
      }}><Icon name="refresh" size={14} /> Check another serial number</button></p>
      {F({ k: 'company', label: 'Company', children: <input value={who.company} onChange={set('company')} autoComplete="organization" required /> })}
      {F({ k: 'gstin', label: 'GSTIN', hint: '(if registered)', children: <input value={who.gstin || ''} maxLength={15} className="mono" placeholder="07ABCDE1234F1Z5"
        onChange={(e) => { const g = e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 15); setWho({ ...who, gstin: g, state: who.state || gstState(g) }); setErrs({ ...errs, gstin: '' }); }} /> })}
      {F({ k: 'address', label: 'Address', children: <textarea rows={2} value={who.address || ''} onChange={set('address')} autoComplete="street-address" placeholder="Building, street, area" /> })}
      <div className="rp-row3">
        {F({ k: 'city', label: 'City', children: <input value={who.city || ''} onChange={set('city')} autoComplete="address-level2" required /> })}
        {F({ k: 'state', label: 'State', children: <input value={who.state || gstState(who.gstin)} onChange={set('state')} autoComplete="address-level1" /> })}
        {F({ k: 'pin', label: 'PIN code', children: <input inputMode="numeric" maxLength={6} value={who.pin || ''} onChange={(e) => { setWho({ ...who, pin: e.target.value.replace(/\D/g, '').slice(0, 6) }); setErrs({ ...errs, pin: '' }); }} autoComplete="postal-code" required /> })}
      </div>
      {F({ k: 'name', label: 'Your name', children: <input value={who.name} onChange={set('name')} autoComplete="name" required /> })}
      {F({ k: 'phone', label: 'Mobile', children: <input type="tel" value={who.phone} onChange={set('phone')} autoComplete="tel" required /> })}
      {F({ k: 'email', label: 'Email', hint: '(for repair updates)', children: <input type="email" value={who.email} onChange={set('email')} autoComplete="email" /> })}
      {F({ k: 'problem', label: 'What is wrong?', hint: '(optional)', children: <textarea rows={2} value={who.problem} onChange={set('problem')} placeholder="White lines on labels, not printing, error light …" /> })}
      <label className="check rp-consent"><input type="checkbox" checked={!!who.consent} onChange={(e) => setWho({ ...who, consent: e.target.checked })} />
        <span>Send me updates and new product launches by email or WhatsApp. <small className="muted">You can ask us to stop at any time.</small></span></label>
      <button className="btn rp-go" disabled={!!busy}>{busy === 'save' ? 'Saving…' : 'Continue to photos'}</button>
    </form>
  );
}

function Photos({ q, token, printers, setPrinters, onRead, onRestart }) {
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [active, setActive] = useState(0);
  const fileRef = useRef(); const camRef = useRef();
  async function add(list) {
    setErr('');
    const next = [...printers];
    let cur = next.length ? Math.min(active, next.length - 1) : -1;
    for (const f of list) {
      try {
        if (/\.zip$/i.test(f.name)) {
          if (next.length >= MAX_PRINTERS) throw new Error(`At most ${MAX_PRINTERS} printers in one request`);
          const photos = await zipPhotos(f);
          if (!photos.length) throw new Error(`${f.name} has no photos (JPG or PNG) inside`);
          const sn = snFromName(f.name);
          const zs = looksLikeSerial(sn) ? sn : '';
          // The first card (serial typed at the start) is still empty: the ZIP fills it.
          const empty = next.findIndex((p) => !p.files.length && (!p.nameSerial || !zs || p.nameSerial === zs));
          if (empty >= 0) { next[empty] = { ...next[empty], label: f.name, nameSerial: zs || next[empty].nameSerial, files: photos }; cur = empty; }
          else { next.push({ key: `z${Date.now()}${next.length}`, label: f.name, nameSerial: zs, files: photos }); cur = next.length - 1; }
        } else if (IMG.test(f.name) || /^image\//.test(f.type)) {
          if (cur < 0) { next.push({ key: `p${Date.now()}`, label: 'Printer 1', nameSerial: '', files: [] }); cur = next.length - 1; }
          if (next[cur].files.length >= 40) throw new Error('At most 40 photos for one printer');
          next[cur] = { ...next[cur], files: [...next[cur].files, { name: f.name, blob: f }] };
        } else throw new Error(`${f.name}: only photos (JPG, PNG) or ZIP files`);
      } catch (e) { setErr(e.message); }
    }
    setPrinters(next); setActive(Math.max(cur, 0));
  }
  function addPrinter() { setPrinters([...printers, { key: `p${Date.now()}`, label: `Printer ${printers.length + 1}`, nameSerial: '', files: [] }]); setActive(printers.length); }
  async function upload() {
    const list = printers.filter((p) => p.files.length);
    if (!list.length) { setErr('Add photos or a ZIP first'); return; }
    const empty = printers.filter((p) => !p.files.length && p.nameSerial);
    if (empty.length) { setErr(`No photos yet for ${empty.map((p) => p.nameSerial).join(', ')}. Tap the printer, then add its photos — or remove it with the bin.`); return; }
    setErr('');
    const total = list.reduce((a, p) => a + p.files.length, 0);
    let n = 0;
    try {
      const done = [];
      for (const p of list) {
        for (const f of p.files) {
          n++; setBusy(`Uploading photo ${n} of ${total}…`);
          const jpg = await toJpeg(f.blob, f.name);
          await api('POST', `/api/repair/photo${q}`, jpg, { headers: { 'X-Repair-Token': token, 'X-Group': encodeURIComponent(p.key), 'X-File-Name': encodeURIComponent(f.name.replace(/\.\w+$/, '.jpg')), 'Content-Type': 'image/jpeg' } });
        }
      }
      let i = 0;
      for (const p of list) {
        i++; setBusy(`Reading serial numbers ${i} of ${list.length}…`);
        const r = await api('POST', `/api/repair/read${q}`, { group: p.key, nameSerial: p.nameSerial }, { headers: { 'X-Repair-Token': token } });
        done.push({ ...p, read: r, serial: r.serial || '', cover: r.cover });
      }
      setPrinters(done); onRead();
    } catch (e) {
      if (e.status === 401 || e.status === 409) { setErr(e.message); onRestart(); } else setErr(e.message);
    } finally { setBusy(''); }
  }
  return (
    <>
      <h1>Photos</h1>
      <p className="muted small">For each printer: the <b>serial number label</b> and the <b>configuration page</b>, plus the head or damaged part if you can. Many printers? One ZIP per printer, named with its serial.</p>
      <div className="rp-drop" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); add([...e.dataTransfer.files]); }}>
        <Icon name="upload" size={26} /><div><b>Drop photos or ZIP files here</b></div>
        <div className="row tight" style={{ justifyContent: 'center', marginTop: 8 }}>
          <button type="button" className="btn ghost" onClick={() => fileRef.current.click()}>Choose files</button>
          <button type="button" className="btn ghost" onClick={() => camRef.current.click()}><Icon name="camera" size={16} /> Take a photo</button>
        </div>
        <input ref={fileRef} type="file" multiple accept="image/*,.zip,application/zip" hidden onChange={(e) => { add([...e.target.files]); e.target.value = ''; }} />
        <input ref={camRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { add([...e.target.files]); e.target.value = ''; }} />
      </div>
      {err && <p className="err-text small" role="alert">{err}</p>}
      {printers.length > 0 && (
        <div className="rp-printers">
          {printers.map((p, i) => (
            <div key={p.key} className={`rp-printer ${i === active ? 'on' : ''}`} onClick={() => setActive(i)} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') setActive(i); }}>
              <div className="spread"><b>{p.nameSerial || p.label}</b>
                <button type="button" className="iconbtn" aria-label={`Remove ${p.label}`} onClick={(e) => { e.stopPropagation(); setPrinters(printers.filter((x) => x.key !== p.key)); }}><Icon name="trash" size={16} /></button></div>
              <div className={`small ${p.files.length ? 'muted' : 'warn-text'}`}>{p.files.length} photo{p.files.length === 1 ? '' : 's'}{/\.zip$/i.test(p.label) ? ' · from ZIP' : i === active ? ' · new photos go here' : !p.files.length ? ' · tap to add its photos' : ''}</div>
            </div>))}
          <button type="button" className="btn ghost small" onClick={addPrinter}><Icon name="plus" size={16} /> Another printer (photos)</button>
        </div>
      )}
      <button type="button" className="btn rp-go" disabled={!!busy} onClick={upload}>{busy || 'Upload and read serial numbers'}</button>
    </>
  );
}

function Check({ q, token, pay, printers, setPrinters, onBack, onSent }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [utr, setUtr] = useState('');
  const [shot, setShot] = useState(null);
  const strangers = pay ? printers.filter((p) => p.cover?.kind === 'notfound').length : 0;
  const each = pay ? Math.round(pay.fee * (100 + pay.gst)) / 100 : 0;
  const feeTotal = Math.round(strangers * each * 100) / 100;
  const upd = (i, v) => setPrinters(printers.map((p, j) => (j === i ? { ...p, ...v } : p)));
  async function recheck(i, serial) {
    try { const c = await api('POST', `/api/repair/check${q}`, { serial }, { headers: { 'X-Repair-Token': token } }); upd(i, { serial, cover: c }); } catch { /* keep old */ }
  }
  async function send() {
    setErr('');
    if (printers.some((p) => !p.serial || p.serial.replace(/[^A-Z0-9]/gi, '').length < 5)) { setErr('Type the serial number for every printer'); return; }
    if (feeTotal && !utr.trim() && !shot) { setErr(`Pay ₹${feeTotal.toFixed(2)} and enter the UTR number, or add the payment screenshot`); return; }
    setBusy(true);
    try {
      if (feeTotal && shot) {
        const jpg = await toJpeg(shot, shot.name);
        await api('POST', `/api/repair/photo${q}`, jpg, { headers: { 'X-Repair-Token': token, 'X-Group': '_payment', 'X-File-Name': 'payment.jpg', 'Content-Type': 'image/jpeg' } });
      }
      onSent(await api('POST', `/api/repair/submit${q}`, { items: printers.map((p) => ({ group: p.key, serial: p.serial })), payment: { utr } }, { headers: { 'X-Repair-Token': token } }));
    }
    catch (e) { setErr(e.fields ? Object.values(e.fields).join(' ') : e.message); } finally { setBusy(false); }
  }
  return (
    <>
      <h1>Check the serial numbers</h1>
      <p className="muted small">We read these from your photos. Correct any that are wrong, then send.</p>
      <SerialTable rows={printers.filter((p) => p.serial).map((p) => ({ serial: p.serial, cover: p.cover }))}
        onRecheck={(sn) => { const i = printers.findIndex((p) => p.serial === sn); if (i >= 0) recheck(i, sn); }} />
      <div className="rp-checks">
        {printers.map((p, i) => {
          const r = p.read || {};
          const differ = r.nameSerial && r.readSerial && r.nameSerial.replace(/-/g, '') !== r.readSerial.replace(/-/g, '');
          return (
            <div key={p.key} className="rp-check">
              <div className="small muted">{p.label} · {r.photos ?? p.files.length} photo{(r.photos ?? p.files.length) === 1 ? '' : 's'}{r.model ? ` · ${r.model}` : ''}</div>
              <label className="rp-field"><span>Serial number</span>
                <input className="mono" value={p.serial} onChange={(e) => upd(i, { serial: e.target.value.toUpperCase().replace(/[^A-Z0-9\-/.]/g, '').slice(0, 40) })} maxLength={40} onBlur={(e) => recheck(i, e.target.value.trim())} placeholder="Type the serial from the label" /></label>
              {differ && <p className="small warn-text">The ZIP is named <b>{r.nameSerial}</b> but the label reads <b>{r.readSerial}</b>.
                <button type="button" className="linkbtn" onClick={() => recheck(i, r.readSerial)}>Use {r.readSerial}</button></p>}
              {!r.readSerial && !r.nameSerial && <p className="small warn-text">We couldn't read the serial. Please type it from the label.</p>}
              {!r.hasConfig && <p className="small warn-text">No configuration page found. Add a photo of it if you can, or send anyway.</p>}
              {r.aiDown && <p className="small muted">Photo reading is busy right now. Type the serial; our team will check the photos.</p>}
              <div className="row tight">
                {p.cover && <span className={`pill ${KIND[p.cover.kind] || ''}`}>{p.cover.text}</span>}
                <button type="button" className="linkbtn" disabled={!p.serial} onClick={() => recheck(i, p.serial)}><Icon name="refresh" size={14} /> Recheck</button>
              </div>
            </div>);
        })}
      </div>
      {feeTotal > 0 && <PayBox pay={pay} count={strangers} total={feeTotal} utr={utr} setUtr={setUtr} shot={shot} setShot={setShot} />}
      {err && <p className="err-text small" role="alert">{err}</p>}
      <div className="row" style={{ marginTop: 12 }}>
        <button type="button" className="btn ghost" onClick={onBack} disabled={busy}>Add more photos</button>
        <button type="button" className="btn rp-go" onClick={send} disabled={busy}>{busy ? 'Sending…' : `Send ${printers.length} printer${printers.length === 1 ? '' : 's'} for repair`}</button>
      </div>
    </>
  );
}

// UPI payment for printers not bought from this service centre: QR with the amount filled in, then UTR or screenshot.
function PayBox({ pay, count, total, utr, setUtr, shot, setShot }) {
  const [qr, setQr] = useState('');
  const upiUrl = `upi://pay?pa=${encodeURIComponent(pay.upi)}&pn=${encodeURIComponent(pay.payee || '')}&am=${total.toFixed(2)}&cu=INR&tn=${encodeURIComponent('RMA processing fee')}`;
  const gstAmt = Math.round(pay.fee * pay.gst) / 100;
  useEffect(() => { import('qrcode').then((m) => m.default.toDataURL(upiUrl, { margin: 1, width: 220 })).then(setQr).catch(() => setQr('')); }, [upiUrl]);
  return (
    <div className="rp-pay">
      <div><b>Processing fee: ₹{total.toFixed(2)}</b>
        <p className="small" style={{ margin: '2px 0 0' }}>₹{pay.fee} + GST {pay.gst}% (₹{gstAmt.toFixed(2)}) = ₹{(pay.fee + gstAmt).toFixed(2)} per printer × {count} printer{count === 1 ? '' : 's'} not found in our sales records</p>
        <p className="small muted" style={{ margin: '4px 0 8px' }}>Scan with any UPI app (GPay, PhonePe, Paytm) — the amount is filled in.</p>
        <div className="small">Or type our UPI ID in your app: <b className="mono">{pay.upi}</b>{pay.payee ? ` · ${pay.payee}` : ''}{' '}
          <button type="button" className="linkbtn" style={{ marginLeft: 4 }} onClick={() => navigator.clipboard?.writeText(pay.upi)}>Copy</button></div>
        {pay.bank && <div className="small" style={{ marginTop: 6, whiteSpace: 'pre-line' }}><b>Bank transfer:</b> {pay.bank}</div>}
        {pay.note && <p className="small ok-text" style={{ margin: '8px 0 0' }}>{pay.note}</p>}
        <label className="rp-field"><span>UTR / reference number after paying</span><input value={utr} onChange={(e) => setUtr(e.target.value)} placeholder="12-digit UTR" inputMode="numeric" /></label>
        <label className="rp-field"><span>or the payment screenshot</span><input type="file" accept="image/*" onChange={(e) => setShot(e.target.files[0] || null)} /></label>
        {shot && <p className="small ok-text">Screenshot added: {shot.name}</p>}
      </div>
      {qr && <img src={qr} alt={`UPI QR code to pay ₹${total.toFixed(2)}`} width={180} height={180} />}
    </div>
  );
}

function Done({ r, companyName, onMore }) {
  return (
    <>
      <h1><Icon name="check" size={22} /> Received · {r.ref}</h1>
      <p>{r.email ? <>We emailed the list to <b>{r.email}</b>. </> : <>Note the request number above. </>}{companyName}'s service team will check the photos and contact you within one working day.</p>
      <table className="data"><thead><tr><th>Serial number</th><th>Model</th><th>Status</th></tr></thead>
        <tbody>{r.printers.map((p) => <tr key={p.serial}><td className="mono">{p.serial}</td><td>{p.model || '—'}</td><td className="small">{p.status}</td></tr>)}</tbody></table>
      {r.fee && <p className="small">Processing fee ₹{Number(r.fee.total).toFixed(2)} (incl. GST){r.fee.utr ? ` · UTR ${r.fee.utr}` : ''}{r.fee.screenshot ? ' · screenshot received' : ''}. We'll confirm the payment.{r.fee.note ? ` ${r.fee.note}` : ''}</p>}
      <p className="muted small" style={{ marginTop: 10 }}>Please keep the printers ready, and don't open them.</p>
      <button type="button" className="btn ghost" onClick={onMore}>Send more printers</button>
    </>
  );
}

// What to send — shown beside the form, and as a full printable page at /repair/help.
export function HelpGuide({ slug = '', full = false, video = '' }) {
  const [tab, setTab] = useState('photos');
  const zipName = 'T6EV3422333130';
  const body = {
    photos: (
      <>
        <b>For each printer, send at least:</b>
        <ol><li>The <b>serial number label</b> (back or bottom of the printer), sharp and straight.</li>
          <li>The <b>configuration page</b> (self-test print). It shows the head mileage.</li></ol>
        <b>Add if you can:</b>
        <ul><li>The <b>print head</b> or the <b>damaged part</b>.</li><li>A <b>print showing the fault</b> (white lines, faded print).</li></ul>
        <b>Tips:</b> good light, no glare, one printer at a time. Phone photos are fine.
        <details><summary>How to print the configuration page</summary>
          <p className="small">TSC desktop printers: switch off, hold the FEED button, switch on, release when the light blinks — the printer prints its configuration.
            TSC / Printronix industrial printers: Menu → Diagnostics (or Self Test) → Print Config. If unsure, call us.</p></details>
      </>),
    zip: (
      <>
        <b>Many printers? One ZIP per printer.</b>
        <ul><li>Name the ZIP with the <b>printer serial number</b>, e.g. <code>{zipName}.zip</code></li>
          <li>Inside: the serial label and the configuration page (must), head and damaged part photos (optional).</li></ul>
        <pre className="rp-tree">{`${zipName}.zip
 ├ serial-label.jpg
 ├ config-page.jpg
 ├ head.jpg          (optional)
 └ damaged-part.jpg  (optional)`}</pre>
        <b>Make a ZIP</b>
        <ul><li><b>Windows:</b> put the photos in a folder named with the serial → right-click the folder → Send to → Compressed (zipped) folder.</li>
          <li><b>Mac:</b> right-click the folder → Compress.</li>
          <li><b>Phone:</b> no ZIP needed — use "Take a photo" or choose photos, one printer at a time.</li></ul>
        Upload all the ZIPs together — up to 50 printers.
      </>),
    video: video ? <div className="rp-video"><iframe src={`https://www.youtube-nocookie.com/embed/${video}?rel=0`} title="How to send a printer for repair"
        allow="accelerometer; encrypted-media; picture-in-picture; fullscreen" allowFullScreen loading="lazy" referrerPolicy="strict-origin-when-cross-origin" /></div>
      : <p>A short video is coming soon. Until then, follow the Photos and ZIP tabs — or call us and we will help.</p>,
  };
  if (full) {
    return (
      <section className="rp-card rp-guide">
        <h1>How to send printers for repair</h1>
        <p>1. Open the repair page{slug ? '' : ' (Send printers for repair)'} and type the printer serial number. Then add your company, GSTIN (if registered), address, name, mobile and email.</p>
        {video && <><div className="rp-video no-print">{body.video}</div><p className="small">Video: https://youtu.be/{video}</p></>}
        <h2>Photos</h2>{body.photos}<h2>ZIP files</h2>{body.zip}
        <h2>After you send</h2><p>You get an email listing every printer. Our team checks the photos and contacts you within one working day.</p>
        <div className="row no-print" style={{ marginTop: 14 }}><button type="button" className="btn ghost" onClick={() => window.print()}><Icon name="download" size={16} /> Save as PDF / print</button>
          <a className="btn" href={`/repair${slug ? `/${slug}` : ''}`}>Send printers for repair</a></div>
      </section>);
  }
  return (
    <div>
      <div className="rp-tabs" role="tablist">{[['photos', 'Photos'], ['zip', 'ZIP file'], ['video', 'Video']].map(([k, l]) =>
        <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}</div>
      <div className="rp-helpbody">{body[tab]}</div>
      {video && tab !== 'video' && <p className="small" style={{ margin: '4px 0' }}><button type="button" className="linkbtn" onClick={() => setTab('video')}><Icon name="play" size={14} /> Watch the 2-minute video</button></p>}
      <a className="small" href={`/repair${slug ? `/${slug}` : ''}/help`} target="_blank" rel="noreferrer"><Icon name="download" size={14} /> Full guide (save as PDF)</a>
    </div>
  );
}
