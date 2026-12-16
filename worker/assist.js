// Voice / text commands ("Bolo ya likho"): English, Hindi or Hinglish.
// Claude turns the words into one command; this file looks up the records and returns a card.
// Nothing is changed here: changes go through the normal RMA endpoints after the person presses Confirm,
// so roles, checks and the audit log apply as usual. Every command is kept in assist_log.
// Kept free of imports from the rest of the worker (company.js imports this file).
const isHeadPart = (p) => /\b(print\s*)?head\b|\btph\b|printhead/i.test(String(p || '')) && !/cable|sensor|bracket|spring|cover|lever|connector|cleaner|pen/i.test(String(p || ''));

// Same values as STATUS in company.js (not imported, to avoid a circular import).
const STATUS = { OPEN: 'OPEN', AWAITING: 'AWAITING_OEM_RMA', OEM_RECEIVED: 'OEM_RMA_RECEIVED', DISPATCHED_OEM: 'DISPATCHED_TO_OEM', OEM_SHIPPED: 'OEM_PART_SHIPPED', GOODS_RECEIVED: 'GOODS_RECEIVED_FROM_OEM', DISPATCHED_CUSTOMER: 'DISPATCHED_TO_CUSTOMER' };
const STATUS_LABELS = { OPEN: 'Open', AWAITING_OEM_RMA: 'Awaiting OEM RMA', OEM_RMA_RECEIVED: 'OEM RMA Received', DISPATCHED_TO_OEM: 'Dispatched to OEM', OEM_PART_SHIPPED: 'Part on the way from OEM', GOODS_RECEIVED_FROM_OEM: 'Goods Received from OEM', DISPATCHED_TO_CUSTOMER: 'Dispatched to Customer', CLOSED: 'Closed', CLOSED_RETURNED: 'Closed – Returned' };

const err = (status, message) => Object.assign(new Error(message), { status });
const snNorm = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
const like = (s) => `%${String(s || '').replace(/[%_]/g, '').trim()}%`;
export const ASSIST_PARTS = ['Head', 'Platen roller', 'Main board', 'Power supply', 'Front panel', 'Cutter', 'Peeler', 'Motor', 'Sensor', 'Display', 'Accessories', 'Whole printer'];
const GROUPS = {
  open: [STATUS.OPEN],
  awaiting_oem_rma: [STATUS.OPEN, STATUS.AWAITING],
  at_oem: [STATUS.OEM_RECEIVED, STATUS.DISPATCHED_OEM, STATUS.OEM_SHIPPED],
  back_from_oem: [STATUS.GOODS_RECEIVED],
  sent_to_customer: [STATUS.DISPATCHED_CUSTOMER],
  not_closed: [STATUS.OPEN, STATUS.AWAITING, STATUS.OEM_RECEIVED, STATUS.DISPATCHED_OEM, STATUS.OEM_SHIPPED, STATUS.GOODS_RECEIVED, STATUS.DISPATCHED_CUSTOMER],
};
const PAGES = { dashboard: '/', rmas: '/rma', new_rma: '/rma/new', batches: '/batches', conversions: '/conversions', new_conversion: '/conversions/new', care_packs: '/care-packs', reminders: '/reminders', reports: '/reports', devices: '/devices' };
const monthStart = () => {
  const d = new Date(Date.now() + 5.5 * 3600e3);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - 5.5 * 3600e3;
};

export function migrateAssist(sql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS assist_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, by_name TEXT, by_email TEXT,
    via TEXT, text TEXT, action TEXT, params TEXT, done_at INTEGER, result TEXT)`);
}

export const assistMethods = {
  assistGet() {
    migrateAssist(this.sql);
    const g = (k, d = '') => this.one('SELECT value FROM meta WHERE key = ?', `assist:${k}`)?.value ?? d;
    const used = this.one('SELECT COUNT(*) AS n FROM assist_log WHERE at >= ?', monthStart())?.n || 0;
    return {
      on: g('on') === '1', limit: Number(g('limit', '500')) || 500, used,
      claudeReady: !!this.env.ANTHROPIC_API_KEY, sttReady: !!this.env.SARVAM_API_KEY,
    };
  },
  assistStatus() {
    const a = this.assistGet();
    return { on: a.on && a.claudeReady, stt: a.on && a.sttReady };
  },
  assistSettings() { return this.assistGet(); },
  assistSave(user, { on, limit }) {
    migrateAssist(this.sql);
    const lim = Math.max(10, Math.min(100000, Math.round(Number(limit) || 500)));
    const set = (k, v) => this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `assist:${k}`, String(v));
    set('on', on ? '1' : '0'); set('limit', lim);
    this.audit(user, 'assist_settings', 'settings', null, { on: !!on, limit: lim });
    return this.assistGet();
  },

  // Called before asking Claude: checks the switch and the monthly limit, logs the words, gives names to match against.
  assistBegin(user, { text, via }) {
    const a = this.assistGet();
    if (!a.on) throw err(422, 'Voice and text commands are off. An Admin can turn them on in Company settings.');
    if (!a.claudeReady) throw err(503, 'Voice and text commands are not set up yet (the Claude key is missing).');
    if (a.used >= a.limit) throw err(429, `This month's limit of ${a.limit} commands is used up. An Admin can raise it in Company settings.`);
    const t = String(text || '').trim().slice(0, 500);
    if (!t) throw err(422, 'Say or type a command first.');
    this.sql.exec('INSERT INTO assist_log (at, by_name, by_email, via, text) VALUES (?, ?, ?, ?, ?)', Date.now(), user.name, user.email || null, via === 'voice' ? 'voice' : 'text', t);
    const logId = this.one('SELECT last_insert_rowid() AS id').id;
    const customers = this.all(`SELECT customer_company AS n, MAX(created_at) AS m FROM tickets WHERE customer_company IS NOT NULL AND customer_company != ''
      GROUP BY customer_company COLLATE NOCASE ORDER BY m DESC LIMIT 150`).map((r) => r.n);
    let oems = [];
    try { oems = this.all('SELECT code, name FROM oems ORDER BY code').map((o) => `${o.code} (${o.name})`); } catch { /* no OEM table */ }
    return { logId, ctx: { customers, oems, parts: ASSIST_PARTS, today: new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10) } };
  },

  assistDone(user, { id, result }) {
    migrateAssist(this.sql);
    this.sql.exec('UPDATE assist_log SET done_at = ?, result = ? WHERE id = ? AND by_name = ?', Date.now(), String(result || 'done').slice(0, 200), Number(id) || 0, user.name);
    return { ok: true };
  },

  // Turns Claude's command into a card the screen can show. Reads only.
  assistResolve(user, { logId, cmd = {}, said }) {
    migrateAssist(this.sql);
    const c = cmd || {};
    const action = String(c.action || 'unknown');
    this.sql.exec('UPDATE assist_log SET action = ?, params = ? WHERE id = ?', action, JSON.stringify(c).slice(0, 2000), Number(logId) || 0);
    const card = (x) => ({ logId, said, action, ...x });
    const findTicket = () => {
      const raw = String(c.ticket || '').trim().toUpperCase();
      if (!raw) return { err: 'Which RMA? Say its number, e.g. "RMA 43".' };
      let rows = this.all('SELECT * FROM tickets WHERE ticket_no = ? COLLATE NOCASE', raw);
      if (!rows.length) {
        const digits = raw.replace(/\D/g, '');
        if (digits) {
          const tail = digits.length >= 4 ? digits.slice(-4) : digits.padStart(4, '0');
          rows = this.all("SELECT * FROM tickets WHERE ticket_no LIKE ? ORDER BY created_at DESC LIMIT 6", `%-${tail}`);
          if (digits.length > 4) rows = rows.filter((t) => t.ticket_no.replace(/\D/g, '').endsWith(digits));
        }
      }
      if (!rows.length && c.serial) rows = this.all("SELECT * FROM tickets WHERE printer_sn_norm = ? ORDER BY created_at DESC LIMIT 6", snNorm(c.serial));
      if (!rows.length) return { err: `No RMA found for "${c.ticket || c.serial}".` };
      if (rows.length > 1) return { many: rows };
      return { t: rows[0] };
    };
    const tRow = (t) => ({ id: t.id, ticket_no: t.ticket_no, printer_sn: t.printer_sn, customer: t.customer_company, part: t.faulty_part, status: STATUS_LABELS[t.status] || t.status });
    const pickMany = (rows) => card({ kind: 'list', title: 'Which RMA did you mean?', rows: rows.map(tRow) });
    const fields = (t) => [['RMA', t.ticket_no], ['Printer', `${t.printer_model || ''} ${t.printer_sn || ''}`.trim()], ['Customer', t.customer_company || '—'], ['Faulty part', t.faulty_part || '—'], ['Status', STATUS_LABELS[t.status] || t.status]];
    const step = (t, act, data, title, extra = []) => {
      if (!this.nextActions(t).includes(act)) {
        return card({ kind: 'message', tone: 'warn', title, text: `This step is not possible while ${t.ticket_no} is "${STATUS_LABELS[t.status] || t.status}".`, fields: fields(t), path: `/rma/${t.id}` });
      }
      return card({ kind: 'confirm', title, fields: [...fields(t), ...extra], confirm: { method: 'POST', url: `/api/rma/${t.id}/action`, body: { action: act, data } }, path: `/rma/${t.id}`, button: 'Confirm' });
    };

    switch (action) {
      case 'open_page': {
        const path = PAGES[c.page] || '/';
        return card({ kind: 'navigate', title: `Open ${String(c.page || 'dashboard').replace(/_/g, ' ')}`, path });
      }
      case 'printer_history': {
        const sn = snNorm(c.serial);
        if (!sn) return card({ kind: 'message', tone: 'warn', title: 'Printer history', text: 'Say the printer serial number.' });
        return card({ kind: 'navigate', title: 'Printer history', fields: [['Printer serial', sn]], path: `/devices/${encodeURIComponent(sn)}` });
      }
      case 'open_rma': {
        const r = findTicket();
        if (r.err) return card({ kind: 'message', tone: 'warn', title: 'Open RMA', text: r.err });
        if (r.many) return pickMany(r.many);
        return card({ kind: 'navigate', title: 'Open RMA', fields: fields(r.t), path: `/rma/${r.t.id}` });
      }
      case 'create_rma': {
        const sn = snNorm(c.serial);
        if (!sn) return card({ kind: 'message', tone: 'warn', title: 'New RMA', text: 'Say the printer serial number, e.g. "TEBT25370458 ka head kharab hai".' });
        const part = ASSIST_PARTS.find((p) => p.toLowerCase() === String(c.faulty_part || '').toLowerCase()) || '';
        const last = this.one('SELECT * FROM tickets WHERE printer_sn_norm = ? ORDER BY created_at DESC LIMIT 1', sn);
        const open = this.all("SELECT ticket_no, faulty_part FROM tickets WHERE printer_sn_norm = ? AND status NOT IN ('CLOSED','CLOSED_RETURNED','DISPATCHED_TO_CUSTOMER')", sn);
        const heads = this.all('SELECT faulty_part, created_at FROM tickets WHERE printer_sn_norm = ?', sn).filter((t) => isHeadPart(t.faulty_part));
        const warnings = [];
        if (open.length) warnings.push(`Open RMA already: ${open.map((o) => `${o.ticket_no} (${o.faulty_part || 'part'})`).join(', ')}.`);
        if (part === 'Head' && heads.length) warnings.push(`Head claimed ${heads.length} time${heads.length > 1 ? 's' : ''} before on this printer.`);
        if (!last) warnings.push('No earlier RMA for this serial — check the customer in the form.');
        return card({
          kind: 'prefill', title: 'New RMA', path: '/rma/new', button: 'Open filled RMA form',
          fields: [['Printer serial', sn], ['Model (from history)', last?.printer_model || '—'], ['Customer', c.customer || last?.customer_company || '—'], ['Faulty part', part || c.faulty_part || '—'], ['Complaint', c.complaint || '—']],
          warnings,
          prefill: { printer_sn: sn, faulty_part: part, failure_description: String(c.complaint || '').slice(0, 500), from: last?.id || null },
        });
      }
      case 'list_rmas': {
        const where = []; const args = [];
        const group = GROUPS[c.status_group] || GROUPS.not_closed;
        where.push(`t.status IN (${group.map(() => '?').join(',')})`); args.push(...group);
        if (c.customer) { where.push('t.customer_company LIKE ?'); args.push(like(c.customer)); }
        if (c.oem) { where.push('(o.code LIKE ? OR o.name LIKE ?)'); args.push(like(c.oem), like(c.oem)); }
        if (c.faulty_part) { where.push('t.faulty_part LIKE ?'); args.push(like(c.faulty_part === 'Head' ? 'head' : c.faulty_part)); }
        if (c.serial) { where.push('t.printer_sn_norm LIKE ?'); args.push(like(snNorm(c.serial))); }
        const days = Math.max(0, Math.round(Number(c.older_than_days) || 0));
        const since = c.status_group === 'at_oem' ? "COALESCE(julianday(t.oem_dispatch_date), t.created_at / 86400000.0 + 2440587.5)" : 't.created_at / 86400000.0 + 2440587.5';
        if (days) { where.push(`(julianday('now') - ${since}) > ?`); args.push(days); }
        let rows = [];
        try {
          rows = this.all(`SELECT t.*, CAST(julianday('now') - ${since} AS INTEGER) AS age FROM tickets t LEFT JOIN models m ON m.id = t.model_id LEFT JOIN products p ON p.id = m.product_id
            LEFT JOIN oems o ON o.id = p.oem_id WHERE ${where.join(' AND ')} ORDER BY age DESC LIMIT 60`, ...args);
        } catch { rows = []; }
        const bits = [c.oem && `OEM ${c.oem}`, c.customer && `customer ${c.customer}`, c.faulty_part && c.faulty_part, days && `more than ${days} days`].filter(Boolean);
        return card({ kind: 'list', title: `${rows.length} RMA${rows.length === 1 ? '' : 's'} ${({ at_oem: 'at the OEM', awaiting_oem_rma: 'waiting for OEM RMA', back_from_oem: 'back from OEM', sent_to_customer: 'sent to customer', open: 'open' })[c.status_group] || 'not closed'}${bits.length ? ` · ${bits.join(' · ')}` : ''}`,
          rows: rows.map((t) => ({ ...tRow(t), days: t.age })) });
      }
      case 'set_oem_rma': {
        const r = findTicket();
        if (r.err) return card({ kind: 'message', tone: 'warn', title: 'OEM RMA number', text: r.err });
        if (r.many) return pickMany(r.many);
        const no = String(c.oem_rma_number || '').trim().toUpperCase();
        if (!no) return card({ kind: 'message', tone: 'warn', title: 'OEM RMA number', text: 'Say the OEM RMA number too.' });
        return step(r.t, 'oem_rma', { oem_rma_number: no }, 'Add OEM RMA number', [['OEM RMA number', `${r.t.oem_rma_number || '—'} → ${no}`]]);
      }
      case 'goods_received': {
        const r = findTicket();
        if (r.err) return card({ kind: 'message', tone: 'warn', title: 'Received from OEM', text: r.err });
        if (r.many) return pickMany(r.many);
        const ps = String(c.part_serial || '').replace(/\s+/g, '').toUpperCase();
        return step(r.t, 'goods_received', ps ? { received_part_sn: ps } : {}, 'Mark received from OEM', ps ? [['Received part serial', ps]] : []);
      }
      case 'dispatch_customer': {
        const r = findTicket();
        if (r.err) return card({ kind: 'message', tone: 'warn', title: 'Sent to customer', text: r.err });
        if (r.many) return pickMany(r.many);
        const data = { ...(c.challan ? { challan_number: String(c.challan).slice(0, 100) } : {}), ...(c.docket ? { dispatch_docket: String(c.docket).slice(0, 200) } : {}) };
        return step(r.t, 'dispatch_customer', data, 'Mark sent to customer', [...(data.challan_number ? [['Challan', data.challan_number]] : []), ...(data.dispatch_docket ? [['Courier / docket', data.dispatch_docket]] : [])]);
      }
      case 'close_rma': {
        const r = findTicket();
        if (r.err) return card({ kind: 'message', tone: 'warn', title: 'Close RMA', text: r.err });
        if (r.many) return pickMany(r.many);
        return step(r.t, 'close', c.remarks ? { closure_remarks: String(c.remarks).slice(0, 500) } : {}, 'Close RMA', c.remarks ? [['Remarks', c.remarks]] : []);
      }
      case 'list_conversions':
        return card({ kind: 'navigate', title: 'Conversions', path: '/conversions' });
      case 'open_conversion':
        return card({ kind: 'navigate', title: 'New conversion', path: '/conversions/new', fields: [['From model', c.model_from || '—'], ['To model', c.model_to || '—']] });
      default:
        return card({ kind: 'message', tone: 'warn', title: 'Not understood', text: c.reply || 'Sorry, I did not understand. Try "TEBT25370458 ka head kharab hai, RMA bana do" or "TSC pe 20 din se pending RMAs".' });
    }
  },
};
