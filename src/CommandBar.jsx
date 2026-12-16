// "Bolo ya likho": speak or type a command in English, Hindi or Hinglish.
// The server (Claude) works out what is meant and returns a card. Nothing changes until Confirm is pressed,
// and Confirm uses the normal RMA endpoints, so roles and checks apply as usual.
import { useEffect, useRef, useState } from 'react';
import { api, get, post } from './api.js';
import { Icon, Link, navigate, useToast } from './ui.jsx';

const EXAMPLES = ['TEBT25370458 ka head kharab hai, RMA bana do', 'TSC pe 20 din se pending RMAs dikhao', 'RMA 43 ka OEM RMA number CH-5521 daal do', 'printer MH225340053 ki history'];
const isElectron = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent);
const BrowserSR = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;

export default function CommandBar() {
  const toast = useToast();
  const [st, setSt] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState('');
  const [card, setCard] = useState(null);
  const [rec, setRec] = useState(null); // { stop }
  const [focus, setFocus] = useState(false);
  const inputRef = useRef(null);
  const viaRef = useRef('text');

  useEffect(() => { get('/api/assist/status').then(setSt).catch(() => setSt({ on: false })); }, []);
  useEffect(() => {
    const onKey = (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); inputRef.current?.focus(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  if (!st?.on) return null;

  const voiceMode = st.stt ? 'server' : BrowserSR && !isElectron ? 'browser' : null;

  async function run(words = text, via = viaRef.current) {
    const t = String(words || '').trim();
    if (!t) { toast('Say or type a command first', true); return; }
    setBusy('think'); setCard(null);
    try {
      const c = await post('/api/assist', { text: t, via });
      if (c.kind === 'navigate') { navigate(c.path); setCard({ ...c, auto: true }); post('/api/assist/done', { id: c.logId, result: 'opened' }).catch(() => {}); }
      else setCard(c);
    } catch (e) { toast(e.message, true); } finally { setBusy(''); viaRef.current = 'text'; }
  }

  async function startVoice() {
    if (rec) { rec.stop(); return; }
    if (voiceMode === 'browser') {
      const sr = new BrowserSR();
      sr.lang = 'hi-IN'; sr.interimResults = true; sr.maxAlternatives = 1;
      let finalText = '';
      sr.onresult = (e) => { const r = Array.from(e.results).map((x) => x[0].transcript).join(' '); setText(r); finalText = r; };
      sr.onerror = (e) => { toast(e.error === 'not-allowed' ? 'Allow the microphone for this site to speak commands.' : 'Could not hear that. Try again or type.', true); };
      sr.onend = () => { setRec(null); if (finalText.trim()) { viaRef.current = 'voice'; run(finalText, 'voice'); } };
      sr.start();
      setRec({ stop: () => sr.stop() });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || '';
      const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks = [];
      mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      const timer = setTimeout(() => mr.state === 'recording' && mr.stop(), 20000);
      mr.onstop = async () => {
        clearTimeout(timer); stream.getTracks().forEach((t) => t.stop()); setRec(null);
        const blob = new Blob(chunks, { type: mr.mimeType || 'audio/webm' });
        setBusy('hear');
        try {
          const r = await api('POST', '/api/assist/stt', blob, { headers: { 'Content-Type': blob.type } });
          setText(r.text); setBusy('');
          if (r.text) run(r.text, 'voice'); else toast('Nothing was heard. Try again.', true);
        } catch (e) { setBusy(''); toast(e.message, true); }
      };
      mr.start();
      setRec({ stop: () => mr.state === 'recording' && mr.stop() });
    } catch { toast('Allow the microphone for this site to speak commands.', true); }
  }

  async function confirm() {
    setBusy('do');
    try {
      await api(card.confirm.method, card.confirm.url, card.confirm.body);
      post('/api/assist/done', { id: card.logId, result: 'confirmed' }).catch(() => {});
      toast(`${card.title}: done`);
      const path = card.path; setCard(null); setText('');
      if (path) navigate(path);
    } catch (e) { toast(e.message, true); } finally { setBusy(''); }
  }
  function openPrefill() {
    try { sessionStorage.setItem('rma-prefill', JSON.stringify(card.prefill)); } catch { /* ignore */ }
    post('/api/assist/done', { id: card.logId, result: 'form opened' }).catch(() => {});
    setCard(null); setText('');
    navigate(`/rma/new?assist=1${card.prefill?.from ? `&from=${card.prefill.from}` : ''}`);
  }

  return (
    <div className="cmdbar noprint">
      <form className="cmdrow" onSubmit={(e) => { e.preventDefault(); run(); }}>
        {voiceMode && <button type="button" className={`cmdmic${rec ? ' on' : ''}`} onClick={startVoice} aria-label={rec ? 'Stop listening' : 'Speak a command'} title={rec ? 'Stop' : 'Speak (Hindi or English)'}><Icon name="mic" size={20} /></button>}
        <input ref={inputRef} type="text" value={text} onChange={(e) => setText(e.target.value)} aria-label="Speak or type a command" onFocus={() => setFocus(true)} onBlur={() => setTimeout(() => setFocus(false), 200)}
          placeholder={rec ? 'Listening… bolo' : 'Bolo ya likho — e.g. "TEBT25370458 ka head kharab hai, RMA bana do"   (Ctrl + K)'} />
        <button className="btn primary small" disabled={!!busy}>{busy === 'think' ? 'Reading…' : busy === 'hear' ? 'Listening…' : 'Go'}</button>
      </form>
      {card && !card.auto && (
        <div className="cmdcard" role="status">
          <div className="spread"><span className="small muted">“{card.said}”</span><button type="button" className="iconbtn" aria-label="Close" onClick={() => setCard(null)}><Icon name="x" size={16} /></button></div>
          <h3 style={{ margin: '4px 0 8px' }}>{card.title}</h3>
          {card.text && <p className={card.tone === 'warn' ? 'warn-text' : ''} style={{ margin: '0 0 8px' }}>{card.text}</p>}
          {card.fields?.length > 0 && <dl className="cmdkv">{card.fields.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>}
          {card.warnings?.map((w, i) => <p key={i} className="warn-text small" style={{ margin: '4px 0' }}>{w}</p>)}
          {card.rows && (card.rows.length ? <div className="tablewrap"><table className="data"><thead><tr><th>RMA</th><th>Printer</th><th>Customer</th><th>Part</th><th>Status</th>{card.rows.some((r) => r.days !== undefined) && <th>Days</th>}</tr></thead>
            <tbody>{card.rows.map((r) => <tr key={r.id}><td><Link to={`/rma/${r.id}`} onClick={() => setCard(null)} className="mono">{r.ticket_no}</Link></td><td className="mono">{r.printer_sn}</td><td>{r.customer}</td><td>{r.part}</td><td>{r.status}</td>{r.days !== undefined && <td>{r.days}</td>}</tr>)}</tbody></table></div>
            : <p className="muted">Nothing found.</p>)}
          <div className="row end" style={{ marginTop: 10 }}>
            <button type="button" className="btn ghost small" onClick={() => setCard(null)}>Cancel</button>
            {card.kind === 'message' && card.path && <button type="button" className="btn ghost small" onClick={() => { navigate(card.path); setCard(null); }}>Open RMA</button>}
            {card.kind === 'prefill' && <button type="button" className="btn primary small" onClick={openPrefill}>{card.button}</button>}
            {card.kind === 'confirm' && <>
              <button type="button" className="btn ghost small" onClick={() => { navigate(card.path); setCard(null); }}>Open RMA</button>
              <button type="button" className="btn primary small" disabled={busy === 'do'} onClick={confirm}><Icon name="check" size={16} /> {busy === 'do' ? 'Saving…' : card.button}</button>
            </>}
          </div>
        </div>
      )}
      {!card && !text && focus && <div className="cmdhints small muted">Try: {EXAMPLES.map((x, i) => <button key={i} type="button" className="linkbtn" onClick={() => setText(x)}>{x}</button>)}</div>}
    </div>
  );
}
