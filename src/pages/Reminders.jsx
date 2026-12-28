import { useState } from 'react';
import { get, post } from '../api.js';
import { Empty, ErrorPanel, Icon, Link, Skeleton, can, useLoad, useToast } from '../ui.jsx';

export default function Reminders({ user, onChange }) {
  const toast = useToast();
  const [data, reload, error] = useLoad(() => get('/api/reminders'));
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(() => new Set());
  const [showMarked, setShowMarked] = useState(false);
  const admin = can.admin(user) && can.manage(user);
  if (error && !data) return <ErrorPanel error={error} retry={reload} />;
  if (!data) return <Skeleton rows={5} />;
  const groups = new Map();
  for (const i of data.items) {
    const k = i.kind.replace(/\s*\(\d+ days\)$/, '');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  }
  const cpGroups = new Map();
  for (const i of data.carePack || []) {
    if (!cpGroups.has(i.kind)) cpGroups.set(i.kind, []);
    cpGroups.get(i.kind).push(i);
  }
  const toggle = (k) => setSel((p) => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const toggleAll = (list) => setSel((p) => {
    const n = new Set(p); const all = list.every((i) => n.has(i.key));
    for (const i of list) { if (all) n.delete(i.key); else n.add(i.key); }
    return n;
  });
  async function mark(state, keys = [...sel]) {
    if (!keys.length) return;
    setBusy(true);
    try {
      const r = await post('/api/reminders/mark', { keys, state });
      toast(state === 'clear' ? `${r.count} reminder${r.count === 1 ? '' : 's'} back on the list`
        : state === 'mute' ? `${r.count} reminder${r.count === 1 ? '' : 's'} turned off` : `${r.count} reminder${r.count === 1 ? '' : 's'} marked as read`);
      setSel(new Set());
      reload();
      onChange?.();
    } catch (e) {
      toast(e.message, true);
    } finally {
      setBusy(false);
    }
  }
  const pick = (i) => admin && (
    <label className="rm-pick" title="Select" onClick={(e) => e.stopPropagation()}>
      <input type="checkbox" checked={sel.has(i.key)} onChange={() => toggle(i.key)} aria-label={`Select ${i.ticket_no || i.invoice}`} />
    </label>
  );
  const head = (kind, list) => (
    <div className="spread" style={{ marginBottom: 10 }}>
      <h2>{admin && <input type="checkbox" className="rm-all" checked={list.every((i) => sel.has(i.key))} onChange={() => toggleAll(list)} aria-label={`Select all: ${kind}`} />}{kind}</h2>
      <span className="pill accent">{list.length}</span>
    </div>
  );
  const marked = data.marked || [];
  async function test() {
    setBusy(true);
    try {
      const r = await post('/api/reminders/test');
      toast(`Sent to ${r.to} (${r.items} item${r.items === 1 ? '' : 's'})`);
    } catch (e) {
      toast(e.message, true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="page-head">
        <div><h1>Reminders</h1><p className="muted">RMAs and care packs waiting for their next step. Admins and Managers get this list by email at 9 am each day.</p></div>
        {can.manage(user) && <button className="btn ghost" disabled={busy} onClick={test}><Icon name="mail" size={18} /> {busy ? 'Sending…' : 'Email me this list now'}</button>}
      </div>
      {admin && sel.size > 0 && (
        <div className="panel rm-bar">
          <b>{sel.size} selected</b>
          <button className="btn small" disabled={busy} onClick={() => mark('read')}><Icon name="check" size={16} /> Mark as read</button>
          <button className="btn ghost small" disabled={busy} onClick={() => mark('mute')}>Do not remind again</button>
          <button className="btn ghost small" disabled={busy} onClick={() => setSel(new Set())}>Clear selection</button>
          <span className="muted small">Marked reminders leave this list, the dashboard count and the reminder emails. They come back by themselves when the RMA or care pack moves to its next step.</span>
        </div>
      )}
      {!data.items.length && !cpGroups.size ? <Empty icon="check" title="All caught up">No RMA is waiting on you right now.</Empty> : (
        [...groups].map(([kind, list]) => (
          <section key={kind} className="panel">
            {head(kind, list)}
            <div className="tlist">
              {list.map((i) => (
                <div key={i.key} className={`rm-wrap${sel.has(i.key) ? ' on' : ''}`}>{pick(i)}
                <Link to={`/rma/${i.id}`} className="tcard" style={{ '--c': i.tone === 'late' ? 'var(--rust)' : 'var(--amber)' }}>
                  <div className="top"><span className="no">{i.ticket_no}</span><span className={`pill ${i.tone === 'late' ? 'bad' : 'warn'}`}>{i.age} days old</span></div>
                  <h3>{i.customer}</h3>
                  <span className="meta">{[i.model, i.serial, i.part].filter(Boolean).join(' · ')}</span>
                </Link></div>
              ))}
            </div>
          </section>
        ))
      )}
      {[...cpGroups].map(([kind, list]) => (
        <section key={kind} className="panel">
          {head(kind, list)}
          <div className="tlist">
            {list.map((i) => (
              <div key={i.key} className={`rm-wrap${sel.has(i.key) ? ' on' : ''}`}>{pick(i)}
              <Link to={`/care-packs/${i.id}`} className="tcard" style={{ '--c': i.tone === 'late' ? 'var(--rust)' : 'var(--amber)' }}>
                <div className="top"><span className="no">{i.invoice}</span>{i.tone === 'late' && <span className="pill bad">Overdue</span>}</div>
                <h3>{i.customer}</h3>
                <span className="meta">{i.detail}</span>
              </Link></div>
            ))}
          </div>
        </section>
      ))}
      {marked.length > 0 && (
        <section className="panel">
          <button type="button" className="spread rm-toggle" onClick={() => setShowMarked((v) => !v)} aria-expanded={showMarked}>
            <h2>Marked as read or turned off</h2>
            <span className="pill">{marked.length} {showMarked ? '▲' : '▼'}</span>
          </button>
          {showMarked && (
            <div className="rm-marked">
              {marked.map((i) => (
                <div key={i.key} className="rm-row">
                  <span className={`pill ${i.mark === 'mute' ? 'bad' : 'ok'}`}>{i.mark === 'mute' ? 'Do not remind' : 'Read'}</span>
                  <Link to={i.src === 'rma' ? `/rma/${i.id}` : `/care-packs/${i.id}`} className="rm-what">
                    <b>{i.ticket_no || i.invoice}</b> · {i.customer} · <span className="muted">{i.kind}</span>
                  </Link>
                  <span className="muted small">{i.markBy}, {new Date(i.markAt).toLocaleDateString('en-IN')}</span>
                  {admin && <button className="btn ghost small" disabled={busy} onClick={() => mark('clear', [i.key])}>Remind again</button>}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      <p className="muted small" style={{ marginTop: 12 }}>"Awaiting OEM RMA #" shows after {data.awaitingDays} days — change this in Company settings.</p>
    </>
  );
}
