'use strict';
/**
 * Apps and website names used during sessions – only while Settings → Privacy → "Record apps and website names"
 * is on. Names only: "Microsoft Word" (time in front) and "wikipedia.org" (visits). Never full addresses, page
 * titles, window titles, files or typing. Kept activityDays (30 by default), visible to admins only, and every
 * look at it is written to the activity log. Deleted with the session or when the patron deletes their data.
 */
const MIN = 60_000;
const SITE_RE = /^(?=.{3,120}$)([a-z0-9-]+\.)+[a-z]{2,}$/;

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const int = (v, a, b) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(b, Math.max(a, n)) : a; };

module.exports = function installActivity(Library, AppError) {
  Object.assign(Library.prototype, {
    /** A PC reports apps (during a session) or sites (at its end). Only for its own, current or just-ended session. */
    recordActivity(pcId, msg) {
      return this.locked(async () => {
        if (!this.settings().activityTracking) return 0;
        const s = await this.db.one('SELECT id, user_id, pc_id, started_at, ended_at FROM sessions WHERE id = ?', [Number(msg.sessionId) || 0]);
        if (!s || s.pc_id !== pcId) return 0;
        const t = this.now();
        if (s.ended_at && t - s.ended_at > 15 * MIN) return 0; // late reports for old sessions are ignored
        let n = 0;
        const upsert = (kind, name, seconds, visits, first, last) => this.db.run(
          `INSERT INTO activity(session_id, user_id, pc_id, kind, name, seconds, visits, first_at, last_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (session_id, kind, name) DO UPDATE SET seconds = activity.seconds + EXCLUDED.seconds, visits = activity.visits + EXCLUDED.visits,
             first_at = LEAST(activity.first_at, EXCLUDED.first_at), last_at = GREATEST(activity.last_at, EXCLUDED.last_at)`,
          [s.id, s.user_id, pcId, kind, name, seconds, visits, first, last, t]);
        for (const a of (Array.isArray(msg.apps) ? msg.apps : []).slice(0, 50)) {
          const name = clean(a && a.name, 80);
          if (!name) continue;
          await upsert('app', name, int(a.seconds, 0, 3600), 0, t, t); n++;
        }
        const lo = Number(s.started_at); const hi = Number(s.ended_at || t) + 2 * MIN;
        for (const x of (Array.isArray(msg.sites) ? msg.sites : []).slice(0, 300)) {
          const name = clean(x && x.domain, 120).toLowerCase();
          if (!SITE_RE.test(name)) continue;
          const first = Math.min(hi, Math.max(lo, Number(x.first) || lo)); const last = Math.min(hi, Math.max(first, Number(x.last) || first));
          await upsert('site', name, 0, int(x.visits, 1, 100000), first, last); n++;
        }
        return n;
      });
    },

    /** Staff look at one session's apps and sites (logged). */
    async sessionActivity(sessionId, actor) {
      const s = await this.db.one(`SELECT s.id, s.pc_id, s.started_at, s.ended_at, s.ends_at, s.guest_label, p.name pc_name, u.id user_id, u.email, u.name
        FROM sessions s LEFT JOIN pcs p ON p.id = s.pc_id LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ?`, [Number(sessionId) || 0]);
      if (!s) throw new AppError('not_found', 'Session not found (it may have been deleted after the retention period).');
      const rows = await this.db.all('SELECT kind, name, seconds, visits, first_at, last_at FROM activity WHERE session_id = ? ORDER BY kind, seconds DESC, visits DESC, name', [s.id]);
      await this.audit(actor, 'activity.view', `session ${s.id} on ${s.pc_name || s.pc_id}${s.email ? ` (${s.email})` : ''}`);
      return {
        session: { id: s.id, pcId: s.pc_id, pcName: s.pc_name, startedAt: s.started_at, endedAt: s.ended_at, user: s.user_id ? { id: s.user_id, email: s.email, name: s.name } : null, guestLabel: s.guest_label },
        tracking: this.settings().activityTracking, keptDays: this.settings().activityDays,
        apps: rows.filter((r) => r.kind === 'app').map((r) => ({ name: r.name, minutes: Math.round(r.seconds / 60), seconds: r.seconds })),
        devices: (await this.deviceEventsBySession([s.id])).get(Number(s.id)) || [],
        sites: rows.filter((r) => r.kind === 'site').map((r) => ({ domain: r.name, visits: r.visits, first: r.first_at, last: r.last_at })),
      };
    },
  });
};
