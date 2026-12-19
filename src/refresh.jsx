import { useEffect, useRef, useState } from 'react';

// Keeps the installed app (Android/iPhone app and home-screen app) up to date:
// - pull down at the top of the page to reload (installed app only; browsers have their own)
// - checks for a newer version when the app comes back to the front and every 10 minutes,
//   and shows a "New version — Refresh" bar instead of reloading by itself (nothing typed is lost).
const installed = () => !!window.Capacitor || window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
const scriptOf = (html) => (html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/) || html.match(/src="(\/assets\/[^"]+\.js)"/) || [])[1] || '';

export async function reloadApp() {
  try {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();
  } catch { /* nothing cached */ }
  location.reload();
}

export default function AppRefresh() {
  const [newer, setNewer] = useState(false);
  const [pull, setPull] = useState(0);
  const start = useRef(null);
  const current = useRef('');

  useEffect(() => {
    const el = document.querySelector('script[type="module"][src]');
    current.current = el ? new URL(el.src).pathname : '';
    if (!current.current) return undefined;
    let last = 0;
    const check = async () => {
      if (Date.now() - last < 60000) return;
      last = Date.now();
      try {
        const r = await fetch('/', { cache: 'no-store', headers: { Accept: 'text/html' } });
        const s = scriptOf(await r.text());
        if (s && s !== current.current) setNewer(true);
      } catch { /* offline */ }
    };
    const onVis = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVis);
    const t = setInterval(check, 10 * 60000);
    const first = setTimeout(check, 3000); // also right after the app opens (the phone app often resumes an old page)
    return () => { document.removeEventListener('visibilitychange', onVis); clearInterval(t); clearTimeout(first); };
  }, []);

  useEffect(() => {
    if (!installed()) return undefined;
    // Never on the customer repair page: a reload there would lose photos being uploaded.
    const busy = (e) => e.target.closest?.('input, textarea, select, [contenteditable], .dialog, dialog, .no-pull, .repairpage');
    const down = (e) => { start.current = window.scrollY <= 0 && e.touches.length === 1 && !busy(e) ? e.touches[0].clientY : null; };
    const move = (e) => {
      if (start.current === null) return;
      const d = e.touches[0].clientY - start.current;
      if (d <= 0 || window.scrollY > 0) { start.current = null; setPull(0); return; }
      setPull(Math.min(d, 140));
    };
    const up = () => {
      if (start.current !== null && pull >= 90) reloadApp();
      start.current = null; setPull(0);
    };
    window.addEventListener('touchstart', down, { passive: true });
    window.addEventListener('touchmove', move, { passive: true });
    window.addEventListener('touchend', up);
    return () => { window.removeEventListener('touchstart', down); window.removeEventListener('touchmove', move); window.removeEventListener('touchend', up); };
  }, [pull]);

  return (
    <>
      {pull > 10 && (
        <div className="pull-refresh" style={{ transform: `translate(-50%, ${Math.min(pull, 90) - 40}px)` }} aria-hidden="true">
          <span style={{ transform: `rotate(${pull * 3}deg)` }}>⟳</span>{pull >= 90 ? 'Release to refresh' : 'Pull to refresh'}
        </div>
      )}
      {newer && (
        <div className="update-bar" role="status">
          <span>A new version of TrackMyRMA is ready.</span>
          <button type="button" className="btn small" onClick={reloadApp}>Refresh</button>
          <button type="button" className="linkbtn" onClick={() => setNewer(false)} aria-label="Later">Later</button>
        </div>
      )}
    </>
  );
}
