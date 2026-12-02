'use strict';
/**
 * Staff roles and patron reports.
 *
 *  - Super admins (ADMIN_EMAILS in the server settings, or added here by a super admin) can do everything,
 *    including blocking patrons, deleting patron data and managing staff.
 *  - Admins (added by a super admin) can do only what a super admin allowed (PERMISSIONS below).
 *  - Blocking a patron always needs a reason and a written report. Admins can't block: they write a report,
 *    and a super admin decides (block or dismiss). Every step is written to the activity log.
 */
const PERMISSIONS = {
  'pcs.control': 'Control PCs: lock / unlock, start, end and extend sessions, messages, restart, power, maintenance',
  'pcs.manage': 'Add, rename and remove PCs, device tokens, approve new PCs, peripherals',
  map: 'Edit the floor maps',
  remote: 'Live screen view and remote control',
  displays: 'TV screens',
  shows: 'Run shows on the PCs (image / audio / video on every screen)',
  settings: 'Change the settings',
  patrons: "Patrons' daily limits and the waiting line",
  activity: 'See the apps and websites of sessions',
  passwords: "See and change the PCs' admin password",
  elevation: 'Approve student install/elevation requests and issue one-time staff codes',
  exports: 'Export reports (CSV)',
  audit: 'See the activity log',
};
const REASONS = {
  misuse: 'Misuse of the computers',
  damage: 'Damage to equipment',
  behaviour: 'Disruptive or abusive behaviour',
  content: 'Illegal or harmful content',
  rules: 'Breaking library rules',
  other: 'Other',
};
const ROLES = ['admin', 'superadmin'];
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, max);
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

module.exports = function installStaff(Library, AppError) {
  Object.assign(Library.prototype, {
    async loadStaff() {
      this.staffCache = new Map();
      for (const r of await this.db.all('SELECT email, role, permissions FROM staff')) {
        this.staffCache.set(r.email, { role: r.role, permissions: parse(r.permissions, []).filter((p) => PERMISSIONS[p]) });
      }
    },

    /** { role, permissions } for an email added in the dashboard, or null. */
    staffMember(email) {
      return (this.staffCache && this.staffCache.get(String(email || '').toLowerCase())) || null;
    },

    async staffList() {
      return (await this.db.all('SELECT email, role, permissions, added_by, created_at, updated_at FROM staff ORDER BY role DESC, email'))
        .map((r) => ({ email: r.email, role: r.role, permissions: parse(r.permissions, []), addedBy: r.added_by, createdAt: r.created_at, updatedAt: r.updated_at }));
    },

    saveStaff({ email, role, permissions }, actor) {
      return this.locked(async () => {
        const e = clean(email, 254).toLowerCase();
        if (!EMAIL_RE.test(e)) throw new AppError('bad_request', 'Enter a valid email address (the Google account of the staff member).');
        if (e === String(actor).toLowerCase()) throw new AppError('bad_request', "You can't change your own role.");
        const r = ROLES.includes(role) ? role : 'admin';
        const perms = r === 'superadmin' ? [] : [...new Set((Array.isArray(permissions) ? permissions : []).filter((p) => PERMISSIONS[p]))];
        const t = Date.now();
        const old = await this.db.one('SELECT role, permissions FROM staff WHERE email = ?', [e]);
        await this.db.run(`INSERT INTO staff(email, role, permissions, added_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (email) DO UPDATE SET role = EXCLUDED.role, permissions = EXCLUDED.permissions, updated_at = EXCLUDED.updated_at`,
        [e, r, JSON.stringify(perms), actor, t, t]);
        await this.audit(actor, old ? 'staff.update' : 'staff.add', `${e}: ${r === 'superadmin' ? 'super admin' : `admin (${perms.join(', ') || 'view only'})`}`);
        await this.loadStaff();
        this.fire('changed');
        return { email: e, role: r, permissions: perms };
      });
    },

    removeStaff(email, actor) {
      return this.locked(async () => {
        const e = clean(email, 254).toLowerCase();
        if (e === String(actor).toLowerCase()) throw new AppError('bad_request', "You can't remove yourself.");
        const del = await this.db.run('DELETE FROM staff WHERE email = ?', [e]);
        if (!del.rowCount) throw new AppError('not_found', 'Not a staff member');
        await this.db.run('DELETE FROM web_sessions WHERE user_id IN (SELECT id FROM users WHERE email = ?)', [e]); // signed out at once
        await this.audit(actor, 'staff.remove', e);
        await this.loadStaff();
        this.fire('changed');
      });
    },

    // ---------------------------------------------------------------- reports about patrons
    reportView(r) {
      return {
        id: r.id, userId: r.user_id, userEmail: r.user_email || null, userName: r.user_name || null, userBanned: !!r.user_banned,
        author: r.author, reason: r.reason, reasonLabel: REASONS[r.reason] || r.reason, text: r.text, status: r.status,
        decidedBy: r.decided_by || null, decisionNote: r.decision_note || '', createdAt: r.created_at, decidedAt: r.decided_at || null,
      };
    },

    async reports({ status = '', userId = null, author = null, limit = 200 } = {}) {
      const where = []; const args = [];
      if (status) { where.push('r.status = ?'); args.push(status); }
      if (userId) { where.push('r.user_id = ?'); args.push(Number(userId)); }
      if (author) { where.push('r.author = ?'); args.push(author); }
      const rows = await this.db.all(`SELECT r.*, u.email AS user_email, u.name AS user_name, u.banned AS user_banned
        FROM patron_reports r LEFT JOIN users u ON u.id = r.user_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY (r.status = 'open') DESC, r.created_at DESC LIMIT ${Math.min(1000, Math.max(1, Number(limit) || 200))}`, args);
      return rows.map((r) => this.reportView(r));
    },

    checkReport(reason, text) {
      if (!REASONS[reason]) throw new AppError('bad_request', 'Choose why.');
      const t = clean(text, 4000);
      if (t.length < 10) throw new AppError('bad_request', 'Write the report: what happened, when and where (at least a sentence).');
      return t;
    },

    /** An admin (or super admin) reports a patron; super admins decide. */
    createReport(userId, { reason, text }, actor) {
      return this.locked(async () => {
        const u = await this.getUser(userId);
        if (!u) throw new AppError('not_found', 'Unknown patron');
        const t = this.checkReport(reason, text);
        const { id } = await this.db.one('INSERT INTO patron_reports(user_id, author, reason, text, status, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
          [u.id, actor, reason, t, 'open', Date.now()]);
        await this.audit(actor, 'report.create', `${u.email}: ${REASONS[reason]}`);
        this.fire('staff-alert', { kind: 'report', title: `Report about ${u.name || u.email}`, text: `${REASONS[reason]} – by ${actor}. A super admin decides whether to block.`, reportId: id, userId: u.id });
        this.fire('changed');
        return { id };
      });
    },

    /** Super admin: block with a reason and a written report (kept with the decision). */
    blockUser(userId, { reason, text, reportId = null }, actor) {
      return this.locked(async () => {
        const u = await this.getUser(userId);
        if (!u) throw new AppError('not_found', 'Unknown patron');
        let t;
        if (reportId) {
          const r = await this.db.one('SELECT * FROM patron_reports WHERE id = ? AND user_id = ?', [Number(reportId), u.id]);
          if (!r) throw new AppError('not_found', 'Unknown report');
          if (r.status !== 'open') throw new AppError('conflict', 'This report was already decided.');
          reason = REASONS[reason] ? reason : r.reason;
          t = clean(text, 4000);
          await this.db.run('UPDATE patron_reports SET status = ?, decided_by = ?, decision_note = ?, decided_at = ? WHERE id = ?', ['blocked', actor, t, Date.now(), r.id]);
        } else {
          t = this.checkReport(reason, text);
          await this.db.run('INSERT INTO patron_reports(user_id, author, reason, text, status, decided_by, decision_note, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [u.id, actor, reason, t, 'blocked', actor, '', Date.now(), Date.now()]);
        }
        // Other open reports about this patron are settled by this block too.
        await this.db.run("UPDATE patron_reports SET status = 'blocked', decided_by = ?, decided_at = ? WHERE user_id = ? AND status = 'open'", [actor, Date.now(), u.id]);
        await this.setBanned(u.id, true, REASONS[reason], actor);
      });
    },

    dismissReport(reportId, note, actor) {
      return this.locked(async () => {
        const r = await this.db.one('SELECT r.*, u.email AS user_email FROM patron_reports r LEFT JOIN users u ON u.id = r.user_id WHERE r.id = ?', [Number(reportId)]);
        if (!r) throw new AppError('not_found', 'Unknown report');
        if (r.status !== 'open') throw new AppError('conflict', 'This report was already decided.');
        await this.db.run('UPDATE patron_reports SET status = ?, decided_by = ?, decision_note = ?, decided_at = ? WHERE id = ?', ['dismissed', actor, clean(note, 2000), Date.now(), r.id]);
        await this.audit(actor, 'report.dismiss', `${r.user_email || `patron #${r.user_id}`}: report #${r.id}`);
        this.fire('changed');
      });
    },

    async openReportCount() {
      const r = await this.db.one("SELECT COUNT(*) AS n FROM patron_reports WHERE status = 'open'");
      return Number(r ? r.n : 0);
    },
  });
};

module.exports.PERMISSIONS = PERMISSIONS;
module.exports.REASONS = REASONS;
