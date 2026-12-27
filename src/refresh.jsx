import { useEffect, useRef, useState } from 'react';
import { watchForUpdates } from './update.js';

// Keeps the installed app (Android/iPhone app and home-screen app) up to date:
// - pull down at the top of the page to reload (installed app only; browsers have their own)
// - moves to a newer version by itself, with no message, when nothing typed can be lost (update.js)
const installed = () => !!window.Capacitor || window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;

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
  const [pull, setPull] = useState(0);
  const start = useRef(null);

  useEffect(() => watchForUpdates(), []);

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
    </>
  );
}
