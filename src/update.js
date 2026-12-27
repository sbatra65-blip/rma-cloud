// Moves an open page to the newest version of the app without asking and without losing anything typed.
// A page that was opened before an update (a phone app coming back, a tab the browser restored, a tab left open)
// finds out by comparing its own script with the one the server gives out now. Then:
// - nothing touched since the page opened, or an untouched sign-in screen: reload at once
// - otherwise wait, and load the next menu link in full instead of switching screens inside the old page (see Link in ui.jsx).
// Never while something is typed, chosen or pressed on the screen, a dialog or command card is open, or work is under way.
const TRIED = 'rma-updated-to';
const CHECK_GAP = 60000;       // at most one check a minute
const CHECK_EVERY = 10 * 60000;
const WRITE_PAUSE = 10000;     // uploads run one after another: a short gap is not the end
const RETRY = 10 * 60000;
const TOKEN_PAGES = ['/setup', '/invite', '/forgot-password', '/reset-password', '/signup']; // the link's token is gone after a reload

let current = '';     // this page's own script
let newer = '';       // the server's script when it differs, else ''
let touched = false;  // any press or key since the page loaded
let used = false;     // something typed, chosen or pressed on the screen that is open now
let working = 0;
let lastWork = 0;

export const scriptOf = (html) => (html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/) || html.match(/src="(\/assets\/[^"]+\.js)"/) || [])[1] || '';

// Uploads, saves and downloads call this; the returned function ends it.
export function startWork() {
  working++;
  let open = true;
  return () => { if (open) { open = false; working--; lastWork = Date.now(); } };
}
const busy = () => working > 0 || Date.now() - lastWork < WRITE_PAUSE;
const holding = () => !!document.querySelector('dialog[open], .cmdcard, .cmdmic.on') || !!document.querySelector('.cmdrow input')?.value;

// Guards against reloading over and over if the old page keeps coming back.
function claim(again) {
  try {
    const [to, at] = (sessionStorage.getItem(TRIED) || '').split('|');
    if (to === newer && !(again && Date.now() - Number(at) > RETRY)) return false;
    sessionStorage.setItem(TRIED, `${newer}|${Date.now()}`);
    return true;
  } catch { return false; }
}

// Called by Link: true = let the browser load `to` in full, which brings the new version.
export function updateOnLink(to) {
  if (!newer || used || busy() || holding()) return false;
  const u = new URL(to, location.href);
  if (u.pathname + u.search === location.pathname + location.search) return false;
  return claim(true);
}

function updateNow() {
  if (!newer || used || busy() || holding() || TOKEN_PAGES.includes(location.pathname)) return;
  if (touched && location.pathname !== '/login') return;
  if (claim(false)) location.reload();
}

export function watchForUpdates() {
  const el = document.querySelector('script[type="module"][src]');
  current = el ? new URL(el.src).pathname : '';
  if (!current) return () => {};
  let last = 0;
  const check = async () => {
    if (Date.now() - last >= CHECK_GAP) {
      last = Date.now();
      try {
        // "/login" is the app itself for everyone; "/" is the public landing page when signed out.
        const r = await fetch('/login', { cache: 'no-store', headers: { Accept: 'text/html' } });
        const s = r.ok ? scriptOf(await r.text()) : '';
        if (s) newer = s === current ? '' : s;
      } catch { /* offline */ }
    }
    updateNow();
  };
  const onVisible = () => { if (document.visibilityState === 'visible') check(); };
  const onTouch = () => { touched = true; };
  const onUse = () => { touched = true; used = true; };
  const onClick = (e) => {
    const a = e.target.closest?.('a[href]');
    if (a ? a.target === '_blank' || (a.getAttribute('href') || '').startsWith('/api/') : e.target.closest?.('button, input, select, textarea, label, summary, [role="button"], [contenteditable]')) used = true;
  };
  const onScreen = () => { used = busy(); };
  const on = [[window, 'pointerdown', onTouch], [window, 'keydown', onTouch], [window, 'click', onClick],
    [window, 'input', onUse], [window, 'change', onUse], [window, 'drop', onUse],
    [window, 'rma-nav', onScreen], [window, 'popstate', onScreen], [document, 'visibilitychange', onVisible]];
  on.forEach(([t, name, fn]) => t.addEventListener(name, fn, { capture: true, passive: true }));
  const timer = setInterval(check, CHECK_EVERY);
  check();
  return () => { clearInterval(timer); on.forEach(([t, name, fn]) => t.removeEventListener(name, fn, { capture: true })); };
}
