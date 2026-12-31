// API router. Static PWA files are served by Cloudflare's asset handler; only /api/* reaches here.
import { digestGreeting } from './digest.js';
import { assistInterpret, assistTranscribe } from './assistai.js';
import { readConfigPhoto, readLabelPhoto, serialMatches } from './configread.js';
import { Directory, ROLES, MODULES } from './directory.js';
import { Company, splitEmails } from './company.js';
import { Checker, ValidationError, checkPassword } from './validate.js';
import { companyFromToken } from './track.js';
import { BACKUP_KEEP, backupCounts, base64, buildDataZip } from './backup.js';
import { Offsite, istDay, offsiteConfig } from './offsite.js';
import { GST_PCT, PERIODS, PLANS, checkPaymentSignature, checkWebhookSignature, createOrder, onlineReady, quote } from './billing.js';
import { backupEmail, workdriveFullEmail, workdriveWeeklyEmail, offsiteAlertEmail, paymentAlertEmail, paymentReceiptEmail, accessEmail, consoleInviteEmail, inviteEmail, inviteLink, oemEmailHtml, passwordChangedEmail, customerStatusEmail, providerDigestEmail, reminderEmail, oemChaseEmail, resetEmail, sendMail, signupAlertEmail, signupEmail, htmlToText } from './mail.js';
import { smtpSend } from './smtp.js';
import { timingSafeEqual, uuid } from './crypto.js';
import defaultTemplate from './default-template.xlsx';

export { Directory, Company };

const COOKIE = '__Host-rma_sid';
const CCOOKIE = '__Host-rma_csid'; // console: a different cookie, so the two logins never mix
const MAX_PHOTO = 10 * 1024 * 1024;
const MAX_TEMPLATE = 5 * 1024 * 1024;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...extra },
  });
}
function err(status, message, more = {}) {
  return json({ error: message, ...more }, status);
}
function sessionCookie(token, name = COOKIE) {
  // No Max-Age: the cookie ends when the browser closes; the server also ends it after the idle limit.
  return `${name}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}
function clearCookie(name = COOKIE) {
  return `${name}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
}
function readCookie(request, name = COOKIE) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}
function clientInfo(request) {
  const ua = request.headers.get('User-Agent') || '';
  const device = /iPhone|iPad/.test(ua) ? 'iPhone / iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows PC' : /Linux/.test(ua) ? 'Linux' : 'Unknown device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox'
    : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const cf = request.cf || {};
  return {
    ua: `${browser} on ${device}`,
    ip: request.headers.get('CF-Connecting-IP') || 'local',
    place: [cf.city, cf.country].filter(Boolean).join(', '),
  };
}

async function checkNewPassword(password, email, field = 'password') {
  const problem = checkPassword(password, email);
  if (problem) throw new ValidationError({ [field]: problem });
  if (await isBreached(password)) throw new ValidationError({ [field]: 'This password appears in known data breaches. Choose a different one.' });
}

async function body(request, limit = 64 * 1024) {
  const text = await request.text();
  if (text.length > limit) throw new ValidationError({ _: 'Request is too large' });
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new ValidationError({ _: 'Request was not valid JSON' });
  }
}

// Password found in public breach lists? (k-anonymity: only 5 hash characters leave the server)
async function isBreached(password) {
  try {
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(password));
    const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    const res = await fetch(`https://api.pwnedpasswords.com/range/${hex.slice(0, 5)}`, { headers: { 'Add-Padding': 'true' } });
    if (!res.ok) return false;
    const suffix = hex.slice(5);
    return (await res.text()).split('\n').some((line) => line.startsWith(suffix) && Number(line.split(':')[1]) > 0);
  } catch {
    return false;
  }
}

// Check the real file type from its first bytes, not from the name.
function sniff(bytes) {
  const b = new Uint8Array(bytes.slice(0, 16));
  const ascii = (i, n) => String.fromCharCode(...b.slice(i, i + n));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && ascii(1, 3) === 'PNG') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp';
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'application/zip';
  if (ascii(0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

const dir = (env) => env.DIRECTORY.get(env.DIRECTORY.idFromName('directory'));
const company = (env, id) => env.COMPANY.get(env.COMPANY.idFromName(id));

function raise(r) {
  const { status, message, ...rest } = r.error;
  throw Object.assign(new Error(message), { status, more: rest });
}
async function dcall(env, method, args) {
  const r = await dir(env).call(method, args);
  if (r.error) raise(r);
  return r.data;
}
async function ccall(env, user, method, args) {
  const r = await company(env, user.companyId).call(method, user, args);
  if (r.error) raise(r);
  return r.data;
}
// After a conversion is saved: auto send to Zoho (when switched on for this user), or re-check an adjustment already there.
async function convAuto(env, user, saved) {
  const id = saved?.conversion?.id;
  if (!id) return saved;
  try {
    const auto = await ccall(env, user, 'convAutoRun', { id });
    if (!auto) return saved;
    return { ...(await ccall(env, user, 'convGet', { id })), auto };
  } catch (e) {
    return { ...(await ccall(env, user, 'convGet', { id }).catch(() => saved)), auto: { sent: false, error: e.message } };
  }
}

// Emails to OEMs and customers on behalf of a company: through the company's own mailbox when it has set one up
// (Company settings > Email sending), otherwise through TrackMyRMA's sender. If the own mailbox fails and the company
// allows it, the email still goes out through TrackMyRMA's sender. Returns { ok, error, via: 'own' | 'app', warning }.
const htmlEsc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function companyMail(env, companyId, msg, { companyName, noFallback = false } = {}) {
  let cfg = { mode: 'app' };
  try {
    const got = await company(env, companyId).internalCall('mailSenderSecret', {});
    cfg = got.data || { mode: 'app', problem: 'The sending mailbox settings could not be read. Try again, or check Company settings → Email sending.' };
  } catch (e) { console.error('mail cfg', e); cfg = { mode: 'app', problem: 'The sending mailbox settings could not be read. Try again.' }; }
  const record = (r) => company(env, companyId).internalCall('mailSenderResult', r).catch(() => {});
  const toText = [...(msg.to ? [].concat(msg.to) : []), ...(msg.cc || [])].join(', ');
  // A company mailbox is set up but cannot be used right now: for emails that must come from that mailbox
  // (OEM emails, noFallback), stop with the reason instead of quietly sending from TrackMyRMA's address.
  if (cfg.problem && noFallback) { await record({ ok: false, error: cfg.problem, via: 'own', to: toText }); return { ok: false, error: cfg.problem, via: 'own' }; }
  if (cfg.mode === 'own') {
    const r = await smtpSend(cfg, {
      to: [].concat(msg.to || []), cc: msg.cc || [], bcc: msg.bcc || [], replyTo: msg.replyTo && msg.replyTo !== cfg.fromEmail ? msg.replyTo : null,
      subject: msg.subject, html: msg.html, text: msg.text || htmlToText(msg.html), attachments: msg.attachments || [],
    });
    if (r.ok) { await record({ ok: true, via: 'own', to: toText }); return { ...r, via: 'own' }; }
    if (!cfg.fallback || noFallback) { await record({ ok: false, error: r.error, via: 'own', to: toText }); return { ...r, via: 'own' }; }
    const f = await sendMail(env, { ...msg, fromName: msg.fromName || cfg.fromName || companyName });
    await record({ ok: f.ok, error: `Your email account failed (${r.error}). ${f.ok ? 'Sent through TrackMyRMA instead.' : `TrackMyRMA's sender also failed: ${f.error}`}`, via: 'app', to: toText });
    return { ...f, via: 'app', warning: f.ok ? `Sent through TrackMyRMA because your email account failed: ${r.error}` : undefined };
  }
  const f = await sendMail(env, msg);
  return { ...f, via: 'app' };
}

const companyCode = (v) => String(v || '').trim().toUpperCase();
const CODE_RE = /^[A-Z0-9]{2,12}$/;

async function emailInvite(env, url, actor, data, { reset = false, companyName } = {}) {
  const mail = inviteEmail({
    appName: env.APP_NAME || 'TrackMyRMA', appUrl: url.origin, name: data.user.name, token: data.invite.token,
    days: data.invite.days, companies: [companyName || actor.companyName], invitedBy: actor.name, reset,
  });
  const sent = await sendMail(env, { to: data.user.email, ...mail });
  // The link is also shown to the Admin, so it can be shared another way if email is not set up.
  return { emailed: sent.ok, emailError: sent.ok ? null : sent.error, link: inviteLink(url.origin, data.invite.token), days: data.invite.days };
}

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method;
  const client = clientInfo(request);
  const appName = env.APP_NAME || 'TrackMyRMA';

  // Migration tool (old Windows RMA System → cloud): Bearer key, no cookie, so no cross-site risk.
  if (path.startsWith('/api/migrate/')) {
    if (env.CONSOLE_HOST && url.hostname === env.CONSOLE_HOST) return err(404, 'Not found');
    return handleMigrate(request, env, url, path, method);
  }

  // Razorpay webhook (server to server, signed): confirms payments even if the browser closed early.
  if (path === '/api/billing/webhook' && method === 'POST') {
    const text = await request.text();
    if (!(await checkWebhookSignature(env, text, request.headers.get('X-Razorpay-Signature')))) return err(400, 'Bad signature');
    let ev = {};
    try { ev = JSON.parse(text); } catch { return err(400, 'Bad JSON'); }
    const pay = ev?.payload?.payment?.entity;
    const orderId = ev?.payload?.order?.entity?.id || pay?.order_id;
    if (['order.paid', 'payment.captured'].includes(ev.event) && orderId && pay?.id) {
      try {
        const r = await dcall(env, 'billingApply', { orderId, paymentId: pay.id, via: 'webhook', plans: PLANS });
        if (!r.already) ctx.waitUntil(paymentEmails(env, await appOrigin(env, url), r));
      } catch (e) { if (e.status !== 404) throw e; }
    }
    return json({ ok: true });
  }

  // Website help page "Book service" form: posted from the company's own website (cross-site), so it is checked here
  // against that company's allowed websites instead of the same-site rule below.
  if (path === '/api/help-booking') return await helpBooking(request, env, ctx, url, method, client);

  // Block cross-site writes: every non-GET must come from this site's own pages.
  if (method !== 'GET' && method !== 'HEAD') {
    const origin = request.headers.get('Origin');
    if (!origin || origin !== url.origin) return err(403, 'Request blocked: wrong origin.');
  }

  // ---------- Console (service provider) ----------
  const onConsoleHost = !!env.CONSOLE_HOST && url.hostname === env.CONSOLE_HOST;
  if (path.startsWith('/api/console')) {
    if (env.CONSOLE_HOST && !onConsoleHost) return err(404, 'Not found');
    return handleConsole(request, env, ctx, url, path, method, client);
  }
  if (onConsoleHost) return err(404, 'Not found');

  // ---------- First-run setup ----------
  if (path === '/api/setup' && method === 'GET') return json(await dcall(env, 'needsSetup', {}));
  if (path === '/api/setup' && method === 'POST') {
    if (!(await dcall(env, 'needsSetup', {})).needsSetup) return err(409, 'This app is already set up. Log in instead.');
    const b = await body(request);
    const v = new Checker(b).text('name', { required: true, max: 80, label: 'Your name' }).email('email', { required: true })
      .text('companyName', { required: true, max: 120, label: 'Company name' }).done();
    v.companyCode = companyCode(b.companyCode);
    v.ticketPrefix = companyCode(b.ticketPrefix);
    const errs = {};
    if (!CODE_RE.test(v.companyCode)) errs.companyCode = 'Company code: 2–12 letters or numbers, e.g. INF';
    if (!/^[A-Z0-9]{2,8}$/.test(v.ticketPrefix)) errs.ticketPrefix = 'Ticket prefix: 2–8 letters or numbers, e.g. INF';
    if (b.password !== b.confirm) errs.confirm = 'Passwords do not match';
    if (Object.keys(errs).length) throw new ValidationError(errs);
    await checkNewPassword(b.password, v.email);
    return json(await dcall(env, 'setupStart', { ...v, password: b.password, ip: client.ip, origin: url.origin }));
  }

  // ---------- Finish authenticator setup (first run, invite, or login reset) ----------
  if (path === '/api/auth/enroll' && method === 'POST') {
    const b = await body(request);
    if (!/^\d{6}$/.test(String(b.code || ''))) throw new ValidationError({ code: 'Enter the 6-digit code from your authenticator app' });
    const data = await dcall(env, 'enrollFinish', { setupToken: b.setupToken, code: String(b.code).trim(), client });
    return json({ recoveryCodes: data.recoveryCodes, user: data.user, idleMinutes: data.user.idleMinutes },
      200, { 'Set-Cookie': sessionCookie(data.token) });
  }

  // ---------- Invites ----------
  if (path === '/api/auth/invite/check' && method === 'POST') {
    const b = await body(request);
    return json(await dcall(env, 'inviteCheck', { token: String(b.token || '') }));
  }
  if (path === '/api/auth/invite/accept' && method === 'POST') {
    const b = await body(request);
    const inv = await dcall(env, 'inviteCheck', { token: String(b.token || '') });
    if (b.password !== b.confirm) throw new ValidationError({ confirm: 'Passwords do not match' });
    await checkNewPassword(b.password, inv.email);
    return json(await dcall(env, 'inviteStart', { token: String(b.token), password: b.password, ip: client.ip }));
  }

  // ---------- Login ----------
  if (path === '/api/auth/login' && method === 'POST') {
    const b = await body(request);
    const v = new Checker(b).email('email', { required: true }).text('password', { required: true, max: 128, label: 'Password' }).done();
    const code = companyCode(b.companyCode);
    if (!code) throw new ValidationError({ companyCode: 'Enter your company code' });
    return json(await dcall(env, 'loginPassword', { companyCode: code, email: v.email, password: b.password, client }));
  }
  if (path === '/api/auth/login/verify' && method === 'POST') {
    const b = await body(request);
    const data = await dcall(env, 'loginVerify', {
      loginToken: b.loginToken, code: String(b.code || '').trim(), recoveryCode: b.recoveryCode,
      endOther: b.endOther === true, client, origin: url.origin,
    });
    return json({ user: data.user, endedOther: data.endedOther, idleMinutes: data.user.idleMinutes },
      200, { 'Set-Cookie': sessionCookie(data.token) });
  }

  // ---------- Customer status page (public, no login) ----------
  const tm = path.match(/^\/api\/track\/([A-Za-z0-9_-]{37,38})(\/logo)?$/);
  if (tm && method === 'GET') {
    await dcall(env, 'trackLimit', { ip: client.ip, max: 240 });
    const companyId = companyFromToken(tm[1]);
    const co = companyId && (await dcall(env, 'companyPublic', { id: companyId }));
    if (!co) return err(404, 'This status link is not valid.');
    if (tm[2]) {
      const l = (await company(env, co.id).publicCall('getLogo', {})).data;
      if (!l) return err(404, 'No logo');
      return new Response(l.bytes, { headers: { ...SECURITY_HEADERS, 'Content-Type': l.mime, 'Cache-Control': 'public, max-age=3600' } });
    }
    const r = await company(env, co.id).publicCall('trackView', { token: tm[1], companyName: co.name });
    if (r.error || !r.data) return err(404, 'This status link is not valid.');
    return json(r.data, 200, { 'Cache-Control': 'no-store' });
  }
  if (path.startsWith('/api/track/') && method === 'GET') return err(404, 'This status link is not valid.');
  if (path === '/api/track/lookup' && method === 'POST') {
    const b = await body(request);
    const no = String(b.rma || '').trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9/_-]{3,40}$/.test(no)) throw new ValidationError({ rma: 'Enter the RMA number as shown on your receipt, e.g. ABC-RMA-202611-0001' });
    await dcall(env, 'trackLimit', { ip: client.ip, max: 10 });
    const prefix = no.split('-')[0];
    for (const co of await dcall(env, 'companiesByPrefix', { prefix })) {
      const d = (await company(env, co.id).publicCall('trackLookup', { rmaNumber: no, companyId: co.id, companyName: co.name })).data;
      if (!d) continue;
      if (d.to) {
        const app = await appOrigin(env, url);
        ctx.waitUntil(companyMail(env, co.id, { to: d.to, ...customerStatusEmail({ appUrl: app, centre: d.centre, view: d.view, token: d.token, contact: d.contact, kind: 'link' }) }, { companyName: co.name }));
      }
      break;
    }
    // Same answer whether or not the RMA exists, so the form can't be used to find RMA numbers or emails.
    return json({ ok: true, message: 'If this RMA number is right and has an email address on file, we have emailed the status link to it. It can take a few minutes; check spam too.' });
  }

  // ---------- Customer repair page (public, no login): photos / one ZIP per printer → draft RMAs ----------
  if (path.startsWith('/api/repair/')) return await repairRoute(request, env, ctx, url, path, method, client);

  // ---------- Self sign-up: new company on the free trial ----------
  if (path === '/api/signup' && method === 'POST') {
    if (env.SIGNUP_OFF === '1') return err(403, 'New sign-ups are paused. Contact us to start a trial.');
    if (env.CONSOLE_HOST && url.hostname === env.CONSOLE_HOST) return err(404, 'Not found');
    const b = await body(request);
    if (b.website) return json({ ok: true, emailed: true, company: { code: '', name: '' } }); // bots fill the hidden field
    const v = new Checker(b).text('companyName', { required: true, max: 120, label: 'Company name' }).text('name', { required: true, max: 80, label: 'Your name' })
      .email('email', { required: true, label: 'Work email' }).phone('phone', { label: 'Phone' }).done();
    const code = companyCode(b.code);
    if (code && !CODE_RE.test(code)) throw new ValidationError({ code: 'Use 2–12 letters or numbers, e.g. ACME' });
    const r = await dcall(env, 'signup', { data: { name: v.companyName, code, phone: v.phone }, admin: { name: v.name, email: v.email }, ip: client.ip });
    const app = await appOrigin(env, url);
    const sent = await sendMail(env, { to: v.email, ...signupEmail({ appName, appUrl: app, name: v.name, token: r.invite.token, days: r.invite.days, company: r.company }) });
    if (!sent.ok) console.error('signup email', sent.error);
    await dcall(env, 'mailResult', { companyId: r.company.id, userId: r.user.id, email: v.email, kind: 'signup', ok: sent.ok, error: sent.error }).catch(() => {});
    ctx.waitUntil((async () => {
      for (const o of await dcall(env, 'operatorEmails', {})) {
        await sendMail(env, { to: o.email, ...signupAlertEmail({ appName, consoleUrl: consoleUrlOf(env, app), company: r.company, name: v.name, email: v.email, phone: v.phone }) });
      }
    })().catch((e) => console.error('signup alert', e)));
    const out = { ok: true, emailed: sent.ok, company: { code: r.company.code, name: r.company.name } };
    if (env.DEV_SHOW_RESET_LINK === '1' && url.hostname === 'localhost') out.devLink = `/invite#token=${encodeURIComponent(r.invite.token)}`;
    return json(out);
  }

  // ---------- Forgot / reset password ----------
  if (path === '/api/auth/forgot' && method === 'POST') {
    const b = await body(request);
    const v = new Checker(b).email('email', { required: true }).done();
    const r = await dcall(env, 'forgotStart', { companyCode: companyCode(b.companyCode), email: v.email, ip: client.ip });
    if (r) {
      const sent = await sendMail(env, { to: r.email, ...resetEmail({ appName, appUrl: url.origin, name: r.name, token: r.token, minutes: r.minutes }) });
      if (!sent.ok) console.error('reset email', sent.error);
      await dcall(env, 'mailResult', { companyId: r.companyId, userId: r.userId, email: r.email, kind: 'reset', ok: sent.ok, error: sent.error }).catch(() => {});
      if (env.DEV_SHOW_RESET_LINK === '1' && url.hostname === 'localhost') return json({ ok: true, devToken: r.token });
    }
    return json({ ok: true });
  }
  if (path === '/api/auth/reset/check' && method === 'POST') {
    const b = await body(request);
    return json(await dcall(env, 'resetCheck', { token: String(b.token || '') }));
  }
  if (path === '/api/auth/reset' && method === 'POST') {
    const b = await body(request);
    await dcall(env, 'resetCheck', { token: String(b.token || '') });
    await checkNewPassword(b.password, null);
    if (b.password !== b.confirm) throw new ValidationError({ confirm: 'Passwords do not match' });
    if (!b.recoveryCode && !/^\d{6}$/.test(String(b.code || ''))) throw new ValidationError({ code: 'Enter the 6-digit code from your authenticator app' });
    const r = await dcall(env, 'resetFinish', { token: String(b.token), password: b.password, code: String(b.code || '').trim(), recoveryCode: b.recoveryCode, client });
    ctx.waitUntil(sendMail(env, { to: r.email, ...passwordChangedEmail({ appName, appUrl: url.origin, name: r.name, how: 'reset', client }) }));
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() });
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    await dcall(env, 'logout', { token: readCookie(request) });
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() });
  }

  // ---------- Everything below needs a live session ----------
  const session = await dcall(env, 'touch', { token: readCookie(request) });
  if (!session) return err(401, 'Your session ended. Please log in again.', { code: 'session_ended' });
  const user = {
    userId: session.userId, sessionId: session.sessionId, email: session.email, name: session.name, role: session.role,
    isOwner: session.isOwner, dupOverride: session.dupOverride, bulkPhotos: session.bulkPhotos, companyId: session.companyId, companyName: session.companyName,
    companyCode: session.companyCode, ticketPrefix: session.ticketPrefix, modules: session.modules,
    plan: session.plan, access: session.access, trialStarted: session.trialStarted,
  };
  // Parts of the app the service provider has switched off for this company.
  const needs = moduleFor(path);
  if (needs && !session.modules.includes(needs)) {
    return json({ error: `${MODULE_LABEL[needs]} is not enabled for ${session.companyName}. Ask your service provider.`, code: 'module_off' }, 403,
      session.newToken ? { 'Set-Cookie': sessionCookie(session.newToken) } : {});
  }
  const withCookie = (headers = {}) => (session.newToken ? { ...headers, 'Set-Cookie': sessionCookie(session.newToken) } : headers);
  const respond = (data, status = 200) => json(data, status, withCookie());
  const raw = (data, headers) => new Response(data, { headers: withCookie({ ...SECURITY_HEADERS, ...headers }) });
  const isAdmin = user.role === 'Admin';

  // Access date passed: up to 7 days of read-only use (view, export, print). Logging out and own-login changes still work.
  const READ_ONLY_OK = ['/api/auth/logout', '/api/auth/change-password', '/api/auth/recovery-codes', '/api/session/ping', '/api/backup/email', '/api/billing/order', '/api/billing/verify', '/api/billing/failed', '/api/privacy/support-access'];
  if (user.access === 'readonly' && !['GET', 'HEAD'].includes(method) && !READ_ONLY_OK.includes(path)) {
    return json({ error: user.plan === 'trial'
      ? 'Your free trial has ended, so the app is read-only for now. You can still view, print and export. Buy a plan to keep working.'
      : 'Access has ended, so the app is read-only for now. You can still view, print and export. Renew to keep working.', code: 'read_only' }, 403, withCookie());
  }

  if (path === '/api/auth/me' && method === 'GET') {
    return respond({ user: await dcall(env, 'publicUser', { userId: user.userId }), idleMinutes: session.idleMinutes });
  }
  if (path === '/api/session/ping' && method === 'POST') return respond({ ok: true });

  if (path === '/api/auth/change-password' && method === 'POST') {
    const b = await body(request);
    const errs = {};
    if (!b.current) errs.current = 'Enter your current password';
    if (!/^\d{6}$/.test(String(b.code || ''))) errs.code = 'Enter the 6-digit code from your authenticator app';
    if (b.password !== b.confirm) errs.confirm = 'Passwords do not match';
    if (Object.keys(errs).length) throw new ValidationError(errs);
    await checkNewPassword(b.password, user.email);
    const r = await dcall(env, 'changePassword', {
      userId: user.userId, sessionId: user.sessionId, current: b.current, password: b.password, code: String(b.code).trim(), client,
    });
    ctx.waitUntil(sendMail(env, { to: r.email, ...passwordChangedEmail({ appName, appUrl: url.origin, name: r.name, how: 'change', client }) }));
    return respond({ ok: true });
  }
  if (path === '/api/auth/recovery-codes' && method === 'POST') {
    const b = await body(request);
    if (!/^\d{6}$/.test(String(b.code || ''))) throw new ValidationError({ code: 'Enter the 6-digit code from your authenticator app' });
    return respond(await dcall(env, 'newRecoveryCodes', { userId: user.userId, code: String(b.code).trim() }));
  }

  // ---------- RMA data ----------
  if (path === '/api/bootstrap' && method === 'GET') return respond(await ccall(env, user, 'bootstrap'));
  if (path === '/api/dashboard' && method === 'GET') {
    const d = await ccall(env, user, 'dashboard', { show: url.searchParams.get('show') || '' });
    const off = offsiteConfig(env);
    const sup = await company(env, user.companyId).supportStatus();
    // Facts for the privacy note: only claims that are true right now are shown.
    return respond({ ...d, privacy: { offsite: off.ready, encrypted: off.ready && off.encrypted, supportUntil: sup.until } });
  }
  { const rp = path.match(/^\/api\/rma\/(\d+)\/received-part$/);
    if (rp && method === 'POST') return respond(await ccall(env, user, 'setReceivedPart', { ...(await body(request)), id: rp[1] })); }
  if (path === '/api/rma/bulk-close' && method === 'POST') {
    const r = await ccall(env, user, 'bulkClose', await body(request));
    ctx.waitUntil(flushCustomerNotices(env, user, url));
    return respond(r);
  }
  if (path === '/api/reminders' && method === 'GET') return respond(await ccall(env, user, 'reminders', { withMarks: true }));
  if (path === '/api/reminders/mark' && method === 'POST') return respond(await ccall(env, user, 'reminderSetMark', await body(request)));

  if (path === '/api/rma' && method === 'GET') return respond(await ccall(env, user, 'listTickets', Object.fromEntries(url.searchParams)));
  if (path === '/api/rma' && method === 'POST') {
    const b = await body(request);
    const r = await ccall(env, user, 'createTicket', { ticket: b.ticket, overrideReason: b.overrideReason, addToCarePack: b.addToCarePack, headReason: b.headReason, partSnNote: b.partSnNote,
      draftId: Number(b.draftId) || undefined, draftPhotos: Array.isArray(b.draftPhotos) ? b.draftPhotos.slice(0, 5).map(String) : undefined,
      draftSkip: Array.isArray(b.draftSkip) ? b.draftSkip.slice(0, 40).map(String) : undefined });
    ctx.waitUntil(flushCustomerNotices(env, user, url));
    if (r.fromDraft?.r2Dropped?.length && env.FILES) ctx.waitUntil(Promise.all(r.fromDraft.r2Dropped.map((pid) => env.FILES.delete(`co/${user.companyId}/photo/${pid}`))));
    return respond(r);
  }
  if (path === '/api/devices' && method === 'GET') return respond(await ccall(env, user, 'searchDevices', { q: url.searchParams.get('q') }));
  if (path === '/api/devices/history' && method === 'GET') return respond(await ccall(env, user, 'deviceHistory', { sn: url.searchParams.get('sn') }));
  if (path === '/api/rma/check-duplicates' && method === 'POST') {
    const b = await body(request);
    return respond(await ccall(env, user, 'checkDuplicates', b));
  }

  let m = path.match(/^\/api\/rma\/(\d{1,12})$/);
  if (m && method === 'GET') return respond(await ccall(env, user, 'getTicket', { id: m[1] }));
  if (m && method === 'POST') {
    const b = await body(request);
    return respond(await ccall(env, user, 'updateTicket', { id: m[1], ticket: b.ticket }));
  }
  if (m && method === 'DELETE') {
    const r = await ccall(env, user, 'deleteTicket', { id: m[1] });
    if (env.FILES) for (const pid of r.r2Photos) ctx.waitUntil(env.FILES.delete(`co/${user.companyId}/photo/${pid}`));
    return respond({ ok: true });
  }

  m = path.match(/^\/api\/rma\/(\d{1,12})\/action$/);
  if (m && method === 'POST') {
    const b = await body(request);
    const r = await ccall(env, user, 'ticketAction', { id: m[1], action: String(b.action || ''), data: b.data || {} });
    ctx.waitUntil(flushCustomerNotices(env, user, url));
    return respond(r);
  }

  // ---------- Plan & billing (Admin): pay online ----------
  if (path.startsWith('/api/billing/') || path === '/api/billing') {
    if (!isAdmin) return err(403, 'Only an Admin can buy or renew the plan.');
    if (path === '/api/billing' && method === 'GET') {
      const info = await dcall(env, 'billingInfo', { companyId: user.companyId });
      const options = PLANS.flatMap((p) => Object.keys(PERIODS).map((per) => quote(p.id, per, info.credit)));
      return respond({ ...info, online: onlineReady(env), plans: PLANS, periods: PERIODS, gstPct: GST_PCT, options });
    }
    if (path === '/api/billing/order' && method === 'POST') {
      if (!onlineReady(env)) return err(503, 'Online payment is not set up yet. Use the bank / UPI details instead.');
      const b = await body(request);
      const info = await dcall(env, 'billingInfo', { companyId: user.companyId });
      const q = quote(String(b.plan || ''), String(b.period || ''), info.credit);
      if (!q) throw new ValidationError({ plan: 'Choose a plan and period' });
      const order = await createOrder(env, { amountPaise: q.total * 100, receipt: `${user.companyCode}-${Date.now().toString(36)}`.slice(0, 40),
        notes: { company: user.companyCode, plan: q.plan, period: q.period } });
      await dcall(env, 'billingCreate', { companyId: user.companyId, email: user.email, q, orderId: order.id });
      return respond({ keyId: env.RAZORPAY_KEY_ID, orderId: order.id, amount: order.amount, currency: order.currency, quote: q,
        name: env.APP_NAME || 'TrackMyRMA', description: `${q.planName} plan · ${q.periodLabel} · ${user.companyName}`, prefill: { name: user.name, email: user.email } });
    }
    if (path === '/api/billing/verify' && method === 'POST') {
      const b = await body(request);
      const orderId = String(b.razorpay_order_id || '');
      const paymentId = String(b.razorpay_payment_id || '');
      if (!(await checkPaymentSignature(env, { orderId, paymentId, signature: b.razorpay_signature }))) return err(400, 'We could not confirm this payment. If money was taken, it will be confirmed automatically within a few minutes; otherwise contact us.');
      const r = await dcall(env, 'billingApply', { orderId, paymentId, via: 'checkout', plans: PLANS });
      if (r.company.id !== user.companyId) return err(403, 'This payment belongs to another company.');
      if (!r.already) ctx.waitUntil(paymentEmails(env, await appOrigin(env, url), r));
      return respond({ ok: true, validUntil: r.company.validUntil });
    }
    if (path === '/api/billing/failed' && method === 'POST') {
      const b = await body(request);
      await dcall(env, 'billingFailed', { orderId: String(b.orderId || '') });
      return respond({ ok: true });
    }
  }

  // ---------- Backups (Admin) ----------
  if (path === '/api/backup' && method === 'GET') return respond({ ...(await ccall(env, user, 'backupStatus')), r2: !!env.FILES });
  if (path === '/api/settings/workdrive' && method === 'GET') return respond(await ccall(env, user, 'wdSettings', {}));
  if (path === '/api/settings/workdrive' && method === 'PUT') return respond(await ccall(env, user, 'wdSave', await body(request)));
  if (path === '/api/settings/workdrive/run' && method === 'POST') {
    const r = await ccall(env, user, 'wdRunNow', {});
    await workdriveAlert(env, user.companyId, r.result, url);
    return respond(r);
  }
  if (path === '/api/backup/data' && method === 'GET') {
    const data = await ccall(env, user, 'backupData', { download: true });
    return respond({ company: { name: user.companyName, code: user.companyCode }, exportedAt: new Date().toISOString(), ...data });
  }
  { const bm = path.match(/^\/api\/backup\/(photo|file)\/([A-Za-z0-9_.:-]{1,80})$/);
    if (bm && method === 'GET') {
      const f = await ccall(env, user, 'backupFile', { kind: bm[1], id: bm[2] });
      if (!f) return err(404, 'Not found');
      let b = f.bytes;
      if (f.store === 'r2') {
        const o = env.FILES ? await env.FILES.get(`co/${user.companyId}/photo/${bm[2]}`) : null;
        if (!o) return err(404, 'Photo file missing');
        b = o.body;
      }
      return raw(b, { 'Content-Type': f.mime, 'Cache-Control': 'no-store' });
    }
  }
  if (path === '/api/backup/email' && method === 'POST') {
    const r = await sendBackup(env, user, await appOrigin(env, url), [user.email], 'now');
    if (!r.ok) return respond({ error: `Backup not sent: ${r.error}` }, 502);
    return respond({ ok: true, ...r });
  }

  // Privacy & data (Admin): the support access switch and the list of every copy made of the company's data.
  if (path === '/api/privacy' && method === 'GET') return respond(await ccall(env, user, 'dataActivity'));
  if (path === '/api/privacy/support-access' && method === 'POST') return respond(await ccall(env, user, 'supportAccessSet', { hours: (await body(request)).hours }));

  // Customer status link for one RMA: get it, or email it to the customer.
  m = path.match(/^\/api\/rma\/(\d{1,12})\/track$/);
  if (m && method === 'GET') {
    const r = await ccall(env, user, 'trackLink', { id: m[1] });
    return respond({ ...r, url: `${await appOrigin(env, url)}/t/${r.token}` });
  }
  m = path.match(/^\/api\/rma\/(\d{1,12})\/track\/email$/);
  if (m && method === 'POST') {
    const b = await body(request);
    const d = await ccall(env, user, 'trackLinkMail', { id: m[1], to: b.to });
    const sent = await companyMail(env, user.companyId, { to: d.to, ...customerStatusEmail({ appUrl: await appOrigin(env, url), centre: d.centre, view: d.view, token: d.token, contact: d.contact, kind: 'link' }) }, { companyName: user.companyName });
    if (!sent.ok) return respond({ error: `Could not send: ${sent.error}` }, 502);
    return respond({ ok: true, to: d.to, via: sent.via, warning: sent.warning });
  }
  m = path.match(/^\/api\/rma\/(\d{1,12})\/excel$/);
  if (m && method === 'POST') return respond(await ccall(env, user, 'markExcel', { id: m[1] }));
  m = path.match(/^\/api\/rma\/(\d{1,12})\/email$/);
  if (m && method === 'GET') return respond(await ccall(env, user, 'emailContext', { id: m[1] }));
  if (m && method === 'POST') {
    // The browser builds the filled-in OEM Excel (with photos) and sends it here to attach.
    if (user.role === 'Viewer') return respond({ error: 'Your role can only view records.' }, 403);
    const b = await body(request, 14 * 1024 * 1024);
    const ctxData = await ccall(env, user, 'emailContext', { id: m[1] });
    const v = new Checker(b).text('subject', { required: true, max: 300, label: 'Subject' }).text('body', { required: true, max: 10000, label: 'Message' }).done();
    const to = splitEmails(b.to || ctxData.to.join(','));
    const cc = splitEmails(b.cc ?? ctxData.cc.join(','));
    const bad = [...to, ...cc].find((e) => !/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(e));
    if (!to.length) throw new ValidationError({ to: 'Enter at least one recipient' });
    if (bad) throw new ValidationError({ to: `Not a valid email: ${bad}` });
    if (to.length + cc.length > 10) throw new ValidationError({ to: 'At most 10 recipients' });
    if (typeof b.excelBase64 !== 'string' || b.excelBase64.length < 100) throw new ValidationError({ _: 'The OEM Excel file is missing. Generate it first.' });
    // The company's "always Bcc" addresses (Company settings) are added here, so every OEM email carries them.
    const bcc = ctxData.bcc.filter((e) => ![...to, ...cc].some((x) => x.toLowerCase() === e.toLowerCase()));
    const sent = await companyMail(env, user.companyId, {
      to, cc, bcc, replyTo: ctxData.replyTo, subject: v.subject, text: v.body, html: oemEmailHtml(v.body),
      attachments: [{ filename: ctxData.fileName, content: b.excelBase64 }],
    });
    if (!sent.ok) return respond({ error: sent.error }, 502);
    await ccall(env, user, 'recordOemEmail', { id: m[1], to: [...to, ...cc], bcc, via: sent.via });
    return respond({ ok: true, to, cc, bcc, via: sent.via, warning: sent.warning });
  }

  m = path.match(/^\/api\/rma\/(\d{1,12})\/challan$/);
  if (m && method === 'POST') return respond(await ccall(env, user, 'createChallan', { id: m[1] }));

  // ---------- Care Pack ----------
  if (path.startsWith('/api/carepack')) {
    const q = Object.fromEntries(url.searchParams);
    if (path === '/api/carepack' && method === 'GET') return respond(await ccall(env, user, 'cpList', q));
    if (path === '/api/carepack/registry' && method === 'GET') return respond(await ccall(env, user, 'cpRegistry', q));
    if (path === '/api/carepack/serial' && method === 'GET') return respond(await ccall(env, user, 'cpFindSerial', { sn: q.sn, loose: q.loose !== '0' }));
    if (path === '/api/carepack/customers' && method === 'GET') return respond(await ccall(env, user, 'cpCustomers', q));
    if (path === '/api/carepack/serials' && method === 'GET') return respond(await ccall(env, user, 'cpSerials', q));
    if (path === '/api/carepack/pending' && method === 'GET') return respond(await ccall(env, user, 'cpPending'));
    if (path === '/api/carepack/overrides' && method === 'GET') return respond(await ccall(env, user, 'cpOverrideLog'));
    if (path === '/api/carepack/register' && method === 'POST') return respond(await ccall(env, user, 'cpRegister', await body(request, 1024 * 1024)));
    if (path === '/api/carepack/zoho-preview' && method === 'POST') return respond(await ccall(env, user, 'cpZohoPreview', await body(request)));
    if (path === '/api/carepack/zoho-pos' && method === 'GET') return respond(await ccall(env, user, 'cpZohoPos', q));
    if (path === '/api/carepack/po-preview' && method === 'POST') return respond(await ccall(env, user, 'cpPoPreview', await body(request, 1024 * 1024)));
    if (path === '/api/carepack/po-confirm' && method === 'POST') return respond(await ccall(env, user, 'cpPoConfirm', await body(request, 1024 * 1024)));
    if (path === '/api/carepack/delete' && method === 'POST') return respond(await ccall(env, user, 'cpDelete', await body(request)));
    if (path === '/api/carepack/draft') {
      if (method === 'GET') return respond({ draft: await ccall(env, user, 'cpDraftGet') });
      if (method === 'POST') return respond(await ccall(env, user, 'cpDraftSave', { data: (await body(request, 512 * 1024)).data }));
      if (method === 'DELETE') return respond(await ccall(env, user, 'cpDraftClear'));
    }
    m = path.match(/^\/api\/carepack\/(\d{1,12})$/);
    if (m && method === 'GET') return respond(await ccall(env, user, 'cpGet', { id: m[1] }));
    m = path.match(/^\/api\/carepack\/(\d{1,12})\/po-candidates$/);
    if (m && method === 'GET') return respond(await ccall(env, user, 'cpPoCandidates', { id: m[1] }));
    m = path.match(/^\/api\/carepack\/(\d{1,12})\/(header|product|period|override|serials|oem|paid|remove)$/);
    if (m && method === 'POST') {
      const fn = { header: 'cpUpdateHeader', product: 'cpUpdateProduct', period: 'cpUpdatePeriod', override: 'cpOverride', serials: 'cpReplaceSerials', oem: 'cpOemDetails', paid: 'cpSetPaid', remove: 'cpRemoveDoc' }[m[2]];
      return respond(await ccall(env, user, fn, { ...(await body(request, 256 * 1024)), id: m[1] }));
    }
    m = path.match(/^\/api\/carepack\/(\d{1,12})\/pdf$/);
    if (m && method === 'GET') {
      const r = await ccall(env, user, 'cpGetPdf', { id: m[1] });
      return raw(r.bytes, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${r.name.replace(/"/g, '')}"`,
        'Content-Security-Policy': "default-src 'none'; object-src 'self'; frame-ancestors 'self'" });
    }
    if (m && method === 'POST') {
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > 15 * 1024 * 1024) throw new ValidationError({ file: 'PDF is larger than 15 MB' });
      if (String.fromCharCode(...new Uint8Array(bytes.slice(0, 5))) !== '%PDF-') throw new ValidationError({ file: 'Only PDF files are accepted for OEM invoices.' });
      const name = decodeURIComponent(request.headers.get('X-File-Name') || 'oem-invoice.pdf').replace(/[^\w .()-]/g, '_').slice(0, 120);
      return respond(await ccall(env, user, 'cpPutPdf', { id: m[1], name, bytes }));
    }
    return err(404, 'Not found');
  }

  // Photos
  m = path.match(/^\/api\/rma\/(\d{1,12})\/photos$/);
  if (m && method === 'POST') {
    const len = Number(request.headers.get('Content-Length') || 0);
    if (len > MAX_PHOTO) throw new ValidationError({ file: 'Photo is larger than 10 MB' });
    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength) throw new ValidationError({ file: 'Photo is empty' });
    if (bytes.byteLength > MAX_PHOTO) throw new ValidationError({ file: 'Photo is larger than 10 MB' });
    const mime = sniff(bytes);
    if (!mime || !(mime.startsWith('image/') || mime === 'application/pdf')) throw new ValidationError({ file: 'Only photos (JPG, PNG, WEBP) or PDF files can be uploaded' });
    const direction = request.headers.get('X-Direction') === 'OUTBOUND' ? 'OUTBOUND' : 'INBOUND';
    const name = decodeURIComponent(request.headers.get('X-File-Name') || 'photo').replace(/[^\w .()-]/g, '_').slice(0, 120);
    const kind = request.headers.get('X-Kind') === 'challan' ? 'challan' : undefined;
    const args = { ticketId: m[1], direction, name, mime, bytes, kind };
    if (env.FILES) {
      const id = uuid();
      const key = `co/${user.companyId}/photo/${id}`;
      await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime } });
      try {
        return respond(await ccall(env, user, 'putPhoto', { ...args, bytes: bytes.byteLength, r2Id: id }));
      } catch (e) {
        await env.FILES.delete(key);
        throw e;
      }
    }
    return respond(await ccall(env, user, 'putPhoto', args));
  }
  m = path.match(/^\/api\/photos\/([0-9a-f-]{36})$/);
  if (m && method === 'GET') {
    const r = await ccall(env, user, 'getPhoto', { id: m[1] });
    let data = r.bytes;
    if (r.meta.store === 'r2') {
      if (!env.FILES) return err(500, 'Photo storage is not connected');
      const obj = await env.FILES.get(`co/${user.companyId}/photo/${r.meta.id}`);
      if (!obj) return err(404, 'Photo not found');
      data = obj.body;
    }
    return raw(data, {
      'Content-Type': r.meta.mime,
      'Content-Disposition': `inline; filename="${r.meta.name.replace(/"/g, '')}"`,
      'Content-Security-Policy': r.meta.mime === 'application/pdf' ? "default-src 'none'; frame-ancestors 'self'" : "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox",
      'Cache-Control': 'private, max-age=3600',
    });
  }
  if (m && method === 'DELETE') {
    const r = await ccall(env, user, 'deletePhoto', { id: m[1] });
    if (r.store === 'r2' && env.FILES) ctx.waitUntil(env.FILES.delete(`co/${user.companyId}/photo/${m[1]}`));
    return respond({ ok: true });
  }

  // Bulk RMA from photo zips: drafts (see worker/drafts.js). Draft photos use the same R2 key as RMA photos,
  // so accepting a draft moves them onto the RMA without copying.
  const dropR2 = (ids) => { if (env.FILES && ids?.length) ctx.waitUntil(Promise.all(ids.map((pid) => env.FILES.delete(`co/${user.companyId}/photo/${pid}`)))); };
  if (path === '/api/drafts/count' && method === 'GET') return respond(await ccall(env, user, 'draftCount'));
  if (path === '/api/drafts/check' && method === 'POST') return respond(await ccall(env, user, 'draftCheck', await body(request)));
  if (path === '/api/drafts' && method === 'GET') {
    const r = await ccall(env, user, 'draftList');
    dropR2(r.r2Photos);
    return respond({ ...r, r2Photos: undefined });
  }
  if (path === '/api/drafts' && method === 'POST') return respond(await ccall(env, user, 'draftCreate', await body(request)));
  if (path === '/api/drafts/delete' && method === 'POST') {
    const r = await ccall(env, user, 'draftDelete', await body(request));
    dropR2(r.r2Photos);
    return respond({ deleted: r.deleted });
  }
  // Email sending: TrackMyRMA's sender or the company's own mailbox (Admin only).
  if (path === '/api/settings/mail-sender' && method === 'GET') return respond(await ccall(env, user, 'mailSenderGet', {}));
  if (path === '/api/settings/mail-sender' && method === 'PUT') return respond(await ccall(env, user, 'mailSenderSave', await body(request)));
  if (path === '/api/settings/mail-sender' && method === 'DELETE') return respond(await ccall(env, user, 'mailSenderRemove', {}));
  if (path === '/api/settings/mail-sender/test' && method === 'POST') {
    await ccall(env, user, 'mailSenderGet', {}); // Admin check
    const cfg = (await company(env, user.companyId).internalCall('mailSenderSecret', {})).data || {};
    if (cfg.mode !== 'own') return respond({ error: cfg.problem || 'Choose "Our own email account", save it, then send a test.' }, 422);
    const appName = env.APP_NAME || 'TrackMyRMA';
    const r = await smtpSend(cfg, {
      to: [user.email], subject: `${appName}: test email from your own email account`,
      text: `This test was sent by ${appName} through ${cfg.fromEmail} (${cfg.host}).\n\nIt works: emails to OEMs and customers will now go out from this address and show in its Sent folder.`,
      html: `<p>This test was sent by ${appName} through <b>${htmlEsc(cfg.fromEmail)}</b> (${htmlEsc(cfg.host)}).</p><p>It works: emails to OEMs and customers will now go out from this address and show in its Sent folder.</p>`,
    });
    await company(env, user.companyId).internalCall('mailSenderResult', { test: true, ok: r.ok, error: r.error, via: 'own', to: user.email });
    if (!r.ok) return respond({ error: r.error }, 502);
    return respond({ ok: true, to: user.email, settings: await ccall(env, user, 'mailSenderGet', {}) });
  }
  if (path === '/api/settings/bulk-photos' && method === 'POST') return respond(await ccall(env, user, 'bulkPhotosSet', await body(request)));
  if (path === '/api/settings/config-read' && method === 'POST') return respond(await ccall(env, user, 'configReadSet', await body(request)));
  m = path.match(/^\/api\/drafts\/(\d{1,12})$/);
  if (m && method === 'GET') return respond(await ccall(env, user, 'draftGet', { id: m[1] }));
  if (m && method === 'POST') return respond(await ccall(env, user, 'draftUpdate', { ...(await body(request)), id: m[1] }));
  if (m && method === 'DELETE') {
    const r = await ccall(env, user, 'draftDelete', { ids: [m[1]] });
    dropR2(r.r2Photos);
    return respond({ deleted: r.deleted });
  }
  // Read the printer's configuration printout from the draft's photos (Workers AI) and save the values on the draft.
  m = path.match(/^\/api\/drafts\/(\d{1,12})\/read-config$/);
  if (m && method === 'POST') {
    const b = await body(request);
    const c = await ccall(env, user, 'draftConfigPhotos', { id: m[1], order: b.order });
    let result = { found: false, tried: 0 };
    for (const p of c.photos) {
      const got = await ccall(env, user, 'draftPhotoGet', { id: p.id });
      let bytes = got.bytes;
      if (got.meta.store === 'r2') {
        const obj = env.FILES ? await env.FILES.get(`co/${user.companyId}/photo/${p.id}`) : null;
        if (!obj) continue;
        bytes = await obj.arrayBuffer();
      }
      result.tried++;
      let read;
      try { read = await readConfigPhoto(env, bytes, got.meta.mime, p.name); } catch (e) {
        if (e.status === 503) return err(503, e.message);
        result.error = 'The AI service did not answer. Try again in a minute.';
        continue;
      }
      if (read) {
        result = { found: true, tried: result.tried, photoId: p.id, photoName: p.name, read, match: serialMatches(read, c.printer_sn) };
        break;
      }
    }
    return respond(await ccall(env, user, 'draftConfigSave', { id: m[1], result }));
  }
  m = path.match(/^\/api\/drafts\/(\d{1,12})\/photos$/);
  if (m && method === 'POST') {
    const len = Number(request.headers.get('Content-Length') || 0);
    if (len > MAX_PHOTO) throw new ValidationError({ file: 'Photo is larger than 10 MB' });
    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength) throw new ValidationError({ file: 'Photo is empty' });
    if (bytes.byteLength > MAX_PHOTO) throw new ValidationError({ file: 'Photo is larger than 10 MB' });
    const mime = sniff(bytes);
    if (!mime || !/^image\/(jpeg|png)$/.test(mime)) throw new ValidationError({ file: 'Only JPG or PNG photos can be added to a draft' });
    const name = decodeURIComponent(request.headers.get('X-File-Name') || 'photo.jpg').replace(/[^\w .()-]/g, '_').slice(0, 120);
    const args = { draftId: m[1], name, mime, bytes };
    if (env.FILES) {
      const id = uuid();
      const key = `co/${user.companyId}/photo/${id}`;
      await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime } });
      try {
        return respond(await ccall(env, user, 'draftPhotoPut', { ...args, bytes: bytes.byteLength, r2Id: id }));
      } catch (e) {
        await env.FILES.delete(key);
        throw e;
      }
    }
    return respond(await ccall(env, user, 'draftPhotoPut', args));
  }
  m = path.match(/^\/api\/drafts\/photos\/([0-9a-f-]{36})$/);
  if (m && method === 'GET') {
    const r = await ccall(env, user, 'draftPhotoGet', { id: m[1] });
    let data = r.bytes;
    if (r.meta.store === 'r2') {
      if (!env.FILES) return err(500, 'Photo storage is not connected');
      const obj = await env.FILES.get(`co/${user.companyId}/photo/${r.meta.id}`);
      if (!obj) return err(404, 'Photo not found');
      data = obj.body;
    }
    return raw(data, {
      'Content-Type': r.meta.mime,
      'Content-Disposition': `inline; filename="${r.meta.name.replace(/"/g, '')}"`,
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox",
      'Cache-Control': 'private, max-age=3600',
    });
  }

  // ---------- Paid (out-of-warranty) repairs (worker/paidrepairs.js) ----------
  if (path.startsWith('/api/paid-repairs')) {
    const q = Object.fromEntries(url.searchParams);
    const sub = path.slice('/api/paid-repairs'.length);
    if (sub === '' && method === 'GET') return respond(await ccall(env, user, 'paidList', { q: q.q }));
    if (sub === '' && method === 'POST') return respond(await ccall(env, user, 'paidCreate', { job: await body(request) }));
    if (sub === '/report' && method === 'GET') return respond(await ccall(env, user, 'paidReport'));
    if (sub === '/printer' && method === 'GET') return respond(await ccall(env, user, 'paidPrinter', { sn: q.sn }));
    if (sub === '/serial' && method === 'GET') return respond(await ccall(env, user, 'paidSerial', { sn: q.sn }));
    if (sub === '/customer' && method === 'GET') return respond(await ccall(env, user, 'paidCustomer', { gstin: q.gstin }));
    if (sub === '/requests' && method === 'GET') return respond(await ccall(env, user, 'paidRequests'));
    m = sub.match(/^\/requests\/(\d{1,12})\/(accept|to-draft)$/);
    if (m && method === 'POST') return respond(await ccall(env, user, m[2] === 'accept' ? 'paidAccept' : 'paidToDraft', { ...(await body(request)), id: m[1] }));
    m = sub.match(/^\/photos\/([0-9a-f-]{36})$/);
    if (m && method === 'GET') {
      const r = await ccall(env, user, 'paidPhotoGet', { id: m[1] });
      let data = r.bytes;
      if (r.meta.store === 'r2') {
        if (!env.FILES) return err(500, 'Photo storage is not connected');
        const obj = await env.FILES.get(`co/${user.companyId}/photo/${r.meta.id}`);
        if (!obj) return err(404, 'Photo not found');
        data = obj.body;
      }
      return raw(data, {
        'Content-Type': r.meta.mime, 'Content-Disposition': `inline; filename="${String(r.meta.name || 'photo').replace(/[^\w .()-]/g, '_')}"`,
        'Content-Security-Policy': r.meta.mime === 'application/pdf' ? "default-src 'none'; frame-ancestors 'self'" : "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox",
        'Cache-Control': 'private, max-age=3600',
      });
    }
    if (m && method === 'DELETE') {
      const r = await ccall(env, user, 'paidPhotoDelete', { id: m[1] });
      if (r.store === 'r2') dropR2([m[1]]);
      return respond({ ok: true });
    }
    m = sub.match(/^\/(\d{1,12})$/);
    if (m && method === 'GET') return respond(await ccall(env, user, 'paidGet', { id: m[1] }));
    if (m && method === 'POST') return respond(await ccall(env, user, 'paidUpdate', { id: m[1], job: await body(request) }));
    if (m && method === 'DELETE') {
      const r = await ccall(env, user, 'paidDelete', { id: m[1] });
      dropR2(r.r2);
      return respond({ ok: true });
    }
    m = sub.match(/^\/(\d{1,12})\/photos$/);
    if (m && method === 'POST') {
      if (Number(request.headers.get('Content-Length') || 0) > MAX_PHOTO) throw new ValidationError({ file: 'The file is larger than 10 MB' });
      const bytes = await request.arrayBuffer();
      if (!bytes.byteLength) throw new ValidationError({ file: 'The file is empty' });
      if (bytes.byteLength > MAX_PHOTO) throw new ValidationError({ file: 'The file is larger than 10 MB' });
      const mime = sniff(bytes);
      if (!mime || !(mime.startsWith('image/') || mime === 'application/pdf')) throw new ValidationError({ file: 'Only photos (JPG, PNG, WEBP) or PDF files can be uploaded' });
      const name = decodeURIComponent(request.headers.get('X-File-Name') || 'photo').replace(/[^\w .()-]/g, '_').slice(0, 120);
      const args = { id: m[1], name, mime, bytes };
      if (!env.FILES) return respond(await ccall(env, user, 'paidPhotoPut', args));
      const id = uuid();
      const key = `co/${user.companyId}/photo/${id}`;
      await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime } });
      try { return respond(await ccall(env, user, 'paidPhotoPut', { ...args, bytes: bytes.byteLength, r2Id: id })); } catch (e) {
        await env.FILES.delete(key);
        throw e;
      }
    }
    m = sub.match(/^\/(\d{1,12})\/(estimate|estimate-mail|send-estimate|step|pi|track-email)$/);
    if (m && m[2] === 'estimate-mail' && method === 'GET') return respond(await ccall(env, user, 'paidEstimateMail', { id: m[1] }));
    if (m && m[2] === 'pi' && method === 'GET') return respond(await ccall(env, user, 'paidPiInfo', { id: m[1] }));
    if (m && method === 'POST') {
      const b = await body(request);
      const id = m[1];
      if (m[2] === 'estimate') return respond(await ccall(env, user, 'paidEstimate', { ...b, id }));
      if (m[2] === 'step') return respond(await ccall(env, user, 'paidStep', { ...b, id }));
      if (m[2] === 'pi') return respond(await ccall(env, user, 'paidMakePi', { ...b, id }));
      if (m[2] === 'send-estimate') {
        if (b.how === 'other') return respond(await ccall(env, user, 'paidEstimateSent', { id, how: 'other' }));
        const mail = await ccall(env, user, 'paidEstimateMail', { id });
        const to = splitEmails(b.to || mail.to);
        const bad = to.find((e) => !/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(e));
        if (!to.length) throw new ValidationError({ to: 'Enter the customer\'s email' });
        if (bad) throw new ValidationError({ to: `Not a valid email: ${bad}` });
        if (to.length > 5) throw new ValidationError({ to: 'At most 5 addresses' });
        // From the company's own mailbox. If that mailbox fails, nothing is sent and the job stays where it is.
        const sent = await companyMail(env, user.companyId, { to, replyTo: mail.replyTo || user.email, subject: mail.subject, html: mail.html, fromName: user.companyName }, { companyName: user.companyName, noFallback: true });
        if (!sent.ok) return respond({ error: `The estimate was not sent: ${sent.error}` }, 502);
        return respond(await ccall(env, user, 'paidEstimateSent', { id, to: to.join(', '), how: 'app' }));
      }
      if (m[2] === 'track-email') {
        const d = await ccall(env, user, 'paidTrackMail', { id, to: b.to });
        const sent = await companyMail(env, user.companyId, { to: d.to, ...customerStatusEmail({ appUrl: await appOrigin(env, url), centre: d.centre, view: d.view, token: d.token, contact: d.contact, kind: 'link' }) }, { companyName: user.companyName });
        if (!sent.ok) return respond({ error: `Could not send: ${sent.error}` }, 502);
        await ccall(env, user, 'paidTrackSent', { id, to: d.to });
        return respond({ ok: true, to: d.to, warning: sent.warning });
      }
    }
    return err(404, 'Not found');
  }

  // ---------- Printer conversions / upgrades (worker/conversions.js) ----------
  if (path.startsWith('/api/conversions')) {
    const q = Object.fromEntries(url.searchParams);
    if (path === '/api/conversions' && method === 'GET') return respond(await ccall(env, user, 'convList', q));
    if (path === '/api/conversions' && method === 'POST') {
      const saved = await ccall(env, user, 'convSave', await body(request));
      return respond(await convAuto(env, user, saved));
    }
    if (path === '/api/conversions/serial' && method === 'GET') return respond(await ccall(env, user, 'convSerialInfo', { sn: q.sn }));
    // Zoho lookups for the conversion form (read only): items by name/SKU, then that item's serials in stock.
    if (path === '/api/conversions/zoho/items' && method === 'GET') return respond(await ccall(env, user, 'convZohoItems', { q: q.q }));
    if (path === '/api/conversions/zoho/serials' && method === 'GET') return respond(await ccall(env, user, 'convZohoSerials', { itemId: q.item }));
    m = path.match(/^\/api\/conversions\/(\d{1,12})\/zoho-adjustment$/);
    if (m && method === 'POST') {
      const b = await body(request);
      return respond(await ccall(env, user, b.verify ? 'convZohoVerify' : b.refresh ? 'convZohoRefresh' : b.request ? 'convZohoRequest' : b.cancel ? 'convZohoCancel' : b.post ? 'convZohoPost' : 'convZohoPlan', { id: m[1], edits: b.edits, confirm: b.confirm, note: b.note }));
    }
    if (path === '/api/conversions/check' && method === 'POST') return respond(await ccall(env, user, 'convCheck', await body(request)));
    if (path === '/api/conversions/vendors' && method === 'POST') return respond(await ccall(env, user, 'convVendorAdd', await body(request)));
    if (path === '/api/conversions/zoho/vendors' && method === 'GET') return respond(await ccall(env, user, 'convZohoVendors', { q: q.q }));
    if (path === '/api/conversions/zoho/customers' && method === 'GET') return respond(await ccall(env, user, q.id ? 'convZohoCustomer' : 'convZohoCustomers', { q: q.q, id: q.id }));
    if (path === '/api/conversions/zoho/serial-bill' && method === 'GET') return respond(await ccall(env, user, 'convZohoSerialBill', { itemId: q.item, sn: q.sn }));
    if (path === '/api/conversions/vendors/zoho' && method === 'POST') return respond(await ccall(env, user, 'convVendorFromZoho', await body(request)));
    m = path.match(/^\/api\/conversions\/(\d{1,12})$/);
    if (m && method === 'GET') return respond(await ccall(env, user, 'convGet', { id: m[1] }));
    if (m && method === 'POST') {
      const saved = await ccall(env, user, 'convSave', { ...(await body(request)), id: m[1] });
      return respond(await convAuto(env, user, saved));
    }
    if (m && method === 'DELETE') return respond(await ccall(env, user, 'convDelete', { id: m[1] }));
    m = path.match(/^\/api\/conversions\/(\d{1,12})\/ack$/);
    if (m && method === 'POST') return respond(await ccall(env, user, 'convAck', { ...(await body(request)), id: m[1] }));
    m = path.match(/^\/api\/conversions\/(\d{1,12})\/email$/);
    if (m && method === 'GET') return respond(await ccall(env, user, 'convEmailDefaults', { id: m[1] }));
    m = path.match(/^\/api\/conversions\/(\d{1,12})\/email\/(preview|send|own)$/);
    if (m && method === 'POST') {
      const b = await body(request, 6 * 1024 * 1024);
      const built = await ccall(env, user, 'convEmailBuild', { id: m[1], intro: String(b.intro || '').slice(0, 4000), closing: String(b.closing || '').slice(0, 1000) });
      if (m[2] === 'preview') return respond(built);
      await ccall(env, user, 'convEmailGate', { id: m[1] }); // Zoho adjustment first, when write-back is on
      const subject = String(b.subject || '').trim().slice(0, 300);
      if (!subject) throw new ValidationError({ subject: 'Enter a subject' });
      const to = splitEmails(b.to || '');
      const cc = splitEmails(b.cc || '');
      const bad = [...to, ...cc].find((e) => !/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(e));
      let sentInfo = null;
      if (m[2] === 'send') {
        if (!to.length) throw new ValidationError({ to: 'Enter at least one recipient' });
        if (bad) throw new ValidationError({ to: `Not a valid email: ${bad}` });
        if (to.length + cc.length > 20) throw new ValidationError({ to: 'At most 20 recipients' });
        const defs = await ccall(env, user, 'convEmailDefaults', { id: m[1] });
        const attachments = typeof b.excelBase64 === 'string' && b.excelBase64.length > 100 ? [{ filename: `${built.conv_no}.xlsx`, content: b.excelBase64 }] : undefined;
        const bcc = (defs.bcc || []).filter((e) => ![...to, ...cc].some((x) => x.toLowerCase() === e.toLowerCase()));
        // From the company sending mailbox (jagdish@ etc.); replies go back to it. If that mailbox fails, nothing is sent (no silent switch to TrackMyRMA's address).
        const sent = await companyMail(env, user.companyId, { to, cc, bcc, replyTo: defs.from || defs.replyTo || user.email, subject, html: built.html, text: built.text, attachments, fromName: user.companyName }, { companyName: user.companyName, noFallback: true });
        if (!sent.ok) return respond({ error: sent.error }, 502);
        sentInfo = sent;
      }
      const rec = await ccall(env, user, 'convEmailRecord', { id: m[1], to: to.join(', '), cc: cc.join(', '), subject, how: m[2] === 'own' ? 'own' : sentInfo?.via === 'own' ? 'mailbox' : 'app', closing: b.closing });
      return respond(sentInfo ? { ...rec, via: sentInfo.via, warning: sentInfo.warning } : rec);
    }
    return err(404, 'Not found');
  }

  // Company logo
  if (path === '/api/company/logo' && method === 'GET') {
    const l = await ccall(env, user, 'getLogo');
    if (!l) return err(404, 'No logo');
    return raw(l.bytes, { 'Content-Type': l.mime, 'Cache-Control': 'private, max-age=604800', 'X-Content-Type-Options': 'nosniff' });
  }
  if (path === '/api/company/logo' && method === 'POST') {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 1024 * 1024) throw new ValidationError({ logo: 'Logo must be under 1 MB' });
    const mime = sniff(bytes);
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) throw new ValidationError({ logo: 'Upload a PNG, JPG or WebP image' });
    return respond(await ccall(env, user, 'putLogo', { bytes, mime }));
  }
  if (path === '/api/company/logo' && method === 'DELETE') return respond(await ccall(env, user, 'deleteLogo'));

  // OEM Excel template: company's own upload, else the built-in TSC form.
  if (path === '/api/template' && method === 'GET') {
    const t = await ccall(env, user, 'getTemplate');
    return raw(t ? t.bytes : defaultTemplate, {
      'Content-Type': XLSX_MIME,
      'Content-Disposition': `attachment; filename="${(t?.name || 'RMA_EXCEL_TEMPLATE.xlsx').replace(/"/g, '')}"`,
    });
  }
  if (path === '/api/template' && method === 'POST') {
    if (!isAdmin) return respond({ error: 'Only an Admin can do this.' }, 403);
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > MAX_TEMPLATE) throw new ValidationError({ template: 'Template is larger than 5 MB' });
    if (sniff(bytes) !== 'application/zip') throw new ValidationError({ template: 'Upload an .xlsx file' });
    const name = decodeURIComponent(request.headers.get('X-File-Name') || 'template.xlsx').replace(/[^\w .()-]/g, '_').slice(0, 120);
    return respond(await ccall(env, user, 'putTemplate', { name, bytes }));
  }
  if (path === '/api/template' && method === 'DELETE') return respond(await ccall(env, user, 'deleteTemplate'));

  // Batches
  if (path === '/api/batches' && method === 'GET') return respond({ batches: await ccall(env, user, 'listBatches'), candidates: await ccall(env, user, 'batchCandidates') });
  if (path === '/api/batches' && method === 'POST') {
    const r = await ccall(env, user, 'createBatch', await body(request));
    ctx.waitUntil(flushCustomerNotices(env, user, url));
    return respond(r);
  }
  m = path.match(/^\/api\/batches\/(BATCH-[0-9]{6}(?:-[0-9]{1,3})?)$/);
  if (m && method === 'GET') return respond(await ccall(env, user, 'getBatch', { code: m[1] }));
  m = path.match(/^\/api\/batches\/(BATCH-[0-9]{6}(?:-[0-9]{1,3})?)\/challan$/);
  if (m && method === 'POST') {
    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > MAX_PHOTO) throw new ValidationError({ file: 'Choose a PDF up to 10 MB' });
    if (sniff(bytes) !== 'application/pdf') throw new ValidationError({ file: 'The challan must be a PDF file' });
    const name = decodeURIComponent(request.headers.get('X-File-Name') || 'challan.pdf').replace(/[^\w .()-]/g, '_').slice(0, 120);
    return respond(await ccall(env, user, 'putBatchChallan', { code: m[1], bytes, name }));
  }
  if (m && method === 'GET') {
    const f = await ccall(env, user, 'getBatchChallan', { code: m[1] });
    if (!f) return err(404, 'No challan for this batch');
    return raw(f.bytes, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${f.name.replace(/"/g, '')}"`, 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'self'", 'Cache-Control': 'private, no-store' });
  }
  if (m && method === 'DELETE') return respond(await ccall(env, user, 'deleteBatchChallan', { code: m[1] }));

  // Import
  if (path === '/api/import/rma' && method === 'POST') {
    const b = await body(request, 4 * 1024 * 1024);
    const r = await ccall(env, user, 'importTickets', b);
    if (user.plan === 'trial' && !b.dryRun && r.imported) await dcall(env, 'importSignal', { companyId: user.companyId, rows: r.imported }).catch(() => {});
    return respond(r);
  }
  if (path === '/api/import/log' && method === 'GET') return respond(await ccall(env, user, 'importLog'));
  if (path === '/api/import/carepacks' && method === 'POST') return respond(await ccall(env, user, 'importCarePacks', await body(request, 4 * 1024 * 1024)));
  if (path === '/api/import/customers' && method === 'POST') return respond(await ccall(env, user, 'importCustomers', await body(request, 4 * 1024 * 1024)));

  // Masters
  m = path.match(/^\/api\/masters\/(oems|products|models|customers|cp_types|categories|vendors)$/);
  if (m && method === 'POST') return respond(await ccall(env, user, 'saveMaster', { kind: m[1], record: await body(request) }));
  m = path.match(/^\/api\/masters\/(oems|products|models|customers|cp_types|categories|vendors)\/(\d{1,12})$/);
  if (m && method === 'DELETE') return respond(await ccall(env, user, 'deleteMaster', { kind: m[1], id: m[2] }));

  // Settings
  if (path === '/api/settings' && method === 'GET') return respond(await ccall(env, user, 'getSettings'));
  if (path === '/api/settings' && method === 'POST') {
    const b = await body(request);
    const out = await ccall(env, user, 'saveSettings', b);
    if (b.companyName !== undefined || b.ticketPrefix !== undefined) {
      const v = new Checker(b).text('companyName', { required: true, max: 120, label: 'Company name' }).done();
      const prefix = companyCode(b.ticketPrefix);
      if (!/^[A-Z0-9]{2,8}$/.test(prefix)) throw new ValidationError({ ticketPrefix: 'Ticket prefix: 2–8 letters or numbers' });
      await dcall(env, 'updateCompany', { actor: user, name: v.companyName, ticketPrefix: prefix });
    }
    return respond(out);
  }

  if (path === '/api/settings/carepack' && method === 'POST') return respond(await ccall(env, user, 'cpSaveSettings', await body(request)));
  if (path === '/api/settings/zoho' && method === 'POST') return respond(await ccall(env, user, 'zohoSaveConfig', await body(request)));
  if (path === '/api/settings/zoho' && method === 'DELETE') return respond(await ccall(env, user, 'zohoDisconnect'));
  if (path === '/api/settings/zoho/connect' && method === 'POST') return respond(await ccall(env, user, 'zohoConnect', await body(request)));
  // Standard warranty + Zoho customers
  if (path === '/api/settings/warranty' && method === 'GET') return respond(await ccall(env, user, 'wrSettings'));
  if (path === '/api/settings/warranty' && method === 'PUT') return respond(await ccall(env, user, 'wrSave', await body(request)));
  if (path === '/api/warranty/sync' && method === 'POST') return respond(await ccall(env, user, 'wrSyncNow', {}));
  if (path === '/api/warranty/check' && method === 'GET') {
    const q = url.searchParams;
    return respond(await ccall(env, user, 'wrCheck', { sn: q.get('sn'), invoiceNo: q.get('invoice'), part: q.get('part'), partSn: q.get('psn'), tph: q.get('tph'), printerMileage: q.get('pm'), damage: q.get('damage') === '1', model: q.get('model'), opened: q.get('opened') === '1', headDamage: q.get('hd') === '1', label: q.get('label') === '1' }));
  }
  if (path === '/api/reports/data' && method === 'GET') return respond(await ccall(env, user, 'reportData', { from: url.searchParams.get('from'), to: url.searchParams.get('to') }));
  if (path === '/api/reports/now' && method === 'GET') return respond(await ccall(env, user, 'reportNow', { days: url.searchParams.get('days') }));
  if (path === '/api/reports/settings' && method === 'PUT') return respond(await ccall(env, user, 'reportSettingsSave', await body(request)));
  if (path === '/api/dashboard/charts' && method === 'GET') return respond(await ccall(env, user, 'dashCharts', {}));
  if (path === '/api/warranty/customer-devices' && method === 'GET') return respond(await ccall(env, user, 'wrCustomerDevices', { customerId: url.searchParams.get('customer') }));
  if (path === '/api/zoho/customers' && method === 'GET') return respond(await ccall(env, user, 'zohoCustomerSearch', { q: url.searchParams.get('q') }));
  if (path === '/api/zoho/customers/import' && method === 'POST') { const b = await body(request); return respond(await ccall(env, user, 'zohoCustomerImport', { id: b.id })); }
  // OEM case emails → RMA updates
  if (path === '/api/settings/oem-mail' && method === 'GET') return respond(await ccall(env, user, 'oemMailSettings'));
  if (path === '/api/settings/oem-mail' && method === 'PUT') return respond(await ccall(env, user, 'oemMailSave', await body(request)));
  if (path === '/api/oem-mail/status' && method === 'GET') return respond(await ccall(env, user, 'oemMailStatus'));
  if (path === '/api/oem-mail/log' && method === 'GET') return respond(await ccall(env, user, 'oemMailLog', {}));
  if (path === '/api/oem-mail/assign' && method === 'POST') {
    const b = await body(request);
    const r = await ccall(env, user, 'oemMailAssign', { key: b.key, ticketId: b.ticketId });
    ctx.waitUntil(flushCustomerNotices(env, user, url));
    return respond(r);
  }
  if (path === '/api/oem-mail/check' && method === 'POST') {
    const r = await ccall(env, user, 'oemMailCheckNow', {});
    ctx.waitUntil(flushCustomerNotices(env, user, url));
    return respond(r);
  }
  // Delivery challans → RMAs, and undo of automatic changes
  if (path === '/api/oem-mail/dc-read' && method === 'POST') {
    const b = await body(request);
    const r = await ccall(env, user, 'dcReadNow', { dc: b.dc || null, days: b.days, preview: !!b.preview });
    if (!b.preview) ctx.waitUntil(flushCustomerNotices(env, user, url));
    return respond(r);
  }
  if (path === '/api/settings/dc-read' && method === 'GET') return respond(await ccall(env, user, 'dcReadSettings', {}));
  if (path === '/api/settings/dc-read' && method === 'PUT') return respond(await ccall(env, user, 'dcReadSave', await body(request)));
  if (path === '/api/settings/repair' && method === 'GET') {
    if (!(user.modules || []).includes('repair')) return json({ allowed: false });
    return respond(await ccall(env, user, 'repairSettings', {}).then((r) => ({ ...r, allowed: true })));
  }
  if (path === '/api/settings/repair/contacts.csv' && method === 'GET') {
    if (!(user.modules || []).includes('repair')) return err(403, 'The customer repair page is not part of your plan.');
    const rows = await ccall(env, user, 'repairContacts', {});
    const cell = (v) => { let t = String(v ?? ''); if (/^[=+\-@]/.test(t)) t = `'${t}`; return `"${t.replace(/"/g, '""')}"`; };
    const head = ['Request', 'Date', 'Company', 'GSTIN', 'Name', 'Mobile', 'Email', 'Address', 'City', 'State', 'PIN', 'Updates & launches', 'Printers', 'Serials'];
    const body = rows.map((x) => [x.ref, new Date(x.at).toISOString().slice(0, 10), x.company, x.gstin, x.name, x.phone, x.email, x.address, x.city, x.state, x.pin,
      x.consent ? 'Yes' : 'No', x.printers, x.serials].map(cell).join(','));
    return new Response('\ufeff' + [head.map(cell).join(','), ...body].join('\r\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="repair-page-contacts.csv"', 'Cache-Control': 'no-store' } });
  }
  if (path === '/api/settings/repair' && method === 'PUT') {
    if (!(user.modules || []).includes('repair')) return err(403, 'The customer repair page is not part of your plan. Ask TrackMyRMA to add it.');
    return respond(await ccall(env, user, 'repairSave', await body(request)));
  }
  if (path === '/api/settings/digest' && method === 'GET') return respond(await ccall(env, user, 'digestSettings', {}));
  if (path === '/api/settings/digest' && method === 'PUT') return respond(await ccall(env, user, 'digestSave', await body(request)));
  if (path === '/api/settings/digest/test' && method === 'POST') {
    await ccall(env, user, 'digestSettings', {}); // Admin check
    const r = await sendDigest(env, { companyId: user.companyId, name: user.companyName, ticketPrefix: user.ticketPrefix, code: '' }, { force: true });
    return respond(r);
  }
  if (path === '/api/auto-changes' && method === 'GET') return respond(await ccall(env, user, 'autoChangeList', { limit: url.searchParams.get('limit') }));
  m = path.match(/^\/api\/auto-changes\/(\d{1,10})\/undo$/);
  if (m && method === 'POST') return respond(await ccall(env, user, 'autoChangeUndo', { id: m[1] }));
  // Voice / text commands
  if (path === '/api/assist/status' && method === 'GET') return respond(await ccall(env, user, 'assistStatus'));
  if (path === '/api/assist' && method === 'POST') {
    const b = await body(request);
    const begin = await ccall(env, user, 'assistBegin', { text: b.text, via: b.via });
    const cmd = await assistInterpret(env, String(b.text).slice(0, 500), begin.ctx);
    return respond(await ccall(env, user, 'assistResolve', { logId: begin.logId, cmd, said: String(b.text).slice(0, 500) }));
  }
  if (path === '/api/assist/stt' && method === 'POST') {
    const st = await ccall(env, user, 'assistStatus');
    if (!st.stt) throw Object.assign(new Error('Voice is not switched on. Type the command instead.'), { status: 422 });
    const len = Number(request.headers.get('content-length') || 0);
    if (len > 3 * 1024 * 1024) throw Object.assign(new Error('That recording is too long. Keep commands under 30 seconds.'), { status: 413 });
    const audio = await request.arrayBuffer();
    if (audio.byteLength > 3 * 1024 * 1024) throw Object.assign(new Error('That recording is too long. Keep commands under 30 seconds.'), { status: 413 });
    return respond(await assistTranscribe(env, audio, request.headers.get('content-type') || 'audio/webm'));
  }
  if (path === '/api/assist/done' && method === 'POST') { const b = await body(request); return respond(await ccall(env, user, 'assistDone', { id: b.id, result: b.result })); }
  if (path === '/api/settings/assist' && method === 'GET') return respond(await ccall(env, user, 'assistSettings'));
  if (path === '/api/settings/assist' && method === 'PUT') return respond(await ccall(env, user, 'assistSave', await body(request)));
  if (path === '/api/settings/zoho-writeback' && method === 'GET') return respond(await ccall(env, user, 'zwbSettings'));
  if (path === '/api/settings/zoho-writeback' && method === 'PUT') return respond(await ccall(env, user, 'zwbSave', await body(request)));
  if (path === '/api/settings/zoho-writeback/locations' && method === 'POST') return respond(await ccall(env, user, 'zwbLocations', await body(request)));
  if (path === '/api/settings/zoho/test' && method === 'POST') return respond(await ccall(env, user, 'zohoTest'));

  // What the next reminder run would send (staff list, stuck RMAs, OEM chasers). Nothing is sent.
  if (path === '/api/reminders/preview' && method === 'GET') return respond(await ccall(env, user, 'reminderPreview', {}));

  // Reminder email now (to me), for checking email works
  if (path === '/api/reminders/test' && method === 'POST') {
    const d = await ccall(env, { ...user, role: 'System' }, 'reminderDigest');
    const all = [...d.items, ...cpItems(d.carePack)];
    const mail = all.length
      ? reminderEmail({ appName, appUrl: url.origin, companyName: user.companyName, items: all, recipientName: user.name })
      : { subject: `${appName} test email`, html: `<p>Hello ${user.name}, emails from ${appName} are working. No RMAs need attention right now.</p>`, text: 'Emails are working.' };
    const sent = await sendMail(env, { to: user.email, ...mail });
    if (!sent.ok) return respond({ ok: false, error: sent.error }, 502);
    return respond({ ok: true, to: user.email, items: all.length });
  }

  // ---------- Admin: users, sessions, logs (own company only) ----------
  if (path === '/api/admin/users' && method === 'GET') return respond({ users: await dcall(env, 'listUsers', { actor: user }), roles: ROLES });
  if (path === '/api/admin/users' && method === 'POST') {
    const b = await body(request);
    const v = new Checker(b).text('name', { required: true, max: 80, label: 'Name' }).email('email', { required: true })
      .oneOf('role', ROLES, { required: true, label: 'Role' }).bool('dupOverride').done();
    const data = await dcall(env, 'inviteUser', { actor: user, name: v.name, email: v.email, role: v.role, dupOverride: !!v.dupOverride });
    return respond({ user: data.user, ...(await emailInvite(env, url, user, data)) });
  }
  m = path.match(/^\/api\/admin\/users\/([0-9a-f-]{36})$/);
  if (m && method === 'POST') {
    const b = await body(request);
    const args = { actor: user, userId: m[1] };
    if (b.role !== undefined) args.role = String(b.role);
    if (b.dupOverride !== undefined) args.dupOverride = b.dupOverride === true;
    if (b.bulkPhotos !== undefined) args.bulkPhotos = b.bulkPhotos === true;
    if (b.disabled !== undefined) args.disabled = b.disabled === true;
    if (b.name !== undefined) args.name = new Checker(b).text('name', { required: true, max: 80, label: 'Name' }).done().name;
    return respond(await dcall(env, 'updateUser', args));
  }
  if (m && method === 'DELETE') return respond(await dcall(env, 'removeUser', { actor: user, userId: m[1] }));
  m = path.match(/^\/api\/admin\/users\/([0-9a-f-]{36})\/(resend-invite|reset-login)$/);
  if (m && method === 'POST') {
    const reset = m[2] === 'reset-login';
    const data = await dcall(env, reset ? 'resetSignIn' : 'resendInvite', { actor: user, userId: m[1] });
    return respond({ user: data.user, ...(await emailInvite(env, url, user, data, { reset })) });
  }
  if (path === '/api/admin/migration-key' && method === 'GET') return respond(await dcall(env, 'migrateKeyStatus', { actor: user }));
  if (path === '/api/admin/migration-key' && method === 'POST') {
    if (user.plan === 'trial') await dcall(env, 'importSignal', { companyId: user.companyId, rows: 0 }).catch(() => {});
    return respond(await dcall(env, 'migrateKeyCreate', { actor: user }));
  }
  if (path === '/api/admin/migration-key' && method === 'DELETE') return respond(await dcall(env, 'migrateKeyRevoke', { actor: user }));
  if (path === '/api/admin/security' && method === 'GET') return respond(await dcall(env, 'securityGet', { actor: user }));
  if (path === '/api/admin/security' && method === 'POST') {
    const b = await body(request);
    return respond(await dcall(env, 'securitySet', { actor: user, idleMinutes: b.idleMinutes, client }));
  }
  if (path === '/api/admin/sessions' && method === 'GET') return respond(await dcall(env, 'listSessions', { actor: user }));
  m = path.match(/^\/api\/admin\/sessions\/([0-9a-f-]{36})$/);
  if (m && method === 'DELETE') return respond(await dcall(env, 'endSession', { actor: user, id: m[1] }));
  if (path === '/api/admin/login-log' && method === 'GET') return respond(await dcall(env, 'authLog', { actor: user }));
  if (path === '/api/admin/audit' && method === 'GET') return respond(await ccall(env, user, 'auditLog', {}));

  return err(404, 'Not found');
}

const MODULE_LABEL = { carepack: 'Care packs', zoho: 'Zoho Books', batches: 'OEM batches', import: 'Import', reports: 'Reports', conversions: 'Conversions', paidrepairs: 'Paid repairs' };
function moduleFor(path) {
  if (/^\/api\/(carepack\/zoho-|settings\/zoho|rma\/\d+\/challan)/.test(path)) return 'zoho';
  if (path.startsWith('/api/carepack') || path === '/api/settings/carepack') return 'carepack';
  if (path.startsWith('/api/batches')) return 'batches';
  if (path.startsWith('/api/import')) return 'import';
  if (path.startsWith('/api/conversions')) return 'conversions';
  if (path.startsWith('/api/paid-repairs')) return 'paidrepairs';
  return null;
}

// ======================= Migration from the old Windows RMA System =======================
async function handleMigrate(request, env, url, path, method) {
  const auth = request.headers.get('Authorization') || '';
  const user = await dcall(env, 'migrateTouch', { token: auth.replace(/^Bearer\s+/i, '').trim() });
  if (!user) return err(401, 'Migration key is missing, wrong or expired. An Admin can create a new one in Settings → Move data from the old system.');
  const hdr = (k) => decodeURIComponent(request.headers.get(k) || '');
  if (path === '/api/migrate/status' && method === 'GET') {
    return json({ company: { name: user.companyName, code: user.companyCode }, by: user.name, expires: user.expires, counts: await ccall(env, user, 'migrateStatus', {}) });
  }
  if (path === '/api/migrate/masters' && method === 'POST') return json(await ccall(env, user, 'migrateMasters', await body(request, 8 * 1024 * 1024)));
  if (path === '/api/migrate/tickets' && method === 'POST') {
    const r = await ccall(env, user, 'migrateTickets', await body(request, 8 * 1024 * 1024));
    if (r.created) await dcall(env, 'importSignal', { companyId: user.companyId, rows: r.created }).catch(() => {});
    return json(r);
  }
  if (path === '/api/migrate/batches' && method === 'POST') return json(await ccall(env, user, 'migrateBatches', await body(request, 8 * 1024 * 1024)));
  if (path === '/api/migrate/carepacks' && method === 'POST') return json(await ccall(env, user, 'migrateCarePacks', await body(request, 8 * 1024 * 1024)));
  if (path === '/api/migrate/photo' && method === 'HEAD') {
    const r = await ccall(env, user, 'migratePhotoCheck', { ticketNo: hdr('X-Ticket-No'), direction: hdr('X-Direction') === 'OUTBOUND' ? 'OUTBOUND' : 'INBOUND', name: hdr('X-File-Name') });
    return new Response(null, { status: !r.ticket ? 404 : r.exists ? 200 : 204 });
  }
  if (path === '/api/migrate/photo' && method === 'POST') {
    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > MAX_PHOTO) throw new ValidationError({ file: 'Photo is empty or larger than 10 MB' });
    const mime = sniff(bytes);
    if (!mime || !mime.startsWith('image/')) throw new ValidationError({ file: 'Not a JPG, PNG or WEBP photo' });
    const args = {
      ticketNo: hdr('X-Ticket-No'), direction: hdr('X-Direction') === 'OUTBOUND' ? 'OUTBOUND' : 'INBOUND',
      name: hdr('X-File-Name').replace(/[^\w .()-]/g, '_').slice(0, 120) || 'photo.jpg', mime, capturedAt: hdr('X-Captured-At'), capturedBy: hdr('X-Captured-By'), notes: hdr('X-Notes'),
    };
    if (env.FILES) {
      const check = await ccall(env, user, 'migratePhotoCheck', args);
      if (!check.ticket) throw new ValidationError({ ticket_no: `RMA ${args.ticketNo} is not in the cloud yet.` });
      if (check.exists) return json({ skipped: true });
      const id = uuid();
      const key = `co/${user.companyId}/photo/${id}`;
      await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime } });
      try { return json(await ccall(env, user, 'migratePhoto', { ...args, bytes: bytes.byteLength, r2Id: id })); } catch (e) { await env.FILES.delete(key); throw e; }
    }
    return json(await ccall(env, user, 'migratePhoto', { ...args, bytes }));
  }
  if (path === '/api/migrate/carepack-pdf' && method === 'POST') {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 15 * 1024 * 1024) throw new ValidationError({ file: 'PDF larger than 15 MB' });
    if (new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') throw new ValidationError({ file: 'Not a PDF' });
    return json(await ccall(env, user, 'migrateCpPdf', { invoice: hdr('X-Invoice'), set: hdr('X-Set'), name: hdr('X-File-Name').replace(/[^\w .()-]/g, '_').slice(0, 120) || 'oem-invoice.pdf', bytes }));
  }
  return err(404, 'Not found');
}

// ======================= Console (service provider website) =======================
const COMPANY_CODE_RE = CODE_RE;
function companyData(b, creating) {
  const c = new Checker(b).text('name', { required: true, max: 120, label: 'Company name' })
    .text('contactName', { max: 80, label: 'Contact person' }).email('contactEmail', { label: 'Contact email' }).phone('contactPhone', { label: 'Contact phone' })
    .text('address', { max: 400, label: 'Address' }).gstin('gstin').text('notes', { max: 2000, label: 'Notes' })
    .number('maxUsers', { min: 0, max: 10000, int: true, label: 'Maximum users' }).number('maxConcurrent', { min: 0, max: 10000, int: true, label: 'Signed in at once' })
    .date('validUntil', { label: 'Valid until' }).number('idleMinutes', { min: 0, max: 60, int: true, label: 'Idle sign-out minutes' })
    .text('emailDomains', { max: 300, label: 'Email domains' }).text('suspendReason', { max: 300, label: 'Reason' });
  const v = c.out;
  const errs = {};
  v.code = companyCode(b.code);
  v.ticketPrefix = companyCode(b.ticketPrefix) || (creating ? v.code : '');
  if (creating && !COMPANY_CODE_RE.test(v.code)) errs.code = 'Login code: 2–12 letters or numbers, e.g. INF';
  if (v.ticketPrefix && !/^[A-Z0-9]{2,8}$/.test(v.ticketPrefix)) errs.ticketPrefix = 'RMA prefix: 2–8 letters or numbers';
  if (v.idleMinutes && v.idleMinutes < 2) errs.idleMinutes = 'Use 2–60 minutes, or 0 for the default';
  if (v.maxUsers && v.maxConcurrent && v.maxConcurrent > v.maxUsers) errs.maxConcurrent = 'Cannot be more than the maximum users';
  const doms = String(v.emailDomains || '').split(/[\s,;]+/).map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  if (doms.some((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d))) errs.emailDomains = 'List domains like infinite.co.in, separated by commas';
  v.emailDomains = doms.join(', ');
  v.modules = Array.isArray(b.modules) ? b.modules.filter((m) => MODULES.includes(m)) : MODULES;
  if (typeof b.active === 'boolean') v.active = b.active;
  if (creating) v.plan = b.plan === 'trial' ? 'trial' : 'paid';
  try { c.done(); } catch (e) { Object.assign(errs, e.fields || {}); }
  if (Object.keys(errs).length) throw new ValidationError(errs);
  return v;
}

// Receipt to the company's Admins, alert to the service provider.
async function paymentEmails(env, appUrl, r) {
  const appName = env.APP_NAME || 'TrackMyRMA';
  for (const a of r.admins || []) await sendMail(env, { to: a.email, ...paymentReceiptEmail({ appName, appUrl, r, name: a.name }) });
  const consoleUrl = env.CONSOLE_HOST ? `https://${env.CONSOLE_HOST}/console` : `${appUrl}/console`;
  for (const o of r.operators || []) await sendMail(env, { to: o.email, ...paymentAlertEmail({ appName, consoleUrl, r }) });
}

// Builds a company's data backup ZIP, emails it (attached when under 15 MB), keeps a copy in R2 when bound.
async function sendBackup(env, user, appUrl, to, how) {
  const at = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const data = await ccall(env, user, 'backupData', {});
  const company = { name: user.companyName, code: user.companyCode };
  const zip = buildDataZip({ company, data, at });
  const counts = backupCounts(data);
  const fileName = `${company.code}_backup_${at.slice(0, 10)}.zip`;
  let stored = false;
  if (env.FILES) {
    try {
      const prefix = `co/${user.companyId}/backups/`;
      await env.FILES.put(`${prefix}${at.slice(0, 10)}.zip`, zip, { httpMetadata: { contentType: 'application/zip' } });
      stored = true;
      const list = (await env.FILES.list({ prefix })).objects.map((o) => o.key).sort();
      for (const k of list.slice(0, Math.max(0, list.length - BACKUP_KEEP))) await env.FILES.delete(k);
    } catch (e) { console.error('backup r2', e); }
  }
  const attached = zip.length < 15 * 1048576;
  const mail = backupEmail({ appName: env.APP_NAME || 'TrackMyRMA', appUrl, company, at, counts, size: zip.length, attached });
  const seen = new Set();
  const sentTo = [];
  let error = null;
  for (const email of to) {
    const k = String(email).toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    const r = await sendMail(env, { to: email, ...mail, attachments: attached ? [{ filename: fileName, content: base64(zip) }] : undefined });
    if (r.ok) sentTo.push(email); else error = r.error;
  }
  const result = { ok: sentTo.length > 0, size: zip.length, to: sentTo, stored, counts, error: sentTo.length ? null : error || 'No one to send to', how };
  await ccall(env, user, 'backupRecord', { result });
  return result;
}

const DAILY_CRON = '30 3 * * *';
const MAIL_CRON = '30 4-12 * * 1-6'; // every hour 10 am – 6 pm IST, Monday to Saturday
const INVOICE_CRON = '30 2 * * *'; // 8 am IST every day: read new sales invoices for the standard warranty
const DC_CRON = '0 3 * * *'; // 8:30 am IST every day: read new delivery challans, close their RMAs, mail the list

async function runBackups(env, appUrl) {
  const companies = await dcall(env, 'reminderRecipients', {});
  const report = [];
  for (const c of companies) {
    const sys = { userId: null, name: 'System', role: 'System', companyId: c.companyId, companyName: c.name, companyCode: c.code, ticketPrefix: c.ticketPrefix };
    try {
      const d = await ccall(env, sys, 'backupDue');
      if (!d.due) continue;
      const to = [...c.people.filter((p) => p.role === 'Admin').map((p) => p.email), ...String(d.extraTo || '').split(/[,;\s]+/).filter(Boolean)];
      const r = await sendBackup(env, sys, appUrl, to, 'scheduled');
      report.push({ company: c.code, ok: r.ok, size: r.size, error: r.error });
    } catch (e) {
      report.push({ company: c.code, ok: false, error: e.message });
    }
  }
  if (report.length) console.log('backups', JSON.stringify(report));
  return report;
}

// Backup to each company's own Zoho WorkDrive (worker/workdrive.js), for companies that turned it on.
// Night runs every 10 minutes (01:30–05:20 IST) carry on until the day's copy and the Sunday full copy are complete.
// WorkDrive full: email the company's Admins (the Durable Object allows this once a day).
async function workdriveAlert(env, companyId, st, url = null) {
  if (!st?.alert && !st?.weeklyAlert) return;
  try {
    const co = (await dcall(env, 'reminderRecipients', {})).find((c) => c.companyId === companyId);
    const to = (co?.people || []).filter((p) => p.role === 'Admin').map((p) => p.email);
    if (!to.length) return;
    const appUrl = env.APP_URL || (url ? url.origin : 'https://www.trackmyrma.com');
    const mail = (st.alert ? workdriveFullEmail : workdriveWeeklyEmail)({ appName: env.APP_NAME || 'TrackMyRMA', appUrl, companyName: co.name, st });
    await sendMail(env, { to, ...mail });
  } catch (e) { console.error('workdrive alert', e); }
}

async function runWorkDrive(env, { maxMs = 4 * 60e3 } = {}) {
  const start = Date.now();
  for (const c of await dcall(env, 'offsiteCompanies', {})) {
    if (!c.active || Date.now() - start > maxMs) continue;
    try {
      const r = await company(env, c.id).wdNight({ who: { companyId: c.id, code: c.code, name: c.name }, maxMs: Math.min(60e3, maxMs - (Date.now() - start)) });
      await workdriveAlert(env, c.id, r);
      if (r && !r.skipped) console.log('workdrive', c.code, JSON.stringify({ ok: r.ok, up: r.uploaded, left: r.pending, weekly: r.weekly, error: r.error }));
    } catch (e) { console.error('workdrive', c.code, e); }
  }
}

// Offsite backup of every company to S3-compatible storage (see worker/offsite.js). Runs every night from cron
// (several runs, so a big first upload carries on) and on demand from the console. Each company's data snapshot is
// taken once per day; photos and files are uploaded once and remembered.
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx', 'image/svg+xml': '.svg' };
async function runOffsite(env, { how = 'scheduled', maxMs = 10 * 60e3, op = null, ip = null } = {}) {
  const cfg = offsiteConfig(env);
  if (!cfg.ready) return { ready: false };
  const start = Date.now();
  const day = istDay(start);
  const off = new Offsite(env);
  const prev = (await dcall(env, 'offsiteStatusGet', {})) || {};
  // Requests to the storage per run: Cloudflare allows 50 on the Free plan and 10,000 on Paid. The limit is learnt
  // when it is hit, and tried a little higher on each run so an upgrade is picked up by itself.
  off.cap = Number(env.OFFSITE_MAX_REQUESTS) || (prev.cap ? prev.cap + 5 : 9000);
  let rpc = 0;
  let capped = false;
  let hitAt = 0;
  const timeLeft = () => !capped && Date.now() - start < maxMs && off.requests < off.cap && rpc < 900;
  const errors = [];
  const fail = (label, e) => {
    if (e.cap) { capped = true; if (e.hit && !hitAt) hitAt = off.requests - 1; return; }
    errors.push(`${label}: ${e.message}`);
  };
  let snapshots = 0;
  let uploaded = 0;
  let pending = 0;
  let directory = prev.directoryDay === day && prev.target === cfg.target;
  const companies = await dcall(env, 'offsiteCompanies', {});
  try {
    // If earlier copies have vanished from the bucket (emptied or replaced), start the upload over.
    if (prev.target === cfg.target && prev.directoryDay && !(await off.list('directory/')).length) {
      for (const c of companies) { rpc++; await company(env, c.id).offsiteForget(); }
      errors.push('Earlier copies were missing from the bucket; uploading everything again.');
      directory = false;
    }
    if (!directory) {
      await off.snapshot('directory/', day, { exportedAt: new Date().toISOString(), ...(await dcall(env, 'offsiteExport', {})) });
      directory = true;
    }
  } catch (e) { fail('Directory', e); }
  // 1) today's data snapshot of every company (small; done first so every company is covered each night)
  for (const c of companies) {
    if (!timeLeft()) break;
    try {
      const stub = company(env, c.id);
      rpc++;
      const d = await stub.offsiteData({ target: cfg.target, day });
      if (!d.done) {
        await off.snapshot(`companies/${c.id}/data/`, day, { company: { id: c.id, code: c.code, name: c.name, active: c.active }, exportedAt: new Date().toISOString(), ...d.data });
        rpc++;
        await stub.offsiteDataDone({ day });
      }
      snapshots++;
    } catch (e) { fail(`${c.code} data`, e); }
  }
  // 2) new photos and files, as far as time and the request limit allow; the rest carries on in the next run
  for (const c of companies) {
    const stub = company(env, c.id);
    try {
      rpc++;
      const p = await stub.offsitePending({ target: cfg.target, limit: timeLeft() ? Math.max(0, off.cap - off.requests) : 0 });
      pending += p.total;
      const done = [];
      for (const it of p.items) {
        if (!timeLeft()) break;
        try {
          let bytes = null;
          if (it.store === 'r2') {
            rpc++;
            const o = env.FILES ? await env.FILES.get(`co/${c.id}/photo/${it.id}`) : null;
            if (o) bytes = await o.arrayBuffer();
          } else {
            rpc++;
            const f = await stub.exportFile({ kind: it.kind, id: it.id });
            bytes = f?.bytes || null;
          }
          if (!bytes) { done.push(it); continue; } // gone since; nothing to copy
          const okey = await off.put(`companies/${c.id}/${it.kind}s/${it.id}${EXT[it.mime] || ''}`, bytes, it.mime);
          done.push({ ...it, okey });
        } catch (e) {
          fail(`${c.code} ${it.kind} ${it.id}`, e);
          if (capped || /^Storage (401|403)/.test(e.message)) break;
        }
      }
      if (done.length) { rpc++; await stub.offsiteMark({ items: done, day }); }
      uploaded += done.length;
      pending -= done.length;
    } catch (e) { fail(`${c.code} files`, e); }
  }
  // 3) clean-up: photos / files deleted in the app more than 12 months ago, and every copy of a deleted company
  for (const c of companies) {
    if (!timeLeft()) break;
    try {
      const stub = company(env, c.id);
      rpc++;
      const gone = await stub.offsiteGone({ target: cfg.target, limit: Math.max(1, off.cap - off.requests) });
      const removed = [];
      for (const g of gone) {
        if (!timeLeft()) break;
        const [kind, id] = [g.key.slice(0, g.key.indexOf(':')), g.key.slice(g.key.indexOf(':') + 1)];
        const pre = `companies/${c.id}/${kind}s/${id}`;
        const keys = g.okey ? [g.okey] : (await off.list(pre)).filter((k) => k === pre || k[pre.length] === '.');
        for (const k of keys) await off.remove(k);
        removed.push(g.key);
      }
      if (removed.length) { rpc++; await stub.offsiteGoneDone({ keys: removed }); }
    } catch (e) { fail(`${c.code} clean-up`, e); }
  }
  let purged = 0;
  try {
    for (const p of await dcall(env, 'offsitePurgeList', {})) {
      if (!timeLeft()) break;
      const keys = await off.list(`companies/${p.id}/`);
      for (const k of keys) { if (!timeLeft()) break; await off.remove(k); purged++; }
      if (timeLeft() && !(await off.list(`companies/${p.id}/`)).length) await dcall(env, 'offsitePurgeDone', { id: p.id });
    }
  } catch (e) { fail('Deleted companies', e); }
  const cap = hitAt ? Math.max(5, hitAt - 2) : capped || pending > 0 ? off.cap : prev.cap || null;
  const complete = !errors.length && snapshots === companies.length && pending === 0 && directory;
  const st = {
    at: start, ms: Date.now() - start, day, how, target: cfg.target, encrypted: cfg.encrypted, ok: !errors.length,
    companies: companies.length, snapshots, directoryDay: directory ? day : prev.directoryDay || null, uploaded, pending, bytes: off.bytes,
    errors: errors.slice(0, 30), purged, cap, limited: pending > 0 && !errors.length, lastOkAt: !errors.length ? start : prev.lastOkAt || null, lastCompleteAt: complete ? start : prev.lastCompleteAt || null,
    alertDay: prev.alertDay || null,
  };
  if (errors.length && st.alertDay !== day) {
    st.alertDay = day;
    try {
      const appUrl = env.APP_URL || (await dcall(env, 'appUrl', {})) || 'https://rma-cloud.workers.dev';
      const consoleUrl = env.CONSOLE_HOST ? `https://${env.CONSOLE_HOST}/console` : `${appUrl.replace(/\/+$/, '')}/console`;
      const mail = offsiteAlertEmail({ appName: env.APP_NAME || 'TrackMyRMA', consoleUrl, st });
      for (const o of await dcall(env, 'operatorEmails', {})) await sendMail(env, { to: o.email, ...mail });
    } catch (e) { console.error('offsite alert', e); }
  }
  await dcall(env, 'offsiteStatusSave', { status: st, op, ip });
  console.log('offsite', JSON.stringify({ ...st, errors: st.errors.slice(0, 5) }));
  return st;
}

// Sends the customer step emails queued by the last change (customer_updates setting) and records the results.
async function flushCustomerNotices(env, user, url) {
  try {
    const r = await ccall(env, user, 'takeCustomerNotices', {});
    if (!r.items?.length) return;
    const app = await appOrigin(env, url);
    const results = [];
    for (const n of r.items) {
      const s = await companyMail(env, user.companyId, { to: n.to, ...customerStatusEmail({ appUrl: app, centre: r.centre, view: n.view, token: n.token, contact: n.contact }) }, { companyName: user.companyName });
      results.push({ noticeId: n.noticeId, to: n.to, ok: s.ok, error: s.error });
    }
    await ccall(env, user, 'customerNoticeResults', { results });
  } catch (e) {
    console.error('customer notices', e);
  }
}

async function appOrigin(env, url) {
  if (env.APP_URL) return env.APP_URL.replace(/\/+$/, '');
  if (env.CONSOLE_HOST && url.hostname === env.CONSOLE_HOST) return (await dcall(env, 'appUrl', {})) || url.origin;
  return url.origin;
}

async function handleConsole(request, env, ctx, url, path, method, client) {
  const appName = env.APP_NAME || 'TrackMyRMA';
  const cookie = (t) => ({ 'Set-Cookie': sessionCookie(t, CCOOKIE) });

  // ---- before login ----
  // First console operator. Two ways, both secure:
  //  1. Signed in to the RMA app as the owner (the login that did the very first setup, already protected by 2FA):
  //     just email + password, then the authenticator. No setup key needed.
  //  2. Otherwise (e.g. console on its own domain): the CONSOLE_SETUP_KEY secret.
  const ownerSession = async () => {
    const s = await dcall(env, 'touch', { token: readCookie(request) });
    return s && s.isOwner ? s : null;
  };
  if (path === '/api/console/setup' && method === 'GET') {
    const st = await dcall(env, 'consoleNeedsSetup', {});
    const owner = st.needsSetup ? await ownerSession() : null;
    return json({ ...st, keyConfigured: !!env.CONSOLE_SETUP_KEY, owner: owner ? { name: owner.name, email: owner.email } : null },
      200, owner?.newToken ? { 'Set-Cookie': sessionCookie(owner.newToken) } : {});
  }
  if (path === '/api/console/setup' && method === 'POST') {
    const b = await body(request);
    const owner = await ownerSession();
    let name = owner?.name;
    if (!owner) {
      if (!env.CONSOLE_SETUP_KEY) return err(403, 'To set up the console, first log in to the RMA app with the account that did the first setup, then open /console again.');
      if (!timingSafeEqual(String(b.key || ''), env.CONSOLE_SETUP_KEY)) {
        await new Promise((r) => setTimeout(r, 800));
        throw new ValidationError({ key: 'Setup key is not correct' });
      }
      name = new Checker(b).text('name', { required: true, max: 80, label: 'Your name' }).done().name;
    }
    const v = new Checker(b).email('email', { required: true }).done();
    if (b.password !== b.confirm) throw new ValidationError({ confirm: 'Passwords do not match' });
    await checkNewPassword(b.password, v.email);
    return json(await dcall(env, 'consoleSetupStart', { name: name || v.email.split('@')[0], email: v.email, password: b.password, ip: client.ip }),
      200, owner?.newToken ? { 'Set-Cookie': sessionCookie(owner.newToken) } : {});
  }
  if (path === '/api/console/enroll' && method === 'POST') {
    const b = await body(request);
    if (!/^\d{6}$/.test(String(b.code || ''))) throw new ValidationError({ code: 'Enter the 6-digit code from your authenticator app' });
    const d = await dcall(env, 'consoleEnrollFinish', { setupToken: b.setupToken, code: String(b.code), client });
    return json({ recoveryCodes: d.recoveryCodes, op: d.op }, 200, cookie(d.token));
  }
  if (path === '/api/console/invite/check' && method === 'POST') return json(await dcall(env, 'consoleInviteCheck', { token: String((await body(request)).token || '') }));
  if (path === '/api/console/invite/accept' && method === 'POST') {
    const b = await body(request);
    const inv = await dcall(env, 'consoleInviteCheck', { token: String(b.token || '') });
    if (b.password !== b.confirm) throw new ValidationError({ confirm: 'Passwords do not match' });
    await checkNewPassword(b.password, inv.email);
    return json(await dcall(env, 'consoleInviteStart', { token: String(b.token), password: b.password, ip: client.ip }));
  }
  if (path === '/api/console/login' && method === 'POST') {
    const b = await body(request);
    const v = new Checker(b).email('email', { required: true }).text('password', { required: true, max: 128, label: 'Password' }).done();
    return json(await dcall(env, 'consoleLogin', { email: v.email, password: b.password, client }));
  }
  if (path === '/api/console/login/verify' && method === 'POST') {
    const b = await body(request);
    const d = await dcall(env, 'consoleVerify', { loginToken: b.loginToken, code: String(b.code || '').trim(), recoveryCode: b.recoveryCode, client });
    return json({ op: d.op }, 200, cookie(d.token));
  }
  if (path === '/api/console/logout' && method === 'POST') {
    await dcall(env, 'consoleLogout', { token: readCookie(request, CCOOKIE) });
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie(CCOOKIE) });
  }

  // ---- signed in ----
  const s = await dcall(env, 'consoleTouch', { token: readCookie(request, CCOOKIE) });
  if (!s) return err(401, 'Your console session ended. Please log in again.', { code: 'session_ended' });
  const op = { opId: s.opId, email: s.email, name: s.name, sessionId: s.sessionId };
  const respond = (data, status = 200) => json(data, status, s.newToken ? cookie(s.newToken) : {});
  const app = await appOrigin(env, url);
  const sendInvite = async (data, companyName, reset = false) => {
    const mail = inviteEmail({ appName, appUrl: app, name: data.user.name, token: data.invite.token, days: data.invite.days, companies: [companyName], invitedBy: op.name, reset });
    const sent = await sendMail(env, { to: data.user.email, ...mail });
    return { emailed: sent.ok, emailError: sent.ok ? null : sent.error, link: inviteLink(app, data.invite.token), days: data.invite.days, companyCode: data.companyCode };
  };

  if (path === '/api/console/me' && method === 'GET') return respond({ op: await dcall(env, 'consoleMe', { op }), idleMinutes: s.idleMinutes, appUrl: app });
  if (path === '/api/console/ping' && method === 'POST') return respond({ ok: true });
  if (path === '/api/console/change-password' && method === 'POST') {
    const b = await body(request);
    const errs = {};
    if (!b.current) errs.current = 'Enter your current password';
    if (!/^\d{6}$/.test(String(b.code || ''))) errs.code = 'Enter the 6-digit code from your authenticator app';
    if (b.password !== b.confirm) errs.confirm = 'Passwords do not match';
    if (Object.keys(errs).length) throw new ValidationError(errs);
    await checkNewPassword(b.password, op.email);
    const r = await dcall(env, 'consoleChangePassword', { op, current: b.current, password: b.password, code: String(b.code) });
    ctx.waitUntil(sendMail(env, { to: r.email, ...passwordChangedEmail({ appName: `${appName} Console`, appUrl: url.origin, name: r.name, how: 'change', client }) }));
    return respond({ ok: true });
  }
  if (path === '/api/console/recovery-codes' && method === 'POST') {
    const b = await body(request);
    if (!/^\d{6}$/.test(String(b.code || ''))) throw new ValidationError({ code: 'Enter the 6-digit code from your authenticator app' });
    return respond(await dcall(env, 'consoleRecoveryCodes', { op, code: String(b.code) }));
  }

  if (path === '/api/console/companies' && method === 'GET') return respond(await dcall(env, 'consoleCompanies', {}));
  if (path === '/api/console/companies' && method === 'POST') {
    const b = await body(request);
    const data = companyData(b.company || {}, true);
    const admin = new Checker(b.admin || {}).text('name', { required: true, max: 80, label: 'Admin name' }).email('email', { required: true, label: 'Admin email' }).done();
    const r = await dcall(env, 'consoleCreateCompany', { op, data, admin, ip: client.ip });
    return respond({ company: r.company, user: r.user, ...(await sendInvite(r, r.company.name)) });
  }
  let m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})$/);
  if (m && method === 'GET') {
    const d = await dcall(env, 'consoleCompany', { op, id: m[1] });
    const stub = company(env, m[1]);
    return respond({ ...d, transactions: await stub.transactionCounts(), support: await stub.supportStatus() });
  }
  if (m && method === 'POST') return respond(await dcall(env, 'consoleUpdateCompany', { op, id: m[1], data: companyData(await body(request), false), ip: client.ip }));
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/export$/);
  if (m && method === 'GET') {
    const data = await company(env, m[1]).supportExport({ op });
    if (data.denied) return err(403, "Support access is off for this company. Its Admin can turn it on for 24 hours: Settings > Privacy & data > Allow support access.", { code: 'support_off' });
    const rows = Object.values(data.tables).reduce((a, t) => a + t.length, 0);
    const co = await dcall(env, 'consoleExportLog', { op, id: m[1], detail: `${rows} rows, ${data.photos.length} photos, ${data.files.length} files`, ip: client.ip });
    return respond({ company: co, exportedAt: new Date().toISOString(), ...data });
  }
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/export\/(photo|file)\/([A-Za-z0-9_.:-]{1,80})$/);
  if (m && method === 'GET') {
    const f = await company(env, m[1]).supportFile({ kind: m[2], id: m[3] });
    if (f?.denied) return err(403, "Support access is off for this company. Its Admin can turn it on for 24 hours: Settings > Privacy & data > Allow support access.", { code: 'support_off' });
    if (!f) return err(404, 'Not found');
    let body = f.bytes;
    if (f.store === 'r2') {
      const o = env.FILES ? await env.FILES.get(`co/${m[1]}/photo/${m[3]}`) : null;
      if (!o) return err(404, 'Photo file missing');
      body = o.body;
    }
    return new Response(body, { headers: { 'Content-Type': f.mime, 'Cache-Control': 'no-store' } });
  }
  // Restore a company's data from a backup file (needs the company's support access to be on).
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/restore(\/undo|\/info)?$/);
  if (m && (method === 'POST' || method === 'GET')) {
    const stub = company(env, m[1]);
    const denied = () => err(403, 'Support access is off for this company. Its Admin can turn it on for 24 hours: Settings > Privacy & data > Allow support access.', { code: 'support_off' });
    if (m[2] === '/info') return respond({ lastPoint: await stub.restoreLast(), support: await stub.supportStatus() });
    const b = await body(request, 60 * 1024 * 1024);
    const co = (await dcall(env, 'consoleCompany', { op, id: m[1] })).company;
    if (m[2] === '/undo') {
      if (String(b.confirm || '').trim().toUpperCase() !== String(co.code).toUpperCase()) throw new ValidationError({ confirm: `Type the company code ${co.code} to confirm` });
      const r = await stub.restoreUndo({ op: op.name });
      if (r.denied) return denied();
      await dcall(env, 'consoleExportLog', { op, id: m[1], detail: 'restore undone (data put back to the restore point)', ip: client.ip });
      return respond(r);
    }
    if (b.preview) { const r = await stub.restorePreview({ op: op.name, backup: b.backup, companyId: m[1] }); return r.denied ? denied() : respond(r); }
    if (String(b.confirm || '').trim().toUpperCase() !== String(co.code).toUpperCase()) throw new ValidationError({ confirm: `Type the company code ${co.code} to confirm` });
    const r = await stub.restoreApply({ op: op.name, backup: b.backup, companyId: m[1], note: b.note });
    if (r.denied) return denied();
    await dcall(env, 'consoleExportLog', { op, id: m[1], detail: `data restored from the backup of ${b.backup?.exportedAt || 'unknown date'}`, ip: client.ip });
    return respond(r);
  }
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/logo$/);
  if (m) {
    const sys = { userId: null, name: `${op.name} (console)`, role: 'Admin', companyId: m[1] };
    if (method === 'GET') {
      const l = await ccall(env, sys, 'getLogo');
      return l ? new Response(l.bytes, { headers: { 'Content-Type': l.mime, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } }) : err(404, 'No logo');
    }
    if (method === 'POST') {
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > 1024 * 1024) throw new ValidationError({ logo: 'Logo must be under 1 MB' });
      const mime = sniff(bytes);
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) throw new ValidationError({ logo: 'Upload a PNG, JPG or WebP image' });
      const r = await ccall(env, sys, 'putLogo', { bytes, mime });
      await dcall(env, 'consoleExportLog', { op, id: m[1], detail: 'company logo uploaded', ip: client.ip }).catch(() => {});
      return respond({ logoAt: r.logoAt });
    }
    if (method === 'DELETE') { const r = await ccall(env, sys, 'deleteLogo'); return respond({ logoAt: r.logoAt }); }
  }
  if (path === '/api/console/offsite' && method === 'GET') {
    const c = offsiteConfig(env);
    return respond({ ready: c.ready, target: c.ready ? c.target : null, encrypted: c.encrypted, status: await dcall(env, 'offsiteStatusGet', {}), today: istDay() });
  }
  if (path === '/api/console/offsite/run' && method === 'POST') {
    if (!offsiteConfig(env).ready) return err(409, 'Offsite storage is not set up yet. Add the OFFSITE_ settings in Cloudflare first.');
    const st = await runOffsite(env, { how: `console (${op.name})`, maxMs: 60e3, op, ip: client.ip });
    return respond({ ready: true, status: st });
  }
  if (path === '/api/console/look' && method === 'GET') return respond(await dcall(env, 'consoleLookGet', {}));
  if (path === '/api/console/look' && method === 'POST') { const lb = await body(request); return respond(await dcall(env, 'consoleLookSave', { op, signin3d: lb.signin3d, repairMain: lb.repairMain, ip: client.ip })); }
  if (path === '/api/console/payment' && method === 'GET') return respond(await dcall(env, 'consolePaymentGet', {}));
  if (path === '/api/console/payment' && method === 'POST') return respond(await dcall(env, 'consolePaymentSave', { op, payment: (await body(request)).payment, ip: client.ip }));
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/(extend-trial|mark-paid)$/);
  if (m && method === 'POST') {
    const b = await body(request);
    const d = m[2] === 'extend-trial'
      ? await dcall(env, 'consoleExtendTrial', { op, id: m[1], amount: b.amount, ref: b.ref, ip: client.ip })
      : await dcall(env, 'consoleMarkPaid', { op, id: m[1], validUntil: b.validUntil, amount: b.amount, ref: b.ref, ip: client.ip });
    return respond({ ...d, transactions: await company(env, m[1]).transactionCounts() });
  }
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/remind$/);
  if (m && method === 'POST') {
    const n = await dcall(env, 'consoleRemindInfo', { op, id: m[1], ip: client.ip });
    const sent = [];
    for (const p of n.people) {
      const r = await sendMail(env, { to: p.email, ...accessEmail({ appName, appUrl: app, kind: n.kind, company: n.company, info: n.info, payment: n.payment, recipientName: p.name }) });
      sent.push({ to: p.email, ok: r.ok, error: r.ok ? null : r.error });
    }
    return respond({ sent });
  }
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/delete$/);
  if (m && method === 'POST') {
    const b = await body(request);
    // Only a company with no RMAs, OEM batches or care packs can be deleted (or a trial past its 60-day data period).
    const tx = await company(env, m[1]).transactionCounts();
    const chk = await dcall(env, 'consoleDeleteCheck', { op, id: m[1], confirmCode: b.confirmCode, code: b.code, tx, ip: client.ip });
    await company(env, m[1]).wipeAll();
    if (env.FILES) {
      let cursor;
      do {
        const page = await env.FILES.list({ prefix: `co/${m[1]}/`, cursor });
        if (page.objects.length) await env.FILES.delete(page.objects.map((o) => o.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
    return respond(await dcall(env, 'consoleDeleteFinish', { op, id: m[1], token: chk.token, ip: client.ip }));
  }
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/signout-all$/);
  if (m && method === 'POST') return respond(await dcall(env, 'consoleSignOutAll', { op, id: m[1] }));
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/users$/);
  if (m && method === 'POST') {
    const b = await body(request);
    const v = new Checker(b).text('name', { required: true, max: 80, label: 'Name' }).email('email', { required: true })
      .oneOf('role', ROLES, { required: true, label: 'Role' }).bool('dupOverride').done();
    const data = await dcall(env, 'consoleAct', { op, companyId: m[1], action: 'inviteUser', args: { name: v.name, email: v.email, role: v.role, dupOverride: !!v.dupOverride } });
    const co = await dcall(env, 'consoleCompany', { op, id: m[1] });
    return respond({ user: data.user, ...(await sendInvite(data, co.company.name)) });
  }
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/users\/([0-9a-f-]{36})$/);
  if (m && method === 'POST') {
    const b = await body(request);
    const args = { userId: m[2] };
    if (b.role !== undefined) args.role = String(b.role);
    if (b.dupOverride !== undefined) args.dupOverride = b.dupOverride === true;
    if (b.bulkPhotos !== undefined) args.bulkPhotos = b.bulkPhotos === true;
    if (b.disabled !== undefined) args.disabled = b.disabled === true;
    return respond(await dcall(env, 'consoleAct', { op, companyId: m[1], action: 'updateUser', args }));
  }
  if (m && method === 'DELETE') return respond(await dcall(env, 'consoleAct', { op, companyId: m[1], action: 'removeUser', args: { userId: m[2] } }));
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/users\/([0-9a-f-]{36})\/(resend-invite|reset-login)$/);
  if (m && method === 'POST') {
    const reset = m[3] === 'reset-login';
    const data = await dcall(env, 'consoleAct', { op, companyId: m[1], action: reset ? 'resetSignIn' : 'resendInvite', args: { userId: m[2] } });
    const co = await dcall(env, 'consoleCompany', { op, id: m[1] });
    return respond({ user: data.user, ...(await sendInvite(data, co.company.name, reset)) });
  }
  m = path.match(/^\/api\/console\/companies\/([0-9a-f-]{36})\/sessions\/([0-9a-f-]{36})$/);
  if (m && method === 'DELETE') return respond(await dcall(env, 'consoleAct', { op, companyId: m[1], action: 'endSession', args: { id: m[2] } }));

  if (path === '/api/console/operators' && method === 'GET') return respond({ operators: await dcall(env, 'consoleOperators', {}), you: op.opId });
  if (path === '/api/console/operators' && method === 'POST') {
    const v = new Checker(await body(request)).text('name', { required: true, max: 80, label: 'Name' }).email('email', { required: true }).done();
    const d = await dcall(env, 'consoleInviteOperator', { op, name: v.name, email: v.email });
    const mail = consoleInviteEmail({ appName, consoleUrl: url.origin, name: d.user.name, token: d.invite.token, days: d.invite.days, invitedBy: op.name });
    const sent = await sendMail(env, { to: d.user.email, ...mail });
    return respond({ user: d.user, emailed: sent.ok, emailError: sent.ok ? null : sent.error, link: `${url.origin}/console/invite#token=${encodeURIComponent(d.invite.token)}`, days: d.invite.days });
  }
  m = path.match(/^\/api\/console\/operators\/([0-9a-f-]{36})$/);
  if (m && method === 'POST') return respond(await dcall(env, 'consoleUpdateOperator', { op, id: m[1], disabled: (await body(request)).disabled === true }));
  m = path.match(/^\/api\/console\/operators\/([0-9a-f-]{36})\/reset$/);
  if (m && method === 'POST') {
    const d = await dcall(env, 'consoleResetOperator', { op, id: m[1] });
    const mail = consoleInviteEmail({ appName, consoleUrl: url.origin, name: d.user.name, token: d.invite.token, days: d.invite.days, invitedBy: op.name, reset: true });
    const sent = await sendMail(env, { to: d.user.email, ...mail });
    return respond({ user: d.user, emailed: sent.ok, emailError: sent.ok ? null : sent.error, link: `${url.origin}/console/invite#token=${encodeURIComponent(d.invite.token)}`, days: d.invite.days });
  }
  if (path === '/api/console/log' && method === 'GET') return respond(await dcall(env, 'consoleLogView', { limit: url.searchParams.get('limit') }));
  return err(404, 'Not found');
}

function mainHost(env) {
  try { return env.APP_URL ? new URL(env.APP_URL).hostname : ''; } catch { return ''; }
}
function isLocalHost(h) {
  return h === 'localhost' || h === '127.0.0.1' || h.endsWith('.workers.dev');
}

// Pages: the RMA app and the console are two single-page sites in one Worker.
// With CONSOLE_HOST set, the console answers only on that hostname; /console on the app hostname redirects there.
async function serveStatic(request, env, url) {
  const host = env.CONSOLE_HOST;
  const onConsoleHost = !!host && url.hostname === host;
  // Extra domains (old address, .in / .co.in, www) send pages to the main address in APP_URL.
  // /api and /sw.js still answer everywhere, so an app installed from the old address can update itself.
  const main = mainHost(env);
  if (main && url.hostname !== main && !onConsoleHost && !isLocalHost(url.hostname) && url.pathname !== '/sw.js'
      && (request.method === 'GET' || request.method === 'HEAD')) {
    return Response.redirect(new URL(url.pathname + url.search, env.APP_URL).toString(), 301);
  }
  const isConsolePath = url.pathname === '/console' || url.pathname.startsWith('/console/');
  const consolePage = () => env.ASSETS.fetch(new Request(new URL('/console', url), { headers: request.headers }));
  if (onConsoleHost) {
    if (isConsolePath) return consolePage();
    if (/\.[a-z0-9]{2,8}$/i.test(url.pathname)) return env.ASSETS.fetch(request);
    return Response.redirect(new URL('/console', url), 302);
  }
  // Console moved to its own hostname: send old bookmarks there instead of a bare "Not found".
  if (isConsolePath) return host ? Response.redirect(`https://${host}/console`, 302) : consolePage();
  if (request.method === 'GET' || request.method === 'HEAD') {
    const site = siteOrigin(env, url);
    if (url.pathname === '/robots.txt') return textFile(robotsTxt(site), 'text/plain');
    if (url.pathname === '/sitemap.xml') return textFile(sitemapXml(site), 'application/xml');
    // Public landing page: "/" for anyone without a session cookie (search engines, new visitors).
    // Signed-in users still get the app at "/". The landing page sends installed apps on to /login.
    if (url.pathname === '/' && !readCookie(request)) return landingPage(request, env, url, site);
    if (url.pathname === '/home' || url.pathname === '/home.html') return Response.redirect(new URL('/', url).toString(), 301);
  }
  return env.ASSETS.fetch(request);
}

// Public address used in robots.txt, the sitemap and the landing page's canonical link.
function siteOrigin(env, url) {
  try { if (env.APP_URL) return new URL(env.APP_URL).origin; } catch { /* fall through */ }
  return url.origin;
}
function textFile(body, type) {
  return new Response(body, { headers: { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' } });
}
function robotsTxt(site) {
  return [
    'User-agent: *',
    'Allow: /',
    // App internals and private links: nothing for search engines there.
    'Disallow: /api/',
    'Disallow: /console',
    'Disallow: /t/',
    'Disallow: /track',
    'Disallow: /invite',
    'Disallow: /setup',
    'Disallow: /reset-password',
    'Disallow: /forgot-password',
    '',
    `Sitemap: ${site}/sitemap.xml`,
    '',
  ].join('\n');
}
function sitemapXml(site) {
  const pages = [['/', '1.0'], ['/help', '0.7'], ['/signup', '0.5'], ['/privacy', '0.3'], ['/terms', '0.3']];
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + pages.map(([p, pr]) => `  <url><loc>${site}${p}</loc><priority>${pr}</priority></url>`).join('\n')
    + '\n</urlset>\n';
}
async function landingPage(request, env, url, site) {
  const res = await env.ASSETS.fetch(new Request(new URL('/home', url), { headers: request.headers }));
  if (!res.ok) return env.ASSETS.fetch(request);
  const html = (await res.text()).replaceAll('{{SITE}}', site);
  const headers = new Headers(res.headers);
  headers.delete('Content-Length');
  headers.delete('ETag');
  // Vary on Cookie: signed-in users get the app at the same address.
  headers.set('Vary', 'Cookie');
  headers.set('Cache-Control', 'no-cache');
  return new Response(request.method === 'HEAD' ? null : html, { status: 200, headers });
}

function consoleUrlOf(env, appUrl) {
  return env.CONSOLE_HOST ? `https://${env.CONSOLE_HOST}/console` : `${appUrl.replace(/\/+$/, '')}/console`;
}

const cpItems = (list = []) => list.map((i) => ({ ...i, ticket_no: i.invoice, serial: '', part: i.detail, href: `/care-packs/${i.id}`, age: null }));

// Daily job (9 am IST). Each company decides how often (Company settings > Reminders):
// - staff: the "needs a next step" list every N days, plus RMAs stuck in one step for N days
// - OEMs: one chaser per OEM listing its RMAs with no OEM RMA number / part not back after N days
// Something is marked as sent only after its email went out, so a failed email is tried again the next day.
// Hourly (10 am – 6 pm IST, Mon–Sat): read OEM case emails and update RMAs, for companies that turned it on.
async function runOemMail(env) {
  const appUrl = env.APP_URL || (await dcall(env, 'appUrl', {})) || 'https://rma-cloud.workers.dev';
  const companies = await dcall(env, 'reminderRecipients', {});
  for (const c of companies) {
    const sys = { userId: null, name: 'System', role: 'System', companyId: c.companyId, companyName: c.name, ticketPrefix: c.ticketPrefix };
    try {
      const r = await ccall(env, sys, 'oemMailRun', {});
      if (r?.updated) await flushCustomerNotices(env, sys, new URL(appUrl));
    } catch (e) { console.error('oem mail', c.code, e); }
  }
}

// Daily 8:30 am IST: new delivery challans in Zoho Books → RMAs on them received, dispatched and closed;
// the list of RMAs closed (and DCs that need correcting) goes to the company's RMA mailbox.
async function runDcRead(env) {
  const companies = await dcall(env, 'reminderRecipients', {});
  for (const c of companies) {
    const sys = { userId: null, name: 'System', role: 'System', companyId: c.companyId, companyName: c.name, ticketPrefix: c.ticketPrefix };
    try {
      const r = await ccall(env, sys, 'dcReadRun', {});
      if (r?.skipped) continue;
      await mailDcSummary(env, c, r);
    } catch (e) { console.error('dc read', c.code, e); await ccall(env, sys, 'jobFailed', { job: 'dc', error: e.message }).catch(() => {}); }
  }
}
function dcSummaryMail(companyName, r, todayIso) {
  const name = String(r.notifyTo || '').split('@')[0].split(/[._-]/)[0];
  const hi = name ? `Hi ${name.charAt(0).toUpperCase()}${name.slice(1)},` : 'Hi,';
  const rows = r.closedList.map((x) => `<tr><td>${htmlEsc(x.caseNo)}</td><td>${htmlEsc(x.ticket_no)}</td><td>${htmlEsc(x.printer)}</td><td>${htmlEsc(x.repl)}</td><td>${htmlEsc(x.dc)}</td><td>${htmlEsc(x.date)}</td><td>${htmlEsc(x.customer)}</td></tr>`).join('');
  const flags = (r.flagged || []).map((x) => `<li>${htmlEsc(x.dc)}${x.caseNo ? ` · RMA ${htmlEsc(x.caseNo)}` : ''}: ${htmlEsc(x.detail)}</li>`).join('');
  const html = `<p>${hi}</p><p>Greetings!!</p>`
    + (r.closedList.length ? `<p>These RMAs were closed today from the delivery challans in Zoho Books:</p>
<table border="1" cellpadding="4" cellspacing="0" style="border-collapse:collapse"><tr><th>OEM RMA No</th><th>RMA</th><th>Printer S/No</th><th>Replacement S/No</th><th>DC No</th><th>DC date</th><th>Customer</th></tr>${rows}</table>
<p>Closed RMA numbers: ${r.closedList.map((x) => htmlEsc(x.caseNo)).join(', ')}</p>` : '<p>No RMA was closed from delivery challans today.</p>')
    + (flags ? `<p>Please check these (not changed):</p><ul>${flags}</ul>` : '')
    + `<p>Regards,<br>${htmlEsc(companyName)} – TrackMyRMA</p>`;
  return { subject: `RMAs closed from delivery challans – ${todayIso} (${r.closedList.length})`, html };
}
async function mailDcSummary(env, c, r) {
  if (!r.notifyTo || (!r.closedList?.length && !r.flagged?.length)) return;
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const m = dcSummaryMail(c.name, r, today);
  const sent = await companyMail(env, c.companyId, { to: r.notifyTo, ...m }, { companyName: c.name });
  if (!sent.ok) console.error('dc summary mail', c.code, sent.error);
}

// Daily 8 am IST: read new Zoho sales invoices into the warranty register (before the working day starts).
async function runInvoiceRead(env) {
  const companies = await dcall(env, 'reminderRecipients', {});
  for (const c of companies) {
    const sys = { userId: null, name: 'System', role: 'System', companyId: c.companyId, companyName: c.name, ticketPrefix: c.ticketPrefix };
    try { await ccall(env, sys, 'wrScheduled', {}); } catch (e) { console.error('warranty sync', c.code, e); await ccall(env, sys, 'jobFailed', { job: 'invoices', error: e.message }).catch(() => {}); }
  }
}

// Daily 9 am IST: the automation report to each company's chosen addresses (one email each, "Hi <name>,").
async function sendDigest(env, c, { force = false } = {}) {
  const sys = { userId: null, name: 'System', role: 'System', companyId: c.companyId, companyName: c.name, ticketPrefix: c.ticketPrefix };
  const d = await ccall(env, sys, 'digestBuild', { companyName: c.name, force });
  if (!d || !d.to.length) return { sent: 0, skipped: true };
  let sent = 0; const errors = [];
  for (const to of d.to) {
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p>${htmlEsc(digestGreeting(to))}</p><p>Greetings!!</p>${d.body}</div>`;
    const r = await companyMail(env, c.companyId, { to, subject: d.subject, html }, { companyName: c.name });
    if (r?.ok) sent++; else errors.push(`${to}: ${r?.error || 'not sent'}`);
  }
  await ccall(env, sys, 'digestSent', { ok: !errors.length, error: errors.join('; ') || null }).catch(() => {});
  return { sent, errors };
}
// Photos uploaded on the repair page but never sent are removed after a day.
async function runRepairPurge(env) {
  const companies = await dcall(env, 'reminderRecipients', {});
  for (const c of companies) {
    const sys = { userId: null, name: 'System', role: 'System', companyId: c.companyId, companyName: c.name, ticketPrefix: c.ticketPrefix };
    try {
      const r = await ccall(env, sys, 'repairPurge', {});
      if (env.FILES && r.r2?.length) await Promise.all(r.r2.map((id) => env.FILES.delete(`co/${c.companyId}/photo/${id}`)));
    } catch (e) { console.error('repair purge', c.code, e); }
  }
}
async function runDigest(env) {
  const companies = await dcall(env, 'reminderRecipients', {});
  for (const c of companies) {
    try { await sendDigest(env, c); } catch (e) { console.error('daily report', c.code, e); }
  }
}

// On the 1st of the month (IST): last month's RMA summary to each company's Admins and Managers, where turned on.
async function runMonthlySummary(env) {
  const companies = await dcall(env, 'reminderRecipients', {});
  for (const c of companies) {
    const sys = { userId: null, name: 'System', role: 'System', companyId: c.companyId, companyName: c.name, ticketPrefix: c.ticketPrefix };
    try {
      const m = await ccall(env, sys, 'reportMonthlyMail', { companyName: c.name });
      if (!m) continue;
      for (const p of c.people) await companyMail(env, c.companyId, { to: p.email, subject: m.subject, html: m.html }, { companyName: c.name });
    } catch (e) { console.error('monthly summary', c.code, e); }
  }
}

async function runReminders(env, appUrl) {
  const appName = env.APP_NAME || 'TrackMyRMA';
  const companies = await dcall(env, 'reminderRecipients', {});
  const report = [];
  for (const c of companies) {
    const sys = { userId: null, name: 'System', role: 'System', companyId: c.companyId, companyName: c.name, ticketPrefix: c.ticketPrefix };
    let d;
    try { d = await ccall(env, sys, 'reminderRun', {}); } catch (e) { console.error('reminders', c.code, e); continue; }
    const row = { company: c.code, staff: [], oem: [] };
    const items = [...(d.staffList ? [...d.staffList.items, ...cpItems(d.staffList.carePack)] : []), ...d.stuck];
    if (items.length) {
      const people = [...c.people, ...d.extraTo.map((email) => ({ email, name: '' }))];
      const seen = new Set();
      let anyOk = false;
      for (const p of people) {
        if (seen.has(p.email)) continue;
        seen.add(p.email);
        const r = await companyMail(env, c.companyId, { to: p.email, ...reminderEmail({ appName, appUrl, companyName: c.name, items, recipientName: p.name }) }, { companyName: c.name });
        anyOk = anyOk || r.ok;
        row.staff.push({ to: p.email, ok: r.ok, error: r.error });
      }
      if (anyOk) await ccall(env, sys, 'reminderMark', { list: !!d.staffList, ids: d.stuck.map((i) => i.id), kind: 'stuck' });
    }
    for (const g of d.oemGroups) {
      if (!g.to.length) { row.oem.push({ oem: g.oemName, ok: false, error: 'No OEM email address' }); continue; }
      const mail = oemChaseEmail({ companyName: c.name, company: g.company, oemName: g.oemName, rmas: g.rmas });
      const r = await companyMail(env, c.companyId, { to: g.to, cc: g.cc, bcc: g.bcc, replyTo: g.replyTo, fromName: c.name, ...mail }, { companyName: c.name });
      row.oem.push({ oem: g.oemName, to: g.to, rmas: g.rmas.length, ok: r.ok, via: r.via, error: r.error });
      if (r.ok) {
        for (const kind of ['oem_rma', 'oem_part']) {
          const ids = g.rmas.filter((x) => x.kind === kind).map((x) => x.id);
          if (ids.length) await ccall(env, sys, 'reminderMark', { ids, kind });
        }
      }
    }
    if (row.staff.length || row.oem.length) report.push(row);
  }
  // Trial / access reminders to each company's Admins.
  const { notices, payment } = await dcall(env, 'accessNotices', {});
  for (const n of notices) {
    for (const p of n.people) {
      const r = await sendMail(env, { to: p.email, ...accessEmail({ appName, appUrl, kind: n.kind, company: n.company, info: n.info, payment, recipientName: p.name }) });
      report.push({ company: n.company.code, access: n.kind, to: p.email, ok: r.ok, error: r.error });
    }
  }
  // Daily summary for the service provider: sign-ups, buying signals, access ending / ended.
  const d = await dcall(env, 'providerDigest', {});
  if (d.signups.length + d.hot.length + d.ending.length + d.readOnly.length + d.ended.length) {
    const sentToCustomers = report.filter((r) => r.access);
    for (const o of d.to) {
      const r = await sendMail(env, { to: o.email, ...providerDigestEmail({ appName, consoleUrl: consoleUrlOf(env, appUrl), d, sentToCustomers }) });
      report.push({ provider: o.email, ok: r.ok, error: r.error });
    }
  }
  console.log('reminders', JSON.stringify(report));
  return report;
}

// ---------- Customer repair page ----------
async function repairPC(env, coId, methodName, args) {
  const r = await company(env, coId).publicCall(methodName, args);
  if (r.error) {
    if (r.error.fields) throw new ValidationError(r.error.fields);
    throw Object.assign(new Error(r.error.message), { status: r.error.status || 500 });
  }
  return r.data;
}
function repairCustomerMail({ companyName, r, promo, siteUrl }) {
  const first = String(r.customer.name || '').trim().split(/\s+/)[0] || '';
  const rows = r.printers.map((p, i) => `<tr><td>${i + 1}</td><td style="font-family:monospace">${htmlEsc(p.serial)}</td><td>${htmlEsc(p.model || '')}</td><td>${htmlEsc(p.status)}</td></tr>`).join('');
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p>Hi ${htmlEsc(first)},</p><p>Greetings!!</p>
<p>We have received your repair request <b>${htmlEsc(r.ref)}</b> for ${r.printers.length} printer${r.printers.length === 1 ? '' : 's'}:</p>
<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:13px"><tr style="background:#f3f2f8"><th>#</th><th align="left">Serial number</th><th align="left">Model</th><th align="left">Status</th></tr>${rows}</table>
<p>Our service team will check the photos and contact you within one working day with the next steps. Please keep the printers and their parts ready; do not open the printers.</p>
${r.customer.problem ? `<p>Problem you described: ${htmlEsc(r.customer.problem)}</p>` : ''}
${r.fee ? `<p>Processing fee for printers not bought from us: ₹${r.fee.base} + GST ${r.fee.gst}% = ₹${r.fee.each.toFixed(2)} × ${r.fee.count} = <b>₹${r.fee.total.toFixed(2)}</b>${r.fee.utr ? `, UTR ${htmlEsc(r.fee.utr)}` : ''}${r.fee.screenshot ? ' (screenshot received)' : ''}. We will confirm the payment.${r.fee.note ? `<br>${htmlEsc(r.fee.note)}` : ''}</p>` : ''}
<p>Regards,<br>${htmlEsc(companyName)} – Service</p>${promo ? `<p style="color:#555;font-size:13px">${htmlEsc(promo)}</p>` : ''}
<p style="color:#888;font-size:12px">You received this because you sent printers for repair${siteUrl ? ` on ${htmlEsc(siteUrl)}` : ''}. Reply to this email if anything is wrong.</p></div>`;
  return { subject: `Repair request ${r.ref} received – ${r.printers.length} printer${r.printers.length === 1 ? '' : 's'}`, html };
}
function repairStaffMail({ to, r, appUrl, paidOn }) {
  const paid = paidOn ? r.printers.filter((p) => p.route === 'paid').length : 0;
  const rows = r.printers.map((p, i) => `<tr><td>${i + 1}</td><td style="font-family:monospace">${htmlEsc(p.serial)}</td><td>${htmlEsc(p.model || '')}</td><td>${htmlEsc(p.status)}</td></tr>`).join('');
  const c = r.customer;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p>${htmlEsc(digestGreeting(to))}</p><p>Greetings!!</p>
<p>A customer sent ${r.printers.length} printer${r.printers.length === 1 ? '' : 's'} for repair on the repair page. Request <b>${htmlEsc(r.ref)}</b>.</p>
<table style="font-size:13px"><tr><td style="color:#666;padding-right:12px">Name</td><td>${htmlEsc(c.name)}</td></tr><tr><td style="color:#666">Email</td><td>${htmlEsc(c.email)}</td></tr>
<tr><td style="color:#666">Mobile</td><td>${htmlEsc(c.phone)}</td></tr><tr><td style="color:#666">Company (as typed)</td><td>${htmlEsc(c.company || '—')}</td></tr>
<tr><td style="color:#666">GSTIN</td><td>${htmlEsc(c.gstin || '—')}</td></tr><tr><td style="color:#666">Address</td><td>${htmlEsc(c.address || '—')}</td></tr>
<tr><td style="color:#666">Updates &amp; launches</td><td>${c.consent ? 'Yes, agreed' : 'No'}</td></tr>
<tr><td style="color:#666">Problem</td><td>${htmlEsc(c.problem || '—')}</td></tr></table>
<p></p><table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:13px"><tr style="background:#f3f2f8"><th>#</th><th align="left">Serial number</th><th align="left">Model</th><th align="left">Status</th></tr>${rows}</table>
${r.fee ? `<p><b>Processing fee ₹${r.fee.total.toFixed(2)}</b> (₹${r.fee.base} + GST ${r.fee.gst}% × ${r.fee.count} printer${r.fee.count === 1 ? '' : 's'} not found in our records): ${r.fee.utr ? `UTR <b>${htmlEsc(r.fee.utr)}</b>` : 'no UTR given'}${r.fee.screenshot ? ', screenshot on the draft' : ''}. Confirm it in the bank before accepting.</p>` : ''}
<p>${paid ? `Printers out of warranty or not in our records are waiting under <b>Paid repairs</b>: <a href="${htmlEsc(appUrl)}/paid-repairs?tab=requests">${htmlEsc(appUrl)}/paid-repairs?tab=requests</a>${paid < r.printers.length ? '<br>The others are <b>draft RMAs</b>: ' : ''}` : 'Each printer is a <b>draft RMA</b> waiting for review: '}${paid < r.printers.length ? `<a href="${htmlEsc(appUrl)}/drafts">${htmlEsc(appUrl)}/drafts</a>` : ''}</p>
<p>Regards,<br>TrackMyRMA</p></div>`;
  return { subject: `New repair request ${r.ref} – ${r.printers.length} printer${r.printers.length === 1 ? '' : 's'} (${c.company || c.name})`, html };
}

// ---------- Website help page "Book service" form ----------
// The company's website posts the booking here; it is emailed from the company's sending mailbox (e.g. jagdish@) to the
// addresses in Settings → Customer repair page → "Book service bookings go to", with Reply-To set to the customer.
const GST_CH = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
function gstinOk(g) {
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(g)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) { const p = GST_CH.indexOf(g[i]) * (i % 2 ? 2 : 1); sum += Math.floor(p / 36) + (p % 36); }
  return GST_CH[(36 - (sum % 36)) % 36] === g[14];
}
async function helpBooking(request, env, ctx, url, method, client) {
  const slug = String(url.searchParams.get('c') || '').trim().slice(0, 12);
  const co = await dcall(env, 'repairResolve', { slug });
  if (!co) return err(404, 'Not found');
  if (co.home && env.REPAIR_HOME_DEFAULTS) await repairPC(env, co.id, 'repairSeed', { defaults: env.REPAIR_HOME_DEFAULTS, patch: env.REPAIR_HOME_PATCH || '' });
  const cfg = await repairPC(env, co.id, 'helpBookingCfg', {});
  const hosts = new Set([...(cfg.hosts || []), ...(co.home ? String(env.HELP_BOOKING_SITES || '').split(',') : [])].map((h) => h.trim().toLowerCase().replace(/^www\./, '')).filter(Boolean));
  const origin = request.headers.get('Origin') || '';
  let host = '';
  try { host = new URL(origin).host.toLowerCase().replace(/^www\./, ''); } catch { host = ''; }
  if (!origin.startsWith('https://') || !hosts.has(host)) return err(403, 'Request blocked: wrong origin.');
  const cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' };
  const reply = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (method !== 'POST') return reply({ error: 'Not found' }, 404);
  await dcall(env, 'trackLimit', { ip: `help-booking:${client.ip}`, max: 20 });
  let b = {};
  try { b = await body(request, 20 * 1024); } catch (e) { return reply({ error: 'Please try again.' }, 400); }
  if (b.website) return reply({ ok: true }); // bots fill the hidden field
  const t = (v, n) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, n);
  const d = { model: t(b.model, 80), serial: t(b.serial, 60), name: t(b.name, 80), phone: t(b.phone, 30), email: t(b.email, 120).toLowerCase(), city: t(b.city, 60),
    company: t(b.company, 120), gstin: t(b.gstin, 15).toUpperCase().replace(/[^0-9A-Z]/g, ''), noGst: !!b.noGst, state: t(b.state, 60),
    problem: String(b.problem ?? '').trim().slice(0, 2000), lang: b.lang === 'hi' ? 'Hindi' : 'English', page: t(b.page, 200) };
  const missing = ['model', 'name', 'phone', 'email', 'city', 'problem'].filter((k) => !d[k]);
  if (missing.length) return reply({ error: 'Please fill in the fields marked *.', fields: missing }, 422);
  if (!/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(d.email)) return reply({ error: 'Please check the email address.', fields: ['email'] }, 422);
  if (!d.noGst && !gstinOk(d.gstin)) return reply({ error: 'Please check the GSTIN, or tick the box if you don\u2019t have GST.', fields: ['gstin'] }, 422);
  if (d.noGst) d.gstin = '';
  const to = (cfg.to || []).filter(Boolean);
  if (!to.length) return reply({ error: 'Bookings are not set up yet. Please call us.' }, 503);
  const row = (k, v) => `<tr><td style="color:#666;padding-right:12px;vertical-align:top">${k}</td><td>${htmlEsc(v || '—')}</td></tr>`;
  const subject = `Service booking – ${d.model} – ${d.company || d.name} (${d.city})`;
  const html = (rcpt) => `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p>${htmlEsc(digestGreeting(rcpt))}</p><p>Greetings!!</p>
<p>A customer booked a service from the website printer help page. Reply to this email to answer the customer directly.</p>
<table style="font-size:13px">${row('Printer model', d.model)}${row('Serial number', d.serial)}${row('Name', d.name)}${row('Mobile / WhatsApp', d.phone)}${row('Email', d.email)}
${row('City', d.city)}${row('Company', d.company)}${row('GSTIN', d.noGst ? 'No GST (unregistered customer)' : d.gstin)}${row('State (from GSTIN)', d.state)}${row('Problem', d.problem)}${row('Form language', d.lang)}${row('Page', d.page)}</table>
<p>Regards,<br>TrackMyRMA</p></div>`;
  const sent = [];
  for (const rcpt of to) sent.push(await companyMail(env, co.id, { to: rcpt, replyTo: d.email, subject, html: html(rcpt) }, { companyName: co.name }));
  if (!sent.some((x) => x.ok)) { console.error('help booking mail', sent.map((x) => x.error)); return reply({ error: 'We could not send your booking just now. Please call us.' }, 502); }
  // Confirmation to the customer. The booking already reached the help address, so a failure here never fails the booking.
  // The form is public, so this mail carries no free text from the form (no problem text, no links) and is capped per address and per company.
  let confirmed = false;
  try {
    await dcall(env, 'trackLimit', { ip: `help-confirm:${d.email}`, max: 3 });
    await dcall(env, 'trackLimit', { ip: `help-confirm-all:${co.id}`, max: 60 });
    const c = helpConfirmEmail(d, co.name, co.home ? String(env.HELP_BOOKING_PHONE || '') : '');
    const r = await companyMail(env, co.id, { to: d.email, replyTo: to[0], subject: c.subject, html: c.html }, { companyName: co.name });
    confirmed = !!r.ok;
    if (!r.ok) console.error('help booking confirmation', r.error);
  } catch (e) { console.error('help booking confirmation skipped', e?.message || e); }
  return reply({ ok: true, confirmed });
}

// Customer copy of a website Book service booking. Only short, cleaned fields go in, so the form can't be used to mail
// arbitrary text or links to strangers.
function helpConfirmEmail(d, companyName, phone) {
  const safe = (v, n) => { const x = String(v || '').replace(/[^\p{L}\p{M}\p{N} ()\/.,&+-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, n); return /https?|www\.|\.(com|in|net|org|io|ru|xyz)\b/i.test(x) ? '' : x; };
  const first = safe(String(d.name || '').split(' ')[0], 30).replace(/[^\p{L}\p{M}]/gu, '');
  const model = safe(d.model, 60), serial = safe(d.serial, 40), city = safe(d.city, 40), co = htmlEsc(companyName);
  const hi = d.lang === 'Hindi';
  const row = (k, v) => (v ? `<tr><td style="color:#666;padding-right:12px">${k}</td><td>${htmlEsc(v)}</td></tr>` : '');
  const tel = phone ? htmlEsc(phone) : '';
  const subject = hi ? `आपकी सर्विस बुकिंग मिल गई है – ${companyName}` : `We have received your service booking – ${companyName}`;
  const body = hi
    ? `<p>${first ? `नमस्ते ${htmlEsc(first)},` : 'नमस्ते,'}</p><p>Greetings!!</p>
<p>${co} के साथ सर्विस बुक करने के लिए धन्यवाद। आपकी रिक्वेस्ट हमें मिल गई है, और हमारी सर्विस टीम जल्द आपसे संपर्क करेगी।</p>
<table style="font-size:13px">${row('प्रिंटर मॉडल', model)}${row('सीरियल नंबर', serial)}${row('शहर', city)}</table>
<p>कुछ और बताना हो तो इस ईमेल का जवाब दें${tel ? ` या ${tel} पर कॉल करें` : ''}।</p>
<p style="color:#666;font-size:12px">अगर यह बुकिंग आपने नहीं की है, तो इस ईमेल को अनदेखा कर दें।</p>
<p>धन्यवाद,<br>सर्विस टीम<br>${co}</p>`
    : `<p>${first ? `Hi ${htmlEsc(first)},` : 'Hi,'}</p><p>Greetings!!</p>
<p>Thank you for booking a service with ${co}. We have received your request, and our service team will contact you soon.</p>
<table style="font-size:13px">${row('Printer model', model)}${row('Serial number', serial)}${row('City', city)}</table>
<p>If you want to add anything, reply to this email${tel ? ` or call ${tel}` : ''}.</p>
<p style="color:#666;font-size:12px">If you did not make this booking, you can ignore this email.</p>
<p>Regards,<br>Service Team<br>${co}</p>`;
  return { subject, html: `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">${body}</div>` };
}

async function repairRoute(request, env, ctx, url, path, method, client) {
  const slug = String(url.searchParams.get('c') || '').trim().slice(0, 12);
  const co = await dcall(env, 'repairResolve', { slug });
  if (co?.home && env.REPAIR_HOME_DEFAULTS) await repairPC(env, co.id, 'repairSeed', { defaults: env.REPAIR_HOME_DEFAULTS, patch: env.REPAIR_HOME_PATCH || '' });
  const closed = () => err(404, 'This page is not available. Please contact your service provider.');
  if (path === '/api/repair/info' && method === 'GET') {
    await dcall(env, 'trackLimit', { ip: `repair:${client.ip}`, max: 600 });
    if (!co) return json({ open: false });
    const i = await repairPC(env, co.id, 'repairInfo', {});
    return json({ open: !!i.open, companyName: i.open ? co.name : null, slug: co.slug, signInCard: !!co.pinned && !i.siteOnly, verify: !!i.verify, video: i.video || '', siteOnly: !!i.siteOnly, siteUrl: i.siteUrl || '', sites: i.sites || [], fee: i.fee || 0, gst: i.gst ?? 18, upi: i.upi || '', payee: i.payee || co.name, bank: i.bank || '', feeNote: i.feeNote || '' }, 200, { 'Cache-Control': 'no-store' });
  }
  if (!co) return closed();
  if (path === '/api/repair/code' && method === 'POST') {
    await dcall(env, 'trackLimit', { ip: `repair-code:${client.ip}`, max: 12 });
    const b = await body(request);
    if (b.website) return json({ ok: true }); // bots fill the hidden field
    const r = await repairPC(env, co.id, 'repairCodeMake', { email: b.email, ...(b.serial !== undefined ? { serial: b.serial } : {}) });
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p>Your code to send printers for repair to ${htmlEsc(co.name)}:</p>
<p style="font-size:28px;letter-spacing:6px;font-weight:bold">${r.code}</p><p>It works for 15 minutes. If you did not ask for it, ignore this email.</p></div>`;
    const sent = await companyMail(env, co.id, { to: r.email, subject: `${r.code} is your code – ${co.name} repair request`, html }, { companyName: co.name });
    const dev = env.DEV_SHOW_RESET_LINK === '1' && url.hostname === 'localhost';
    if (dev) return json({ ok: true, devCode: r.code });
    if (!sent?.ok) return err(502, 'We could not send the code to this email. Check the address, or try again in a minute.');
    return json({ ok: true });
  }
  if (path === '/api/repair/start' && method === 'POST') {
    await dcall(env, 'trackLimit', { ip: `repair-start:${client.ip}`, max: 30 });
    const b = await body(request);
    if (b.website) return err(400, 'Please try again.'); // bots fill the hidden field
    return json(await repairPC(env, co.id, 'repairStart', { email: b.email, code: b.code, name: b.name, phone: b.phone, company: b.company, problem: b.problem,
      ...(b.serial !== undefined ? { serial: b.serial } : {}) }));
  }
  if (path === '/api/repair/profile' && method === 'POST') {
    const b = await body(request);
    return json(await repairPC(env, co.id, 'repairProfile', { token: request.headers.get('X-Repair-Token') || '', name: b.name, phone: b.phone, company: b.company, problem: b.problem,
      email: b.email, gstin: b.gstin, address: b.address, city: b.city, state: b.state, pin: b.pin, consent: !!b.consent }));
  }
  const token = String(request.headers.get('X-Repair-Token') || '').slice(0, 64);
  if (path === '/api/repair/photo' && method === 'POST') {
    await dcall(env, 'trackLimit', { ip: `repair-photo:${client.ip}`, max: 1200 });
    const len = Number(request.headers.get('Content-Length') || 0);
    if (len > MAX_PHOTO) throw new ValidationError({ file: 'Photo is larger than 10 MB' });
    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > MAX_PHOTO) throw new ValidationError({ file: 'Photo is empty or larger than 10 MB' });
    const mime = sniff(bytes);
    if (!mime || !/^image\/(jpeg|png)$/.test(mime)) throw new ValidationError({ file: 'Only JPG or PNG photos' });
    const name = decodeURIComponent(request.headers.get('X-File-Name') || 'photo.jpg').replace(/[^\w .()-]/g, '_').slice(0, 120);
    const group = decodeURIComponent(request.headers.get('X-Group') || '').replace(/[^\w .()-]/g, '_').slice(0, 60);
    const args = { token, group, name, mime, size: bytes.byteLength };
    if (env.FILES) {
      const id = uuid();
      const key = `co/${co.id}/photo/${id}`;
      await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime } });
      try { return json(await repairPC(env, co.id, 'repairFilePut', { ...args, r2Id: id })); } catch (e) { await env.FILES.delete(key); throw e; }
    }
    return json(await repairPC(env, co.id, 'repairFilePut', { ...args, bytes }));
  }
  // Read one printer's photos: the serial label and the configuration page (Workers AI), then its cover status.
  if (path === '/api/repair/read' && method === 'POST') {
    await dcall(env, 'trackLimit', { ip: `repair-read:${client.ip}`, max: 200 });
    const b = await body(request);
    const group = String(b.group || '').slice(0, 60);
    const nameSerial = String(b.nameSerial || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 40) || null;
    const { files } = await repairPC(env, co.id, 'repairGroupFiles', { token, group });
    const result = { nameSerial, readSerial: null, model: null, hasConfig: false, config: null, tried: 0 };
    const bytesOf = async (f) => {
      if (f.store === 'db') return f.bytes;
      const obj = env.FILES ? await env.FILES.get(`co/${co.id}/photo/${f.id}`) : null;
      return obj ? obj.arrayBuffer() : null;
    };
    let aiDown = false;
    for (const f of files.slice(0, 10)) {
      if (result.readSerial && result.hasConfig) break;
      const bytes = await bytesOf(f);
      if (!bytes) continue;
      result.tried++;
      try {
        if (!result.hasConfig) {
          const c = await readConfigPhoto(env, bytes, f.mime, f.name);
          if (c) {
            result.hasConfig = true;
            result.config = { found: true, tried: result.tried, photoId: f.id, photoName: f.name, read: c, match: nameSerial ? serialMatches(c, nameSerial) : null };
            if (c.serial && !result.readSerial) result.readSerial = c.serial;
            if (c.model) result.model = c.model;
            continue;
          }
        }
        if (!result.readSerial) {
          const l = await readLabelPhoto(env, bytes, f.mime, f.name);
          if (l) { result.readSerial = l.serial; if (l.model && !result.model) result.model = l.model; }
        }
      } catch (e) { if (e.status === 503) { aiDown = true; break; } }
    }
    result.serial = nameSerial || result.readSerial || '';
    result.photos = files.length;
    result.aiDown = aiDown;
    return json(await repairPC(env, co.id, 'repairGroupSave', { token, group, result }));
  }
  if (path === '/api/repair/check' && method === 'POST') {
    await dcall(env, 'trackLimit', { ip: `repair-read:${client.ip}`, max: 200 });
    const b = await body(request);
    return json(await repairPC(env, co.id, 'repairCheck', { token, serial: b.serial }));
  }
  if (path === '/api/repair/submit' && method === 'POST') {
    await dcall(env, 'trackLimit', { ip: `repair-start:${client.ip}`, max: 30 });
    const b = await body(request);
    if (b.website) return err(400, 'Please try again.'); // bots fill the hidden field
    const r = await repairPC(env, co.id, 'repairSubmit', { token, items: b.items, payment: b.payment || {} });
    if (env.FILES && r.r2Dropped?.length) ctx.waitUntil(Promise.all(r.r2Dropped.map((id) => env.FILES.delete(`co/${co.id}/photo/${id}`))));
    const app = await appOrigin(env, url);
    ctx.waitUntil((async () => {
      const m = repairCustomerMail({ companyName: co.name, r, promo: r.promo, siteUrl: request.headers.get('Referer') ? new URL(request.headers.get('Referer')).host : '' });
      if (r.customer.email) await companyMail(env, co.id, { to: r.customer.email, ...m }, { companyName: co.name });
      for (const to of r.notify || []) await companyMail(env, co.id, { to, ...repairStaffMail({ to, r, appUrl: app, paidOn: co.paid }) }, { companyName: co.name });
    })().catch((e) => console.error('repair mails', e)));
    return json({ ref: r.ref, printers: r.printers.map((p) => ({ serial: p.serial, model: p.model, status: p.status })), email: r.customer.email, fee: r.fee });
  }
  return err(404, 'Not found');
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      if (!url.pathname.startsWith('/api/')) return await serveStatic(request, env, url);
      if (!env.ENC_KEY) return err(500, 'Server is not configured yet: the ENC_KEY secret is missing.');
      return await handle(request, env, ctx);
    } catch (e) {
      if (e instanceof ValidationError) return err(422, e.message, { fields: e.fields });
      if (e.status && e.more?.field) {
        const { field, ...rest } = e.more;
        return err(e.status, e.message, { ...rest, fields: { [field]: e.message } });
      }
      if (e.status) return err(e.status, e.message, e.more || {});
      console.error(e);
      return err(500, 'Something went wrong on the server. Please try again.');
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      // 02:00-05:00 IST: offsite backup runs; 09:00 IST: reminders and emailed backups.
      if (event.cron === INVOICE_CRON) return void (await runInvoiceRead(env));
      if (event.cron === MAIL_CRON) return void (await runOemMail(env));
      if (event.cron === DC_CRON) return void (await runDcRead(env));
      if (event.cron === '*/10 20-23 * * *') await runWorkDrive(env).catch((e) => console.error('workdrive', e));
      if (event.cron && event.cron !== DAILY_CRON) return void (await runOffsite(env, { how: 'scheduled' }));
      const appUrl = env.APP_URL || (await dcall(env, 'appUrl', {})) || 'https://rma-cloud.workers.dev';
      await runReminders(env, appUrl);
      await runBackups(env, appUrl);
      if (new Date(Date.now() + 5.5 * 3600e3).getUTCDate() === 1) await runMonthlySummary(env);
      await runDigest(env);
      await runRepairPurge(env);
    })());
  },
};

