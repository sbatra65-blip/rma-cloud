import { useEffect, useRef, useState } from 'react';
import { api, del, downloadBlob, get, post } from '../api.js';
import { CompanyLogo, Field, Icon, copyText, fmtMs, shrinkImage, todayISO, useLoad, useToast } from '../ui.jsx';
import { buildBackupZip } from '../backupZip.js';

const TOKENS = ['INTERNAL_TICKET', 'CUSTOMER', 'PRINTER_MODEL', 'PRINTER_SERIAL', 'FAULTY_PART', 'FAULTY_PART_SERIAL', 'PART_CODE', 'FAULT_DESCRIPTION',
  'TPH_MILAGE', 'PRINTER_MILAGE', 'FW_VERSION', 'OEM_RMA', 'PO_NUMBER', 'INVOICE_NUMBER', 'INVOICE_DATE', 'OEM_INVOICE_NUMBER', 'OEM_INVOICE_DATE', 'EXCEL_FILE_STEM', 'COMPANY_NAME', 'COMPANY_EMAIL', 'COMPANY_PHONE'];

const TABS = [['general', 'General'], ['emails', 'Emails'], ['reminders', 'Reminders'], ['zoho', 'Zoho & care packs'], ['backup', 'Backup & privacy']];
// Which tab a form field lives on, so a save error opens the right tab.
const TAB_OF = (k) => (/^oem_rma_email|^oem_photo/.test(k) ? 'emails'
  : /^(staff_|oem_chase|reminder_|awaiting_)/.test(k) ? 'reminders' : /^backup_/.test(k) ? 'backup' : 'general');

export default function Settings({ user, boot, reloadBoot, onUserChange }) {
  const [tab, setTabState] = useState(() => { const h = (location.hash || '').slice(1); return TABS.some(([k]) => k === h) ? h : (['privacy', 'backups'].includes(h) ? 'backup' : /^(oem|mail)/.test(h) ? 'emails' : 'general'); });
  const setTab = (k) => { setTabState(k); try { history.replaceState(null, '', `#${k}`); } catch { /* ignore */ } };
  const toast = useToast();
  const s0 = boot.settings;
  const [f, setF] = useState({
    companyName: user.company.name, ticketPrefix: user.company.ticketPrefix,
    company_email: s0.company_email, company_phone: s0.company_phone, company_contact: s0.company_contact,
    company_address: s0.company_address, company_city: s0.company_city,
    oem_rma_email_to: s0.oem_rma_email_to, oem_rma_email_cc: s0.oem_rma_email_cc, oem_rma_email_bcc: s0.oem_rma_email_bcc || '', oem_photo_size: s0.oem_photo_size || 'large',
    oem_rma_email_subject: s0.oem_rma_email_subject, oem_rma_email_body: s0.oem_rma_email_body,
    reminder_extra_to: s0.reminder_extra_to, awaiting_days: s0.awaiting_days,
    staff_list_days: s0.reminder_plan?.listDays ?? 1, staff_stuck_days: s0.reminder_plan?.stuckDays ?? 0,
    oem_chase_rma_days: s0.reminder_plan?.rmaDays ?? 0, oem_chase_part_days: s0.reminder_plan?.partDays ?? 0,
    head_claim_limit: s0.head_claim_limit ?? '2', customer_updates: s0.customer_updates !== '0',
    backup_email: s0.backup_email || 'weekly', backup_extra_to: s0.backup_extra_to || '',
  });
  const [tpl, setTpl] = useState(s0.template);
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState('');
  const fileRef = useRef(null);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  async function save(e) {
    e.preventDefault();
    setBusy('save');
    setErrors({});
    try {
      await post('/api/settings', f);
      await reloadBoot();
      const me = await get('/api/auth/me');
      onUserChange(me.user);
      toast('Settings saved');
    } catch (err) {
      setErrors({ form: Object.keys(err.fields || {}).length ? 'Please fix the highlighted fields' : err.message, ...(err.fields || {}) });
      { const ks = Object.keys(err.fields || {}); if (ks.length && !ks.some((k) => TAB_OF(k) === tab)) setTab(TAB_OF(ks[0])); }
    } finally {
      setBusy('');
    }
  }
  async function upload(file) {
    setBusy('tpl');
    try {
      const r = await api('POST', '/api/template', file, { headers: { 'X-File-Name': encodeURIComponent(file.name) } });
      setTpl(r.template);
      await reloadBoot();
      toast('Template uploaded. New OEM Excel files use it from now on.');
    } catch (err) {
      toast(err.fields?.template || err.message, true);
    } finally {
      setBusy('');
    }
  }
  async function revert() {
    if (!confirm('Go back to the built-in TSC RMA form?')) return;
    const r = await del('/api/template');
    setTpl(r.template);
    await reloadBoot();
    toast('Using the built-in template');
  }
  async function downloadTpl() {
    const res = await api('GET', '/api/template', undefined, { raw: true });
    downloadBlob(await res.blob(), tpl?.name || 'RMA_EXCEL_TEMPLATE.xlsx');
  }
  const [pv, setPv] = useState(null);
  async function preview() {
    setBusy('preview');
    try { setPv(await get('/api/reminders/preview')); } catch (err) { toast(err.message, true); } finally { setBusy(''); }
  }
  async function test() {
    setBusy('test');
    try {
      const r = await post('/api/reminders/test');
      toast(`Test email sent to ${r.to}`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      setBusy('');
    }
  }

  return (
    <>
    <form onSubmit={save} noValidate>
      <div className="page-head"><div><h1>Company settings</h1><p className="muted">Only for {user.company.name}. Other companies have their own settings. Automations and activity logs have their own pages in the menu.</p></div></div>
      <nav className="tabs settabs" aria-label="Settings sections">{TABS.map(([k, l]) => <button key={k} type="button" className={tab === k ? 'on' : ''} aria-current={tab === k ? 'page' : undefined} onClick={() => setTab(k)}>{l}</button>)}</nav>
      {errors.form && <div className="formerror" style={{ marginBottom: 14 }}>{errors.form}</div>}
      {Object.keys(errors).some((k) => k !== 'form' && TAB_OF(k) !== tab) && <div className="formerror" style={{ marginBottom: 14 }}>
        Please check: {[...new Set(Object.keys(errors).filter((k) => k !== 'form').map(TAB_OF))].map((t) => <button key={t} type="button" className="linkbtn" onClick={() => setTab(t)} style={{ marginRight: 8 }}>{TABS.find(([k]) => k === t)?.[1]}</button>)}</div>}

      <div hidden={tab !== 'general'}>
      <LogoPanel boot={boot} reloadBoot={reloadBoot} />

      <section className="panel">
        <h2>Company</h2>
        <div className="fields">
          <Field label="Company name" required error={errors.companyName}><input type="text" value={f.companyName} onChange={set('companyName')} /></Field>
          <Field label="Login company code" hint="Fixed. People type it when they log in."><input type="text" className="upper" value={user.company.code} readOnly disabled /></Field>
          <Field label="RMA number prefix" error={errors.ticketPrefix} hint={`New RMAs: ${(f.ticketPrefix || '').toUpperCase()}-RMA-YYYYMM-0001. Old numbers don't change.`}>
            <input type="text" className="upper" maxLength={8} value={f.ticketPrefix} onChange={(e) => setF({ ...f, ticketPrefix: e.target.value.replace(/[^A-Za-z0-9]/g, '') })} /></Field>
          <Field label="Contact person" error={errors.company_contact}><input type="text" value={f.company_contact} onChange={set('company_contact')} /></Field>
          <Field label="Email" error={errors.company_email} hint="Shown in OEM emails; OEM replies come here"><input type="email" value={f.company_email} onChange={set('company_email')} /></Field>
          <Field label="Phone" error={errors.company_phone}><input type="tel" value={f.company_phone} onChange={set('company_phone')} /></Field>
          <Field label="City" error={errors.company_city}><input type="text" value={f.company_city} onChange={set('company_city')} /></Field>
          <Field label="Address" error={errors.company_address} className="wide"><textarea rows={2} style={{ minHeight: 60 }} value={f.company_address} onChange={set('company_address')} /></Field>
        </div>
      </section>

      </div>
      <div hidden={tab !== 'emails'}>
      <section className="panel">
        <h2>Email to the OEM</h2>
        <div className="fields">
          <Field label="To" required error={errors.oem_rma_email_to} hint="Separate several with commas"><input type="text" value={f.oem_rma_email_to} onChange={set('oem_rma_email_to')} /></Field>
          <Field label="Cc" error={errors.oem_rma_email_cc}><input type="text" value={f.oem_rma_email_cc} onChange={set('oem_rma_email_cc')} /></Field>
          <Field label="Always Bcc" error={errors.oem_rma_email_bcc} hint="Gets a hidden copy of every OEM email — single RMA, bulk send and conversions. The OEM does not see it." className="wide"><input type="text" value={f.oem_rma_email_bcc} onChange={set('oem_rma_email_bcc')} placeholder="e.g. jagdish@infinitesolutions.co.in" /></Field>
          <Field label="Photo size in the OEM Excel" error={errors.oem_photo_size} hint="Photos keep full quality; this is how big they show on the form">
            <select value={f.oem_photo_size} onChange={set('oem_photo_size')}>
              <option value="normal">Normal — 3 per row</option>
              <option value="large">Large — 2 rows across the form</option>
              <option value="xlarge">Extra large — 1 per row</option>
            </select>
          </Field>
          <Field label="Subject" error={errors.oem_rma_email_subject} className="wide"><input type="text" value={f.oem_rma_email_subject} onChange={set('oem_rma_email_subject')} /></Field>
          <Field label="Message" error={errors.oem_rma_email_body} className="wide"><textarea rows={12} value={f.oem_rma_email_body} onChange={set('oem_rma_email_body')} /></Field>
        </div>
        <p className="muted small" style={{ marginTop: 8 }}>The invoice numbers from the care pack register (ours and the OEM's) are always added to the message — put <code className="mono">{'{{INVOICE_NUMBER}}'}</code> / <code className="mono">{'{{OEM_INVOICE_NUMBER}}'}</code> in it to choose where they go.</p>
        <p className="muted small" style={{ marginTop: 8 }}>Fill-ins: {TOKENS.map((t) => <code key={t} className="mono" style={{ marginRight: 6, whiteSpace: 'nowrap' }}>{`{{${t}}}`}</code>)}</p>
      </section>

      </div>
      <div hidden={tab !== 'general'}>
      <section className="panel">
        <h2>OEM Excel form</h2>
        <p className="muted small" style={{ marginBottom: 12 }}>The form is copied for each RMA and these marks are filled in: @@PRINTER_MODEL@@, @@PRINTER_SERIAL@@, @@FAULTY_PART@@, @@FAULTY_PART_SERIAL@@, @@PART_CODE@@, @@FAULT_DESCRIPTION@@,
          @@TPH_MILAGE@@, @@PRINTER_MILAGE@@ (and any fill-in above). Up to five inbound photos go where @@photo1@@ … @@photo5@@ are.</p>
        <div className="spread">
          <div><b>{tpl ? tpl.name : 'Built-in TSC RMA form'}</b>{tpl && <div className="muted small">Uploaded {fmtMs(tpl.updated_at, true)} by {tpl.updated_by}</div>}</div>
          <div className="row">
            <button type="button" className="btn ghost small" onClick={downloadTpl}><Icon name="download" size={16} /> Download</button>
            <button type="button" className="btn ghost small" disabled={busy === 'tpl'} onClick={() => fileRef.current.click()}><Icon name="upload" size={16} /> {busy === 'tpl' ? 'Uploading…' : 'Upload your own'}</button>
            {tpl && <button type="button" className="btn danger small" onClick={revert}>Use built-in</button>}
            <input ref={fileRef} type="file" accept=".xlsx" hidden onChange={(e) => { if (e.target.files[0]) upload(e.target.files[0]); e.target.value = ''; }} />
          </div>
        </div>
      </section>

      <section className="panel">
        <h2>Print-head claims</h2>
        <div className="fields">
          <Field label="Print-head RMAs per printer before a reason is needed" error={errors.head_claim_limit}
            hint="From the next one, the person raising the RMA sees a warning and must give a reason. 0 turns it off. Only for device categories with a print head.">
            <input type="number" min="0" max="20" value={f.head_claim_limit} onChange={set('head_claim_limit')} />
          </Field>
        </div>
      </section>

      <section className="panel">
        <h2>Customer status updates</h2>
        <div className="stack">
          <label className="check"><input type="checkbox" checked={f.customer_updates} onChange={set('customer_updates')} />Email customers a status link when an RMA is raised, sent to the OEM, back from the OEM, dispatched and closed</label>
          <p className="muted small">Uses the customer email on each RMA. Emails show your company name, and replies come to your company email above. Customers can also check any time at <b>{location.origin}/track</b> with the RMA number.</p>
        </div>
      </section>

      </div>
      <div hidden={tab !== 'backup'}><BackupPanel user={user} f={f} set={set} errors={errors} />{user.role === 'Admin' && <WorkDrivePanel />}</div>

      <div hidden={tab !== 'reminders'}>
      <section className="panel" id="reminders">
        <h2>Reminders</h2>
        <p className="muted small">Checked every morning at 9 am. Enter 0 to switch a reminder off.</p>
        <h3 className="subhead">To your staff (Admins and Managers)</h3>
        <div className="fields">
          <Field label="Send the 'needs a next step' list every (days)" error={errors.staff_list_days} hint="1 = every day, 7 = once a week, 0 = never">
            <input type="number" min="0" max="60" value={f.staff_list_days} onChange={set('staff_list_days')} /></Field>
          <Field label="Flag an RMA stuck in one step after (days)" error={errors.staff_stuck_days} hint="Then again every same number of days until it moves on. 0 = off">
            <input type="number" min="0" max="90" value={f.staff_stuck_days} onChange={set('staff_stuck_days')} /></Field>
          <Field label="Also send staff reminders to" error={errors.reminder_extra_to} hint="Optional, separate with commas"><input type="text" value={f.reminder_extra_to} onChange={set('reminder_extra_to')} /></Field>
          <Field label="Waiting for OEM RMA number: show as late after (days)" error={errors.awaiting_days} hint="Marks it red on the dashboard and reminders list">
            <input type="number" min="1" max="60" value={f.awaiting_days} onChange={set('awaiting_days')} /></Field>
        </div>
        <h3 className="subhead">To the OEM (sent automatically)</h3>
        <div className="fields">
          <Field label="No OEM RMA number yet: remind the OEM after (days)" error={errors.oem_chase_rma_days} hint="Counted from the OEM email. 0 = off">
            <input type="number" min="0" max="90" value={f.oem_chase_rma_days} onChange={set('oem_chase_rma_days')} /></Field>
          <Field label="Part not back from OEM: remind the OEM after (days)" error={errors.oem_chase_part_days} hint="Counted from dispatch to the OEM. 0 = off">
            <input type="number" min="0" max="180" value={f.oem_chase_part_days} onChange={set('oem_chase_part_days')} /></Field>
        </div>
        <p className="muted small" style={{ marginTop: 10 }}>One email per OEM listing all its pending RMAs, repeated every same number of days until the RMA moves on. It goes to the OEM's "Reminder emails" addresses in Masters &rarr; OEMs, or else to the OEM email To/Cc above, with your Always Bcc, from your Email sending setting below. Each reminder is noted in the RMA's history.</p>
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="btn ghost small" disabled={busy === 'test'} onClick={test}><Icon name="mail" size={16} /> {busy === 'test' ? 'Sending…' : `Send me a test (${user.email})`}</button>
          <button type="button" className="btn ghost small" disabled={busy === 'preview'} onClick={preview}>{busy === 'preview' ? 'Checking…' : 'Preview the next reminders'}</button>
        </div>
        {pv && <ReminderPreview pv={pv} />}
      </section>
      </div>

      <div className="savebar" hidden={tab === 'zoho'}><button className="btn primary" disabled={busy === 'save'}>{busy === 'save' ? 'Saving…' : 'Save settings'}</button></div>
    </form>
    {tab === 'emails' && user.role === 'Admin' && <MailSenderPanel user={user} />}
    {tab === 'backup' && <PrivacyPanel />}
    {tab === 'zoho' && user.company.modules?.includes('zoho') && <ZohoSettings s0={s0} reloadBoot={reloadBoot} />}
    {tab === 'zoho' && user.company.modules?.includes('carepack') && <CarePackSettings s0={s0} reloadBoot={reloadBoot} />}
    {tab === 'backup' && <MigrationPanel />}
    </>
  );
}

function CarePackSettings({ s0, reloadBoot }) {
  const toast = useToast();
  const [f, setF] = useState({
    invoice_prefix: s0.invoice_prefix || '', carepack_po_deadline_days: s0.carepack_po_deadline_days || '25', carepack_oem_payment_deadline_days: s0.carepack_oem_payment_deadline_days || '40',
    challan_enabled: s0.challan_enabled !== '0', challan_auto_dispatch: s0.challan_auto_dispatch !== '0',
    challan_line_description: s0.challan_line_description || '', challan_notes: s0.challan_notes || '',
  });
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  async function save(e) {
    e.preventDefault();
    setBusy(true);
    setErrors({});
    try {
      await post('/api/settings/carepack', f);
      await reloadBoot();
      toast('Care pack settings saved');
    } catch (err) {
      setErrors({ form: err.message, ...(err.fields || {}) });
    } finally { setBusy(false); }
  }
  return (
    <form onSubmit={save} noValidate style={{ marginTop: 16 }}>
      <section className="panel">
        <h2>Care packs</h2>
        {errors.form && <div className="formerror">{errors.form}</div>}
        <div className="fields">
          <Field label="Sales invoice prefix" error={errors.invoice_prefix} hint="Shown as a hint when loading from Zoho"><input type="text" value={f.invoice_prefix} onChange={set('invoice_prefix')} /></Field>
          <span />
          <Field label="OEM PO deadline (days after sales invoice)" error={errors.carepack_po_deadline_days} hint="Contract maximum is 30"><input type="number" min="1" max="30" value={f.carepack_po_deadline_days} onChange={set('carepack_po_deadline_days')} /></Field>
          <Field label="OEM payment deadline (days after OEM bill)" error={errors.carepack_oem_payment_deadline_days} hint="Contract maximum is 45"><input type="number" min="1" max="45" value={f.carepack_oem_payment_deadline_days} onChange={set('carepack_oem_payment_deadline_days')} /></Field>
        </div>
        <h3 style={{ marginTop: 18 }}>Delivery challan (Zoho Books)</h3>
        <div className="stack">
          <label className="check"><input type="checkbox" checked={f.challan_enabled} onChange={set('challan_enabled')} />Show "Create delivery challan" when sending goods back to the customer</label>
          <label className="check"><input type="checkbox" checked={f.challan_auto_dispatch} onChange={set('challan_auto_dispatch')} />Fill the challan number into the dispatch form automatically</label>
          <div className="fields">
            <Field label="Challan line description" error={errors.challan_line_description} className="wide" hint="Fill-ins like {{INTERNAL_TICKET}}, {{PRINTER_MODEL}}, {{PRINTER_SERIAL}}, {{FAULTY_PART}}"><textarea rows={2} value={f.challan_line_description} onChange={set('challan_line_description')} /></Field>
            <Field label="Challan notes" error={errors.challan_notes} className="wide"><textarea rows={2} value={f.challan_notes} onChange={set('challan_notes')} /></Field>
          </div>
        </div>
        <div className="row end" style={{ marginTop: 12 }}><button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save care pack settings'}</button></div>
      </section>
    </form>
  );
}

function ZohoSettings({ s0, reloadBoot }) {
  const toast = useToast();
  const [f, setF] = useState({ dc: s0.zoho_dc || 'in', org_id: s0.zoho_org_id || '', client_id: s0.zoho_client_id || '', client_secret: '' });
  const [st, setSt] = useState({ connected: !!s0.zoho_connected, secret: !!s0.zoho_secret_set });
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  async function act(kind, fn) {
    setBusy(kind);
    setMsg(null);
    try {
      const r = await fn();
      if (r && 'zoho_connected' in r) setSt({ connected: !!r.zoho_connected, secret: !!r.zoho_secret_set });
      if (r?.message) setMsg({ ok: true, text: r.message });
      await reloadBoot();
      return r;
    } catch (err) {
      setMsg({ ok: false, text: err.message });
      return null;
    } finally { setBusy(''); }
  }
  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="spread"><h2>Zoho Books</h2><span className={`pill ${st.connected ? 'ok' : 'warn'}`}>{st.connected ? 'Connected' : 'Not connected'}</span></div>
      <p className="muted small">Used to load sales invoices and OEM POs for care packs, to create delivery challans, to check customers and make PIs for paid repairs, and to pick models, parts and serial numbers from Zoho stock in Conversions. Each company connects its own Zoho organisation.
        In <a href="https://api-console.zoho.com" target="_blank" rel="noreferrer">api-console.zoho.com</a> create a <b>Self Client</b>, copy its Client ID and Secret here, then generate a grant code with scope
        <code className="mono"> ZohoBooks.invoices.READ,ZohoBooks.purchaseorders.READ,ZohoBooks.contacts.READ,ZohoBooks.contacts.CREATE,ZohoBooks.estimates.READ,ZohoBooks.estimates.CREATE,ZohoBooks.deliverychallans.CREATE,ZohoBooks.settings.READ,ZohoBooks.items.READ,ZohoBooks.bills.READ,ZohoInventory.items.READ,ZohoInventory.settings.READ,ZohoInventory.inventoryadjustments.CREATE,ZohoInventory.inventoryadjustments.READ,ZohoMail.accounts.READ,ZohoMail.folders.READ,ZohoMail.messages.READ,WorkDrive.files.CREATE,WorkDrive.files.READ</code> and paste it below.</p>
      {msg && <div className={msg.ok ? 'notice' : 'formerror'} style={{ marginTop: 10 }}>{msg.text}</div>}
      <form className="fields" style={{ marginTop: 12 }} onSubmit={(e) => { e.preventDefault(); act('save', () => post('/api/settings/zoho', f)).then((r) => { if (r) { toast('Zoho details saved'); setF({ ...f, client_secret: '' }); } }); }}>
        <Field label="Data centre"><select value={f.dc} onChange={set('dc')}>{[['in', 'India (.in)'], ['com', 'US (.com)'], ['eu', 'Europe (.eu)'], ['au', 'Australia (.com.au)'], ['jp', 'Japan (.jp)'], ['ca', 'Canada (.ca)'], ['sa', 'Saudi (.sa)']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="Organisation ID" hint="Zoho Books → Settings → Organisation profile"><input type="text" value={f.org_id} onChange={set('org_id')} /></Field>
        <Field label="Client ID"><input type="text" value={f.client_id} onChange={set('client_id')} autoComplete="off" /></Field>
        <Field label="Client secret" hint={st.secret ? 'Saved (encrypted). Type to replace.' : 'Stored encrypted'}><input type="password" value={f.client_secret} onChange={set('client_secret')} autoComplete="new-password" /></Field>
        <div className="wide row"><button className="btn ghost" disabled={busy === 'save'}>{busy === 'save' ? 'Saving…' : 'Save Zoho details'}</button></div>
      </form>
      <div className="row" style={{ alignItems: 'flex-end', marginTop: 14 }}>
        <Field label="Grant code (valid a few minutes)" className="wide"><input type="text" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" /></Field>
        <button type="button" className="btn primary" disabled={busy === 'connect' || !code.trim()} onClick={() => act('connect', () => post('/api/settings/zoho/connect', { grant_code: code })).then((r) => r && setCode(''))}>{busy === 'connect' ? 'Connecting…' : 'Connect'}</button>
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button type="button" className="btn zoho small" disabled={!st.connected || busy === 'test'} onClick={() => act('test', () => post('/api/settings/zoho/test'))}>{busy === 'test' ? 'Testing…' : 'Test connection'}</button>
        {(st.connected || st.secret) && <button type="button" className="btn danger small" disabled={busy === 'dis'} onClick={() => { if (confirm('Disconnect Zoho Books for this company? The saved secret and token are deleted.')) act('dis', () => del('/api/settings/zoho')); }}>Disconnect</button>}
      </div>
      {st.connected && <p className="small muted" style={{ marginTop: 10 }}>Writing conversions to Zoho is in <a href="/automations#zoho">Automations</a>.</p>}
    </section>
  );
}

// Standard warranty from Zoho sales invoices; out of cover blocks new RMAs.
export function WarrantyPanel() {
  const toast = useToast();
  const [w, setW] = useState(null);
  const [busy, setBusy] = useState('');
  useEffect(() => { get('/api/settings/warranty').then(setW).catch(() => {}); }, []);
  if (!w) return null;
  const R = w.rules;
  const setR = (k) => (e) => setW({ ...w, rules: { ...R, [k]: e.target.value } });
  async function save(on = w.on) {
    setBusy('save');
    try { setW(await api('PUT', '/api/settings/warranty', { on, terms: !!w.terms, rules: R })); toast('Saved'); } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  async function sync() {
    setBusy('sync');
    try { const r = await post('/api/warranty/sync', {}); toast(`Read ${r.invoices} invoice${r.invoices === 1 ? '' : 's'} · ${r.serials} serial${r.serials === 1 ? '' : 's'}${r.finished ? '' : ' · more to read, press again'}`); setW(await get('/api/settings/warranty')); }
    catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  const num = (k, label, hint) => <Field label={label} hint={hint}><input type="number" min={0} value={R[k]} onChange={setR(k)} style={{ width: 110 }} /></Field>;
  return (
    <section className="panel">
      <div className="spread"><h2>Standard warranty</h2><span className={`pill ${w.on ? 'ok' : ''}`}>{w.on ? 'On' : 'Off'}</span></div>
      <p className="muted small">For devices without a care pack, the sales invoice in Zoho Books (serial numbers on the invoice line) gives the warranty. A new RMA is <b>blocked</b> when the device is out of warranty.
        Sales invoices are read from Zoho once a day at 8 am (up to 600 a day), starting with the last 13 months. “Read invoices now” reads 150 at once.</p>
      <div className="fields">
        {num('printerMonths', 'Printers: months from invoice')}
        {num('headMonths', 'Print head: months', 'whichever is earlier with km')}
        {num('headKm', 'Print head: km (TPH mileage)')}
        {num('spareHeadMonths', 'Spare print head: months', 'head sold on its own; whichever is earlier with km')}
        {num('spareHeadKm', 'Spare print head: km (TPH mileage)')}
        {num('platenKm', 'Platen roller: km (printer mileage)')}
        {num('adaptorMonths', 'Power adaptor: months')}
        {num('bluebirdMonths', 'BlueBird devices: months', 'breakage never covered')}
      </div>
      <label className="check" style={{ marginTop: 8 }}><input type="checkbox" checked={!!w.terms} onChange={(e) => setW({ ...w, terms: e.target.checked })} /> Apply the invoice terms &amp; conditions on new RMAs</label>
      <p className="small muted" style={{ marginTop: 2 }}>Staff tick if the printer was opened / repaired by an unauthorised company, the head has physical damage, white spots or scratches, or the original serial label is missing or damaged — any tick blocks the RMA.
        The customer status page also says: warranty covers manufacturing defects only; the OEM may take 7–30 days and its decision is final. Press <b>Save rules</b> after changing.</p>
      <p className="small muted">Sales register: {w.register.serials} serial{w.register.serials === 1 ? '' : 's'}{w.register.from ? ` from invoices ${w.register.from} to ${w.register.to}` : ''}.
        {w.last ? ` Last read ${new Date(w.last.at).toLocaleString('en-IN')}: ${w.last.invoices} invoices.` : ''}</p>
      <div className="row" style={{ marginTop: 8 }}>
        <button type="button" className="btn ghost small" disabled={busy === 'save'} onClick={() => save()}>Save rules</button>
        <button type="button" className="btn zoho small" disabled={busy === 'sync'} onClick={sync}>{busy === 'sync' ? 'Reading Zoho…' : 'Read invoices now'}</button>
        <button type="button" className={`btn small ${w.on ? 'ghost' : 'primary'}`} disabled={busy === 'save'} onClick={() => save(!w.on)}>{w.on ? 'Turn off' : 'Turn on'}</button>
      </div>
    </section>
  );
}

// OEM case emails → RMA updates (hourly 10 am – 6 pm, Mon–Sat). Mailboxes are only read.
export function OemMailPanel() {
  const toast = useToast();
  const [c, setC] = useState(null);
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState('');
  const load = () => get('/api/settings/oem-mail').then((x) => setC({ ...x, providers: Object.fromEntries((x.oems || []).map((o) => [o.id, o.rma_provider || ''])) })).catch(() => {});
  useEffect(() => { load(); }, []);
  if (!c) return null;
  const setI = (k) => (e) => setC({ ...c, imap: { ...c.imap, [k]: e.target.value } });
  async function save() {
    setBusy('save');
    try {
      const r = await api('PUT', '/api/settings/oem-mail', { on: c.on, zohoOn: c.zohoOn, zohoFolder: c.zohoFolder, imapOn: c.imapOn, imap: { ...c.imap, pass: pass || undefined },
        imapUseSender: c.imapUseSender, senders: c.senders, daysIndia: c.daysIndia, daysAbroad: c.daysAbroad ?? '', notifyCustomer: c.notifyCustomer, providers: c.providers });
      setPass(''); setC({ ...r, providers: Object.fromEntries((r.oems || []).map((o) => [o.id, o.rma_provider || ''])) }); toast('Saved');
    } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  async function check() {
    setBusy('check');
    try { const r = await post('/api/oem-mail/check', {}); toast(`Read ${r.read} new email${r.read === 1 ? '' : 's'} · ${r.updated} RMA update${r.updated === 1 ? '' : 's'}${r.problems?.length ? ` · ${r.problems.join(' ')}` : ''}`, !!r.problems?.length); load(); }
    catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  const L = c.last;
  return (
    <section className="panel">
      <div className="spread"><h2>OEM case emails → RMAs</h2><span className={`pill ${c.on ? 'ok' : ''}`}>{c.on ? 'On' : 'Off'}</span></div>
      <p className="muted small">Every hour from 10 am to 6 pm, Monday to Saturday, TrackMyRMA reads new OEM case emails (subject like "T6304_T6EV3422333130_Printhead - Case #: 00774634") and updates the matching RMA:
        the case number becomes the OEM RMA number; "we will arrange by R-Logic" or a courier with AWB makes it <b>Part on the way from OEM</b> with the expected arrival date.
        Mailboxes are only read — nothing is marked, moved or deleted. Every email read is listed on the <a href="/activity#oem">Activity</a> page.</p>
      <label className="check"><input type="checkbox" checked={c.on} onChange={(e) => setC({ ...c, on: e.target.checked })} /> Read OEM emails every hour (10 am – 6 pm, Mon–Sat)</label>
      <h3 className="subhead">Mailboxes</h3>
      <label className="check"><input type="checkbox" checked={c.zohoOn} onChange={(e) => setC({ ...c, zohoOn: e.target.checked })} /> The Zoho mailbox connected for Zoho Books (needs the mail permissions in the Zoho scope — Company settings → Zoho & care packs)</label>
      {c.zohoOn && <Field label="Folder to read (plus Inbox)"><input type="text" value={c.zohoFolder} onChange={(e) => setC({ ...c, zohoFolder: e.target.value })} style={{ maxWidth: 260 }} /></Field>}
      <label className="check"><input type="checkbox" checked={c.imapOn} onChange={(e) => setC({ ...c, imapOn: e.target.checked })} /> Another mailbox by IMAP (e.g. jagdish@) — turn IMAP on for it and use an app password</label>
      {c.imapOn && <div className="fields">
        <Field label="Mailbox address"><input type="email" value={c.imap.user} onChange={setI('user')} placeholder="name@yourcompany.com" /></Field>
        {c.senderUser && c.senderUser === String(c.imap.user || '').toLowerCase() && <label className="check wide"><input type="checkbox" checked={!!c.imapUseSender} onChange={(e) => setC({ ...c, imapUseSender: e.target.checked })} /> Use the app password already saved for the Sending mailbox ({c.senderUser})</label>}
        {!(c.imapUseSender && c.senderUser === String(c.imap.user || '').toLowerCase()) && <Field label="App password" hint={c.imapHasPass ? 'Saved. Type a new one only to change it. Not the Zoho login password: make one in Zoho Accounts → Security → App Passwords.' : 'From Zoho Accounts → Security → App Passwords (not the login password). The mailbox owner types it here.'}><input type="password" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} /></Field>}
        <Field label="IMAP server" hint="Zoho Mail with your own domain: imappro.zoho.com (India: imappro.zoho.in)"><input type="text" value={c.imap.host} onChange={setI('host')} /></Field>
        <Field label="Folder"><input type="text" value={c.imap.folder} onChange={setI('folder')} /></Field>
      </div>}
      <Field label="OEM sender addresses (part of the address)" hint="Emails from these, or with &quot;Case #&quot; in the subject, are read"><input type="text" value={c.senders} onChange={(e) => setC({ ...c, senders: e.target.value })} /></Field>
      <h3 className="subhead">RMA service provider per OEM</h3>
      <div className="fields">{(c.oems || []).map((o) => <Field key={o.id} label={`${o.code} sends parts by`} hint="e.g. R-Logic"><input type="text" value={c.providers[o.id] || ''} onChange={(e) => setC({ ...c, providers: { ...c.providers, [o.id]: e.target.value } })} /></Field>)}</div>
      <h3 className="subhead">Expected arrival</h3>
      <div className="fields">
        <Field label="Days to arrive when sent from India"><input type="number" min={0} max={90} value={c.daysIndia} onChange={(e) => setC({ ...c, daysIndia: e.target.value })} /></Field>
        <Field label="Days to arrive when sent from abroad" hint="Empty = no expected date for parts from abroad"><input type="number" min={0} max={120} value={c.daysAbroad ?? ''} onChange={(e) => setC({ ...c, daysAbroad: e.target.value })} /></Field>
      </div>
      <label className="check"><input type="checkbox" checked={c.notifyCustomer} onChange={(e) => setC({ ...c, notifyCustomer: e.target.checked })} /> Email the customer when the OEM has dispatched their part (with the expected date; only if customer updates are on)</label>
      {L && <p className="small muted" style={{ marginTop: 8 }}>Last check {new Date(L.at).toLocaleString('en-IN')} ({L.by}): {L.read} new email{L.read === 1 ? '' : 's'}, {L.updated} RMA update{L.updated === 1 ? '' : 's'}{L.check ? `, ${L.check} to check` : ''}.{L.problems?.length ? ` Problem: ${L.problems.join(' ')}` : ''}</p>}
      <div className="row" style={{ marginTop: 10 }}>
        <button type="button" className="btn primary small" disabled={busy === 'save'} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
        <button type="button" className="btn ghost small" disabled={busy === 'check'} onClick={check}>{busy === 'check' ? 'Reading…' : 'Check now'}</button>
        <a className="btn ghost small" href="/activity#oem">Email log</a>
      </div>

    </section>
  );
}

// Voice / text commands ("Bolo ya likho") — Claude reads the command; nothing changes without Confirm.
export function AssistPanel() {
  const toast = useToast();
  const [a, setA] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { get('/api/settings/assist').then(setA).catch(() => {}); }, []);
  if (!a) return null;
  async function save(next) {
    setBusy(true);
    try { setA(await api('PUT', '/api/settings/assist', next)); toast('Saved — reload the page to see the command bar'); } catch (e) { toast(e.message, true); } finally { setBusy(false); }
  }
  return (
    <section className="panel">
      <div className="spread"><h2>Voice and text commands</h2><span className={`pill ${a.on ? 'ok' : ''}`}>{a.on ? 'On' : 'Off'}</span></div>
      <p className="muted small">A "Bolo ya likho" bar on every page. Staff speak or type in English, Hindi or Hinglish, e.g. "TEBT25370458 ka head kharab hai, RMA bana do" or "TSC pe 20 din se pending RMAs".
        The words (and the customer and OEM names to match against) are sent to Claude by Anthropic to work out the command; spoken commands are first turned into text by Sarvam AI.
        Nothing is changed until the person presses Confirm, and their role still decides what they can do. Every command is logged.</p>
      <dl className="cfgvals small" style={{ margin: '8px 0' }}>
        <div><dt>Claude key</dt><dd>{a.claudeReady ? 'Set' : 'Missing — add ANTHROPIC_API_KEY as a Secret in Cloudflare'}</dd></div>
        <div><dt>Voice (Sarvam) key</dt><dd>{a.sttReady ? 'Set' : 'Not set — voice works in Chrome / Edge only; add SARVAM_API_KEY for the desktop app'}</dd></div>
        <div><dt>Used this month</dt><dd>{a.used} of {a.limit}</dd></div>
      </dl>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <Field label="Monthly limit (commands)"><input type="number" min={10} max={100000} value={a.limit} onChange={(e) => setA({ ...a, limit: e.target.value })} style={{ width: 120 }} /></Field>
        <button type="button" className="btn ghost small" disabled={busy} onClick={() => save({ on: a.on, limit: a.limit })}>Save limit</button>
        <button type="button" className={`btn small ${a.on ? 'ghost' : 'primary'}`} disabled={busy || (!a.on && !a.claudeReady)} onClick={() => save({ on: !a.on, limit: a.limit })}>{a.on ? 'Turn off' : 'Turn on'}</button>
      </div>
    </section>
  );
}

// Write conversions to Zoho as inventory adjustments: Off / Test organisation / Live books.
export function ZohoWritebackPanel() {
  const toast = useToast();
  const [w, setW] = useState(null);
  const [locs, setLocs] = useState(null);
  const [busy, setBusy] = useState('');
  const [users, setUsers] = useState([]);
  useEffect(() => { get('/api/settings/zoho-writeback').then(setW).catch(() => setW({ mode: 'off', testOrg: '', locationId: '', locationName: '', auto: false, autoUsers: [] })); }, []);
  useEffect(() => { get('/api/admin/users').then((r) => setUsers((r.users || []).filter((u) => !u.disabled && u.role !== 'Viewer'))).catch(() => {}); }, []);
  if (!w) return null;
  const autoUsers = w.autoUsers || [];
  const everyone = autoUsers.includes('*');
  const toggleUser = (id) => setW({ ...w, autoUsers: autoUsers.includes(id) ? autoUsers.filter((x) => x !== id) : [...autoUsers.filter((x) => x !== '*'), id] });
  const set = (k) => (e) => setW({ ...w, [k]: e.target.value });
  async function loadLocs() {
    setBusy('locs');
    try { const r = await post('/api/settings/zoho-writeback/locations', { mode: w.mode, testOrg: w.testOrg }); setLocs(r.locations); if (!r.locations.length) toast('No locations found in that organisation. Leave it blank.'); }
    catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  async function save() {
    setBusy('save');
    try { setW(await api('PUT', '/api/settings/zoho-writeback', w)); toast('Saved'); } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  return (
    <div style={{ marginTop: 18, borderTop: '1px solid var(--line)', paddingTop: 14 }}>
      <h3 className="subhead">Write conversions to Zoho</h3>
      <p className="muted small">Creates one inventory adjustment (reason PRINTER CONVERTED) per conversion: old model out and new model in with the printer serial, part fitted out and part removed in with their serials.
        Staff prepare it, an Admin approves it here, and only then is it sent. Start with <b>Test</b> on a test copy of your organisation; the items there must have the same SKUs. TrackMyRMA never edits or deletes an adjustment once created.</p>
      <div className="fields" style={{ marginTop: 10 }}>
        <Field label="Mode"><select value={w.mode} onChange={(e) => { setLocs(null); setW({ ...w, mode: e.target.value, locationId: '', locationName: '' }); }}>
          <option value="off">Off</option><option value="test">Test organisation</option><option value="live">Live books</option></select></Field>
        {w.mode === 'test' && <Field label="Test organisation ID"><input type="text" inputMode="numeric" value={w.testOrg} onChange={set('testOrg')} /></Field>}
        {w.mode !== 'off' && <Field label="Warehouse / location" hint={w.locationName || 'Blank = Zoho default'}>
          {locs ? <select value={w.locationId} onChange={(e) => { const l = locs.find((x) => x.id === e.target.value); setW({ ...w, locationId: e.target.value, locationName: l?.name || '' }); }}>
            <option value="">Zoho default</option>{locs.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select>
            : <button type="button" className="btn zoho small" disabled={busy === 'locs' || (w.mode === 'test' && !w.testOrg)} onClick={loadLocs}>{busy === 'locs' ? 'Loading…' : 'Load locations'}</button>}
        </Field>}
      </div>
      {w.mode !== 'off' && <div style={{ marginTop: 12 }}>
        <label className="check"><input type="checkbox" checked={!!w.auto} onChange={(e) => setW({ ...w, auto: e.target.checked })} /> <b>Send automatically when a conversion is saved</b></label>
        <p className="small muted" style={{ margin: '4px 0 6px' }}>For the users ticked below, saving a conversion checks Zoho stock and, if every check passes, creates the adjustment in Zoho at once (no Admin approval). TrackMyRMA then reads the saved adjustment back from Zoho and compares the reference, date, items, quantities and serials with the conversion. If a check fails, nothing is sent and the reason shows on the conversion.</p>
        {w.auto && <div className="stack" style={{ gap: 4 }}>
          <label className="check"><input type="checkbox" checked={everyone} onChange={(e) => setW({ ...w, autoUsers: e.target.checked ? ['*'] : [] })} /> Everyone who can edit conversions</label>
          {!everyone && users.map((u) => <label key={u.id} className="check"><input type="checkbox" checked={autoUsers.includes(String(u.id))} onChange={() => toggleUser(String(u.id))} /> {u.name} <span className="muted small">({u.role})</span></label>)}
        </div>}
      </div>}
      {w.mode !== 'off' && <div className="notice" style={{ marginTop: 8 }}>The OEM email for a conversion waits until its adjustment is in Zoho and matches the conversion. Without auto send, staff prepare the adjustment and send it for approval. It goes to Zoho only when an Admin approves it in TrackMyRMA, after a fresh stock check. Zoho then adjusts stock at once.{w.mode === 'live' ? ' Live: approving also needs typing LIVE.' : ''}</div>}
      <div className="row" style={{ marginTop: 10 }}><button type="button" className="btn primary small" disabled={busy === 'save'} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button></div>
    </div>
  );
}

// Move data from the old Windows RMA System (SQL Server + photo folders) with the PowerShell tool.
function MigrationPanel() {
  const toast = useToast();
  const [st, setSt] = useState(null);
  const [key, setKey] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => get('/api/admin/migration-key').then(setSt).catch(() => {});
  useEffect(() => { load(); }, []);
  const origin = location.origin;
  const cmd = key ? `Unblock-File .\\migrate-rma.ps1; powershell -NoProfile -ExecutionPolicy Bypass -File .\\migrate-rma.ps1 -Url ${origin} -Key ${key.key}` : '';
  async function create() {
    setBusy(true);
    try { setKey(await post('/api/admin/migration-key')); load(); } catch (e) { toast(e.message, true); } finally { setBusy(false); }
  }
  async function revoke() {
    setBusy(true);
    try { await del('/api/admin/migration-key'); setKey(null); load(); toast('Migration key cancelled'); } catch (e) { toast(e.message, true); } finally { setBusy(false); }
  }
  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <h2>Move data from the old system</h2>
      <p className="muted small" style={{ marginTop: 4 }}>
        Copies RMAs, their photos (from the photo folders), OEM batches, customers, models and care packs from the old Windows RMA System into this company.
        It only reads the old system, and can be run again safely — anything already here is skipped.
      </p>
      <ol className="small" style={{ margin: '12px 0 12px 18px', lineHeight: 1.7 }}>
        <li>On the PC where the old RMA System and SQL Server run, <a href="/migrate-rma.ps1" download>download the migration tool</a> (migrate-rma.ps1).</li>
        <li>Create a migration key below (valid 48 hours) and copy the command.</li>
        <li>On that PC, open PowerShell in the folder with the tool and paste the command. Add <code>-DryRun</code> first to only count.
          The command starts with <code>Unblock-File</code> because Windows blocks scripts downloaded from the internet.</li>
      </ol>
      {key ? (
        <div className="stack">
          <div className="warnbox small">This key is shown only now. Anyone with it can add data to this company until it expires or you cancel it.</div>
          <p className="secret" style={{ wordBreak: 'break-all' }}>{cmd}</p>
          <div className="row">
            <button className="btn primary small" onClick={async () => toast(await copyText(cmd) ? 'Command copied' : 'Copy it by hand')}><Icon name="copy" size={16} /> Copy command</button>
            <button className="btn ghost small" disabled={busy} onClick={revoke}>Cancel key</button>
          </div>
        </div>
      ) : (
        <div className="row">
          <button className="btn primary small" disabled={busy} onClick={create}>{st?.active ? 'Create a new key' : 'Create migration key'}</button>
          {st?.active && <><span className="small muted">A key made by {st.by} is active until {new Date(st.expires).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}.</span>
            <button className="btn ghost small" disabled={busy} onClick={revoke}>Cancel key</button></>}
        </div>
      )}
    </section>
  );
}

// Company logo: shown in the header, on the dashboard and on printouts.
function LogoPanel({ boot, reloadBoot }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const input = useRef(null);
  async function upload(file) {
    if (!file) return;
    setBusy(true); setError(null);
    try {
      const blob = await shrinkImage(file, 512);
      if (blob.size > 1024 * 1024) throw new Error('Logo is still over 1 MB after shrinking; use a simpler image');
      await api('POST', '/api/company/logo', blob, { headers: { 'Content-Type': blob.type } });
      await reloadBoot();
      toast('Logo saved');
    } catch (e) { setError(e.fields?.logo || e.message); } finally { setBusy(false); if (input.current) input.current.value = ''; }
  }
  async function remove() {
    setBusy(true);
    try { await del('/api/company/logo'); await reloadBoot(); toast('Logo removed'); } catch (e) { setError(e.message); } finally { setBusy(false); }
  }
  const has = !!boot.settings?.logoAt;
  return (
    <section className="panel">
      <h2>Company logo</h2>
      <p className="muted small" style={{ margin: '4px 0 12px' }}>Shown at the top of the app, on the dashboard and on printouts. PNG with a transparent background works best; it is resized to 512 px.</p>
      <div className="row" style={{ alignItems: 'center', gap: 16 }}>
        <div className="logo-preview">{has ? <CompanyLogo boot={boot} height={64} /> : <span className="muted small">No logo yet</span>}</div>
        <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => upload(e.target.files?.[0])} />
        <button type="button" className="btn ghost" disabled={busy} onClick={() => input.current?.click()}><Icon name="upload" size={18} /> {busy ? 'Saving…' : has ? 'Change logo' : 'Upload logo'}</button>
        {has && <button type="button" className="btn ghost danger-text" disabled={busy} onClick={remove}>Remove</button>}
      </div>
      {error && <p className="small" style={{ color: 'var(--rust)', marginTop: 8 }}>{error}</p>}
    </section>
  );
}

// Backups: scheduled data backup by email (saved with the form), plus "email now" and a full download with photos.
// Backup to the company's own Zoho WorkDrive: daily data ZIP + new photos/PDFs, and a full copy every Sunday.
function WorkDrivePanel() {
  const toast = useToast();
  const [w, setW] = useState(null);
  const [folder, setFolder] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => { get('/api/settings/workdrive').then((x) => { setW(x); setFolder(x.folderId || ''); }).catch(() => {}); }, []);
  if (!w) return null;
  async function save(on) {
    setBusy('save');
    try { const x = await api('PUT', '/api/settings/workdrive', { on, folder }); setW(x); setFolder(x.folderId || ''); toast(on ? 'WorkDrive backup is on. It runs every night; press Back up now to start.' : 'WorkDrive backup is off'); }
    catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  async function runNow() {
    setBusy('run');
    try {
      const r = await post('/api/settings/workdrive/run', {});
      setW(r.settings);
      const x = r.result;
      toast(x.ok ? `Copied to WorkDrive: ${x.dataZip ? 'data ZIP, ' : ''}${x.uploaded} photo/PDF file${x.uploaded === 1 ? '' : 's'}${x.pending ? `. ${x.pending} more go in the next runs (tonight)` : ''}.` : `WorkDrive backup failed: ${x.error}`, !x.ok);
    } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  const last = w.last;
  return (
    <section className="panel">
      <h2>Back up to Zoho WorkDrive</h2>
      <p className="small muted">Every night TrackMyRMA copies your data to your own Zoho WorkDrive, in a folder called <b>TrackMyRMA Backup</b>:
        <b> Daily/&lt;date&gt;</b> has the data ZIP (all tables as CSV + data.json) and the photos and PDFs added since the last backup;
        <b> Weekly full/&lt;Sunday date&gt;</b> has the data ZIP and every photo, PDF and file. TrackMyRMA only adds files there, it never changes or deletes them.</p>
      {!w.zohoConnected && <div className="formerror">Connect Zoho first (Zoho &amp; care packs tab). The grant needs WorkDrive.files.CREATE and WorkDrive.files.READ.</div>}
      <div className="fields" style={{ marginTop: 8 }}>
        <Field label="WorkDrive folder" className="wide" hint="Open the folder in Zoho WorkDrive (My Folders or a Team Folder you can edit), copy the address from the browser and paste it here. The TrackMyRMA Backup folder is made inside it.">
          <input type="text" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="https://workdrive.zoho.in/…/folders/…" />
        </Field>
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        {w.on ? <>
          <span className="pill ok">On</span>
          <button type="button" className="btn ghost small" disabled={!!busy} onClick={() => save(true)}>Save folder</button>
          <button type="button" className="btn zoho small" disabled={!!busy} onClick={runNow}>{busy === 'run' ? 'Backing up…' : 'Back up now'}</button>
          <button type="button" className="btn ghost small" disabled={!!busy} onClick={() => save(false)}>Turn off</button>
        </> : <button type="button" className="btn zoho small" disabled={!!busy || !folder.trim()} onClick={() => save(true)}>{busy === 'save' ? 'Saving…' : 'Turn on WorkDrive backup'}</button>}
      </div>
      {last?.full && <div className="formerror" style={{ marginTop: 8 }}><b>Your Zoho WorkDrive storage is full.</b> The backup is paused until more space is bought (Zoho WorkDrive → Admin Console → Storage). Admins get an email once a day while it stays full. Everything waiting is copied automatically on the next run after that.</div>}
      {last && <p className={`small ${last.ok ? 'muted' : 'err-text'}`} style={{ marginTop: 8 }}>
        Last run {fmtMs(last.at, true)} ({last.how}{last.by ? `, ${last.by}` : ''}): {last.ok
          ? `${last.dataZip ? 'data ZIP saved, ' : ''}${last.uploaded ? `${last.uploaded} file${last.uploaded === 1 ? '' : 's'} copied` : 'nothing new to copy'}${last.pending ? `, ${last.pending} still to copy` : ''}.`
          : last.error}
        {last.ok && <><br />{last.dataAt ? `Today's data ZIP: saved ${fmtMs(last.dataAt, true)}. ` : ''}{last.total != null ? `Photos/PDFs/files in WorkDrive: ${last.inDrive} of ${last.total}.` : ''}
          {last.weekly ? ` Weekly full ${last.weekly.day}: ${last.weekly.done ? 'complete' : `${last.weekly.left} left`}.` : ''}{last.missing ? ` ${last.missing} file(s) could not be read; they are tried again next run.` : ''}</>}</p>}
    </section>
  );
}

function BackupPanel({ user, f, set, errors }) {
  const toast = useToast();
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState('');
  const [step, setStep] = useState('');
  const [photos, setPhotos] = useState(true);
  const [pdfs, setPdfs] = useState(true);
  const load = () => get('/api/backup').then(setSt).catch(() => {});
  useEffect(() => { load(); }, []);
  async function emailNow() {
    setBusy('email');
    try { const r = await post('/api/backup/email', {}); toast(`Backup emailed to ${r.to.join(', ')}`); load(); }
    catch (e) { toast(e.data?.error || e.message); load(); } finally { setBusy(''); }
  }
  async function download() {
    setBusy('download');
    try {
      const r = await buildBackupZip({ dataUrl: '/api/backup/data', fileUrl: (kind, id) => `/api/backup/${kind}/${encodeURIComponent(id)}`, photos, pdfs, onStep: setStep });
      downloadBlob(r.blob, `${user.company.code}_full_backup_${todayISO()}.zip`);
      toast(r.missing.length ? `Downloaded; ${r.missing.length} file(s) could not be read` : 'Full backup downloaded');
      load();
    } catch (e) { toast(e.message); } finally { setBusy(''); setStep(''); }
  }
  const last = st?.last;
  const mb = (n) => `${(n / 1048576).toFixed(n < 1048576 ? 2 : 1)} MB`;
  return (
    <section className="panel" id="backups">
      <h2>Backups</h2>
      <div className="stack">
        <div className="backup-last">
          {last
            ? last.ok
              ? <p><b>Last backup:</b> {fmtMs(last.at, true)} · {mb(last.size)} · emailed to {last.to.join(', ')}{last.stored ? ' · copy kept in cloud storage' : ''}</p>
              : <p className="warntext"><b>Last backup failed</b> {fmtMs(last.at, true)}: {last.error}</p>
            : <p className="muted">No backup emailed yet.</p>}
          {st?.lastDownload && <p className="muted small">Last full download: {fmtMs(st.lastDownload.at, true)} by {st.lastDownload.by}</p>}
        </div>
        <div className="fields">
          <Field label="Email a data backup to Admins" error={errors.backup_email} hint="A ZIP of all your data (opens in Excel), sent at 9 am IST">
            <select value={f.backup_email} onChange={set('backup_email')}>
              <option value="weekly">Every Monday</option>
              <option value="daily">Every day</option>
              <option value="off">Off</option>
            </select>
          </Field>
          <Field label="Also send backups to" error={errors.backup_extra_to} hint="Optional, separate with commas"><input type="text" value={f.backup_extra_to} onChange={set('backup_extra_to')} /></Field>
        </div>
        <div className="row wrap">
          <button type="button" className="btn ghost small" disabled={!!busy} onClick={emailNow}><Icon name="mail" size={16} /> {busy === 'email' ? 'Sending…' : `Email me a backup now (${user.email})`}</button>
          <button type="button" className="btn ghost small" disabled={!!busy} onClick={download}><Icon name="download" size={16} /> {busy === 'download' ? 'Working…' : 'Download full backup'}</button>
          <label className="check small"><input type="checkbox" checked={photos} disabled={!!busy} onChange={(e) => setPhotos(e.target.checked)} />Include photos</label>
          <label className="check small"><input type="checkbox" checked={pdfs} disabled={!!busy} onChange={(e) => setPdfs(e.target.checked)} />Include PDFs</label>
        </div>
        {step && <p className="small" role="status">{step}</p>}
        <p className="muted small">Emailed backups have every RMA, customer, care pack, batch and setting, but not photos or PDFs; the full download includes them (PDFs: RMA PDFs and challans, care pack OEM invoices, OEM batch challans). Zoho keys and passwords are never included.</p>
      </div>
    </section>
  );
}

// Privacy & data: the switch that lets TrackMyRMA support download this company's data (24 hours, off by default),
// and the list of every copy made of the data: backups (emailed, downloaded, nightly offsite) and support downloads.
const ACTIVITY = {
  support_on: ['Support access turned on', 'warn'],
  support_off: ['Support access turned off', ''],
  provider_download: ['Data downloaded by TrackMyRMA support', 'warn'],
  backup_download: ['Full backup downloaded', ''],
  backup_email: ['Data backup emailed', ''],
  offsite_data: ['Nightly encrypted backup: data', 'ok'],
  offsite_files: ['Nightly encrypted backup: photos and PDFs', 'ok'],
};
function PrivacyPanel() {
  const toast = useToast();
  const [d, setD] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => get('/api/privacy').then(setD).catch(() => {});
  useEffect(() => { load(); }, []);
  async function setAccess(hours) {
    setBusy(true);
    try { setD(await post('/api/privacy/support-access', { hours })); toast(hours ? 'Support access on for 24 hours' : 'Support access turned off'); }
    catch (e) { toast(e.message, true); } finally { setBusy(false); }
  }
  return (
    <section className="panel" id="privacy" style={{ marginTop: 16 }}>
      <h2>Privacy &amp; data</h2>
      <div className="stack">
        <div className="privacy-access">
          <div>
            <b>TrackMyRMA support access: {d?.supportUntil ? <span style={{ color: 'var(--amber)' }}>on until {fmtMs(d.supportUntil, true)}</span> : 'off'}</b>
            <p className="small muted">While it is off, TrackMyRMA support cannot download your data from their console. Turn it on only when you ask for help with your data; it switches itself off after 24 hours.</p>
          </div>
          {d?.supportUntil
            ? <button type="button" className="btn ghost small" disabled={busy} onClick={() => setAccess(0)}>Turn off now</button>
            : <button type="button" className="btn ghost small" disabled={busy || !d} onClick={() => setAccess(24)}>Allow support access for 24 hours</button>}
        </div>
        <p className="small">The list of every copy made of your data is on the <a href="/activity">Activity</a> page.</p>
        <p className="small"><a href="/privacy" target="_blank" rel="noopener">Privacy policy</a> · <a href="/terms" target="_blank" rel="noopener">Terms of service</a></p>
      </div>
    </section>
  );
}

// Every copy made of the company's data (backups, offsite copies, support downloads). Shown on the Activity page.
export function DataActivity() {
  const [d, setD] = useState(null);
  useEffect(() => { get('/api/privacy').then(setD).catch(() => setD({ items: [] })); }, []);
  return (
    <section className="panel" id="data">
      <h2>Data activity</h2>
      <div className="stack">
        <p className="small muted" style={{ marginTop: -6 }}>Every copy made of your data: your backups, the nightly encrypted backup, and any download by TrackMyRMA support.</p>
        {!d ? <p className="muted small">Loading…</p> : !d.items.length ? <p className="muted small">Nothing yet.</p> : (
          <div className="tablewrap"><table className="data">
            <thead><tr><th>When</th><th>What</th><th>By</th><th>Details</th></tr></thead>
            <tbody>
              {d.items.slice(0, 60).map((r) => {
                const [label, tone] = ACTIVITY[r.kind] || [r.kind, ''];
                return (
                  <tr key={r.id}>
                    <td className="nowrap">{fmtMs(r.at, true)}</td>
                    <td><span className={`pill ${tone}`}>{label}</span></td>
                    <td>{r.who || '—'}</td>
                    <td className="small">{r.kind === 'offsite_files' ? `${r.n} file${r.n === 1 ? '' : 's'} copied` : r.kind === 'support_on' && /^until /.test(r.detail || '') ? `Until ${fmtMs(Date.parse(r.detail.slice(6)), true)}` : r.detail || ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        )}
      </div>
    </section>
  );
}

// Switch for "Bulk RMA from photos" (zips → draft RMAs). Off hides the screens; drafts already made are kept.
export function BulkPhotosPanel({ boot, reloadBoot }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const on = boot.settings?.bulk_photos !== false;
  async function flip(next) {
    setBusy(true);
    try {
      await post('/api/settings/bulk-photos', { on: next });
      await reloadBoot();
      toast(next ? 'Bulk RMA from photos switched on' : 'Bulk RMA from photos switched off — drafts already made are kept');
    } catch (e) { toast(e.message, true); } finally { setBusy(false); }
  }
  async function flipRead(next) {
    setBusy(true);
    try {
      await post('/api/settings/config-read', { on: next });
      await reloadBoot();
      toast(next ? 'Config printouts will be read from draft photos' : 'Config printouts will not be read');
    } catch (e) { toast(e.message, true); } finally { setBusy(false); }
  }
  return (
    <section className="panel" id="bulk-photos" style={{ marginTop: 16 }}>
      <h2>Bulk RMA from photos</h2>
      <div className="stack">
        <label className="check"><input type="checkbox" checked={on} disabled={busy} onChange={(e) => flip(e.target.checked)} />
          Let people upload photo zips (one per printer, named with its serial) and turn them into draft RMAs</label>
        <label className="check"><input type="checkbox" checked={boot.settings?.config_read !== false} disabled={busy || !on} onChange={(e) => flipRead(e.target.checked)} />
          Read the printer's configuration printout in the photos (NON-RESET mileage, firmware, serial, bad dots) and fill them in on the draft</label>
        <p className="muted small">Uses an AI model on Cloudflare Workers AI. The values are only suggestions: the operator checks them before accepting the draft.</p>
        <p className="muted small">For everyone except Viewers. To switch it off for one person, untick "Bulk RMA from photos" for them in Users &amp; security. Switching it off here hides it for the whole company; drafts already made are kept and come back when you switch it on again. RMAs already accepted are normal RMAs and are not affected.</p>
      </div>
    </section>
  );
}

// ---------- Email sending: TrackMyRMA's sender or the company's own mailbox ----------
// Server details for common providers. People only fill in their email address and app password.
const MAIL_PROVIDERS = [
  { id: 'gmail', label: 'Gmail / Google Workspace', host: 'smtp.gmail.com', port: 465, security: 'ssl',
    help: 'Turn on 2-Step Verification in your Google Account, then create an app password at myaccount.google.com/apppasswords and paste it here. Your normal Gmail password will not work.' },
  { id: 'zoho_in', label: 'Zoho Mail India - your own domain', host: 'smtppro.zoho.in', port: 465, security: 'ssl',
    help: 'If two-factor login is on, create an application-specific password at accounts.zoho.in > Security > App Passwords and paste it here.' },
  { id: 'zoho_in_free', label: 'Zoho Mail India - @zohomail.in address', host: 'smtp.zoho.in', port: 465, security: 'ssl',
    help: 'If two-factor login is on, create an application-specific password at accounts.zoho.in > Security > App Passwords.' },
  { id: 'zoho_com', label: 'Zoho Mail outside India - your own domain', host: 'smtppro.zoho.com', port: 465, security: 'ssl',
    help: 'If two-factor login is on, create an application-specific password at accounts.zoho.com > Security > App Passwords.' },
  { id: 'outlook', label: 'Microsoft 365 / Outlook (work)', host: 'smtp.office365.com', port: 587, security: 'starttls',
    help: 'Your Microsoft 365 admin must allow "Authenticated SMTP" for this mailbox. Microsoft is switching this off by default from the end of December 2026, so it may stop working; your admin can turn it back on.' },
  { id: 'yahoo', label: 'Yahoo Mail', host: 'smtp.mail.yahoo.com', port: 465, security: 'ssl',
    help: 'Create an app password in Yahoo Account Security and paste it here.' },
  { id: 'godaddy', label: 'GoDaddy email', host: 'smtpout.secureserver.net', port: 465, security: 'ssl', help: 'Use your GoDaddy email address and its password.' },
  { id: 'hostinger', label: 'Hostinger email', host: 'smtp.hostinger.com', port: 465, security: 'ssl', help: 'Use your Hostinger email address and its password.' },
  { id: 'other', label: 'Other provider', host: '', port: 465, security: 'ssl', help: 'Ask your email provider for the "outgoing (SMTP) server", port and login. Port 465 uses SSL, port 587 uses STARTTLS.' },
];

export function MailSenderPanel({ user }) {
  const toast = useToast();
  const [data, reload, error] = useLoad(() => get('/api/settings/mail-sender'));
  const [f, setF] = useState(null);
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState('');
  useEffect(() => {
    if (data && !f) setF({ ...data, provider: data.provider || 'gmail', password: '', fromName: data.fromName || user.company?.name || '' });
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error && !data) return null;
  if (!data || !f) return null;
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const prov = MAIL_PROVIDERS.find((p) => p.id === f.provider) || MAIL_PROVIDERS[MAIL_PROVIDERS.length - 1];
  const pickProvider = (e) => {
    const p = MAIL_PROVIDERS.find((x) => x.id === e.target.value);
    setF({ ...f, provider: p.id, host: p.host || (p.id === 'other' ? f.host : ''), port: p.port, security: p.security });
  };
  const own = f.mode === 'own';
  async function save(mode) {
    setBusy('save'); setErrors({});
    try {
      const body = mode === 'app' ? { mode: 'app' } : { ...f, mode: 'own', port: Number(f.port), fromEmail: f.fromEmail || f.username };
      const r = await api('PUT', '/api/settings/mail-sender', body);
      setF({ ...f, ...r, password: '' });
      await reload();
      toast(mode === 'app' ? 'Emails will go out through TrackMyRMA' : 'Saved. Send a test to check it works.');
      return true;
    } catch (e) {
      if (e.fields) setErrors(e.fields);
      toast(e.message, true);
      return false;
    } finally { setBusy(''); }
  }
  async function test() {
    if (f.password || data.mode !== 'own') { if (!(await save('own'))) return; }
    setBusy('test');
    try {
      const r = await post('/api/settings/mail-sender/test');
      toast(`Test email sent to ${r.to}. Check that inbox.`);
    } catch (e) { toast(e.message, true); } finally { setBusy(''); await reload(); }
  }
  async function remove() {
    if (!confirm('Remove the saved email login? Emails will go out through TrackMyRMA again.')) return;
    setBusy('remove');
    try { const r = await del('/api/settings/mail-sender'); setF({ ...r, provider: 'gmail', password: '', fromName: user.company?.name || '' }); await reload(); toast('Email login removed'); }
    catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  const line = (r, what) => r && (
    <p className={`small ${r.ok ? 'ok-text' : 'err-text'}`} style={{ margin: 0 }}>
      {what} {fmtMs(r.at)}: {r.ok ? `worked${r.via === 'own' ? ' (your email account)' : ''}` : r.error}
    </p>
  );
  return (
    <section className="panel" id="email-sending" style={{ marginTop: 16 }}>
      <h2>Email sending</h2>
      <p className="muted small">Which mailbox TrackMyRMA sends from: OEM emails, conversion emails, customer status emails, OEM reminders and staff reminders. This is separate from how anyone logs in to TrackMyRMA. Login, invite, password-reset and backup emails always come from TrackMyRMA.</p>
      <div className="stack" role="radiogroup" aria-label="Send emails with">
        <label className="check"><input type="radio" name="mailmode" checked={!own} onChange={() => setF({ ...f, mode: 'app' })} />
          <span><b>TrackMyRMA</b> - emails show "{user.company?.name || 'Your company'} via TrackMyRMA", replies come to your company email</span></label>
        <label className="check"><input type="radio" name="mailmode" checked={own} onChange={() => setF({ ...f, mode: 'own' })} />
          <span><b>Our own email account</b> - Gmail, Zoho, Outlook or any provider. Emails come from your address and show in its Sent folder</span></label>
      </div>
      {own && (
        <form className="fields" style={{ marginTop: 12 }} onSubmit={(e) => { e.preventDefault(); save('own'); }}>
          <Field label="Email provider" className="wide"><select value={f.provider} onChange={pickProvider}>{MAIL_PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}</select></Field>
          <p className="wide muted small" style={{ margin: 0 }}>{prov.help}</p>
          <Field label="Sending mailbox" required error={errors.username} hint="The email account emails go out from (not your TrackMyRMA login)."><input type="email" value={f.username} onChange={set('username')} autoComplete="off" placeholder="rma@yourcompany.com" /></Field>
          <Field label="App password of the sending mailbox" required={!data.hasPassword} error={errors.password} hint={data.hasPassword ? 'Saved (encrypted). Leave blank to keep it. If you change the sending mailbox, enter its own app password.' : 'Made in that mailbox\'s own account. Stored encrypted, never shown again.'}>
            <input type="password" value={f.password} onChange={set('password')} autoComplete="new-password" placeholder={data.hasPassword ? '•••••••• saved' : ''} />
          </Field>
          <Field label="Name shown to recipients" error={errors.fromName}><input type="text" value={f.fromName} onChange={set('fromName')} maxLength={80} /></Field>
          <Field label="Send from address" error={errors.fromEmail} hint="Leave empty to use the sending mailbox. Another address works only if it is an alias of that same mailbox."><input type="email" value={f.fromEmail} onChange={set('fromEmail')} placeholder={f.username || 'same as sending mailbox'} /></Field>
          <details className="wide"><summary className="small">Server settings</summary>
            <div className="fields" style={{ marginTop: 8 }}>
              <Field label="Outgoing (SMTP) server" error={errors.host}><input type="text" value={f.host} onChange={(e) => setF({ ...f, host: e.target.value, provider: 'other' })} placeholder="smtp.example.com" /></Field>
              <Field label="Port" error={errors.port}><select value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value), security: Number(e.target.value) === 465 ? 'ssl' : 'starttls' })}>{[465, 587, 2525].map((p) => <option key={p} value={p}>{p}</option>)}</select></Field>
              <Field label="Security" error={errors.security}><select value={f.security} onChange={set('security')}><option value="ssl">SSL / TLS</option><option value="starttls">STARTTLS</option></select></Field>
            </div>
          </details>
          <label className="check wide"><input type="checkbox" checked={f.fallback} onChange={set('fallback')} />
            If our email account fails (wrong password, daily limit reached), send through TrackMyRMA instead so nothing gets stuck</label>
          <div className="wide row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <button className="btn primary" disabled={!!busy}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
            <button type="button" className="btn ghost" disabled={!!busy} onClick={test}><Icon name="mail" size={16} /> {busy === 'test' ? 'Sending test…' : `Send a test to ${user.email}`}</button>
            {data.hasPassword && <button type="button" className="btn danger small" disabled={!!busy} onClick={remove}>Remove saved login</button>}
          </div>
          <div className="wide stack" style={{ gap: 4 }}>
            {line(data.lastTest, 'Last test')}
            {line(data.lastSend, 'Last email')}
          </div>
        </form>
      )}
      {!own && data.mode === 'own' && (
        <div className="row" style={{ marginTop: 12 }}><button type="button" className="btn primary" disabled={!!busy} onClick={() => save('app')}>{busy === 'save' ? 'Saving…' : 'Switch to TrackMyRMA'}</button>
          <span className="muted small">Your saved login is kept, so you can switch back any time.</span></div>
      )}
    </section>
  );
}

// What the next 9 am run would send, using the saved settings.
function ReminderPreview({ pv }) {
  const staff = (pv.staffList?.items?.length || 0) + (pv.staffList?.carePack?.length || 0);
  return (
    <div className="callout" style={{ marginTop: 12, display: 'block' }}>
      <p style={{ margin: '0 0 6px' }}><b>Next run (saved settings):</b></p>
      <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
        <li>Staff list: {pv.staffList ? `${staff} item${staff === 1 ? '' : 's'}` : 'not due'}</li>
        <li>Stuck RMAs flagged to staff: {pv.stuck.length}{pv.stuck.length ? ` (${pv.stuck.slice(0, 5).map((s) => s.ticket_no).join(', ')}${pv.stuck.length > 5 ? '…' : ''})` : ''}</li>
        {pv.oemGroups.length === 0 && <li>OEM reminders: none due</li>}
        {pv.oemGroups.map((g, i) => (
          <li key={i}>OEM reminder{g.oemName ? ` to ${g.oemName}` : ''}: {g.rmas.length} RMA{g.rmas.length === 1 ? '' : 's'} ({g.rmas.slice(0, 5).map((r) => r.ticket_no).join(', ')}{g.rmas.length > 5 ? '…' : ''})
            {' '}&rarr; {g.to.length ? g.to.join(', ') : <b>no OEM address set</b>}{g.cc.length ? `, cc ${g.cc.join(', ')}` : ''}</li>
        ))}
      </ul>
      <p className="muted small" style={{ margin: '6px 0 0' }}>Save settings first if you changed any numbers.</p>
    </div>
  );
}
