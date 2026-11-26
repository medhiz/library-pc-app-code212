'use strict';
/**
 * Windows accounts on the PCs: only the guest account (no password) and the admin account should exist.
 *
 *  - Each PC reports its local accounts and every account change from the Windows Security log, with WHO did it
 *    (password changed/reset, account created/enabled/disabled/deleted, added to Administrators).
 *  - Guest got a password -> the PC removes it at once. Admin password changed -> the PC sets a new random password
 *    and sends it here. Windows never reveals a password someone typed, so the password staff can use is always the
 *    one the service set (like Microsoft LAPS).
 *  - Managed admin passwords are stored AES-256-GCM encrypted (key derived from the server secret); revealing one is
 *    written to the activity log. They never appear in logs.
 */
const crypto = require('crypto');

const TYPES = {
  4720: 'account_created', 4722: 'account_enabled', 4723: 'password_changed', 4724: 'password_reset',
  4725: 'account_disabled', 4726: 'account_deleted', 4732: 'added_to_admins',
};
const LABEL = {
  account_created: 'account created', account_enabled: 'account enabled', password_changed: 'password changed', password_reset: 'password changed (reset)',
  account_disabled: 'account disabled', account_deleted: 'account deleted', added_to_admins: 'added to Administrators', admin_account_missing: 'admin account not found',
};
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

module.exports = function installAccounts(Library, AppError) {
  Object.assign(Library.prototype, {
    pwKey() { return crypto.createHash('sha256').update(`lpc-admin-passwords:${this.secret}`).digest(); },
    encryptPw(plain) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', this.pwKey(), iv);
      const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
      return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
    },
    decryptPw(blob) {
      const [v, iv, tag, enc] = String(blob || '').split(':');
      if (v !== 'v1') throw new AppError('not_found', 'No password stored.');
      const d = crypto.createDecipheriv('aes-256-gcm', this.pwKey(), Buffer.from(iv, 'base64'));
      d.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
    },

    /** A PC reports its accounts and the account changes since its last report. */
    accountsReport(pcId, msg) {
      return this.locked(async () => {
        const pc = await this.getPc(pcId);
        if (!pc) return;
        const t = this.now();
        if (Array.isArray(msg.accounts)) {
          const list = msg.accounts.slice(0, 50).map((a) => ({ name: clean(a.name, 40), enabled: !!a.enabled, admin: !!a.admin, role: ['guest', 'admin', 'other', 'builtin'].includes(a.role) ? a.role : 'other' }));
          const before = parse(pc.accounts, []);
          await this.db.run('UPDATE pcs SET accounts = ? WHERE id = ?', [JSON.stringify(list), pcId]);
          // A new enabled account that is neither the guest nor the admin account.
          for (const a of list.filter((x) => x.enabled && x.role === 'other')) {
            if (!before.some((b) => b.name === a.name && b.enabled && b.role === 'other')) {
              this.fire('account-alert', { pcId, pcName: pc.name, zone: pc.location || '', type: 'extra_account', account: a.name, by: '', at: t, action: 'not the guest or admin account' });
            }
          }
        }
        for (const e of (Array.isArray(msg.events) ? msg.events : []).slice(0, 100)) {
          const type = Object.values(TYPES).includes(e.type) || e.type === 'admin_account_missing' ? e.type : null;
          if (!type) continue;
          const ev = { account: clean(e.account, 40), by: clean(e.by, 80) || 'unknown', at: Number(e.at) || t, action: clean(e.action, 120) };
          await this.db.run('INSERT INTO account_events(pc_id, type, account, by_name, at, action, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [pcId, type, ev.account, ev.by, ev.at, ev.action, t]);
          await this.audit(`${pcId} (pc)`, `account.${type}`, `${pc.name}: ${ev.account} – ${LABEL[type]} by ${ev.by}${ev.action ? ` (${ev.action})` : ''}`);
          this.fire('account-alert', { pcId, pcName: pc.name, zone: pc.location || '', type, label: LABEL[type], ...ev });
        }
        this.fire('changed');
      });
    },

    /** The PC set a (new) admin password: store it encrypted. */
    storeAdminPassword(pcId, { account, password, reason }) {
      return this.locked(async () => {
        const pc = await this.getPc(pcId);
        const pw = String(password || '');
        if (!pc || pw.length < 12 || pw.length > 128) return false;
        await this.db.run('UPDATE pcs SET admin_pw_enc = ?, admin_pw_account = ?, admin_pw_set_at = ? WHERE id = ?', [this.encryptPw(pw), clean(account, 40), this.now(), pcId]);
        await this.audit(`${pcId} (pc)`, 'adminpw.set', `${pc.name}: new password for ${clean(account, 40)}${reason ? ` (${clean(reason, 80)})` : ''}`);
        this.fire('changed');
        return true;
      });
    },

    /** Staff reveal a PC's admin password (logged). */
    async revealAdminPassword(pcId, actor) {
      const pc = await this.mustPc(pcId);
      if (!pc.admin_pw_enc) throw new AppError('not_found', `No admin password is managed for ${pc.name} yet. Turn on "Manage the admin password" in Settings; the PC sets one within a minute.`);
      const password = this.decryptPw(pc.admin_pw_enc);
      await this.audit(actor, 'adminpw.view', `${pc.name} (${pc.admin_pw_account})`);
      return { account: pc.admin_pw_account, password, setAt: pc.admin_pw_set_at };
    },

    rotateAdminPassword(pcId, actor) {
      return this.locked(async () => {
        const pc = await this.mustPc(pcId);
        if (!this.settings().manageAdminPassword) throw new AppError('bad_request', 'Turn on "Manage the admin password" in Settings first.');
        if (!this.online.has(pcId)) throw new AppError('pc_offline', `${pc.name} is offline.`);
        this.fire('command', pcId, { type: 'admin_password_rotate' });
        await this.audit(actor, 'adminpw.rotate', pc.name);
        return { result: 'rotating' };
      });
    },

    /** Accounts + recent account changes of one PC (PC dialog). */
    async pcAccounts(pcId) {
      const pc = await this.mustPc(pcId);
      const events = await this.db.all('SELECT type, account, by_name, at, action FROM account_events WHERE pc_id = ? ORDER BY at DESC LIMIT 30', [pcId]);
      return {
        accounts: parse(pc.accounts, null),
        managed: { on: this.settings().manageAdminPassword, account: pc.admin_pw_account || null, setAt: pc.admin_pw_set_at || null, hasPassword: !!pc.admin_pw_enc },
        events: events.map((e) => ({ type: e.type, label: LABEL[e.type] || e.type, account: e.account, by: e.by_name, at: e.at, action: e.action })),
      };
    },

    /** Summary for the floor view: extra accounts per PC + account changes of the last 24 h. */
    accountsView(pc) {
      const list = parse(pc.accounts, null);
      return { reported: !!list, extra: list ? list.filter((a) => a.enabled && a.role === 'other').map((a) => a.name) : [], managed: !!pc.admin_pw_enc };
    },
    recentAccountEvents() {
      return this.db.all(`SELECT e.id, e.pc_id, p.name pc_name, e.type, e.account, e.by_name, e.at, e.action FROM account_events e LEFT JOIN pcs p ON p.id = e.pc_id
        WHERE e.at > ? ORDER BY e.at DESC LIMIT 20`, [this.now() - 24 * 3600_000]);
    },
  });
};

module.exports.TYPES = TYPES;
module.exports.LABEL = LABEL;
