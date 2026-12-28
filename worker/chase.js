// Reminder emails on a schedule the company chooses (Company settings > Reminders):
//   staff_list_days     - the "needs a next step" list to Admins/Managers every N days (0 = off)
//   staff_stuck_days    - an RMA stuck in the same step for N days is flagged to staff, again every N days (0 = off)
//   oem_chase_rma_days  - chaser to the OEM when no OEM RMA number N days after the OEM email (0 = off)
//   oem_chase_part_days - chaser to the OEM when the part is not back N days after dispatch to the OEM (0 = off)
// OEM chasers go out as one email per OEM, listing all its pending RMAs, repeated every N days until done.
// reminder_log remembers when each RMA was last flagged or chased, so nothing repeats sooner than N days.
import { daysBetween, today } from './validate.js';

const dateOf = (ms) => (ms ? new Date(ms + 5.5 * 3600 * 1000).toISOString().slice(0, 10) : null);
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };

// When did each step start, and what is it called for staff.
const STEPS = {
  OPEN: { label: 'Open, OEM email not sent', since: (t) => dateOf(t.created_at) },
  AWAITING_OEM_RMA: { label: 'Waiting for OEM RMA number', since: (t) => dateOf(t.oem_email_sent_at) || dateOf(t.updated_at) },
  OEM_RMA_RECEIVED: { label: 'OEM RMA received, not dispatched to OEM', since: (t) => t.oem_rma_assign_date || dateOf(t.updated_at) },
  DISPATCHED_TO_OEM: { label: 'At OEM, part not back', since: (t) => t.oem_dispatch_date || dateOf(t.updated_at) },
  OEM_PART_SHIPPED: { label: 'Part on the way from OEM, not received', since: (t) => t.oem_ship_date || dateOf(t.updated_at) },
  GOODS_RECEIVED_FROM_OEM: { label: 'Back from OEM, not sent to customer', since: (t) => t.goods_received_date || dateOf(t.updated_at) },
};

export function migrateChase(sql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS reminder_log (ticket_id INTEGER NOT NULL, kind TEXT NOT NULL, last_date TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ticket_id, kind))`);
  const cols = sql.exec('PRAGMA table_info(oems)').toArray().map((c) => c.name);
  if (!cols.includes('chase_to')) sql.exec('ALTER TABLE oems ADD COLUMN chase_to TEXT');
  if (!cols.includes('chase_cc')) sql.exec('ALTER TABLE oems ADD COLUMN chase_cc TEXT');
}

export const chaseMethods = {
  reminderPlan() {
    const s = this.settings();
    const stored = !!this.one("SELECT 1 AS x FROM meta WHERE key = 'set:staff_list_days'");
    // Companies that switched the old daily email off keep it off.
    const listDays = !stored && s.reminder_emails === '0' ? 0 : num(s.staff_list_days);
    return { listDays, stuckDays: num(s.staff_stuck_days), rmaDays: num(s.oem_chase_rma_days), partDays: num(s.oem_chase_part_days) };
  },
  lastLog(ticketId, kind) {
    return this.one('SELECT last_date, count FROM reminder_log WHERE ticket_id = ? AND kind = ?', ticketId, kind);
  },
  dueAgain(ticketId, kind, every, now) {
    const l = this.lastLog(ticketId, kind);
    return !l || daysBetween(l.last_date, now) >= every;
  },

  // What should go out today. Nothing is marked as sent here: the Worker calls reminderMark after each email succeeds.
  reminderRun(user, { force } = {}) {
    const now = today();
    const plan = this.reminderPlan();
    const s = this.settings();
    const out = { plan, staffList: null, stuck: [], oemGroups: [], extraTo: this.splitList(s.reminder_extra_to) };

    // 1. The regular list for staff, every N days.
    const lastList = this.one("SELECT value FROM meta WHERE key = 'remind:list_last'")?.value;
    if (plan.listDays && (force || !lastList || daysBetween(lastList, now) >= plan.listDays)) {
      const r = this.reminders(user);
      out.staffList = { items: r.items, carePack: r.carePack };
    }

    const rows = this.all(`SELECT t.id, t.ticket_no, t.status, t.customer_company, t.printer_model, t.printer_sn, t.faulty_part, t.faulty_part_sn,
        t.created_at, t.updated_at, t.oem_email_sent_at, t.oem_rma_number, t.oem_rma_assign_date, t.oem_dispatch_date, t.goods_received_date,
        o.id AS oem_id, o.name AS oem_name, o.chase_to, o.chase_cc
      FROM tickets t LEFT JOIN models m ON m.id = t.model_id LEFT JOIN products p ON p.id = m.product_id LEFT JOIN oems o ON o.id = p.oem_id
      WHERE t.status IN ('OPEN','AWAITING_OEM_RMA','OEM_RMA_RECEIVED','DISPATCHED_TO_OEM','OEM_PART_SHIPPED','GOODS_RECEIVED_FROM_OEM') ORDER BY t.created_at LIMIT 2000`);

    const muted = new Set(this.all("SELECT ref_id, status FROM reminder_marks WHERE state = 'mute' AND ref_type = 'rma'").map((m) => `${m.ref_id}|${m.status}`));
    // 2. RMAs stuck in one step for N days (repeat every N days).
    if (plan.stuckDays) {
      for (const t of rows) {
        const st = STEPS[t.status];
        const since = st?.since(t);
        if (!since) continue;
        const days = daysBetween(since, now);
        if (muted.has(`${t.id}|${t.status}`)) continue; // Admin chose "do not remind again" for this RMA at this step
        if (days >= plan.stuckDays && (force || this.dueAgain(t.id, 'stuck', plan.stuckDays, now))) {
          out.stuck.push({ id: t.id, ticket_no: t.ticket_no, customer: t.customer_company || '—', serial: t.printer_sn || '—', model: t.printer_model,
            part: t.faulty_part, age: days, kind: `Stuck: ${st.label} (${days} days)`, tone: 'late' });
        }
      }
    }

    // 3. OEM chasers, grouped per OEM.
    if (plan.rmaDays || plan.partDays) {
      const groups = new Map();
      const add = (t, need, since, days, kind) => {
        const key = t.oem_id || 0;
        if (!groups.has(key)) groups.set(key, { oemId: t.oem_id || null, oemName: t.oem_name || '', chaseTo: t.chase_to || '', chaseCc: t.chase_cc || '', rmas: [] });
        groups.get(key).rmas.push({ id: t.id, ticket_no: t.ticket_no, oem_rma_number: t.oem_rma_number || '', model: t.printer_model || '', serial: t.printer_sn || '',
          part: t.faulty_part || '', part_sn: t.faulty_part_sn || '', since, days, need, kind, count: (this.lastLog(t.id, kind)?.count || 0) + 1 });
      };
      for (const t of rows) {
        if (plan.rmaDays && t.status === 'AWAITING_OEM_RMA' && t.oem_email_sent_at && !t.oem_rma_number) {
          const since = dateOf(t.oem_email_sent_at);
          const days = daysBetween(since, now);
          if (days >= plan.rmaDays && (force || this.dueAgain(t.id, 'oem_rma', plan.rmaDays, now))) add(t, 'OEM RMA number', since, days, 'oem_rma');
        }
        if (plan.partDays && t.status === 'DISPATCHED_TO_OEM' && t.oem_dispatch_date) {
          const days = daysBetween(t.oem_dispatch_date, now);
          if (days >= plan.partDays && (force || this.dueAgain(t.id, 'oem_part', plan.partDays, now))) add(t, 'Replacement part', t.oem_dispatch_date, days, 'oem_part');
        }
      }
      const defTo = this.splitList(s.oem_rma_email_to);
      const defCc = this.splitList(s.oem_rma_email_cc);
      const bcc = this.splitList(s.oem_rma_email_bcc);
      for (const g of groups.values()) {
        const ownTo = this.splitList(g.chaseTo);
        out.oemGroups.push({
          oemName: g.oemName, rmas: g.rmas,
          to: ownTo.length ? ownTo : defTo, cc: ownTo.length ? this.splitList(g.chaseCc) : defCc, bcc,
          replyTo: s.company_email || null, addressesFrom: ownTo.length ? 'oem' : 'settings',
          company: { name: '', email: s.company_email || '', phone: s.company_phone || '', contact: s.company_contact || '' },
        });
      }
    }
    return out;
  },

  // After an email went out: remember it so the same RMA is not chased again for N days.
  reminderMark(user, { list, ids = [], kind }) {
    const now = today();
    if (list) this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('remind:list_last', ?)", now);
    for (const id of ids) {
      if (!['stuck', 'oem_rma', 'oem_part'].includes(kind)) continue;
      this.sql.exec(`INSERT INTO reminder_log (ticket_id, kind, last_date, count) VALUES (?, ?, ?, 1)
        ON CONFLICT (ticket_id, kind) DO UPDATE SET last_date = excluded.last_date, count = count + 1`, Number(id), kind, now);
      if (kind !== 'stuck') {
        const n = this.lastLog(Number(id), kind)?.count || 1;
        this.event(Number(id), user, 'OEM reminder sent', `${kind === 'oem_rma' ? 'Asked for the OEM RMA number' : 'Asked for the replacement part'} (reminder ${n})`);
      }
    }
    return true;
  },

  splitList(raw) {
    return [...new Set(String(raw || '').split(/[,;\n\r]+/).map((e) => e.trim().toLowerCase()).filter((e) => /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(e)))];
  },
};
