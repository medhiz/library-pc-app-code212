'use strict';
/**
 * Public TV screens (/display): display settings (logo, colours, languages, announcements, opening hours text),
 * named screens that show the full map or some zones, the public feed for each screen, and the phone map.
 * Mixed into Library. Public data only: PC names/states, counts, ticket numbers, and – if the library
 * chooses so – the FIRST name in the "Youssef -> B-07" announcement.
 */
const MIN = 60_000;
const LANGS = ['en', 'fr', 'ar'];
const ANNOUNCE = ['name', 'ticket', 'off'];

const DEFAULTS = {
  title: 'Computers', logoAssetId: null, accent: '#5b64f0', theme: 'dark',
  languages: ['en'], rotateSeconds: 15, announce: 'name', hoursText: '', messages: [], tickerSpeed: 70,
  // Main screen (/display): only the map unless the admin turns these on.
  showQueue: false, showQr: false,
};

const str = (v, max) => String(v ?? '').slice(0, max);
const clamp = (v, a, b, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(b, Math.max(a, Math.round(n))) : d; };
const slugify = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').slice(0, 40);
const hhmmOf = (t) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
function startOfDay(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }

function cleanScreen(c = {}) {
  return {
    zones: Array.isArray(c.zones) ? [...new Set(c.zones.map((z) => str(z, 60).trim()).filter(Boolean))].slice(0, 50) : [],
    layoutId: c.layoutId ? Number(c.layoutId) || null : null,
    showQueue: c.showQueue === true, // off unless the admin turns it on
    showQr: c.showQr === true,
  };
}

module.exports = function installDisplay(Library, AppError) {
  const fail = (code, msg) => new AppError(code, msg);

  Object.assign(Library.prototype, {
    // ------------------------------------------------------------ settings
    displaySettings() {
      let s = {};
      try { s = JSON.parse(this.raw.display || '{}'); } catch { s = {}; }
      return { ...DEFAULTS, ...s };
    },

    updateDisplaySettings(p, actor) {
      return this.locked(async () => {
        const cur = this.displaySettings();
        const next = { ...cur };
        if (p.title !== undefined) next.title = str(p.title, 60).trim() || DEFAULTS.title;
        if (p.logoAssetId !== undefined) {
          if (p.logoAssetId && !/^[a-f0-9]{32}$/.test(String(p.logoAssetId))) throw fail('bad_request', 'Invalid logo');
          next.logoAssetId = p.logoAssetId || null;
        }
        if (p.accent !== undefined) { if (!/^#[0-9a-f]{6}$/i.test(String(p.accent))) throw fail('bad_request', 'Colour must look like #2fb36b'); next.accent = p.accent; }
        if (p.theme !== undefined) next.theme = p.theme === 'light' ? 'light' : 'dark';
        if (p.languages !== undefined) {
          const l = (Array.isArray(p.languages) ? p.languages : String(p.languages).split(',')).map((x) => String(x).trim()).filter((x) => LANGS.includes(x));
          if (!l.length) throw fail('bad_request', 'Choose at least one language');
          next.languages = [...new Set(l)];
        }
        if (p.rotateSeconds !== undefined) next.rotateSeconds = clamp(p.rotateSeconds, 5, 300, 15);
        if (p.announce !== undefined) { if (!ANNOUNCE.includes(p.announce)) throw fail('bad_request', 'announce must be name, ticket or off'); next.announce = p.announce; }
        if (p.hoursText !== undefined) next.hoursText = str(p.hoursText, 200);
        if (p.messages !== undefined) next.messages = (Array.isArray(p.messages) ? p.messages : String(p.messages).split('\n')).map((m) => str(m, 300).trim()).filter(Boolean).slice(0, 20);
        if (p.tickerSpeed !== undefined) next.tickerSpeed = clamp(p.tickerSpeed, 20, 300, 70);
        if (p.showQueue !== undefined) next.showQueue = p.showQueue === true;
        if (p.showQr !== undefined) next.showQr = p.showQr === true;
        const json = JSON.stringify(next);
        await this.db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', ['display', json]);
        this.raw.display = json;
        await this.audit(actor, 'display.settings', JSON.stringify(p).slice(0, 300));
        this.fire('display');
        return next;
      });
    },

    // ------------------------------------------------------------ screens
    async screens() {
      return (await this.db.all('SELECT * FROM displays ORDER BY id')).map((r) => ({ id: r.id, slug: r.slug, name: r.name, ...cleanScreen(JSON.parse(r.config)) }));
    },

    async screenBySlug(slug) {
      const r = await this.db.one('SELECT * FROM displays WHERE slug = ?', [String(slug || '')]);
      return r ? { id: r.id, slug: r.slug, name: r.name, ...cleanScreen(JSON.parse(r.config)) } : null;
    },

    saveScreen(id, { name, slug, ...config }, actor) {
      return this.locked(async () => {
        const nm = str(name, 60).trim();
        if (!nm) throw fail('bad_request', 'Give the screen a name');
        const sl = slugify(slug || nm);
        if (!sl) throw fail('bad_request', 'Invalid address');
        const clash = await this.db.one('SELECT id FROM displays WHERE slug = ? AND id <> ?', [sl, id || 0]);
        if (clash) throw fail('conflict', `Another screen already uses /display/${sl}`);
        const cfg = JSON.stringify(cleanScreen(config));
        if (id) {
          const r = await this.db.run('UPDATE displays SET name = ?, slug = ?, config = ? WHERE id = ?', [nm, sl, cfg, id]);
          if (!r.rowCount) throw fail('not_found', 'Screen not found');
        } else {
          await this.db.run('INSERT INTO displays(slug, name, config, created_at) VALUES (?, ?, ?, ?)', [sl, nm, cfg, this.now()]);
        }
        await this.audit(actor, 'display.screen', `${nm} (/display/${sl})`);
        this.fire('display');
        return this.screenBySlug(sl);
      });
    },

    deleteScreen(id, actor) {
      return this.locked(async () => {
        await this.db.run('DELETE FROM displays WHERE id = ?', [id]);
        await this.audit(actor, 'display.screen_delete', String(id));
        this.fire('display');
      });
    },

    // ------------------------------------------------------------ public feed for one screen
    async publicDisplay(slug = null) {
      const ds = this.displaySettings();
      const screen = slug ? await this.screenBySlug(slug) : null;
      if (slug && !screen) throw fail('not_found', 'Unknown screen');
      const base = await this.tvSnapshot();
      let layout = base.layout;
      if (screen && screen.layoutId) {
        try { const l = await this.getLayout(screen.layoutId); layout = { id: l.id, name: l.name, updatedAt: l.updatedAt, data: l.data }; } catch { /* deleted: use active */ }
      }
      const zones = screen ? screen.zones : [];
      const inZone = (p) => !zones.length || zones.includes(p.zone || '');
      const counts = { total: 0, free: 0, reserved: 0, inUse: 0, unavailable: 0 };
      for (const p of Object.values(base.pcs)) {
        if (!inZone(p)) continue;
        counts.total++;
        if (p.state === 'free') counts.free++;
        else if (p.state === 'reserved') counts.reserved++;
        else if (p.state === 'in_use') counts.inUse++;
        else counts.unavailable++;
      }
      const t = this.now();
      const queue = (await this.db.all("SELECT ticket FROM queue WHERE status = 'waiting' ORDER BY id")).map((r) => r.ticket).filter(Boolean);
      // "Go to your PC": assignments of the last 10 minutes.
      const recent = await this.db.all(`SELECT r.ticket, r.pc_id, r.created_at, r.status, p.name pc_name, p.location zone, u.name user_name
        FROM reservations r JOIN pcs p ON p.id = r.pc_id LEFT JOIN users u ON u.id = r.user_id
        WHERE r.created_at >= ? ORDER BY r.created_at DESC LIMIT 12`, [t - 10 * MIN]);
      const nowServing = recent.filter((r) => inZone({ zone: r.zone })).map((r) => ({
        ticket: r.ticket, pcId: r.pc_id, pcName: r.pc_name, zone: r.zone || '', at: r.created_at,
        firstName: ds.announce === 'name' && r.user_name ? String(r.user_name).split(/\s/)[0].slice(0, 20) : null,
      }));
      const s = this.settings(); const h = this.hours(t);
      return {
        serverTime: t,
        settings: {
          title: ds.title, logoUrl: ds.logoAssetId ? `/api/map/asset/${ds.logoAssetId}` : null, accent: ds.accent, theme: ds.theme,
          languages: ds.languages, rotateSeconds: ds.rotateSeconds, announce: ds.announce, messages: ds.messages, tickerSpeed: ds.tickerSpeed,
          hours: { opening: s.openingTime, closing: s.closingTime, text: ds.hoursText },
        },
        screen: screen ? { name: screen.name, slug: screen.slug, zones, showQueue: screen.showQueue, showQr: screen.showQr } : { name: '', slug: '', zones: [], showQueue: ds.showQueue, showQr: ds.showQr },
        layout, pcs: base.pcs, counts, queue, nowServing,
        open: h.open, closedMessage: h.open ? '' : this.closedMessage(h), closingAt: h.closeAt ? hhmmOf(h.closeAt) : null,
        waiting: queue.length, dayStart: startOfDay(t),
      };
    },

    /** Announcement payload for TVs (respects the "announce" setting). */
    publicAnnouncement(a) {
      const ds = this.displaySettings();
      if (ds.announce === 'off') return null;
      return { pcId: a.pcId, pcName: a.pcName, zone: a.zone, ticket: a.ticket, firstName: ds.announce === 'name' ? a.firstName || null : null, at: a.at };
    },

    // ------------------------------------------------------------ phone map
    async userMap(userId) {
      const { reservation, session } = await this.userStatus(userId);
      const target = reservation ? reservation.pc_id : session ? session.pc_id : null;
      const layout = await this.activeLayout();
      if (!layout) return { layout: null, target, pcs: {} };
      const base = await this.tvSnapshot();
      const pcs = {};
      for (const [id, p] of Object.entries(base.pcs)) pcs[id] = { name: p.name, zone: p.zone, state: p.state, minutesLeft: null };
      return { layout: { id: layout.id, updatedAt: layout.updatedAt, data: layout.data }, target, pcs };
    },
  });
};
