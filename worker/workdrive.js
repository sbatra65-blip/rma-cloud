// Backup to the company's own Zoho WorkDrive (mixed into the Company Durable Object).
// Company settings → Backup & privacy → "Back up to Zoho WorkDrive". Uses the company's Zoho connection
// (needs WorkDrive.files.CREATE and WorkDrive.files.READ in the grant). Off by default.
//
// Layout, inside the WorkDrive folder the Admin chose:
//   TrackMyRMA Backup/<CODE> - <Company>/Daily/YYYY-MM-DD/data-<CODE>-YYYY-MM-DD.zip      every table (data.json + CSVs)
//   TrackMyRMA Backup/<CODE> - <Company>/Daily/YYYY-MM-DD/Photos and PDFs/...             photos / PDFs / files new since the last run
//   TrackMyRMA Backup/<CODE> - <Company>/Weekly full/YYYY-MM-DD/data-....zip              Sunday: all data
//   TrackMyRMA Backup/<CODE> - <Company>/Weekly full/YYYY-MM-DD/Photos and PDFs/...       Sunday: every photo, PDF and file
// Runs every night (several short runs, so a big first upload carries on) and from "Back up now".
// TrackMyRMA only adds files to WorkDrive; it never changes or deletes anything there.
import { useZohoDev } from './zoho.js';
import { buildDataZip, backupCounts } from './backup.js';

const IST = 5.5 * 3600e3;
const istDay = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
const isSunday = (ms = Date.now()) => new Date(ms + IST).getUTCDay() === 0;
const err = (status, message) => Object.assign(new Error(message), { status });
const safe = (t) => String(t || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'file';
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx', 'image/svg+xml': '.svg' };
const SCOPE_HELP = 'The Zoho connection cannot write to WorkDrive yet. Company settings → Zoho Books: generate a NEW grant code with the scope shown there (it now includes WorkDrive.files.CREATE and WorkDrive.files.READ) and click Connect again.';
export const WD_ROOT = 'TrackMyRMA Backup';

// Takes a WorkDrive folder link (…/folders/<id>…) or a bare folder ID.
export function wdFolderId(v) {
  const s = String(v || '').trim();
  const m = s.match(/folders\/([A-Za-z0-9]{10,80})/) || s.match(/^([A-Za-z0-9]{10,80})$/);
  return m ? m[1] : '';
}

class WorkDrive {
  constructor(z) { this.z = z; this.base = `${z.api}/workdrive/api/v1`; this.requests = 0; }
  async fetch(path, init = {}, retried = false) {
    this.requests++;
    const res = await fetch(`${this.base}/${path}`, { ...init, headers: { Authorization: `Zoho-oauthtoken ${await this.z.token(retried)}`, Accept: 'application/vnd.api+json', ...(init.headers || {}) } });
    if (res.status === 401 && !retried) {
      const b = await res.clone().json().catch(() => ({}));
      if (/scope|invalid_oauthscope/i.test(JSON.stringify(b))) throw err(403, SCOPE_HELP);
      this.z.cache.set(null);
      return this.fetch(path, init, true);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.errors?.[0]?.title || data?.message || `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403 || /scope/i.test(msg)) throw err(403, /scope/i.test(msg) ? SCOPE_HELP : `WorkDrive refused (${msg}). Check that the folder is yours or that you can edit it, then press Back up now.`);
      if (res.status === 507 || res.status === 509 || /storage.*(full|exceed|limit)|quota/i.test(msg)) throw err(507, 'Your Zoho WorkDrive storage is full. Buy more space in Zoho WorkDrive (Admin Console → Storage), then the backup carries on by itself.');
      throw err(502, `WorkDrive said: ${msg}`);
    }
    return data;
  }
  async children(parentId) {
    const out = [];
    for (let off = 0; off < 2000; off += 50) {
      const d = await this.fetch(`files/${encodeURIComponent(parentId)}/files?page%5Blimit%5D=50&page%5Boffset%5D=${off}`);
      const list = d.data || [];
      for (const f of list) out.push({ id: f.id, name: f.attributes?.name, folder: f.attributes?.type === 'folder' || f.attributes?.is_folder === true });
      if (list.length < 50) break;
    }
    return out;
  }
  async folder(parentId, name) {
    const hit = (await this.children(parentId)).find((f) => f.folder && f.name === name);
    if (hit) return hit.id;
    const d = await this.fetch('files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { attributes: { name, parent_id: parentId }, type: 'files' } }) });
    const id = d?.data?.id || d?.data?.[0]?.id;
    if (!id) throw err(502, `WorkDrive did not create the folder "${name}".`);
    return id;
  }
  async upload(parentId, name, bytes, mime) {
    const form = new FormData();
    form.append('content', new Blob([bytes], { type: mime || 'application/octet-stream' }), name);
    form.append('parent_id', parentId);
    form.append('filename', name);
    form.append('override-name-exist', 'true');
    const d = await this.fetch('upload', { method: 'POST', body: form });
    return d?.data?.[0]?.attributes?.resource_id || d?.data?.[0]?.id || null;
  }
}

export const workdriveMethods = {
  wdReady() {
    if (this._wdReady) return;
    this.sql.exec('CREATE TABLE IF NOT EXISTS wd_sent (key TEXT PRIMARY KEY, at INTEGER)');
    this._wdReady = true;
  },
  wdMeta(k, v) {
    if (v === undefined) return this.one('SELECT value FROM meta WHERE key = ?', `wd:${k}`)?.value ?? null;
    if (v === null) this.sql.exec('DELETE FROM meta WHERE key = ?', `wd:${k}`);
    else this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `wd:${k}`, String(v));
    return v;
  },
  wdSettings() {
    let last = null;
    try { last = JSON.parse(this.wdMeta('last') || 'null'); } catch { /* none */ }
    return { on: this.wdMeta('on') === '1', folderId: this.wdMeta('parent') || '', last, zohoConnected: !!this.settings().zoho_org_id,
      layout: `${WD_ROOT}/${this.wdCompanyFolder()}/Daily/<date> and /Weekly full/<Sunday date>` };
  },
  wdCompanyFolder() {
    return safe(`${this.wdMeta('code') || 'Company'}${this.wdMeta('name') ? ` - ${this.wdMeta('name')}` : ''}`);
  },
  // The Worker passes who this company is (the Durable Object does not know its own id, code or name).
  wdWho({ companyId, code, name } = {}) {
    if (companyId) this.wdMeta('companyId', String(companyId));
    if (code) this.wdMeta('code', String(code).slice(0, 20));
    if (name) this.wdMeta('name', String(name).slice(0, 120));
  },
  wdSave(user, { on, folder } = {}) {
    const id = wdFolderId(folder);
    if (on && !id) throw err(422, 'Paste the link of the WorkDrive folder where the backup should go (open the folder in WorkDrive and copy the address), or its folder ID.');
    this.wdReady();
    if (id !== (this.wdMeta('parent') || '')) { this.sql.exec("DELETE FROM meta WHERE key LIKE 'wd:f:%'"); this.sql.exec('DELETE FROM wd_sent'); this.wdMeta('data_day', null); }
    this.wdMeta('on', on ? '1' : '0');
    this.wdMeta('parent', id || null);
    this.wdWho({ companyId: user.companyId, code: user.companyCode, name: user.companyName });
    this.audit(user, 'workdrive_backup', 'settings', null, { on: !!on, folder: id || null });
    return this.wdSettings();
  },

  // Cron (no user): one short run if it is on.
  async wdNight({ who, maxMs }) {
    this.wdReady();
    if (this.wdMeta('on') !== '1') return { skipped: true };
    return this.wdRun({ who, maxMs, how: 'nightly' });
  },
  async wdRunNow(user) {
    if (this.wdMeta('on') !== '1') throw err(422, 'Turn on "Back up to Zoho WorkDrive" and save first.');
    return { result: await this.wdRun({ maxMs: 25e3, how: 'now', by: user.name, who: { companyId: user.companyId, code: user.companyCode, name: user.companyName } }), settings: this.wdSettings() };
  },
  // One run: today's data ZIP, then new photos/PDFs/files, then (Sunday onwards) the weekly full copy.
  async wdRun({ maxMs = 25e3, how = 'nightly', by = null, maxRequests = 900, who } = {}) {
    this.wdReady();
    this.wdWho(who);
    if (this.wdMeta('on') !== '1' || !this.wdMeta('parent')) return { skipped: true };
    const start = Date.now();
    const day = istDay(start);
    const st = { at: start, how, by, day, ok: true, dataZip: null, uploaded: 0, pending: 0, weekly: null, error: null };
    try {
      if (this.env.ZOHO_DEV_BASE) useZohoDev(this.env.ZOHO_DEV_BASE);
      const wd = new WorkDrive(await this.zoho());
      const time = () => Date.now() - start < maxMs && wd.requests < maxRequests;
      const fcache = async (path, parentId, name) => {
        const k = `f:${path}`;
        const have = this.wdMeta(k);
        if (have) return have;
        return this.wdMeta(k, await wd.folder(parentId, name));
      };
      const root = await fcache(WD_ROOT, this.wdMeta('parent'), WD_ROOT);
      const coName = this.wdCompanyFolder();
      const co = await fcache(`${WD_ROOT}/${coName}`, root, coName);
      const dayFolder = async (kind, d) => {
        const k1 = await fcache(`${coName}/${kind}`, co, kind);
        return fcache(`${coName}/${kind}/${d}`, k1, d);
      };
      const filesFolder = async (kind, d) => fcache(`${coName}/${kind}/${d}/files`, await dayFolder(kind, d), 'Photos and PDFs');
      const code = this.wdMeta('code') || 'DATA';
      const company = { id: this.wdMeta('companyId') || null, code, name: this.wdMeta('name') || '' };
      const dataZip = async (kind, d) => {
        const data = this.exportTables();
        const at = new Date().toISOString();
        await wd.upload(await dayFolder(kind, d), `data-${safe(code)}-${d}.zip`, buildDataZip({ company, data, at }), 'application/zip');
        return backupCounts(data);
      };
      // 1) Daily data ZIP (small; once a day)
      if (this.wdMeta('data_day') !== day && time()) { st.dataZip = await dataZip('Daily', day); this.wdMeta('data_day', day); this.wdMeta('data_at', Date.now()); }
      st.dataDay = this.wdMeta('data_day'); st.dataAt = Number(this.wdMeta('data_at')) || null;
      // 2) Weekly full starts on Sunday and carries on until every file is copied
      if (isSunday(start) && this.wdMeta('week') !== day) { this.wdMeta('week', day); this.wdMeta('week_data', null); this.sql.exec("DELETE FROM wd_sent WHERE key LIKE 'w:%'"); this.wdMeta('week_done', null); }
      const week = this.wdMeta('week');
      const items = this.wdItems();
      const send = async (kind, d, prefix, list) => {
        let n = 0;
        let folderId = null;
        for (const it of list) {
          if (!time()) break;
          const key = `${prefix}${it.key}`;
          if (this.one('SELECT 1 AS x FROM wd_sent WHERE key = ?', key)) continue;
          const f = this.exportFile({ kind: it.kind, id: it.id });
          let bytes = f?.bytes || null;
          if (f && f.store === 'r2' && this.env.FILES) { const o = await this.env.FILES.get(`co/${this.wdMeta('companyId')}/photo/${it.id}`); bytes = o ? await o.arrayBuffer() : null; }
          if (!bytes) { st.missing = (st.missing || 0) + 1; continue; } // file not readable now: try again next run
          folderId ||= await filesFolder(kind, d);
          await wd.upload(folderId, it.name, bytes, f.mime);
          n++;
          this.sql.exec('INSERT OR REPLACE INTO wd_sent (key, at) VALUES (?, ?)', key, Date.now());
        }
        return n;
      };
      // Daily: only what is new since the last run (key "d:" = already in a daily folder)
      st.uploaded += await send('Daily', day, 'd:', items);
      st.pending = items.filter((i) => !this.one('SELECT 1 AS x FROM wd_sent WHERE key = ?', `d:${i.key}`)).length;
      st.total = items.length; st.inDrive = items.length - st.pending;
      if (week && !this.wdMeta('week_done')) {
        if (!this.wdMeta('week_data') && time()) { await dataZip('Weekly full', week); this.wdMeta('week_data', '1'); }
        const n = await send('Weekly full', week, `w:${week}:`, items);
        const left = items.filter((i) => !this.one('SELECT 1 AS x FROM wd_sent WHERE key = ?', `w:${week}:${i.key}`)).length;
        if (!left && this.wdMeta('week_data')) this.wdMeta('week_done', '1');
        st.weekly = { day: week, uploaded: n, left, done: !left && !!this.wdMeta('week_data') };
        st.uploaded += n;
      }
      if (st.uploaded || st.dataZip) this.dataLog('workdrive_backup', 'Zoho WorkDrive backup', `${st.dataZip ? 'Data ZIP' : ''}${st.dataZip && st.uploaded ? ' and ' : ''}${st.uploaded ? `${st.uploaded} photos/PDFs/files` : ''} copied to your Zoho WorkDrive`);
    } catch (e) {
      st.ok = false;
      st.error = String(e.message || e).slice(0, 300);
      // WorkDrive storage full: tell the Admins once a day (the Worker sends the email). Nothing is marked as copied,
      // so everything waiting goes up by itself on the next run after more space is bought.
      if (e.status === 507) {
        st.full = true;
        if (this.wdMeta('full_alert') !== day) { st.alert = true; this.wdMeta('full_alert', day); }
      }
      if (/folder|not found|does not exist|invalid/i.test(st.error)) this.sql.exec("DELETE FROM meta WHERE key LIKE 'wd:f:%'"); // folders moved: find them again next run
    }
    if (st.ok) this.wdMeta('full_alert', null);
    // Weekly full copy problems: an error while it is running (once a day), or not finished 2 days after Sunday (once).
    const wk = this.wdMeta('week');
    if (wk && !this.wdMeta('week_done') && !st.alert) {
      if (!st.ok && this.wdMeta('week_alert') !== day) { st.weeklyAlert = { day: wk, why: st.error }; this.wdMeta('week_alert', day); }
      else if (st.ok && start - Date.parse(`${wk}T00:00:00+05:30`) > 2 * 86400e3 && this.wdMeta('week_late') !== wk) {
        st.weeklyAlert = { day: wk, why: `The weekly full copy started on ${wk} is still not finished (${st.weekly?.left ?? '?'} files left).` };
        this.wdMeta('week_late', wk);
      }
    }
    this.wdMeta('last', JSON.stringify(st));
    return st;
  },
  // Every photo, PDF and file of the company, with a readable file name.
  wdItems() {
    const { photos, files } = this.exportFileList();
    const out = [];
    for (const p of photos) {
      const ext = EXT[p.mime] || '';
      const base = safe(`${p.ticket_no || p.ticket_id || 'RMA'}_${p.direction || 'photo'}_${p.id}_${String(p.name || '').replace(/\.[a-z0-9]{2,5}$/i, '')}`);
      out.push({ kind: 'photo', id: p.id, key: `photo:${p.id}`, name: `${base}${ext}` });
    }
    for (const f of files) {
      const ext = /\.[a-z0-9]{2,5}$/i.test(f.name || '') ? '' : EXT[f.mime] || '';
      out.push({ kind: 'file', id: f.id, key: `file:${f.id}:${f.size || ''}`, name: `${safe(`${f.id}_${f.name || 'file'}`)}${ext}` });
    }
    return out;
  },
};
