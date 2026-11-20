'use strict';
/**
 * Installed apps in the guest account, for the dashboard's uninstall list.
 * The PC reports its Store apps (with a "removable" flag). Staff can uninstall a removable app; the server
 * sends the PC a command and the PC uninstalls it from the guest account and reports the new list.
 */
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const parse = (s, d) => { try { const v = JSON.parse(s); return v ?? d; } catch { return d; } };
const APP_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

module.exports = function installApps(Library, AppError) {
  Object.assign(Library.prototype, {
    setPcApps(pcId, apps) {
      return this.locked(async () => {
        const pc = await this.getPc(pcId);
        if (!pc) return;
        const list = (Array.isArray(apps) ? apps : []).slice(0, 500)
          .map((a) => ({ name: clean(a && a.name, 100), removable: !!(a && a.removable) }))
          .filter((a) => APP_RE.test(a.name));
        await this.db.run('UPDATE pcs SET apps = ?, apps_at = ? WHERE id = ?', [JSON.stringify(list), this.now(), pcId]);
        this.fire('pc-apps', pcId);
      });
    },

    async pcApps(pcId) {
      const pc = await this.mustPc(pcId);
      return { apps: parse(pc.apps, null), at: pc.apps_at || null, online: this.online.has(pcId) };
    },

    requestPcAppScan(pcId, actor) {
      return this.locked(async () => {
        await this.mustPc(pcId);
        if (!this.online.has(pcId)) throw new AppError('pc_offline', 'This PC is offline.');
        this.fire('command', pcId, { type: 'apps_scan' });
        return { ok: true };
      });
    },

    removePcApp(pcId, name, actor) {
      return this.locked(async () => {
        const pc = await this.mustPc(pcId);
        const app = clean(name, 100);
        if (!APP_RE.test(app)) throw new AppError('bad_request', 'Unknown app.');
        if (!this.online.has(pcId)) throw new AppError('pc_offline', 'This PC is offline. It can be uninstalled when the PC is on.');
        const known = parse(pc.apps, []).find((a) => a.name === app);
        if (known && !known.removable) throw new AppError('bad_request', 'This is a Windows app and cannot be removed.');
        await this.audit(actor, 'app.remove', `${pc.name}: ${app}`);
        this.fire('command', pcId, { type: 'app_remove', name: app });
        return { ok: true };
      });
    },
  });
};
