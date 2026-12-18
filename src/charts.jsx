// Small SVG charts (no library): bars (vertical or horizontal, grouped or stacked) and a line.
// Colours come from CSS variables (--ch-1 … --ch-4) so light and dark themes both work.
import { useEffect, useRef, useState } from 'react';

// Draw at the real width so text stays 11–12px on every screen.
function useWidth(fallback = 560) {
  const ref = useRef(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const set = () => setW(Math.max(260, Math.round(el.clientWidth || fallback)));
    set();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fallback]);
  return [ref, w];
}

const COLORS = ['var(--ch-1)', 'var(--ch-2)', 'var(--ch-3)', 'var(--ch-4)'];
const niceMax = (v) => {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
};
// Counts: a top that splits into 4 whole-number steps.
const intMax = (v) => {
  for (const m of [4, 8, 12, 20, 40, 60, 80, 100, 200, 400, 600, 800, 1000, 2000, 4000, 8000, 10000]) if (m >= v) return m;
  return Math.ceil(v / 4000) * 4000;
};
const allInt = (arrs) => arrs.every((a) => a.every((v) => v === null || v === undefined || Number.isInteger(v)));
const fmtN = (v, fmt) => (fmt ? fmt(v) : Number.isInteger(v) ? String(v) : v.toFixed(1));

export function Legend({ series }) {
  if (!series || series.length < 2) return null;
  return (
    <div className="ch-legend">
      {series.map((s, i) => <span key={s.name}><i style={{ background: s.color || COLORS[i] }} />{s.name}</span>)}
    </div>
  );
}

// labels: [..]; series: [{ name, data: [..], color? }]. stacked: stack the series. horizontal: bars run left to right.
// refLine: { value, label } drawn dashed (vertical charts: at a label index between bars, value = index position).
export function BarChart({ labels, series, stacked = false, horizontal = false, height = 200, fmt, refAt, refLabel, ariaLabel }) {
  const [tip, setTip] = useState(null);
  const [ref, W] = useWidth();
  const n = labels.length;
  if (!n) return <div ref={ref}><p className="muted small">No data for this period.</p></div>;
  const totals = labels.map((_, i) => (stacked ? series.reduce((s, x) => s + (x.data[i] || 0), 0) : Math.max(...series.map((x) => x.data[i] || 0))));
  const max = allInt(series.map((x) => x.data)) ? intMax(Math.max(...totals, 0)) : niceMax(Math.max(...totals, 0));
  const desc = ariaLabel || labels.map((l, i) => `${l}: ${series.map((s) => `${s.name ? `${s.name} ` : ''}${fmtN(s.data[i] || 0, fmt)}`).join(', ')}`).join('; ');
  if (horizontal) {
    const rowH = 26;
    const h = n * rowH + 8;
    const labW = Math.min(150, Math.round(W * 0.32));
    const plotW = W - labW - 40;
    return (
      <div className="ch-wrap" ref={ref}>
        <Legend series={series} />
        <svg viewBox={`0 0 ${W} ${h}`} width="100%" role="img" aria-label={desc} className="chart">
          {labels.map((l, i) => {
            let x0 = labW;
            const y = i * rowH + 4;
            return (
              <g key={l + i}>
                <text x={labW - 8} y={y + 14} textAnchor="end" className="ch-t">{String(l).length > Math.floor(labW / 6.5) ? `${String(l).slice(0, Math.floor(labW / 6.5) - 1)}…` : l}<title>{l}</title></text>
                {series.map((s, j) => {
                  const v = s.data[i] || 0;
                  const w = (v / max) * plotW;
                  const bar = <rect key={j} x={x0} y={y + (stacked ? 2 : 2 + (j * 18) / series.length)} width={Math.max(w, v ? 2 : 0)} height={stacked ? 16 : 16 / series.length} rx="3" fill={s.color || COLORS[j]}
                    onMouseEnter={() => setTip(`${l}${s.name ? ` · ${s.name}` : ''}: ${fmtN(v, fmt)}`)} onMouseLeave={() => setTip(null)} />;
                  if (stacked) x0 += w;
                  return bar;
                })}
                <text x={labW + (totals[i] / max) * plotW + 6} y={y + 14} className="ch-v">{fmtN(totals[i], fmt)}</text>
              </g>
            );
          })}
        </svg>
        <div className="ch-tip" aria-live="polite">{tip || '\u00a0'}</div>
      </div>
    );
  }
  const padL = 34; const padB = 26; const padT = 8;
  const plotW = W - padL - 8; const plotH = height - padB - padT;
  const slot = plotW / n;
  const groupW = Math.min(slot * 0.7, stacked ? 26 : 22 * series.length);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * max);
  const fit = Math.max(1, Math.floor(plotW / 52));
  const showEvery = n > fit ? Math.ceil(n / fit) : 1;
  return (
    <div className="ch-wrap" ref={ref}>
      <Legend series={series} />
      <svg viewBox={`0 0 ${W} ${height}`} width="100%" role="img" aria-label={desc} className="chart">
        {ticks.map((t) => {
          const y = padT + plotH - (t / max) * plotH;
          return <g key={t}><line x1={padL} x2={W - 8} y1={y} y2={y} className="ch-grid" /><text x={padL - 6} y={y + 4} textAnchor="end" className="ch-t">{fmtN(t, fmt)}</text></g>;
        })}
        {labels.map((l, i) => {
          const cx = padL + slot * i + slot / 2;
          let yTop = padT + plotH;
          return (
            <g key={l + i}>
              {series.map((s, j) => {
                const v = s.data[i] || 0;
                const bh = (v / max) * plotH;
                const bw = stacked ? groupW : groupW / series.length;
                const x = stacked ? cx - groupW / 2 : cx - groupW / 2 + j * bw;
                const y = stacked ? yTop - bh : padT + plotH - bh;
                if (stacked) yTop -= bh;
                return <rect key={j} x={x + 1} y={y} width={Math.max(bw - 2, 2)} height={Math.max(bh, v ? 1.5 : 0)} rx="3" fill={s.color || COLORS[j]}
                  onMouseEnter={() => setTip(`${l}${s.name ? ` · ${s.name}` : ''}: ${fmtN(v, fmt)}`)} onMouseLeave={() => setTip(null)} />;
              })}
              {i % showEvery === 0 && <text x={cx} y={height - 8} textAnchor="middle" className="ch-t">{l}</text>}
            </g>
          );
        })}
        {refAt !== undefined && refAt !== null && (() => {
          const x = padL + slot * refAt;
          return <g><line x1={x} x2={x} y1={padT} y2={padT + plotH} className="ch-ref" /><text x={x + 4} y={padT + 10} className="ch-t">{refLabel}</text></g>;
        })()}
      </svg>
      <div className="ch-tip" aria-live="polite">{tip || '\u00a0'}</div>
    </div>
  );
}

export function LineChart({ labels, data, height = 180, fmt, ariaLabel }) {
  const [tip, setTip] = useState(null);
  const [ref, W] = useWidth();
  const pts = data.map((v, i) => [i, v]).filter(([, v]) => v !== null && v !== undefined);
  if (!pts.length) return <div ref={ref}><p className="muted small">No data for this period.</p></div>;
  const padL = 34; const padB = 26; const padT = 10;
  const plotW = W - padL - 14; const plotH = height - padB - padT;
  const max = allInt([data]) ? intMax(Math.max(...pts.map(([, v]) => v))) : niceMax(Math.max(...pts.map(([, v]) => v)));
  const n = labels.length;
  const X = (i) => padL + (n === 1 ? plotW / 2 : (plotW * i) / (n - 1));
  const Y = (v) => padT + plotH - (v / max) * plotH;
  const ticks = [0, 0.5, 1].map((f) => f * max);
  const fit = Math.max(1, Math.floor(plotW / 52));
  const showEvery = n > fit ? Math.ceil(n / fit) : 1;
  return (
    <div className="ch-wrap" ref={ref}>
      <svg viewBox={`0 0 ${W} ${height}`} width="100%" role="img" aria-label={ariaLabel || labels.map((l, i) => `${l}: ${data[i] ?? '—'}`).join('; ')} className="chart">
        {ticks.map((t) => <g key={t}><line x1={padL} x2={W - 8} y1={Y(t)} y2={Y(t)} className="ch-grid" /><text x={padL - 6} y={Y(t) + 4} textAnchor="end" className="ch-t">{fmtN(t, fmt)}</text></g>)}
        <polyline fill="none" stroke="var(--ch-1)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" points={pts.map(([i, v]) => `${X(i)},${Y(v)}`).join(' ')} />
        {pts.map(([i, v]) => <circle key={i} cx={X(i)} cy={Y(v)} r="4" fill="var(--ch-1)" stroke="var(--surface)" strokeWidth="2"
          onMouseEnter={() => setTip(`${labels[i]}: ${fmtN(v, fmt)}`)} onMouseLeave={() => setTip(null)} />)}
        {labels.map((l, i) => (i % showEvery === 0 ? <text key={l + i} x={X(i)} y={height - 8} textAnchor="middle" className="ch-t">{l}</text> : null))}
      </svg>
      <div className="ch-tip" aria-live="polite">{tip || '\u00a0'}</div>
    </div>
  );
}
