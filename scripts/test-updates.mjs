// Checks that an open page moves to a new version quietly and never while something could be lost (src/update.js, public/sw.js).
// Runs with node alone: node --experimental-vm-modules scripts/test-updates.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let pass = 0; let fail = 0;
const ok = (c, name) => { if (c) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}`); } };
const SRC = readFileSync(new URL('../src/update.js', import.meta.url), 'utf8');
const ORIGIN = 'https://app.example';
const html = (js) => `<!doctype html><script type="module" crossorigin src="${js}"></script>`;
const OLD = '/assets/app-OLD.js'; const NEW = '/assets/app-NEW.js';
const el = (kind, attrs = {}) => ({ ...attrs, getAttribute: (k) => attrs[k] ?? null, closest: (sel) => (sel.split(', ').some((s) => s === kind || (kind === 'a' && s === 'a[href]')) ? el(kind, attrs) : null) });

// A pretend browser tab showing the page whose script is `mine`, while the server gives out `srv.js`.
async function tab({ mine = OLD, srv = { js: NEW }, path = '/', store = new Map() } = {}) {
  const win = new EventTarget(); const doc = new EventTarget();
  const t = { reloads: 0, now: 1e12, held: false, typedCommand: '', store, fetched: [] };
  const location = { origin: ORIGIN, pathname: path, search: '', get href() { return ORIGIN + this.pathname + this.search; }, reload() { t.reloads++; } };
  Object.assign(doc, { visibilityState: 'visible', querySelector: (s) => (s.startsWith('script') ? { src: ORIGIN + mine } : s === '.cmdrow input' ? { value: t.typedCommand } : t.held ? {} : null) });
  class Clock extends Date { static now() { return t.now; } }
  const timers = [];
  const ctx = vm.createContext({ window: win, document: doc, location, URL, Date: Clock, console,
    sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    setInterval: (f) => timers.push(f), clearInterval: () => {},
    fetch: async (u) => { t.fetched.push(u); if (srv.down) throw new Error('offline'); return { ok: !srv.status, text: async () => html(srv.js) }; } });
  const mod = new vm.SourceTextModule(SRC, { context: ctx });
  await mod.link(() => { throw new Error('update.js must not import anything'); }); await mod.evaluate();
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const send = (target, name, from) => { const e = new Event(name); if (from) Object.defineProperty(e, 'target', { value: from }); target.dispatchEvent(e); };
  Object.assign(t, {
    location, work: mod.namespace.startWork,
    link: (to) => mod.namespace.updateOnLink(to),
    press: (from) => { send(win, 'pointerdown', from); send(win, 'click', from); },
    type: () => { send(win, 'keydown', el('input')); send(win, 'input', el('input')); },
    go: (p) => { location.pathname = p; send(win, 'rma-nav'); },
    later: (min) => { t.now += min * 60000; },
    back: async () => { send(doc, 'visibilitychange'); await settle(); },
    tick: async () => { timers.forEach((f) => f()); await settle(); },
  });
  mod.namespace.watchForUpdates(); await settle();
  return t;
}
const A = (href, o = {}) => el('a', { href, ...o });

console.log('Opening the page');
let t = await tab({ mine: NEW });
ok(t.reloads === 0 && !t.link('/rma'), 'newest page: nothing happens');
ok(t.fetched[0] === '/login', 'asks for the app page, not the public front page');
t = await tab();
ok(t.reloads === 1, 'an old saved page, untouched: moves to the new version once');
const again = await tab({ store: t.store });
ok(again.reloads === 0, 'the old page came back anyway: no endless reloading');
ok((await tab({ srv: { down: true } })).reloads === 0, 'offline: stays as it is');
ok((await tab({ srv: { js: NEW, status: 500 } })).reloads === 0, 'server error page: stays as it is');
ok((await tab({ path: '/invite' })).reloads === 0, 'invite and password links are never reloaded');

console.log('Updated while someone is working');
const working = async (path = '/') => { const srv = { js: OLD }; const x = await tab({ srv, path }); x.srv = srv; x.press(el('div')); return x; };
const ship = async (x) => { x.srv.js = NEW; x.later(11); await x.tick(); };
t = await working('/rma/new'); t.type(); await ship(t); await t.back();
ok(t.reloads === 0, 'half-filled form: never reloaded');
ok(!t.link('/rma'), 'half-filled form: menu link switches screens as before');
t.go('/rma'); ok(t.link('/reports'), 'next menu link from a clean screen brings the new version');
ok(!t.link('/reports'), 'and only once');
t = await working('/rma/new'); await ship(t); await t.back();
ok(t.reloads === 0, 'form opened but still empty (camera open): not reloaded on return');
t = await working(); await ship(t); t.press(A('/rma'));
ok(t.link('/rma'), 'pressing a menu link does not count as using the screen');
t = await working(); await ship(t);
ok(!t.link('/'), 'link to the same page: nothing');
t.press(el('button')); ok(!t.link('/rma'), 'a button was pressed on this screen: waits');
t = await working(); await ship(t); t.press(A('/api/files/1')); ok(!t.link('/rma'), 'a file download was started: waits');
t = await working(); await ship(t); t.held = true; ok(!t.link('/rma'), 'a dialog or command card is open: waits');
t = await working(); await ship(t); t.typedCommand = 'RMA 43'; ok(!t.link('/rma'), 'words typed in the command box: waits');

console.log('Uploads and saves');
t = await working(); await ship(t); const end = t.work(); const end2 = t.work(); end(); end();
ok(!t.link('/rma'), 'an upload is running: waits');
t.go('/reports'); end2(); t.later(1); ok(!t.link('/rma'), 'left the screen during the upload: that screen still waits');
t.go('/rma'); ok(t.link('/reports'), 'after it has finished, the next link updates');
t = await working(); await ship(t); t.work()(); t.later(0.05); ok(!t.link('/rma'), 'three seconds after a save: waits');
t.later(1); ok(t.link('/rma'), 'a minute after: updates');

console.log('Sign-in screen');
t = await working(); t.go('/login'); await ship(t); ok(t.reloads === 1, 'signed out and left open, nothing typed: updates');
t = await working(); t.go('/login'); t.type(); await ship(t); ok(t.reloads === 0, 'password or code being typed: not reloaded');

console.log('Service worker');
const handlers = {}; const calls = [];
let net = async () => 'page';
vm.runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), { self: { addEventListener: (n, f) => { handlers[n] = f; } }, location: { origin: ORIGIN }, URL,
  caches: { match: async (k) => `saved ${k}` }, fetch: (r, o) => { calls.push(o); return net(); } });
const open = async (p, mode = 'navigate') => { let r = null; handlers.fetch({ request: { url: ORIGIN + p, method: 'GET', mode }, respondWith: (x) => { r = x; } }); return r && await r; };
ok(await open('/') === 'page' && calls.length === 1 && calls[0]?.cache === 'no-cache', 'opening a page always asks the server for the newest copy');
net = async () => { throw new Error('offline'); };
ok(await open('/rma') === 'saved /login', 'offline: the saved app still opens');
ok(await open('/login', 'cors') === null && await open('/api/x', 'cors') === null, 'version check and data are left alone');

console.log('No message left');
const src = ['refresh.jsx', 'ui.jsx', 'styles.css'].map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')).join('');
ok(!/new version of TrackMyRMA|update-bar/i.test(src), 'the notice is gone from the app');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
