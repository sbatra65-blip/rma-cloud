// Automations: things TrackMyRMA does on its own (reading OEM emails, warranty checks, voice commands,
// writing conversions to Zoho, bulk photo RMAs). Each has its own switch. Admins only.
import { useEffect } from 'react';
import { DcReadPanel, DigestPanel, RepairPagePanel } from './DcRead.jsx';
import { AssistPanel, BulkPhotosPanel, OemMailPanel, WarrantyPanel, ZohoWritebackPanel } from './Settings.jsx';

export default function Automations({ boot, reloadBoot, user }) {
  useEffect(() => { const h = location.hash.slice(1); if (h) setTimeout(() => document.getElementById(h)?.scrollIntoView({ block: 'start' }), 300); }, []);
  const links = [['report', 'Daily report'], ['repair', 'Customer repair page'], ['oem', 'OEM case emails'], ['dc', 'Delivery challans → RMAs'], ['warranty', 'Standard warranty'], ['voice', 'Voice & text commands'], boot.settings?.zoho_connected && ['zoho', 'Conversions → Zoho'], ['bulk', 'Bulk RMA from photos']].filter(Boolean);
  return (
    <>
      <div className="page-head"><div><h1>Automations</h1><p className="muted">Work TrackMyRMA does for you. Each one has its own on/off switch; logs are on the Activity page.</p></div></div>
      <nav className="tabs settabs" aria-label="Automations">{links.map(([k, l]) => <a key={k} href={`#${k}`} onClick={(e) => { e.preventDefault(); document.getElementById(k)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}>{l}</a>)}</nav>
      <div id="report"><DigestPanel /></div>
      <div id="repair"><RepairPagePanel code={user?.company?.code} /></div>
      <div id="oem"><OemMailPanel /></div>
      <div id="dc"><DcReadPanel zoho={!!boot.settings?.zoho_connected} /></div>
      <div id="warranty"><WarrantyPanel /></div>
      <div id="voice"><AssistPanel /></div>
      {boot.settings?.zoho_connected && <div id="zoho"><section className="panel"><h2>Conversions → Zoho</h2><ZohoWritebackPanel /></section></div>}
      <div id="bulk"><BulkPhotosPanel boot={boot} reloadBoot={reloadBoot} /></div>
    </>
  );
}
