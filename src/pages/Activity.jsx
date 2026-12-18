// Activity: logs of what happened — copies of your data, OEM emails read, emails sent, automatic jobs. Admins only.
import { useEffect, useState } from 'react';
import { get } from '../api.js';
import { fmtMs } from '../ui.jsx';
import { DataActivity } from './Settings.jsx';
import OemEmails from './OemEmails.jsx';
import { AutoChanges } from './DcRead.jsx';

function Checks() {
  const [d, setD] = useState({});
  useEffect(() => {
    const take = (k, p) => get(p).then((v) => setD((x) => ({ ...x, [k]: v }))).catch(() => setD((x) => ({ ...x, [k]: null })));
    take('mail', '/api/settings/mail-sender'); take('oem', '/api/settings/oem-mail'); take('wr', '/api/settings/warranty'); take('voice', '/api/settings/assist');
  }, []);
  const r = (x) => (x ? (x.ok ? <span className="ok-text">OK</span> : <span className="err-text">Failed{x.error ? `: ${x.error}` : ''}</span>) : '—');
  const m = d.mail;
  return (
    <section className="panel" id="checks">
      <h2>Emails and automatic jobs</h2>
      <div className="tablewrap"><table className="data">
        <thead><tr><th>What</th><th>Last time</th><th>Result</th></tr></thead>
        <tbody>
          <tr><td>Last email sent {m?.mode === 'own' ? `from ${m.fromEmail || m.username}` : 'by TrackMyRMA'}</td><td>{m?.lastSend ? fmtMs(m.lastSend.at, true) : '—'}</td><td className="small">{r(m?.lastSend)}{m?.lastSend?.to ? ` · to ${m.lastSend.to}` : ''}</td></tr>
          <tr><td>Last test email</td><td>{m?.lastTest ? fmtMs(m.lastTest.at, true) : '—'}</td><td className="small">{r(m?.lastTest)}</td></tr>
          <tr><td>OEM case emails read</td><td>{d.oem?.last ? fmtMs(d.oem.last.at, true) : '—'}</td><td className="small">{d.oem?.last ? <>{d.oem.last.read} new, {d.oem.last.updated} RMA updates{d.oem.last.problems?.length ? <span className="err-text"> · {d.oem.last.problems.join(' ')}</span> : ''}</> : (d.oem ? (d.oem.on ? 'Not run yet' : 'Off') : '—')}</td></tr>
          <tr><td>Sales invoices read for warranty</td><td>{d.wr?.last ? fmtMs(d.wr.last.at, true) : '—'}</td><td className="small">{d.wr ? `${d.wr.register?.serials || 0} serials in the register${d.wr.last ? ` · last read ${d.wr.last.invoices} invoices` : ''}${d.wr.on ? '' : ' · checking off'}` : '—'}</td></tr>
          <tr><td>Voice &amp; text commands this month</td><td>—</td><td className="small">{d.voice ? `${d.voice.used} of ${d.voice.limit}${d.voice.on ? '' : ' · off'}` : '—'}</td></tr>
        </tbody>
      </table></div>
    </section>
  );
}

export default function Activity() {
  useEffect(() => { const h = location.hash.slice(1); if (h) setTimeout(() => document.getElementById(h)?.scrollIntoView({ block: 'start' }), 500); }, []);
  return (
    <>
      <div className="page-head"><div><h1>Activity</h1><p className="muted">What happened: OEM emails read, emails sent, automatic jobs and every copy made of your data.</p></div></div>
      <nav className="tabs settabs" aria-label="Activity">{[['checks', 'Emails & jobs'], ['oem', 'OEM case emails'], ['auto', 'Automatic changes'], ['data', 'Data activity']].map(([k, l]) => <a key={k} href={`#${k}`} onClick={(e) => { e.preventDefault(); document.getElementById(k)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}>{l}</a>)}</nav>
      <Checks />
      <OemEmails embedded />
      <AutoChanges admin />
      <DataActivity />
    </>
  );
}
