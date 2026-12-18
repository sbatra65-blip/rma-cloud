import { useEffect, useState } from 'react';
import { api, downloadBlob, get, qs } from '../api.js';
import { BarChart, LineChart } from '../charts.jsx';
import { writeTable } from '../excel.js';
import { ErrorPanel, Field, Icon, Link, Skeleton, Status, ageDays, can, fmtDate, fmtMs, todayISO, useLoad, useToast } from '../ui.jsx';

const monthsAgo = (n) => {
  const d = new Date();
  d.setMonth(d.getMonth() - n);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};

function RmaListTab({ user, boot }) {
  const toast = useToast();
  const [f, setF] = useState({ from: monthsAgo(3), to: todayISO(), status: '', customer: '' });
  const [applied, setApplied] = useState(f);
  const [data, reload, error] = useLoad(() => get(`/api/rma?${qs({ ...applied, limit: 5000 })}`), [applied]);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  async function exportXlsx() {
    setBusy(true);
    try {
      const rows = data.rows;
      const blob = await writeTable({
        sheet: 'RMA Report',
        title: `${user.company.name} — RMA report`,
        subtitle: `${fmtDate(applied.from)} to ${fmtDate(applied.to)}${applied.status ? ` · ${boot.statuses.find((s) => s.value === applied.status)?.label}` : ''}${applied.customer ? ` · customer "${applied.customer}"` : ''} · ${rows.length} RMAs`,
        headers: ['Ticket', 'Status', 'Raised', 'Age (days)', 'Customer', 'City', 'Contact', 'Phone', 'PO number', 'Model', 'Serial', 'Faulty part', 'Part serial (sent)', 'Received part serial', 'Part number',
          'Failure', 'TPH mileage', 'Printer mileage', 'FW', 'Purchase date', 'OEM RMA #', 'OEM RMA date', 'OEM email sent', 'Batch', 'Dispatched to OEM',
          'Back from OEM', 'Challan', 'Dispatched to customer', 'Closed', 'Closure', 'Remarks', 'Photos in', 'Photos out', 'Imported'],
        widths: [22, 18, 12, 9, 26, 12, 16, 14, 14, 12, 18, 16, 16, 16, 14, 34, 10, 10, 10, 12, 18, 12, 16, 16, 12, 12, 14, 12, 16, 10, 24, 8, 8, 8],
        rows: rows.map((t) => [t.ticket_no, t.status_label, fmtMs(t.created_at), ageDays(t.created_at), t.customer_company, t.customer_city, t.customer_contact_name,
          t.customer_phone, t.po_number, t.printer_model, t.printer_sn, t.faulty_part, t.faulty_part_sn, t.received_part_sn, t.faulty_part_no, t.failure_description,
          t.tph_mileage, t.printer_mileage, t.fw_version, t.purchase_date, t.oem_rma_number, t.oem_rma_assign_date, t.oem_email_sent_at ? fmtMs(t.oem_email_sent_at, true) : '',
          t.batch_code, t.oem_dispatch_date, t.goods_received_date, t.challan_number, t.dispatch_to_customer_date, t.closed_at ? fmtMs(t.closed_at) : '',
          t.closure_type, [t.closure_remarks, t.part_sn_note].filter(Boolean).join(' · '), t.inbound_photos, t.outbound_photos, t.is_imported ? 'Yes' : '']),
      });
      downloadBlob(blob, `RMA_Report_${user.company.code}_${todayISO()}.xlsx`);
    } catch (e) {
      toast(e.message, true);
    } finally {
      setBusy(false);
    }
  }

  const byStatus = {};
  for (const t of data?.rows || []) byStatus[t.status] = (byStatus[t.status] || 0) + 1;

  return (
    <>
      <div className="spread" style={{ marginBottom: 10 }}>
        <p className="muted" style={{ margin: 0 }}>Filter RMAs by date raised and export every field to Excel.</p>
        <button className="btn primary" disabled={busy || !data?.rows.length} onClick={exportXlsx}><Icon name="download" size={18} /> {busy ? 'Preparing…' : 'Export to Excel'}</button>
      </div>
      <form className="panel filters inline" onSubmit={(e) => { e.preventDefault(); setApplied(f); }}>
        <Field label="Customer"><input type="search" value={f.customer} onChange={set('customer')} placeholder="Any" /></Field>
        <Field label="From"><input type="date" value={f.from} max={f.to} onChange={set('from')} /></Field>
        <Field label="To"><input type="date" value={f.to} min={f.from} onChange={set('to')} /></Field>
        <Field label="Status"><select value={f.status} onChange={set('status')}><option value="">Any</option>{boot.statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}</select></Field>
        <button className="btn ghost">Run</button>
      </form>
      {error && <ErrorPanel error={error} retry={reload} />}
      {!data ? <Skeleton rows={4} /> : (
        <>
          <div className="chips" style={{ margin: '14px 0' }}>
            <span className="chip"><b>{data.rows.length}</b>&nbsp;RMAs</span>
            {boot.statuses.filter((s) => byStatus[s.value]).map((s) => <span key={s.value} className="chip"><Status s={s.value} label={`${s.label} ${byStatus[s.value]}`} /></span>)}
          </div>
          <div className="tablewrap">
            <table className="data">
              <thead><tr><th>Ticket</th><th>Status</th><th>Customer</th><th>Model / serial</th><th>Part</th><th>OEM RMA #</th><th>Raised</th><th>Closed</th></tr></thead>
              <tbody>
                {data.rows.slice(0, 300).map((t) => (
                  <tr key={t.id}>
                    <td><Link to={`/rma/${t.id}`} className="mono">{t.ticket_no}</Link></td>
                    <td><Status s={t.status} /></td>
                    <td>{t.customer_company}</td>
                    <td>{t.printer_model}<div className="tiny muted mono">{t.printer_sn}</div></td>
                    <td>{t.faulty_part}</td>
                    <td className="mono">{t.oem_rma_number || '—'}</td>
                    <td className="nowrap">{fmtMs(t.created_at)}</td>
                    <td className="nowrap">{t.closed_at ? fmtMs(t.closed_at) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.rows.length > 300 && <p className="muted small" style={{ marginTop: 8 }}>Showing 300 of {data.rows.length} here. The Excel export has all of them.</p>}
          {data.more && <p className="warnbox" style={{ marginTop: 8 }}>More than 5000 RMAs match. Narrow the dates to export everything.</p>}
        </>
      )}
    </>
  );
}

const TABS = [['list', 'RMA list'], ['failures', 'Failures'], ['heads', 'Print heads'], ['warranty', 'Warranty'], ['customers', 'Customers'], ['conversions', 'Conversions'], ['summary', 'Monthly summary']];

export default function Reports({ user, boot }) {
  const manage = can.manage(user) || user.role === 'Admin' || user.role === 'Manager';
  const tabs = manage ? TABS : TABS.slice(0, 1);
  const fromHash = () => { const h = (window.location.hash || '').slice(1); return tabs.some(([k]) => k === h) ? h : 'list'; };
  const [tab, setTab] = useState(fromHash);
  useEffect(() => { const on = () => setTab(fromHash()); window.addEventListener('hashchange', on); return () => window.removeEventListener('hashchange', on); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const pick = (k) => { setTab(k); window.history.replaceState(null, '', `#${k}`); };
  return (
    <>
      <div className="page-head"><div><h1>Reports</h1><p className="muted">{manage ? 'RMA list, charts and Excel for each report.' : 'Filter RMAs and export to Excel.'}</p></div></div>
      {tabs.length > 1 && <div className="reptabs" role="tablist" aria-label="Reports">
        {tabs.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => pick(k)}>{l}</button>)}
      </div>}
      {tab === 'list' ? <RmaListTab user={user} boot={boot} /> : <AnalyticsTab tab={tab} user={user} />}
    </>
  );
}

const pct = (v) => (v === null || v === undefined ? '—' : `${v}%`);
const dash = (v) => (v === null || v === undefined || v === '' ? '—' : v);

function AnalyticsTab({ tab, user }) {
  const toast = useToast();
  const [f, setF] = useState({ from: monthsAgo(12), to: todayISO() });
  const [applied, setApplied] = useState(f);
  const [d, reload, error] = useLoad(() => get(`/api/reports/data?${qs(applied)}`), [applied]);
  const [busy, setBusy] = useState(false);
  const period = `${fmtDate(applied.from)} to ${fmtDate(applied.to)}`;
  async function xlsx(sheet, headers, rows, widths) {
    setBusy(true);
    try {
      const blob = await writeTable({ sheet, title: `${user.company.name} — ${sheet}`, subtitle: period, headers, rows, widths: widths || headers.map(() => 18) });
      downloadBlob(blob, `${sheet.replace(/\W+/g, '_')}_${user.company.code}_${todayISO()}.xlsx`);
    } catch (e) { toast(e.message, true); } finally { setBusy(false); }
  }
  const XL = ({ onClick }) => <button type="button" className="btn ghost small" disabled={busy || !d} onClick={onClick}><Icon name="download" size={16} /> Excel</button>;
  return (
    <>
      <form className="panel filters inline" onSubmit={(e) => { e.preventDefault(); setApplied(f); }}>
        <Field label="From"><input type="date" value={f.from} max={f.to} onChange={(e) => setF({ ...f, from: e.target.value })} /></Field>
        <Field label="To"><input type="date" value={f.to} min={f.from} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
        <button className="btn ghost">Run</button>
        <span className="muted small">RMAs raised in this period</span>
      </form>
      {error && <ErrorPanel error={error} retry={reload} />}
      {!d ? <Skeleton rows={5} /> : (
        <div style={{ marginTop: 14 }}>
          {tab === 'failures' && <Failures d={d} XL={XL} xlsx={xlsx} />}
          {tab === 'heads' && <Heads d={d} XL={XL} xlsx={xlsx} />}
          {tab === 'warranty' && <Warranty d={d} XL={XL} xlsx={xlsx} />}
          {tab === 'customers' && <Customers d={d} XL={XL} xlsx={xlsx} />}
          {tab === 'conversions' && <Conversions d={d} XL={XL} xlsx={xlsx} />}
          {tab === 'summary' && <Summary d={d} XL={XL} xlsx={xlsx} user={user} reload={reload} />}
        </div>
      )}
    </>
  );
}

function Panel({ title, sub, action, children }) {
  return (
    <section className="panel">
      <div className="spread"><div><h2 style={{ marginBottom: 2 }}>{title}</h2>{sub && <p className="muted small" style={{ margin: 0 }}>{sub}</p>}</div>{action}</div>
      <div style={{ marginTop: 8 }}>{children}</div>
    </section>
  );
}

function Failures({ d, XL, xlsx }) {
  const f = d.failures;
  const rated = f.models.filter((m) => m.rate !== null).slice(0, 10);
  return (
    <>
      <div className="chgrid">
        <Panel title="RMAs by model" sub="Top 10 in this period"><BarChart labels={f.models.slice(0, 10).map((m) => m.model)} series={[{ name: 'RMAs', data: f.models.slice(0, 10).map((m) => m.rmas) }]} horizontal /></Panel>
        <Panel title="Failure rate by model" sub={d.hasSales ? 'RMAs ÷ units sold in this period (models with 10 or more sold)' : 'Needs the sales invoices from Zoho (Standard warranty)'}>
          {rated.length ? <BarChart labels={rated.map((m) => m.model)} series={[{ name: 'Failure rate', data: rated.map((m) => m.rate) }]} fmt={(v) => `${Math.round(v * 10) / 10}%`} /> : <p className="muted small">Not enough sales read from Zoho for this period yet.</p>}
        </Panel>
        <Panel title="RMAs by part"><BarChart labels={f.parts.slice(0, 10).map((p) => p.part)} series={[{ name: 'RMAs', data: f.parts.slice(0, 10).map((p) => p.n) }]} horizontal /></Panel>
      </div>
      <Panel title="Models" action={<XL onClick={() => xlsx('Failures by model', ['Model', 'Units sold', 'RMAs', 'Failure rate %', 'Top part'], f.models.map((m) => [m.model, dash(m.sold), m.rmas, m.rate ?? '', m.topPart]), [20, 12, 10, 14, 24])} />}>
        <div className="tablewrap"><table className="data"><thead><tr><th>Model</th><th>Units sold</th><th>RMAs</th><th>Failure rate</th><th>Top part</th></tr></thead>
          <tbody>{f.models.map((m) => <tr key={m.model}><td>{m.model}</td><td>{dash(m.sold)}</td><td>{m.rmas}</td><td>{pct(m.rate)}</td><td>{m.topPart}</td></tr>)}</tbody></table></div>
      </Panel>
      <div style={{ height: 14 }} />
      <Panel title="Repeat failures" sub="Printers with 2 or more RMAs (all time) that had one in this period"
        action={<XL onClick={() => xlsx('Repeat failures', ['Serial', 'Model', 'Customer', 'RMAs', 'Parts'], f.repeats.map((r) => [r.sn, r.model, r.customer, r.n, r.parts]), [20, 14, 28, 8, 40])} />}>
        {f.repeats.length ? <div className="tablewrap"><table className="data"><thead><tr><th>Serial</th><th>Model</th><th>Customer</th><th>RMAs</th><th>Parts</th></tr></thead>
          <tbody>{f.repeats.map((r) => <tr key={r.printer_sn_norm}><td className="mono"><Link to={`/devices/${encodeURIComponent(r.sn)}`}>{r.sn}</Link></td><td>{r.model}</td><td>{r.customer}</td><td><b>{r.n}</b></td><td className="small">{r.parts}</td></tr>)}</tbody></table></div>
          : <p className="muted small">No printer had more than one RMA.</p>}
      </Panel>
    </>
  );
}

function Heads({ d, XL, xlsx }) {
  const h = d.heads;
  const limitIdx = h.hist.findIndex((b) => b.label.startsWith(`${h.limitKm}`));
  return (
    <>
      <div className="kpis"><div><span>Head claims</span><b>{h.total}</b></div><div><span>Average km at failure</span><b>{dash(h.avgKm)}</b></div><div><span>Spare heads</span><b>{h.spare}</b></div><div><span>Over {h.limitKm} km</span><b>{h.overLimit}</b></div></div>
      <div className="chgrid">
        <Panel title="Km at failure" sub={`TPH mileage on the RMA · dashed line: ${h.limitKm} km warranty limit`}>
          <BarChart labels={h.hist.map((b) => b.label)} series={[{ name: 'Heads', data: h.hist.map((b) => b.n) }]} refAt={limitIdx >= 0 ? limitIdx : undefined} refLabel={`${h.limitKm} km`} />
        </Panel>
      </div>
      <Panel title="Head claims" action={<XL onClick={() => xlsx('Print heads', ['RMA', 'Raised', 'Model', 'Serial', 'Customer', 'Km', 'Spare head', 'Cover'], h.rows.map((r) => [r.ticket_no, fmtMs(r.created_at), r.model, r.serial, r.customer, r.km ?? '', r.spare ? 'Yes' : '', r.cover]), [22, 12, 12, 18, 28, 8, 10, 12])} />}>
        <div className="tablewrap"><table className="data"><thead><tr><th>RMA</th><th>Raised</th><th>Model / serial</th><th>Customer</th><th>Km</th><th>Spare</th></tr></thead>
          <tbody>{h.rows.slice(0, 300).map((r) => <tr key={r.id}><td><Link to={`/rma/${r.id}`} className="mono">{r.ticket_no}</Link></td><td className="nowrap">{fmtMs(r.created_at)}</td><td>{r.model}<div className="tiny muted mono">{r.serial}</div></td><td>{r.customer}</td><td>{dash(r.km)}</td><td>{r.spare ? 'Yes' : ''}</td></tr>)}</tbody></table></div>
      </Panel>
    </>
  );
}

function Warranty({ d, XL, xlsx }) {
  const w = d.warranty;
  return (
    <>
      <div className="kpis"><div><span>Standard warranty</span><b>{w.standard}</b></div><div><span>Care pack</span><b>{w.carePack}</b></div><div><span>Other / not checked</span><b>{w.other}</b></div><div><span>Blocked</span><b>{w.blocked}</b></div></div>
      <div className="chgrid">
        <Panel title="RMAs by cover, per month">
          <BarChart labels={w.months.map((m) => m.label)} stacked series={[{ name: 'Standard', data: w.months.map((m) => m.standard) }, { name: 'Care pack', data: w.months.map((m) => m.care_pack), color: 'var(--ch-3)' }, { name: 'Other', data: w.months.map((m) => m.other), color: 'var(--ch-ref)' }]} />
        </Panel>
        <Panel title="Why RMAs were blocked" sub="Kept from 18 Dec 2026">
          {w.reasons.length ? <BarChart labels={w.reasons.map((r) => r.reason)} series={[{ name: 'Blocked', data: w.reasons.map((r) => r.n), color: 'var(--ch-4)' }]} horizontal /> : <p className="muted small">Nothing blocked in this period.</p>}
        </Panel>
      </div>
      <Panel title="Blocked attempts" action={<XL onClick={() => xlsx('Warranty blocked', ['When', 'Serial', 'Model', 'Part', 'Customer', 'Reason'], w.blocks.map((b) => [fmtMs(b.at, true), b.serial, b.model, b.part, b.customer, b.reason]), [18, 18, 12, 14, 28, 30])} />}>
        {w.blocks.length ? <div className="tablewrap"><table className="data"><thead><tr><th>When</th><th>Serial</th><th>Model</th><th>Part</th><th>Customer</th><th>Reason</th></tr></thead>
          <tbody>{w.blocks.map((b, i) => <tr key={i}><td className="nowrap">{fmtMs(b.at, true)}</td><td className="mono">{b.serial}</td><td>{b.model}</td><td>{b.part}</td><td>{b.customer}</td><td>{b.reason}</td></tr>)}</tbody></table></div>
          : <p className="muted small">None.</p>}
      </Panel>
    </>
  );
}

function Customers({ d, XL, xlsx }) {
  const c = d.customers;
  return (
    <>
      <div className="chgrid">
        <Panel title="Top customers by RMAs"><BarChart labels={c.slice(0, 10).map((x) => x.customer)} series={[{ name: 'RMAs', data: c.slice(0, 10).map((x) => x.rmas) }, { name: 'Open', data: c.slice(0, 10).map((x) => x.open), color: 'var(--ch-2)' }]} horizontal /></Panel>
      </div>
      <Panel title="Customers" action={<XL onClick={() => xlsx('Customers', ['Customer', 'RMAs', 'Open', 'Avg days to close'], c.map((x) => [x.customer, x.rmas, x.open, x.avgDays ?? '']), [34, 10, 10, 16])} />}>
        <div className="tablewrap"><table className="data"><thead><tr><th>Customer</th><th>RMAs</th><th>Open</th><th>Avg days to close</th></tr></thead>
          <tbody>{c.map((x) => <tr key={x.customer}><td>{x.customer}</td><td>{x.rmas}</td><td>{x.open}</td><td>{dash(x.avgDays)}</td></tr>)}</tbody></table></div>
      </Panel>
    </>
  );
}

function Conversions({ d, XL, xlsx }) {
  const c = d.conversions;
  const total = c.rows.reduce((s, x) => s + x.printers, 0);
  return (
    <>
      <div className="kpis"><div><span>Conversions</span><b>{c.rows.length}</b></div><div><span>Printers converted</span><b>{total}</b></div><div><span>Adjusted in Zoho</span><b>{c.rows.filter((x) => x.zoho_adj_status === 'adjusted').length}</b></div></div>
      <div className="chgrid">
        <Panel title="Printers converted per month"><BarChart labels={c.months.map((m) => m.label)} series={[{ name: 'Printers', data: c.months.map((m) => m.printers) }]} /></Panel>
        <Panel title="Model from → to">{c.pairs.length ? <BarChart labels={c.pairs.slice(0, 8).map((p) => p.pair)} series={[{ name: 'Printers', data: c.pairs.slice(0, 8).map((p) => p.n), color: 'var(--ch-3)' }]} horizontal /> : <p className="muted small">No conversions in this period.</p>}</Panel>
      </div>
      <Panel title="Conversions" action={<XL onClick={() => xlsx('Conversions', ['Conversion', 'Date', 'Printers', 'Parts out', 'Parts in', 'Status', 'Zoho'], c.rows.map((x) => [x.conv_no, x.done_date, x.printers, x.parts_out, x.parts_in, x.status, x.zoho_adj_status ? `${x.zoho_adj_status} (${x.zoho_adj_mode || ''})` : '']), [18, 12, 10, 10, 10, 12, 18])} />}>
        <div className="tablewrap"><table className="data"><thead><tr><th>Conversion</th><th>Date</th><th>Printers</th><th>Parts out / in</th><th>Status</th><th>Zoho</th></tr></thead>
          <tbody>{c.rows.map((x) => <tr key={x.id}><td><Link to={`/conversions/${x.id}`} className="mono">{x.conv_no}</Link></td><td>{fmtDate(x.done_date)}</td><td>{x.printers}</td><td>{x.parts_out} / {x.parts_in}</td><td>{x.status}</td><td>{dash(x.zoho_adj_status)}</td></tr>)}</tbody></table></div>
      </Panel>
    </>
  );
}

function Summary({ d, XL, xlsx, user, reload }) {
  const toast = useToast();
  const s = d.summary;
  const [on, setOn] = useState(d.monthlyMail);
  async function toggle(v) {
    try { await api('PUT', '/api/reports/settings', { monthly: v }); setOn(v); toast(v ? 'Monthly email on' : 'Monthly email off'); } catch (e) { toast(e.message, true); }
  }
  return (
    <>
      <div className="kpis"><div><span>New RMAs</span><b>{s.new}</b></div><div><span>Closed</span><b>{s.closed}</b></div><div><span>Open now</span><b>{s.openNow}</b></div><div><span>Avg days to close</span><b>{dash(s.avgDays)}</b></div></div>
      <div className="chgrid">
        <Panel title="New vs closed per month"><BarChart labels={s.months.map((m) => m.label)} series={[{ name: 'New', data: s.months.map((m) => m.new) }, { name: 'Closed', data: s.months.map((m) => m.closed) }]} /></Panel>
        <Panel title="Average days to close" sub="RMAs closed in each month"><LineChart labels={s.months.map((m) => m.label)} data={s.months.map((m) => m.avgDays)} /></Panel>
      </div>
      <Panel title="Month by month" action={<XL onClick={() => xlsx('Monthly summary', ['Month', 'New', 'Closed', 'Avg days to close'], s.months.map((m) => [m.label, m.new, m.closed, m.avgDays ?? '']), [12, 10, 10, 16])} />}>
        <div className="tablewrap"><table className="data"><thead><tr><th>Month</th><th>New</th><th>Closed</th><th>Avg days to close</th></tr></thead>
          <tbody>{s.months.map((m) => <tr key={m.month}><td>{m.label}</td><td>{m.new}</td><td>{m.closed}</td><td>{dash(m.avgDays)}</td></tr>)}</tbody></table></div>
        {user.role === 'Admin' && <label className="check" style={{ marginTop: 12 }}><input type="checkbox" checked={on} onChange={(e) => toggle(e.target.checked)} /> Email last month’s summary to the Admins and Managers on the 1st of each month</label>}
      </Panel>
    </>
  );
}
