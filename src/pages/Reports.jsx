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

const TABS = [['list', 'RMA list'], ['summary', 'Monthly summary'], ['turnaround', 'OEM turnaround'], ['ageing', 'Ageing'], ['late', 'Late from OEM'], ['failures', 'Failures'], ['heads', 'Print heads'],
  ['warranty', 'Warranty'], ['ending', 'Warranty ending'], ['renewals', 'Care pack renewals'], ['customers', 'Customers'], ['conversions', 'Conversions'], ['staff', 'Staff']];
const NOW_TABS = ['ageing', 'late', 'ending', 'renewals'];

export default function Reports({ user, boot }) {
  const manage = can.manage(user) || user.role === 'Admin' || user.role === 'Manager';
  const mods = user.company.modules || ['carepack', 'zoho', 'batches', 'import', 'reports'];
  const tabs = manage ? TABS.filter(([k]) => (k !== 'renewals' || mods.includes('carepack'))) : TABS.slice(0, 1);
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
      {tab === 'list' ? <RmaListTab user={user} boot={boot} /> : NOW_TABS.includes(tab) ? <NowTab tab={tab} user={user} key={tab} /> : <AnalyticsTab tab={tab} user={user} />}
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
          {tab === 'turnaround' && <Turnaround d={d} XL={XL} xlsx={xlsx} />}
          {tab === 'staff' && <Staff d={d} XL={XL} xlsx={xlsx} />}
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

function Turnaround({ d, XL, xlsx }) {
  const t = d.turnaround;
  return (
    <>
      <div className="chgrid">
        <Panel title="Average days at each step" sub="RMAs raised in this period">{t.steps.some((x) => x.n) ? <BarChart labels={t.steps.filter((x) => x.n).map((x) => x.step)} series={[{ name: 'Days', data: t.steps.filter((x) => x.n).map((x) => x.avg) }]} horizontal fmt={(v) => `${Math.round(v * 10) / 10} d`} /> : <p className="muted small">No RMA in this period has reached these steps yet.</p>}</Panel>
        <Panel title="Days with the OEM, by month raised" sub="From sending (or OEM RMA #) to part received"><LineChart labels={t.months.map((m) => m.label)} data={t.months.map((m) => m.avgOemDays)} /></Panel>
      </div>
      <Panel title="By OEM" sub="Your terms say the OEM may take 7–30 days"
        action={<XL onClick={() => xlsx('OEM turnaround', ['OEM', 'RMAs', 'Back from OEM', 'Avg days with OEM', 'Within 30 days %', 'Over 30 days'], t.oems.map((o) => [o.oem, o.rmas, o.done, o.avgOemDays ?? '', o.within30 ?? '', o.over30]), [24, 8, 14, 18, 16, 12])} />}>
        <div className="tablewrap"><table className="data"><thead><tr><th>OEM</th><th>RMAs</th><th>Back from OEM</th><th>Avg days with OEM</th><th>Within 30 days</th><th>Over 30 days</th></tr></thead>
          <tbody>{t.oems.map((o) => <tr key={o.oem}><td>{o.oem}</td><td>{o.rmas}</td><td>{o.done}</td><td>{dash(o.avgOemDays)}</td><td>{pct(o.within30)}</td><td>{o.over30 ? <b className="err-text">{o.over30}</b> : 0}</td></tr>)}</tbody></table></div>
      </Panel>
      <div style={{ height: 14 }} />
      <Panel title="Took more than 30 days at the OEM" action={<XL onClick={() => xlsx('OEM over 30 days', ['RMA', 'OEM', 'Model', 'Part', 'Days'], t.slow.map((x) => [x.ticket_no, x.oem, x.model, x.part, x.days]), [22, 20, 14, 16, 8])} />}>
        {t.slow.length ? <div className="tablewrap"><table className="data"><thead><tr><th>RMA</th><th>OEM</th><th>Model</th><th>Part</th><th>Days</th></tr></thead>
          <tbody>{t.slow.map((x) => <tr key={x.id}><td><Link to={`/rma/${x.id}`} className="mono">{x.ticket_no}</Link></td><td>{x.oem}</td><td>{x.model}</td><td>{x.part}</td><td><b>{x.days}</b></td></tr>)}</tbody></table></div>
          : <p className="muted small">None in this period.</p>}
      </Panel>
    </>
  );
}

function Staff({ d, XL, xlsx }) {
  const s = d.staff;
  return (
    <>
      <div className="chgrid">
        <Panel title="Work by person" sub="RMAs raised and updates made in this period">
          <BarChart labels={s.slice(0, 12).map((x) => x.name)} stacked horizontal series={[{ name: 'Raised', data: s.slice(0, 12).map((x) => x.raised) }, { name: 'Updates', data: s.slice(0, 12).map((x) => x.updates), color: 'var(--ch-3)' }]} />
        </Panel>
      </div>
      <Panel title="Staff activity" action={<XL onClick={() => xlsx('Staff activity', ['Name', 'RMAs raised', 'Updates', 'OEM emails sent', 'Closed / dispatched'], s.map((x) => [x.name, x.raised, x.updates, x.oemEmails, x.closed]), [24, 12, 10, 14, 18])} />}>
        {s.length ? <div className="tablewrap"><table className="data"><thead><tr><th>Name</th><th>RMAs raised</th><th>Updates</th><th>OEM emails sent</th><th>Closed / dispatched</th></tr></thead>
          <tbody>{s.map((x) => <tr key={x.name}><td>{x.name}</td><td>{x.raised}</td><td>{x.updates}</td><td>{x.oemEmails}</td><td>{x.closed}</td></tr>)}</tbody></table></div>
          : <p className="muted small">No activity in this period.</p>}
      </Panel>
    </>
  );
}

// Reports about today: no date range (Warranty ending and Care pack renewals take a number of days ahead).
function NowTab({ tab, user }) {
  const toast = useToast();
  const [days, setDays] = useState(60);
  const [d, reload, error] = useLoad(() => get(`/api/reports/now?days=${days}`), [days]);
  const [busy, setBusy] = useState(false);
  async function xlsx(sheet, headers, rows, widths) {
    setBusy(true);
    try {
      const blob = await writeTable({ sheet, title: `${user.company.name} — ${sheet}`, subtitle: `As on ${fmtDate(todayISO())}`, headers, rows, widths: widths || headers.map(() => 18) });
      downloadBlob(blob, `${sheet.replace(/\W+/g, '_')}_${user.company.code}_${todayISO()}.xlsx`);
    } catch (e) { toast(e.message, true); } finally { setBusy(false); }
  }
  const XL = ({ onClick }) => <button type="button" className="btn ghost small" disabled={busy || !d} onClick={onClick}><Icon name="download" size={16} /> Excel</button>;
  const ahead = ['ending', 'renewals'].includes(tab);
  return (
    <>
      {ahead && <div className="panel filters inline">
        <Field label="Ending in the next"><select value={days} onChange={(e) => setDays(Number(e.target.value))}>{[30, 60, 90, 180].map((n) => <option key={n} value={n}>{n} days</option>)}</select></Field>
        <span className="muted small">{tab === 'ending' ? 'Printers and devices sold, without a care pack — offer them one.' : 'Also shows care packs that ended in the last 30 days.'}</span>
      </div>}
      {error && <ErrorPanel error={error} retry={reload} />}
      {!d ? <Skeleton rows={5} /> : (
        <div style={{ marginTop: ahead ? 14 : 0 }}>
          {tab === 'ageing' && <Ageing a={d.ageing} XL={XL} xlsx={xlsx} />}
          {tab === 'late' && <Late l={d.late} XL={XL} xlsx={xlsx} />}
          {tab === 'ending' && <Ending e={d.ending} XL={XL} xlsx={xlsx} />}
          {tab === 'renewals' && <Renewals r={d.renewals} XL={XL} xlsx={xlsx} />}
        </div>
      )}
    </>
  );
}

function Ageing({ a, XL, xlsx }) {
  const total = a.rows.length;
  return (
    <>
      <div className="kpis"><div><span>Open RMAs</span><b>{total}</b></div><div><span>Older than 30 days</span><b>{a.buckets.slice(3).reduce((s, b) => s + b.us + b.oem, 0)}</b></div>
        <div><span>Waiting on us</span><b>{a.rows.filter((r) => !r.withOem).length}</b></div><div><span>Waiting on the OEM</span><b>{a.rows.filter((r) => r.withOem).length}</b></div></div>
      <div className="chgrid">
        <Panel title="Open RMAs by age" sub="Days since raised"><BarChart labels={a.buckets.map((b) => b.label)} stacked series={[{ name: 'Waiting on us', data: a.buckets.map((b) => b.us), color: 'var(--ch-2)' }, { name: 'Waiting on the OEM', data: a.buckets.map((b) => b.oem), color: 'var(--ch-1)' }]} /></Panel>
      </div>
      <Panel title="Oldest first" sub="Idle = days since the last change"
        action={<XL onClick={() => xlsx('Ageing', ['RMA', 'Status', 'Age (days)', 'Idle (days)', 'Waiting on', 'Customer', 'Model', 'Serial', 'Part'], a.rows.map((r) => [r.ticket_no, r.status, r.age, r.idle, r.withOem ? 'OEM' : 'Us', r.customer, r.model, r.serial, r.part]), [22, 18, 10, 10, 10, 26, 12, 18, 14])} />}>
        <div className="tablewrap"><table className="data"><thead><tr><th>RMA</th><th>Status</th><th>Age</th><th>Idle</th><th>Waiting on</th><th>Customer</th><th>Model / part</th></tr></thead>
          <tbody>{a.rows.map((r) => <tr key={r.id}><td><Link to={`/rma/${r.id}`} className="mono">{r.ticket_no}</Link></td><td><Status s={r.status} /></td><td><b>{r.age}</b></td><td>{r.idle}</td><td>{r.withOem ? 'OEM' : 'Us'}</td><td>{r.customer}</td><td>{r.model}<div className="tiny muted">{r.part}</div></td></tr>)}</tbody></table></div>
      </Panel>
    </>
  );
}

const trackLink = (via, awb) => {
  const a = encodeURIComponent(String(awb || '').replace(/\s+/g, ''));
  if (!a) return null;
  if (/fed\s*-?ex/i.test(via || '')) return `https://www.fedex.com/fedextrack/?trknbr=${a}`;
  if (/\bdhl\b/i.test(via || '')) return `https://www.dhl.com/in-en/home/tracking.html?tracking-id=${a}`;
  if (/\bups\b/i.test(via || '')) return `https://www.ups.com/track?tracknum=${a}`;
  return null;
};

function Late({ l, XL, xlsx }) {
  return (
    <>
      <div className="kpis"><div><span>Parts past expected date</span><b style={l.parts.length ? { color: 'var(--rust)' } : undefined}>{l.parts.length}</b></div><div><span>At OEM over 30 days</span><b>{l.atOem.length}</b></div><div><span>No OEM RMA # after 7 days</span><b>{l.noOemRma.length}</b></div></div>
      <Panel title="Parts on the way, past the expected date" action={<XL onClick={() => xlsx('Late parts', ['RMA', 'Customer', 'Model', 'Part', 'OEM RMA #', 'Via', 'AWB', 'Shipped', 'Expected', 'Days late'], l.parts.map((x) => [x.ticket_no, x.customer, x.model, x.part, x.oemRma, x.via, x.awb, x.shipDate, x.eta, x.daysLate]), [22, 24, 12, 14, 14, 12, 16, 12, 12, 10])} />}>
        {l.parts.length ? <div className="tablewrap"><table className="data"><thead><tr><th>RMA</th><th>Customer</th><th>Part</th><th>Courier / AWB</th><th>Expected</th><th>Days late</th></tr></thead>
          <tbody>{l.parts.map((x) => { const u = trackLink(x.via, x.awb); return <tr key={x.id}><td><Link to={`/rma/${x.id}`} className="mono">{x.ticket_no}</Link></td><td>{x.customer}</td><td>{x.model}<div className="tiny muted">{x.part}</div></td>
            <td>{x.via || '—'}{x.awb && <div className="tiny mono">{u ? <a href={u} target="_blank" rel="noreferrer">{x.awb}</a> : x.awb}</div>}</td><td>{fmtDate(x.eta)}</td><td><b className="err-text">{x.daysLate}</b></td></tr>; })}</tbody></table></div>
          : <p className="muted small">No parts are late.</p>}
      </Panel>
      <div style={{ height: 14 }} />
      <Panel title="At the OEM for more than 30 days" action={<XL onClick={() => xlsx('At OEM over 30 days', ['RMA', 'Customer', 'Model', 'Part', 'OEM RMA #', 'Sent', 'Days'], l.atOem.map((x) => [x.ticket_no, x.customer, x.model, x.part, x.oemRma, x.sent, x.days]), [22, 24, 12, 14, 14, 12, 8])} />}>
        {l.atOem.length ? <div className="tablewrap"><table className="data"><thead><tr><th>RMA</th><th>Customer</th><th>Part</th><th>OEM RMA #</th><th>Sent</th><th>Days</th></tr></thead>
          <tbody>{l.atOem.map((x) => <tr key={x.id}><td><Link to={`/rma/${x.id}`} className="mono">{x.ticket_no}</Link></td><td>{x.customer}</td><td>{x.model}<div className="tiny muted">{x.part}</div></td><td className="mono">{dash(x.oemRma)}</td><td>{fmtDate(x.sent)}</td><td><b>{x.days}</b></td></tr>)}</tbody></table></div>
          : <p className="muted small">None.</p>}
      </Panel>
      <div style={{ height: 14 }} />
      <Panel title="No OEM RMA # after 7 days">
        {l.noOemRma.length ? <div className="tablewrap"><table className="data"><thead><tr><th>RMA</th><th>Customer</th><th>Part</th><th>Age</th></tr></thead>
          <tbody>{l.noOemRma.map((x) => <tr key={x.id}><td><Link to={`/rma/${x.id}`} className="mono">{x.ticket_no}</Link></td><td>{x.customer}</td><td>{x.model}<div className="tiny muted">{x.part}</div></td><td><b>{x.age}</b></td></tr>)}</tbody></table></div>
          : <p className="muted small">None.</p>}
      </Panel>
    </>
  );
}

function Ending({ e, XL, xlsx }) {
  return (
    <>
      <div className="kpis"><div><span>Devices with warranty ending</span><b>{e.rows.length}</b></div><div><span>Customers</span><b>{e.customers.length}</b></div></div>
      <div className="chgrid">
        <Panel title="By customer">{e.customers.length ? <BarChart labels={e.customers.slice(0, 10).map((c) => c.customer)} series={[{ name: 'Devices', data: e.customers.slice(0, 10).map((c) => c.n), color: 'var(--ch-3)' }]} horizontal /> : <p className="muted small">Nothing ending in this window (or no sales invoices read from Zoho yet).</p>}</Panel>
      </div>
      <Panel title="Warranty ending — care pack opportunities" action={<XL onClick={() => xlsx('Warranty ending', ['Customer', 'Serial', 'Item', 'Invoice', 'Invoice date', 'Warranty ends', 'Days left'], e.rows.map((x) => [x.customer, x.serial, x.item, x.invoice, x.invoiceDate, x.end, x.daysLeft]), [28, 18, 30, 18, 12, 14, 10])} />}>
        {e.rows.length ? <div className="tablewrap"><table className="data"><thead><tr><th>Customer</th><th>Serial</th><th>Item</th><th>Invoice</th><th>Ends</th><th>Days left</th></tr></thead>
          <tbody>{e.rows.map((x) => <tr key={x.serial}><td>{x.customer}</td><td className="mono">{x.serial}</td><td className="small">{x.item}</td><td className="mono small">{x.invoice}</td><td className="nowrap">{fmtDate(x.end)}</td><td><b>{x.daysLeft}</b></td></tr>)}</tbody></table></div>
          : <p className="muted small">None.</p>}
      </Panel>
    </>
  );
}

function Renewals({ r, XL, xlsx }) {
  return (
    <>
      <div className="kpis"><div><span>Care packs ending</span><b>{r.rows.filter((x) => x.daysLeft >= 0).length}</b></div><div><span>Ended in the last 30 days</span><b>{r.rows.filter((x) => x.daysLeft < 0).length}</b></div></div>
      <div className="chgrid">
        <Panel title="Ending per month">{r.months.length ? <BarChart labels={r.months.map((m) => m.label)} series={[{ name: 'Care packs', data: r.months.map((m) => m.n), color: 'var(--ch-3)' }]} /> : <p className="muted small">None in this window.</p>}</Panel>
      </div>
      <Panel title="Care pack renewals" action={<XL onClick={() => xlsx('Care pack renewals', ['Customer', 'Serial', 'Model', 'Care pack', 'Invoice', 'Ends', 'Days left', 'RMAs raised'], r.rows.map((x) => [x.customer, x.serial, x.model, x.type, x.invoice, x.end, x.daysLeft, x.rmas]), [28, 18, 14, 18, 18, 12, 10, 10])} />}>
        {r.rows.length ? <div className="tablewrap"><table className="data"><thead><tr><th>Customer</th><th>Serial</th><th>Model / care pack</th><th>Ends</th><th>Days left</th><th>RMAs</th></tr></thead>
          <tbody>{r.rows.map((x) => <tr key={x.serial}><td>{x.customer}</td><td className="mono">{x.serial}</td><td>{x.model}<div className="tiny muted">{x.type}</div></td><td className="nowrap">{fmtDate(x.end)}</td><td>{x.daysLeft < 0 ? <span className="err-text">ended</span> : <b>{x.daysLeft}</b>}</td><td>{x.rmas}</td></tr>)}</tbody></table></div>
          : <p className="muted small">None.</p>}
      </Panel>
    </>
  );
}
