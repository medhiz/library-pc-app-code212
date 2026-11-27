'use strict';
/**
 * Floor plans (map editor + TV), uploaded plan images, self-registering PCs that wait for approval,
 * and managing the number/names/zones of PCs. Mixed into Library (uses its lock, db, events, audit).
 *
 * Layout JSON (units = metres):
 *   { version: 1, width, height, grid, background: { assetId, x, y, w, h, opacity } | null,
 *     items: [ { id, type: 'pc', pcId, x, y, rotation, rowId? }
 *              { id, type: 'room', x, y, w, h, rotation, label, color? }
 *              { id, type: 'wall', x1, y1, x2, y2 }
 *              { id, type: 'label', x, y, rotation, text, size }
 *              { id, type: 'object', kind: entrance|exit|desk|printer|toilets|here|stairs|lift, x, y, rotation, label } ] }
 */
const crypto = require('crypto');

const OBJECT_KINDS = ['entrance', 'exit', 'desk', 'printer', 'toilets', 'here', 'stairs', 'lift', 'info'];
const MAX_ITEMS = 5000;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const num = (v, min, max, dflt = 0) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt; };
const str = (v, max) => String(v ?? '').slice(0, max);
const round = (n) => Math.round(n * 1000) / 1000;

/** Validate and normalise layout data from the editor (never trust the browser). */
function cleanLayout(d) {
  if (!d || typeof d !== 'object') throw Object.assign(new Error('Invalid layout'), { code: 'bad_request' });
  const width = num(d.width, 2, 1000, 30);
  const height = num(d.height, 2, 1000, 20);
  const out = { version: 1, width, height, grid: num(d.grid, 0.05, 10, 0.5), background: null, items: [] };
  if (d.background && /^[a-f0-9]{32}$/.test(String(d.background.assetId || ''))) {
    const b = d.background;
    out.background = { assetId: b.assetId, x: round(num(b.x, -1000, 1000)), y: round(num(b.y, -1000, 1000)), w: round(num(b.w, 0.1, 2000, width)), h: round(num(b.h, 0.1, 2000, height)), opacity: num(b.opacity, 0, 1, 0.5) };
  }
  const items = Array.isArray(d.items) ? d.items.slice(0, MAX_ITEMS) : [];
  const seenIds = new Set(); const seenPcs = new Set();
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    let id = str(it.id, 40).replace(/[^\w-]/g, '');
    if (!id || seenIds.has(id)) id = crypto.randomBytes(6).toString('hex');
    seenIds.add(id);
    const x = round(num(it.x, -1000, 2000)); const y = round(num(it.y, -1000, 2000));
    const rotation = round(((num(it.rotation, -3600, 3600) % 360) + 360) % 360);
    switch (it.type) {
      case 'pc': {
        const pcId = str(it.pcId, 32);
        if (!/^[A-Za-z0-9_-]+$/.test(pcId) || seenPcs.has(pcId)) continue; // a PC appears once per layout
        seenPcs.add(pcId);
        out.items.push({ id, type: 'pc', pcId, x, y, rotation, ...(it.rowId ? { rowId: str(it.rowId, 40).replace(/[^\w-]/g, '') } : {}) });
        break;
      }
      case 'room':
        out.items.push({ id, type: 'room', x, y, w: round(num(it.w, 0.1, 2000, 4)), h: round(num(it.h, 0.1, 2000, 3)), rotation, label: str(it.label, 60), color: /^#[0-9a-f]{6}$/i.test(it.color || '') ? it.color : '' });
        break;
      case 'wall':
        out.items.push({ id, type: 'wall', x1: round(num(it.x1, -1000, 2000)), y1: round(num(it.y1, -1000, 2000)), x2: round(num(it.x2, -1000, 2000)), y2: round(num(it.y2, -1000, 2000)) });
        break;
      case 'label':
        out.items.push({ id, type: 'label', x, y, rotation, text: str(it.text, 80), size: num(it.size, 0.1, 5, 0.5) });
        break;
      case 'object':
        if (!OBJECT_KINDS.includes(it.kind)) continue;
        out.items.push({ id, type: 'object', kind: it.kind, x, y, rotation, label: str(it.label, 40) });
        break;
      default:
    }
  }
  const json = JSON.stringify(out);
  if (json.length > 2_000_000) throw Object.assign(new Error('Layout too large'), { code: 'bad_request' });
  return out;
}

function emptyLayout() { return { version: 1, width: 30, height: 20, grid: 0.5, background: null, items: [] }; }

module.exports = function installMap(Library, AppError) {
  const fail = (code, msg) => new AppError(code, msg);
  const safeClean = (d) => { try { return cleanLayout(d); } catch (e) { throw fail('bad_request', e.message); } };

  Object.assign(Library.prototype, {
    // ------------------------------------------------------------ layouts
    async layouts() {
      const rows = await this.db.all('SELECT id, name, active, updated_at, updated_by, data FROM layouts ORDER BY id');
      return rows.map((r) => { let n = 0; try { n = JSON.parse(r.data).items.length; } catch { /* ignore */ } return { id: r.id, name: r.name, active: !!r.active, updatedAt: r.updated_at, updatedBy: r.updated_by, items: n }; });
    },

    async getLayout(id) {
      const r = await this.db.one('SELECT * FROM layouts WHERE id = ?', [id]);
      if (!r) throw fail('not_found', 'Layout not found');
      return { id: r.id, name: r.name, active: !!r.active, updatedAt: r.updated_at, data: JSON.parse(r.data) };
    },

    async activeLayout() {
      const r = await this.db.one('SELECT * FROM layouts WHERE active');
      return r ? { id: r.id, name: r.name, active: true, updatedAt: r.updated_at, data: JSON.parse(r.data) } : null;
    },

    createLayout(name, data, actor) {
      return this.locked(async () => {
        const clean = safeClean(data || emptyLayout());
        const hasActive = !!(await this.db.one('SELECT 1 FROM layouts WHERE active'));
        const r = await this.db.one('INSERT INTO layouts(name, data, active, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) RETURNING id',
          [str(name || 'Layout', 60) || 'Layout', JSON.stringify(clean), !hasActive, this.now(), actor]);
        await this.audit(actor, 'layout.create', str(name, 60));
        if (!hasActive) this.fire('layout');
        return this.getLayout(r.id);
      });
    },

    saveLayout(id, { name, data }, actor) {
      return this.locked(async () => {
        const cur = await this.getLayout(id);
        const clean = data ? safeClean(data) : cur.data;
        const nm = name !== undefined ? (str(name, 60) || cur.name) : cur.name;
        await this.db.run('UPDATE layouts SET name = ?, data = ?, updated_at = ?, updated_by = ? WHERE id = ?', [nm, JSON.stringify(clean), this.now(), actor, id]);
        await this.audit(actor, 'layout.save', `${nm} (${clean.items.length} items)`);
        if (cur.active) this.fire('layout'); // the TV redraws immediately
        return this.getLayout(id);
      });
    },

    activateLayout(id, actor) {
      return this.locked(async () => {
        const l = await this.getLayout(id);
        await this.db.run('UPDATE layouts SET active = FALSE WHERE active');
        await this.db.run('UPDATE layouts SET active = TRUE WHERE id = ?', [id]);
        await this.audit(actor, 'layout.activate', l.name);
        this.fire('layout');
        return this.getLayout(id);
      });
    },

    duplicateLayout(id, name, actor) {
      return this.locked(async () => {
        const l = await this.getLayout(id);
        return this.createLayout(name || `${l.name} (copy)`, l.data, actor);
      });
    },

    deleteLayout(id, actor) {
      return this.locked(async () => {
        const l = await this.getLayout(id);
        if (l.active) throw fail('conflict', 'This is the active layout. Activate another one first.');
        await this.db.run('DELETE FROM layouts WHERE id = ?', [id]);
        await this.audit(actor, 'layout.delete', l.name);
      });
    },

    // ------------------------------------------------------------ plan images
    async putAsset(mime, base64, actor) {
      if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) throw fail('bad_request', 'Use a PNG, JPEG, WebP or GIF image (SVG is not allowed).');
      const buf = Buffer.from(String(base64 || ''), 'base64');
      if (!buf.length) throw fail('bad_request', 'Empty image');
      if (buf.length > 8 * 1024 * 1024) throw fail('bad_request', 'Image larger than 8 MB');
      // Check the file really is the image type it claims (magic bytes).
      const magic = { 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/jpeg': [0xff, 0xd8, 0xff], 'image/gif': [0x47, 0x49, 0x46], 'image/webp': [0x52, 0x49, 0x46, 0x46] }[mime];
      if (!magic.every((b, i) => buf[i] === b)) throw fail('bad_request', 'The file is not a valid image.');
      const id = crypto.randomBytes(16).toString('hex');
      await this.db.run('INSERT INTO assets(id, mime, data, created_at) VALUES (?, ?, ?, ?)', [id, mime, buf.toString('base64'), this.now()]);
      await this.audit(actor, 'layout.image', `${Math.round(buf.length / 1024)} KB`);
      return { id };
    },

    async getAsset(id) {
      if (!/^[a-f0-9]{32}$/.test(String(id))) return null;
      const r = await this.db.one('SELECT mime, data FROM assets WHERE id = ?', [id]);
      return r ? { mime: r.mime, data: Buffer.from(r.data, 'base64') } : null;
    },

    // ------------------------------------------------------------ TV (public, no personal data)
    async tvSnapshot() {
      const snap = await this.snapshot();
      const layout = await this.activeLayout();
      const pcs = {};
      for (const p of snap.pcs) {
        pcs[p.id] = {
          name: p.name, number: p.number, zone: p.location, state: p.state,
          minutesLeft: p.session ? Math.max(0, Math.ceil(p.session.remainingMs / 60000)) : null,
        };
      }
      return {
        serverTime: snap.serverTime,
        layout: layout ? { id: layout.id, name: layout.name, updatedAt: layout.updatedAt, data: layout.data } : null,
        pcs, counts: snap.counts, waiting: snap.queue.length,
        open: snap.hours.open, closedMessage: snap.hours.message,
      };
    },

    // ------------------------------------------------------------ self-registration + approval
    /** A new PC asks to join (no enrollment code). Returns a secret request token the PC keeps. */
    registerDevice({ hostname, pcNumber, ip }) {
      return this.locked(async () => {
        const pending = (await this.db.one("SELECT COUNT(*) n FROM device_requests WHERE status = 'pending'")).n;
        if (pending >= 500) throw fail('rate_limited', 'Too many PCs are waiting for approval.');
        const host = str(hostname, 64).replace(/[^\w.-]/g, '') || 'unknown';
        // One open request per computer name: a re-request replaces the old one.
        await this.db.run("UPDATE device_requests SET status = 'rejected', decided_at = ?, decided_by = 'replaced' WHERE status = 'pending' AND hostname = ?", [this.now(), host]);
        const token = `lpr_${crypto.randomBytes(32).toString('base64url')}`;
        const n = parseInt(pcNumber, 10);
        const code = await this.newSetupCode();
        await this.db.run("INSERT INTO device_requests(token_hash, hostname, ip, suggested_number, status, created_at, setup_code) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
          [sha256(token), host, str(ip, 60), n > 0 && n < 100000 ? n : null, this.now(), code]);
        await this.audit(`device (${host})`, 'device.register', `${str(ip, 60)} (setup code ${code})`);
        // A computer asks to join (new, or the app installed again after it was removed): tell the admins at once.
        this.fire('device-alert', { category: 'new-pc', hostname: host, ip: str(ip, 60), at: this.now() });
        this.fire('changed');
        return { requestToken: token, status: 'pending', setupCode: code, setupUrl: this.setupUrl(code) };
      });
    },

    /** Short, easy-to-read code (no 0/O, 1/I/L): "K7M-Q3R". Unique among waiting PCs. */
    async newSetupCode() {
      const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
      for (;;) {
        const b = crypto.randomBytes(6);
        const c = Array.from(b, (x) => A[x % A.length]).join('');
        const code = `${c.slice(0, 3)}-${c.slice(3)}`;
        if (!await this.db.one("SELECT 1 FROM device_requests WHERE setup_code = ? AND status = 'pending'", [code])) return code;
      }
    },
    setupUrl(code) { return `${String(this.publicUrl || '').replace(/\/+$/, '')}/setup/${code}`; },

    /** What the staff phone needs to place a waiting PC: the request, the map and every PC (with or without a computer). */
    async setupInfo(code) {
      const c = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const norm = c.length === 6 ? `${c.slice(0, 3)}-${c.slice(3)}` : '';
      const r = norm ? await this.db.one('SELECT * FROM device_requests WHERE setup_code = ? ORDER BY id DESC LIMIT 1', [norm]) : null;
      if (!r) throw fail('not_found', 'No computer is waiting with this code. Check the code on the PC\'s screen.');
      const layout = await this.activeLayout();
      const pcs = (await this.listPcs()).map((p) => ({ id: p.id, number: p.number, name: p.name, zone: p.location || '', hasComputer: !!p.token_hash, online: this.online.has(p.id), hostname: p.hostname || '' }));
      const pc = r.pc_id ? await this.getPc(r.pc_id) : null;
      return {
        request: { id: r.id, code: norm, hostname: r.hostname, ip: r.ip, createdAt: r.created_at, status: r.status, pcId: r.pc_id || null, pcName: pc ? pc.name : null },
        layout: layout ? { id: layout.id, name: layout.name, data: layout.data } : null,
        pcs,
      };
    },

    /** The PC polls with its request token; once approved it receives its device token exactly once. */
    deviceRequestStatus(requestToken) {
      return this.locked(async () => {
        if (typeof requestToken !== 'string' || !requestToken.startsWith('lpr_')) return { status: 'unknown' };
        const r = await this.db.one('SELECT * FROM device_requests WHERE token_hash = ?', [sha256(requestToken)]);
        if (!r) return { status: 'unknown' };
        if (r.status === 'approved' && r.device_token) {
          const pc = await this.getPc(r.pc_id);
          await this.db.run("UPDATE device_requests SET status = 'collected', device_token = NULL WHERE id = ?", [r.id]);
          return { status: 'approved', deviceToken: r.device_token, pcId: r.pc_id, number: pc ? pc.number : null, name: pc ? pc.name : null };
        }
        if (r.status === 'pending' && r.setup_code) return { status: 'pending', setupCode: r.setup_code, setupUrl: this.setupUrl(r.setup_code) };
        return { status: r.status === 'collected' ? 'unknown' : r.status };
      });
    },

    deviceRequests() {
      return this.db.all("SELECT id, hostname, ip, suggested_number, status, created_at, setup_code FROM device_requests WHERE status = 'pending' ORDER BY id");
    },

    /**
     * Staff approve a waiting PC. Either it takes the place of an existing PC on the map (pcId – e.g. chosen on the
     * phone after scanning the setup QR; replace: true swaps out a PC that already has a computer), or it gets a
     * number, a name and a zone.
     */
    approveDevice(id, { number, name, zone, pcId, replace = false }, actor) {
      return this.locked(async () => {
        const r = await this.db.one("SELECT * FROM device_requests WHERE id = ? AND status = 'pending'", [id]);
        if (!r) throw fail('not_found', 'This computer was already set up, or its request expired.');
        const t = this.now();
        let pc;
        let replaced = false;
        if (pcId) {
          pc = await this.getPc(String(pcId));
          if (!pc) throw fail('not_found', 'That place no longer exists.');
          if (pc.token_hash && replace !== true) throw fail('conflict', `${pc.name} already has a computer. Choose "Replace" to put this one in its place.`);
          if (pc.token_hash && await this.openSessionForPc(pc.id)) throw fail('conflict', `Someone is using ${pc.name} right now.`);
          replaced = !!pc.token_hash;
          // New hardware: its own network card and peripherals are recorded when it first connects.
          await this.db.run('UPDATE pcs SET hostname = ?, mac = NULL, ip = NULL, netmask = NULL, devices_baseline = NULL, devices_baseline_at = NULL, devices_missing = NULL WHERE id = ?', [r.hostname, pc.id]);
        }
        let n = parseInt(number, 10);
        if (!pc) {
          if (!(n > 0)) n = r.suggested_number || await this.nextPcNumber();
          pc = await this.db.one('SELECT * FROM pcs WHERE number = ?', [n]);
          if (pc && pc.token_hash) throw fail('conflict', `Number ${n} is already used by an enrolled PC (${pc.name}).`);
        }
        if (pcId) { /* place chosen: keep its name and zone */ } else if (!pc) {
          const pcId = `PC-${String(n).padStart(3, '0')}`;
          if (await this.getPc(pcId)) throw fail('conflict', `${pcId} already exists`);
          await this.db.run('INSERT INTO pcs(id, number, name, location, hostname, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            [pcId, n, str(name, 30).trim() || `PC ${n}`, str(zone, 60), r.hostname, t]);
          pc = await this.getPc(pcId);
        } else {
          await this.db.run('UPDATE pcs SET name = ?, location = ?, hostname = ? WHERE id = ?', [str(name, 30).trim() || pc.name, zone !== undefined ? str(zone, 60) : pc.location, r.hostname, pc.id]);
        }
        const token = `lpc_${crypto.randomBytes(32).toString('base64url')}`;
        await this.db.run('UPDATE pcs SET token_hash = ?, token_created_at = ? WHERE id = ?', [sha256(token), t, pc.id]);
        await this.db.run("UPDATE device_requests SET status = 'approved', decided_at = ?, decided_by = ?, pc_id = ?, device_token = ? WHERE id = ?", [t, actor, pc.id, token, id]);
        await this.audit(actor, 'device.approve', `${r.hostname} -> ${pc.id} (${pc.name})${replaced ? ', replacing the previous computer' : ''}`);
        if (replaced) this.fire('pc-revoked', pc.id); // the old computer's connection is dropped
        this.fire('changed');
        return this.getPc(pc.id);
      });
    },

    rejectDevice(id, actor) {
      return this.locked(async () => {
        const r = await this.db.one("SELECT * FROM device_requests WHERE id = ? AND status = 'pending'", [id]);
        if (!r) throw fail('not_found', 'Request not found or already handled');
        await this.db.run("UPDATE device_requests SET status = 'rejected', decided_at = ?, decided_by = ? WHERE id = ?", [this.now(), actor, id]);
        await this.audit(actor, 'device.reject', r.hostname);
        this.fire('changed');
      });
    },

    // ------------------------------------------------------------ number, names and zones of PCs
    async nextPcNumber() {
      return ((await this.db.one('SELECT COALESCE(MAX(number), 0) m FROM pcs')).m || 0) + 1;
    },

    /**
     * Create `count` PCs named prefix + index (e.g. "B-01" … "B-10") in a zone. Numbers are the next free ones.
     * Returns the created PCs (the map editor places them).
     */
    /**
     * Create PCs named prefix + number (B-01, B-02 …). With pairs: true, each number is a desk with a left and a
     * right PC: B-01-L, B-01-R, B-02-L, B-02-R … (count = number of desks).
     */
    createPcs({ count, prefix = 'PC-', start = 1, pad = 2, zone = '', pairs = false }, actor) {
      return this.locked(async () => {
        const suffixes = pairs === true ? ['-L', '-R'] : [''];
        const c = Math.trunc(num(count, 1, Math.floor(1000 / suffixes.length), 1));
        let n = await this.nextPcNumber();
        const names = new Set((await this.listPcs()).map((p) => p.name.toLowerCase()));
        const created = [];
        for (let i = 0; i < c; i++) {
          const base = `${str(prefix, 20)}${String(Math.trunc(num(start, 0, 99999, 1)) + i).padStart(Math.trunc(num(pad, 0, 5, 2)), '0')}`;
          for (const sfx of suffixes) {
            const name = `${base}${sfx}`.slice(0, 30);
            if (names.has(name.toLowerCase())) throw fail('conflict', `A PC named "${name}" already exists.`);
            names.add(name.toLowerCase());
            const id = `PC-${String(n).padStart(3, '0')}`;
            await this.db.run('INSERT INTO pcs(id, number, name, location, created_at) VALUES (?, ?, ?, ?, ?)', [id, n, name, str(zone, 60), this.now()]);
            created.push({ id, number: n, name, location: str(zone, 60) });
            n++;
          }
        }
        await this.audit(actor, 'pc.create', `${created.length} PCs ${created[0]?.name}…${created[created.length - 1]?.name}${pairs ? ' (left + right per desk)' : ''}${zone ? ` in ${zone}` : ''}`);
        this.fire('changed');
        return created;
      });
    },

    /**
     * "The library has N PCs": add PCs up to N, and remove the extra ones above N that are not enrolled
     * and not in use. Enrolled/in-use PCs above N are listed so staff can remove them deliberately.
     */
    setPcCount(n, { prefix = 'PC-', pad = 2, zone = '' } = {}, actor) {
      return this.locked(async () => {
        const target = Math.trunc(num(n, 0, 5000, 0));
        const pcs = await this.listPcs();
        let added = 0; let removed = 0; const kept = [];
        if (pcs.length < target) {
          const created = await this.createPcs({ count: target - pcs.length, prefix, start: (pcs.length + 1), pad, zone }, actor);
          added = created.length;
        } else if (pcs.length > target) {
          const extra = [...pcs].sort((a, b) => b.number - a.number).slice(0, pcs.length - target);
          for (const p of extra) {
            if (p.token_hash || await this.openSessionForPc(p.id) || await this.pendingReservationForPc(p.id)) { kept.push(p.name); continue; }
            await this.db.run('DELETE FROM pcs WHERE id = ?', [p.id]);
            removed++;
          }
        }
        await this.audit(actor, 'pc.count', `target ${target}: +${added} -${removed}${kept.length ? `, kept ${kept.length} enrolled/in use` : ''}`);
        this.fire('changed');
        return { total: (await this.listPcs()).length, added, removed, kept };
      });
    },
  });
};

module.exports.cleanLayout = cleanLayout;
module.exports.OBJECT_KINDS = OBJECT_KINDS;
