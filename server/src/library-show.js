'use strict';
/**
 * Show mode: a super admin pushes an image / audio / video to every PC at once, synchronized —
 * for events, screenings and performances.
 *   - same   : the same file fullscreen on every PC
 *   - wall   : one image or video split across the room so all screens together form one giant picture
 *              (a video wall; uses the floor map so each PC shows its own piece)
 *   - manual : a chosen file per PC (PCs with nothing assigned go black)
 *
 * Media are stored base64 in show_media (like plan images). The current show lives in memory and is
 * carried inside each PC's clientState together with a shared startAt, so every PC starts the same
 * frame/beat at the same instant (tight sync) and a PC that joins late seeks to the right position.
 * Mixed into Library (uses its lock, db, events, audit).
 */
const crypto = require('crypto');

const MODES = ['same', 'wall', 'manual'];
const LIMITS = { image: 12 * 1024 * 1024, audio: 20 * 1024 * 1024, video: 64 * 1024 * 1024 };
const MIME = {
  image: /^image\/(png|jpeg|webp|gif)$/,
  audio: /^audio\/(mpeg|mp3|ogg|wav|x-wav|aac|webm)$/,
  video: /^video\/(mp4|webm|ogg)$/,
};
const IMG_MAGIC = { 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/jpeg': [0xff, 0xd8, 0xff], 'image/gif': [0x47, 0x49, 0x46], 'image/webp': [0x52, 0x49, 0x46, 0x46] };

const str = (v, max) => String(v ?? '').slice(0, max);
const isMediaId = (v) => /^[a-f0-9]{32}$/.test(String(v));
const isPcId = (v) => /^[A-Za-z0-9_-]{1,32}$/.test(String(v));

module.exports = function installShow(Library, AppError) {
  const fail = (code, msg) => new AppError(code, msg);

  Object.assign(Library.prototype, {
    // ------------------------------------------------------------ media library
    async showMediaList() {
      const rows = await this.db.all('SELECT id, kind, mime, name, bytes, created_at FROM show_media ORDER BY created_at DESC');
      return rows.map((r) => ({ id: r.id, kind: r.kind, mime: r.mime, name: r.name, bytes: Number(r.bytes), createdAt: r.created_at, url: `/api/show/media/${r.id}` }));
    },

    async addShowMedia(kind, mime, name, base64, actor) {
      kind = String(kind || '');
      if (!LIMITS[kind]) throw fail('bad_request', 'Pick image, audio or video.');
      mime = String(mime || '').toLowerCase();
      if (!MIME[kind].test(mime)) throw fail('bad_request', `That is not a supported ${kind} format.`);
      const buf = Buffer.from(String(base64 || ''), 'base64');
      if (!buf.length) throw fail('bad_request', 'The file is empty.');
      if (buf.length > LIMITS[kind]) throw fail('bad_request', `The ${kind} is larger than ${Math.round(LIMITS[kind] / 1024 / 1024)} MB.`);
      if (kind === 'image') {
        const magic = IMG_MAGIC[mime];
        if (!magic || !magic.every((b, i) => buf[i] === b)) throw fail('bad_request', 'The file is not a valid image.');
      }
      const id = crypto.randomBytes(16).toString('hex');
      const nm = str(name, 120) || kind;
      await this.db.run('INSERT INTO show_media(id, kind, mime, name, bytes, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, kind, mime, nm, buf.length, buf.toString('base64'), this.now()]);
      await this.audit(actor, 'show.media_add', `${kind} ${nm} (${Math.round(buf.length / 1024)} KB)`);
      this.fire('changed');
      return { id, kind, mime, name: nm, bytes: buf.length, url: `/api/show/media/${id}` };
    },

    async getShowMedia(id) {
      if (!isMediaId(id)) return null;
      const r = await this.db.one('SELECT mime, data FROM show_media WHERE id = ?', [String(id)]);
      return r ? { mime: r.mime, data: Buffer.from(r.data, 'base64') } : null;
    },

    async deleteShowMedia(id, actor) {
      if (!isMediaId(id)) throw fail('bad_request', 'Bad id.');
      const sh = this._show;
      if (sh && (sh.mediaId === id || (sh.mapping && Object.values(sh.mapping).includes(id)))) {
        throw fail('conflict', 'This file is in the show that is running. Stop the show first.');
      }
      await this.db.run('DELETE FROM show_media WHERE id = ?', [String(id)]);
      await this.audit(actor, 'show.media_delete', String(id));
      this.fire('changed');
      return { ok: true };
    },

    // ------------------------------------------------------------ video-wall grid (from the floor map)
    // Group the PCs placed on the active map into rows (by y) and columns (by x). Short rows are centred.
    // No usable map → all PCs by number in a near-square grid, so the split still works.
    async wallGrid() {
      const layout = await this.activeLayout();
      let placed = layout ? layout.data.items.filter((i) => i.type === 'pc' && isPcId(i.pcId)).map((i) => ({ pcId: i.pcId, x: i.x, y: i.y })) : [];
      if (placed.length < 2) {
        const pcs = (await this.listPcs()).slice().sort((a, b) => (a.number || 0) - (b.number || 0));
        const cols = Math.max(1, Math.ceil(Math.sqrt(pcs.length || 1)));
        const cells = {};
        pcs.forEach((p, i) => { cells[p.id] = { row: Math.floor(i / cols), col: i % cols }; });
        return { rows: Math.max(1, Math.ceil(pcs.length / cols)), cols, cells };
      }
      placed.sort((a, b) => a.y - b.y);
      const ys = placed.map((p) => p.y);
      const span = (Math.max(...ys) - Math.min(...ys)) || 1;
      const tol = Math.max((span / placed.length) * 0.6, 0.4);
      const rows = [];
      for (const p of placed) {
        let row = rows.find((r) => Math.abs(r.y - p.y) <= tol);
        if (!row) { row = { y: p.y, items: [] }; rows.push(row); }
        row.items.push(p);
        row.y = (row.y * (row.items.length - 1) + p.y) / row.items.length;
      }
      rows.sort((a, b) => a.y - b.y);
      const cols = Math.max(...rows.map((r) => r.items.length));
      const cells = {};
      rows.forEach((r, ri) => {
        r.items.sort((a, b) => a.x - b.x);
        const offset = Math.floor((cols - r.items.length) / 2);
        r.items.forEach((p, ci) => { cells[p.pcId] = { row: ri, col: offset + ci }; });
      });
      return { rows: rows.length, cols, cells };
    },

    // ------------------------------------------------------------ run / stop a show
    async startShow({ mode, mediaId, mapping, loop, muted, countdownMs } = {}, actor) {
      mode = MODES.includes(mode) ? mode : 'same';
      const delay = Math.min(30000, Math.max(0, Number(countdownMs) >= 0 ? Number(countdownMs) : 3000));
      const startAt = this.now() + delay;
      const kindById = {};
      let wall = null; let media = null; let clean = null;

      if (mode === 'manual') {
        clean = {};
        for (const [pcId, mid] of Object.entries(mapping || {})) {
          if (!isPcId(pcId) || !isMediaId(mid)) continue;
          const row = await this.db.one('SELECT kind FROM show_media WHERE id = ?', [mid]);
          if (row) { clean[pcId] = mid; kindById[mid] = row.kind; }
        }
        if (!Object.keys(clean).length) throw fail('bad_request', 'Give at least one PC a file to play.');
      } else {
        if (!isMediaId(mediaId)) throw fail('bad_request', 'Choose a file to show.');
        const row = await this.db.one('SELECT kind FROM show_media WHERE id = ?', [String(mediaId)]);
        if (!row) throw fail('bad_request', 'Choose a file to show.');
        media = String(mediaId); kindById[media] = row.kind;
        if (mode === 'wall') {
          if (row.kind === 'audio') throw fail('bad_request', 'The video-wall split needs an image or a video, not audio.');
          wall = await this.wallGrid();
        }
      }

      this._show = {
        id: crypto.randomBytes(8).toString('hex'),
        mode, startAt, loop: !!loop, muted: !!muted,
        mediaId: media, mapping: clean, kindById, wall,
        by: actor || 'staff', startedAt: this.now(),
      };
      await this.audit(actor, 'show.start', `${mode}${media ? ` ${media}` : ''}`);
      this.fire('show');
      this.fire('changed');
      return this.showState();
    },

    async stopShow(actor) {
      if (!this._show) return { active: false };
      await this.audit(actor, 'show.stop', this._show.mode);
      this._show = null;
      this.fire('show');
      this.fire('changed');
      return { active: false };
    },

    // Operator-facing current show (dashboard).
    showState() {
      const sh = this._show;
      if (!sh) return { active: false };
      return {
        active: true, id: sh.id, mode: sh.mode, mediaId: sh.mediaId || null,
        mapping: sh.mapping || null, loop: sh.loop, muted: sh.muted,
        startAt: sh.startAt, startedAt: sh.startedAt, by: sh.by,
        wall: sh.wall ? { rows: sh.wall.rows, cols: sh.wall.cols } : null,
      };
    },

    // Per-PC payload carried inside clientState. null when no show is running.
    showFor(pcId) {
      const sh = this._show;
      if (!sh) return null;
      const base = { id: sh.id, mode: sh.mode, startAt: sh.startAt, loop: sh.loop, muted: sh.muted };
      if (sh.mode === 'manual') {
        const mid = sh.mapping[pcId];
        if (!mid) return { ...base, blank: true };
        return { ...base, kind: sh.kindById[mid], url: `/api/show/media/${mid}` };
      }
      if (sh.mode === 'wall') {
        const cell = sh.wall && sh.wall.cells[pcId];
        if (!cell) return { ...base, blank: true };
        return { ...base, kind: sh.kindById[sh.mediaId], url: `/api/show/media/${sh.mediaId}`, wall: { rows: sh.wall.rows, cols: sh.wall.cols, row: cell.row, col: cell.col } };
      }
      return { ...base, kind: sh.kindById[sh.mediaId], url: `/api/show/media/${sh.mediaId}` };
    },
  });
};

module.exports.MODES = MODES;
module.exports.LIMITS = LIMITS;
