// Restore a company's data from a backup (data.json from Settings → Backups, the emailed ZIP, or a Zoho WorkDrive copy).
// Only from the service-provider console, and only while the company's Admin has support access turned on.
// Before anything changes, the current data is saved as a restore point, so the restore can be undone.
// Rows are matched by their id: rows in the backup are put back (columns not in the backup, such as encrypted
// secrets and photo bytes, are kept), rows added after the backup are removed. Photos and PDFs already stored
// are never deleted.
const SKIP = new Set(['file_chunks', 'offsite_sent', 'wd_sent', 'restore_points', 'data_access', 'audit']);
const SECRET = /(secret|token|refresh|_enc$|password)/i;
const KEEP_META = /^(offsite:|wd:|backup:|support_access|restore:)/;
const err = (status, message) => Object.assign(new Error(message), { status });
const ident = (n) => `"${String(n).replace(/"/g, '""')}"`;

async function gz(text) { return new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()); }
async function gunz(bytes) { return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text(); }

export const restoreMethods = {
  restoreReady() {
    this.sql.exec('CREATE TABLE IF NOT EXISTS restore_points (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, by_name TEXT, note TEXT, data BLOB NOT NULL)');
  },
  restoreTables() {
    return this.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").map((r) => r.name).filter((n) => !SKIP.has(n) && !n.startsWith('__'));
  },
  restoreCheck(backup, companyId) {
    if (!backup || typeof backup !== 'object' || !backup.tables || typeof backup.tables !== 'object') throw err(422, 'This is not a TrackMyRMA backup (data.json with "tables" not found).');
    const id = backup.company?.id;
    if (id && companyId && String(id) !== String(companyId)) throw err(422, `This backup belongs to another company (${backup.company?.code || id}). Restore it into that company.`);
    if (!Array.isArray(backup.tables.tickets) && !Array.isArray(backup.tables.meta)) throw err(422, 'The backup has no RMA or settings table; it may be damaged.');
  },
  restorePreview({ op, backup, companyId }) {
    if (!(this.supportUntil() > Date.now())) return { denied: true };
    this.restoreCheck(backup, companyId);
    const now = Object.fromEntries(this.restoreTables().map((t) => [t, this.one(`SELECT COUNT(*) AS n FROM ${ident(t)}`).n]));
    const rows = Object.entries(backup.tables).filter(([t]) => t in now).map(([t, r]) => ({ table: t, backup: Array.isArray(r) ? r.length : 0, now: now[t] }));
    const missing = Object.keys(backup.tables).filter((t) => !(t in now) && !SKIP.has(t));
    return { exportedAt: backup.exportedAt || null, company: backup.company || null, rows: rows.filter((r) => r.backup || r.now), unknownTables: missing, lastPoint: this.restoreLast() };
  },
  restoreLast() {
    this.restoreReady();
    return this.one('SELECT id, at, by_name, note, length(data) AS size FROM restore_points ORDER BY id DESC LIMIT 1') || null;
  },
  async restoreApply({ op, backup, companyId, note }) {
    if (!(this.supportUntil() > Date.now())) return { denied: true };
    this.restoreCheck(backup, companyId);
    this.restoreReady();
    // 1) Restore point: the data as it is now.
    const current = { company: backup.company || null, exportedAt: new Date().toISOString(), tables: Object.fromEntries(this.restoreTables().map((t) => [t, this.all(`SELECT * FROM ${ident(t)}`)
      .map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => !(v instanceof ArrayBuffer))))])) };
    const blob = await gz(JSON.stringify(current));
    this.sql.exec('INSERT INTO restore_points (at, by_name, note, data) VALUES (?, ?, ?, ?)', Date.now(), op || null, String(note || '').slice(0, 300) || null, blob);
    this.sql.exec('DELETE FROM restore_points WHERE id NOT IN (SELECT id FROM restore_points ORDER BY id DESC LIMIT 3)');
    // 2) Put the backup back, all or nothing.
    const counts = this.restoreWrite(backup.tables);
    this.dataLog('restore', `${op || 'Support'} (console)`, `Data restored from the backup of ${backup.exportedAt || 'unknown date'}. A restore point of the data before it was kept.`);
    this.audit({ name: `${op || 'Support'} (console)`, userId: null }, 'restore', 'company', null, { exportedAt: backup.exportedAt || null, tables: Object.keys(counts).length });
    return { ok: true, counts, lastPoint: this.restoreLast() };
  },
  async restoreUndo({ op }) {
    if (!(this.supportUntil() > Date.now())) return { denied: true };
    const last = this.restoreLast();
    if (!last) throw err(422, 'There is no restore point to go back to.');
    const row = this.one('SELECT data FROM restore_points WHERE id = ?', last.id);
    const data = JSON.parse(await gunz(new Uint8Array(row.data)));
    const counts = this.restoreWrite(data.tables);
    this.sql.exec('DELETE FROM restore_points WHERE id = ?', last.id); // used up (only this one, never others)
    this.dataLog('restore_undo', `${op || 'Support'} (console)`, `Restore undone: data put back as it was on ${new Date(last.at + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ')} IST.`);
    this.audit({ name: `${op || 'Support'} (console)`, userId: null }, 'restore_undo', 'company', null, { point: last.id });
    return { ok: true, counts, lastPoint: this.restoreLast() };
  },
  // Writes every table of a backup. Runs in one transaction: if anything fails, nothing changes.
  restoreWrite(tables) {
    const counts = {};
    this.ctx.storage.transactionSync(() => {
      for (const t of this.restoreTables()) {
        const rows = tables[t];
        if (!Array.isArray(rows)) continue; // table not in the backup (newer feature): leave it as it is
        const info = this.sql.exec(`PRAGMA table_info(${ident(t)})`).toArray();
        const cols = new Set(info.map((c) => c.name));
        const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
        if (t === 'meta') {
          // Settings: put back what the backup has; keep secrets and backup/support state as they are now.
          for (const r of rows) {
            if (typeof r.key !== 'string' || SECRET.test(r.key) || KEEP_META.test(r.key)) continue;
            this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', r.key, r.value ?? null);
          }
          counts[t] = rows.length;
          continue;
        }
        if (!pk.length) {
          this.sql.exec(`DELETE FROM ${ident(t)}`);
          for (const r of rows) {
            const ks = Object.keys(r).filter((k) => cols.has(k));
            if (ks.length) this.sql.exec(`INSERT INTO ${ident(t)} (${ks.map(ident).join(',')}) VALUES (${ks.map(() => '?').join(',')})`, ...ks.map((k) => r[k]));
          }
          counts[t] = rows.length;
          continue;
        }
        const keyOf = (r) => JSON.stringify(pk.map((k) => r[k]));
        const want = new Set(rows.map(keyOf));
        // Rows added after the backup go (their photo bytes stay stored).
        for (const r of this.all(`SELECT ${pk.map(ident).join(',')} FROM ${ident(t)}`)) {
          if (!want.has(keyOf(r))) this.sql.exec(`DELETE FROM ${ident(t)} WHERE ${pk.map((k) => `${ident(k)} = ?`).join(' AND ')}`, ...pk.map((k) => r[k]));
        }
        for (const r of rows) {
          const ks = Object.keys(r).filter((k) => cols.has(k));
          if (!pk.every((k) => ks.includes(k))) continue;
          const upd = ks.filter((k) => !pk.includes(k));
          this.sql.exec(`INSERT INTO ${ident(t)} (${ks.map(ident).join(',')}) VALUES (${ks.map(() => '?').join(',')})
            ON CONFLICT (${pk.map(ident).join(',')}) DO ${upd.length ? `UPDATE SET ${upd.map((k) => `${ident(k)} = excluded.${ident(k)}`).join(', ')}` : 'NOTHING'}`, ...ks.map((k) => r[k]));
        }
        counts[t] = rows.length;
      }
    });
    return counts;
  },
};
