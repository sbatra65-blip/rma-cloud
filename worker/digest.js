// Daily automation report (mixed into the Company Durable Object): every morning at 9 am IST, one email per
// recipient listing what each automatic job did in the last 24 hours and everything that failed or needs a look.
// Off by default; recipients set on the Automations page.
const err = (status, message) => Object.assign(new Error(message), { status });
const DAY = 86400000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const when = (ms) => (ms ? new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : '—');

export const digestMethods = {
  digestCfg() {
    const g = (k, d = '') => this.one('SELECT value FROM meta WHERE key = ?', `digest:${k}`)?.value ?? d;
    return { on: g('on', '0') === '1', to: g('to', '').split(',').map((x) => x.trim()).filter(Boolean), last: (() => { try { return JSON.parse(g('last', 'null')); } catch { return null; } })() };
  },
  digestSettings() { return this.digestCfg(); },
  digestSave(user, { on, to } = {}) {
    const list = [...new Set(String(Array.isArray(to) ? to.join(',') : to || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
    const bad = list.filter((x) => !EMAIL_RE.test(x));
    if (bad.length) throw err(422, `Not an email address: ${bad.join(', ')}`);
    if (on && !list.length) throw err(422, 'Add at least one email address.');
    if (list.length > 10) throw err(422, 'Up to 10 addresses.');
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('digest:on', ?)", on ? '1' : '0');
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('digest:to', ?)", list.join(','));
    this.audit(user, 'digest_settings', 'settings', null, { on: !!on, to: list });
    return this.digestCfg();
  },
  // A scheduled job that threw: kept as its last run so the daily report shows the failure.
  jobFailed(user, { job, error } = {}) {
    const key = { invoices: 'warranty:last', dc: 'dcread:last' }[job];
    if (key) this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, JSON.stringify({ at: Date.now(), error: String(error || 'failed').slice(0, 300), by: 'schedule' }));
    return true;
  },
  digestSent(user, { ok, error } = {}) {
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('digest:last', ?)", JSON.stringify({ at: Date.now(), ok: !!ok, error: error || null }));
    return true;
  },

  // Builds the report. force: build even when switched off (for "Send a test now").
  digestBuild(user, { companyName = '', force = false } = {}) {
    const cfg = this.digestCfg();
    if (!cfg.on && !force) return null;
    const since = Date.now() - DAY;
    const has = (t) => !!this.one("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", t);
    const meta = (k) => { try { return JSON.parse(this.one('SELECT value FROM meta WHERE key = ?', k)?.value || 'null'); } catch { return null; } };
    const on = (k) => this.one('SELECT value FROM meta WHERE key = ?', k)?.value === '1';
    const jobs = []; const attention = [];
    const okTxt = (t) => `<span style="color:#1a7f37">${esc(t)}</span>`;
    const badTxt = (t) => `<span style="color:#b42318">${esc(t)}</span>`;

    // Sales invoices (8 am)
    const wr = meta('warranty:last');
    if (on('warranty:on') || wr) {
      const fresh = wr && wr.at >= since;
      jobs.push(['Sales invoices read for warranty (8 am)', when(wr?.at), !wr ? badTxt('Not run yet')
        : wr.error ? badTxt(`Failed: ${wr.error}`) : !fresh ? badTxt('Did not run in the last 24 hours') : okTxt(`${wr.invoices ?? 0} invoices, ${wr.serials ?? 0} serials${wr.finished ? '' : ' (more to read)'}`)]);
      if (wr?.error && fresh) attention.push(`Sales invoice read failed: ${wr.error}`);
    }
    // OEM case emails (hourly)
    const om = meta('oemmail:last');
    if (on('oemmail:on') || om) {
      const log = has('oem_mail_log') ? this.all("SELECT result, COUNT(*) AS n FROM oem_mail_log WHERE at >= ? AND source != 'Zoho delivery challan' GROUP BY result", since) : [];
      const n = (r) => log.find((x) => x.result === r)?.n || 0;
      const probs = om?.problems?.length ? om.problems : [];
      jobs.push(['OEM case emails (hourly, 10 am – 6 pm)', when(om?.at), probs.length ? badTxt(`Problems: ${probs.join(' · ')}`)
        : okTxt(`${n('updated')} RMAs updated, ${n('check')} to check, ${n('no match')} with no RMA${n('error') ? `, ${n('error')} errors` : ''}`)]);
      for (const p of probs) attention.push(`OEM email reader: ${p}`);
      if (has('oem_mail_log')) {
        for (const r of this.all("SELECT subject, result, detail FROM oem_mail_log WHERE at >= ? AND source != 'Zoho delivery challan' AND result IN ('check','no match','error') ORDER BY at LIMIT 25", since)) {
          attention.push(`OEM email ${r.result === 'no match' ? '(no RMA)' : `(${r.result})`}: ${r.subject} — ${r.detail || ''}`);
        }
      }
    }
    // Delivery challans (8:30 am)
    const dc = meta('dcread:last');
    if (on('dcread:on') || dc) {
      if (dc?.error && dc.at >= since) attention.push(`Delivery challan check failed: ${dc.error}`);
      jobs.push(['Delivery challans → RMAs (8:30 am)', when(dc?.at), !on('dcread:on') ? 'Off' : dc?.error ? badTxt(`Failed: ${dc.error}`) : !dc || dc.at < since ? badTxt('Did not run in the last 24 hours')
        : okTxt(`${dc.challans} challans, ${dc.closed} RMAs closed, ${dc.check} to check`)]);
      if (has('oem_mail_log')) {
        for (const r of this.all("SELECT subject, detail FROM oem_mail_log WHERE at >= ? AND source = 'Zoho delivery challan' AND result IN ('check','no match','error') ORDER BY at LIMIT 25", since)) {
          attention.push(`Delivery challan: ${r.subject} — ${r.detail || ''}`);
        }
      }
    }
    // Emails sent by TrackMyRMA
    const ml = meta('mail:last');
    const fails = has('mail_fail_log') ? this.all('SELECT at, error, recipient FROM mail_fail_log WHERE at >= ? ORDER BY at', since) : [];
    jobs.push(['Emails sent by TrackMyRMA', when(ml?.at), fails.length ? badTxt(`${fails.length} failed in the last 24 hours`) : ml ? (ml.ok ? okTxt('Last email sent OK') : badTxt(`Last email failed: ${ml.error || ''}`)) : '—']);
    for (const f of fails.slice(0, 15)) attention.push(`Email to ${f.recipient || '?'} failed at ${when(f.at)}: ${f.error || ''}`);
    // Warranty blocks
    if (has('warranty_blocks')) {
      const b = this.all('SELECT serial, customer, reason FROM warranty_blocks WHERE at >= ? ORDER BY at', since);
      if (b.length) jobs.push(['RMAs blocked by the warranty check', '', `${b.length}`]);
      for (const x of b.slice(0, 15)) attention.push(`RMA blocked: ${x.serial} (${x.customer || ''}) — ${x.reason}`);
    }
    // Monthly summary / reports email
    if (on('reports:monthly')) jobs.push(['Monthly summary email', '', 'On (1st of each month)']);
    // Late parts (now)
    const cols = this.all('PRAGMA table_info(tickets)').map((c) => c.name);
    const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    if (cols.includes('oem_eta')) {
      const late = this.all("SELECT ticket_no, oem_eta, oem_ship_via, oem_awb FROM tickets WHERE status = 'OEM_PART_SHIPPED' AND oem_eta IS NOT NULL AND oem_eta != '' AND oem_eta < ? ORDER BY oem_eta LIMIT 15", today);
      for (const x of late) attention.push(`Part late from OEM: ${x.ticket_no} expected ${x.oem_eta}${x.oem_ship_via ? ` (${x.oem_ship_via}${x.oem_awb ? ` ${x.oem_awb}` : ''})` : ''}`);
    }

    const table = `<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:13px"><tr style="background:#f3f2f8"><th align="left">Job</th><th align="left">Last run</th><th align="left">Result</th></tr>
      ${jobs.map(([j, w, r]) => `<tr><td>${esc(j)}</td><td>${esc(w)}</td><td>${r}</td></tr>`).join('')}</table>`;
    const att = attention.length ? `<p><b>Needs attention (${attention.length})</b></p><ul style="font-size:13px">${attention.slice(0, 60).map((a) => `<li>${esc(a)}</li>`).join('')}</ul>${attention.length > 60 ? `<p>… and ${attention.length - 60} more on the Activity page.</p>` : ''}`
      : '<p><b>Nothing failed and nothing needs attention.</b></p>';
    const body = `<p>Automatic jobs in TrackMyRMA, last 24 hours:</p>${table}${att}<p style="color:#666;font-size:12px">Full logs: TrackMyRMA → Activity. Change who gets this report: Automations → Daily automation report.</p><p>Regards,<br>${esc(companyName)} – TrackMyRMA</p>`;
    return { to: cfg.to, subject: `TrackMyRMA daily report – ${today}${attention.length ? ` (${attention.length} to check)` : ''}`, body, attention: attention.length };
  },
};

// "Hi Sanjay," from sanjay@… (first part of the address, before . _ -).
export function digestGreeting(email) {
  const n = String(email || '').split('@')[0].split(/[._-]/)[0];
  return n ? `Hi ${n.charAt(0).toUpperCase()}${n.slice(1)},` : 'Hi,';
}
