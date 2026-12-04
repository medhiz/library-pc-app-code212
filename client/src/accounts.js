'use strict';
/**
 * Windows accounts on a library PC (SYSTEM agent, installed PCs only):
 * only the guest account (no password) and the admin account should exist.
 *   - Automatically steps aside if Microsoft Windows LAPS GPO is active.
 *   - Recognizes LPC_Elevation as the legitimate disabled-at-rest elevation helper
 *     (classified 'builtin' when disabled, but still flagged 'other' if unexpectedly left enabled).
 */
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');

const TYPES = { 4720: 'account_created', 4722: 'account_enabled', 4723: 'password_changed', 4724: 'password_reset', 4725: 'account_disabled', 4726: 'account_deleted', 4732: 'added_to_admins' };
const ADMINS_SID = 'S-1-5-32-544';
const SYSTEM_SID = 'S-1-5-18';
const BUILTIN_RID = /-(500|501|503|504)$/;
const RUNNER_ACCOUNT = 'lpc_elevation';

function randomPassword() {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '!#%+-=?@'];
  const all = sets.join('');
  const pick = (s) => s[crypto.randomInt(s.length)];
  const chars = sets.map(pick);
  while (chars.length < 20) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

function helperRunner(exe) {
  return (args, input) => new Promise((resolve) => {
    if (!exe || process.platform !== 'win32') return resolve({ ok: false, stdout: '' });
    const child = execFile(exe, args, { windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
    if (input !== undefined) { child.stdin.end(`${input}\n`); }
  });
}

function detectWindowsLaps() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false);
    execFile('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\LAPS', '/v', 'BackupDirectory'],
      { windowsHide: true, timeout: 5000 }, (err, stdout) => {
        if (!err && /BackupDirectory\s+REG_DWORD\s+0x[12]/i.test(String(stdout))) return resolve(true);
        execFile('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Policies\\LAPS', '/v', 'BackupDirectory'],
          { windowsHide: true, timeout: 5000 }, (err2, stdout2) => resolve(!err2 && /BackupDirectory\s+REG_DWORD\s+0x[12]/i.test(String(stdout2))));
      });
  });
}

class AccountWatcher {
  constructor({ run, clearGuestPassword, client, cfg, stateFile, log = console, now = () => Date.now(), makePassword = randomPassword, detectLaps = detectWindowsLaps }) {
    Object.assign(this, { run, clearGuestPassword, client, cfg, stateFile, log, now, makePassword, detectLaps });
    this.state = this.load();
    this.lapsActive = false;
    this.lastListJson = null; this.lastReport = 0; this.warnedMissing = false; this.busy = false;
  }

  load() { try { return JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { return {}; } }
  save() { try { fs.writeFileSync(this.stateFile, JSON.stringify(this.state)); } catch (e) { this.log.warn('[accounts] cannot save state', e.message); } }
  policy() {
    const p = (this.client.server && this.client.server.accounts) || {};
    return this.lapsActive ? { ...p, manageAdmin: false } : p;
  }
  online() { return this.client.connection === 'online'; }

  async listAccounts() {
    const r = await this.run(['--accounts']);
    if (!r.ok) return null;
    try { return JSON.parse(r.stdout.trim() || '[]'); } catch { return null; }
  }

  async readEvents(since) {
    const r = await this.run(['--account-events', String(since)]);
    if (!r.ok) return [];
    try { return JSON.parse(r.stdout.trim() || '[]'); } catch { return []; }
  }

  adminAccount(list) {
    const p = this.policy();
    const guest = String(this.cfg.patronAccount || 'Patron').toLowerCase();
    if (p.adminAccount) return list.find((a) => a.name.toLowerCase() === p.adminAccount.toLowerCase()) || null;
    const c = list.filter((a) => a.enabled && a.admin && a.name.toLowerCase() !== guest && a.name.toLowerCase() !== RUNNER_ACCOUNT);
    return c.length === 1 ? c[0] : null;
  }

  role(a, admin) {
    const nm = String(a.name || '').toLowerCase();
    const guest = String(this.cfg.patronAccount || 'Patron').toLowerCase();
    if (nm === guest) return 'guest';
    // LPC_Elevation is expected when disabled at rest; flag as 'other' if unexpectedly left enabled!
    if (nm === RUNNER_ACCOUNT) return a.enabled ? 'other' : 'builtin';
    if (admin && nm === admin.name.toLowerCase()) return 'admin';
    if (BUILTIN_RID.test(a.sid || '') && !a.enabled) return 'builtin';
    return 'other';
  }

  async rotate(account, reason) {
    if (!this.online()) { this.log.warn('[accounts] not rotating the admin password while offline'); return false; }
    const pw = this.makePassword();
    const r = await this.run(['--set-password', account], pw);
    if (!r.ok) { this.log.warn(`[accounts] could not set the password of ${account}: ${(r.stderr || '').trim()}`); return false; }
    this.state.pending = { account, password: pw, reason, at: this.now() };
    this.state.managedFor = account;
    this.save();
    this.client.send({ type: 'admin_password', account, password: pw, reason });
    this.log.info(`[accounts] new admin password set for ${account} (${reason})`);
    return true;
  }

  async rotateNow(reason = 'requested from the dashboard') {
    const list = await this.listAccounts();
    const admin = list && this.adminAccount(list);
    if (!admin) { this.log.warn('[accounts] no admin account to manage'); return false; }
    return this.rotate(admin.name, reason);
  }

  acknowledged(account) {
    if (this.state.pending && (!account || this.state.pending.account === account)) { delete this.state.pending; this.save(); }
  }

  async check() {
    if (this.busy) return;
    this.busy = true;
    try {
      const list = await this.listAccounts();
      if (!list) return;
      this.lapsActive = await this.detectLaps();
      const p = this.policy();
      const admin = this.adminAccount(list);
      const guest = String(this.cfg.patronAccount || 'Patron').toLowerCase();
      const since = this.state.since || this.now() - 10 * 60_000;
      const events = (await this.readEvents(since)).filter((e) => Number(e.at) > (this.state.lastAt || 0)).sort((a, b) => a.at - b.at);
      const out = [];
      for (const e of events) {
        this.state.lastAt = Math.max(this.state.lastAt || 0, Number(e.at));
        if (e.bySid === SYSTEM_SID) continue;
        const type = TYPES[e.id];
        if (!type || (e.id === 4732 && e.groupSid !== ADMINS_SID)) continue;
        const target = String(e.target || '');
        let action = '';
        const pwChange = type === 'password_changed' || type === 'password_reset';
        if (pwChange && target.toLowerCase() === guest) {
          action = (await this.clearGuestPassword(this.cfg.patronAccount || 'Patron')) ? 'password removed again' : 'could not remove the password';
        } else if (pwChange && admin && p.manageAdmin && target.toLowerCase() === admin.name.toLowerCase()) {
          action = (await this.rotate(admin.name, `changed on the PC by ${e.by}`)) ? 'new password set – see the dashboard' : 'could not set a new password';
        }
        out.push({ type, account: target, by: e.by || 'unknown', at: Number(e.at), action });
      }
      this.state.since = this.now() - 60_000;
      if (p.manageAdmin && admin && this.state.managedFor !== admin.name && !this.state.pending) await this.rotate(admin.name, 'first managed password');
      if (this.state.pending && this.online()) this.client.send({ type: 'admin_password', account: this.state.pending.account, password: this.state.pending.password, reason: this.state.pending.reason });
      if (p.manageAdmin && !admin && !this.warnedMissing) {
        this.warnedMissing = true;
        out.push({ type: 'admin_account_missing', account: p.adminAccount || '(more than one or no admin account)', by: '', at: this.now(), action: 'set the admin account name in Settings → Privacy' });
      }
      if (!p.manageAdmin) this.warnedMissing = false;
      const accounts = list.map((a) => ({ name: a.name, enabled: !!a.enabled, admin: !!a.admin, role: this.role(a, admin) }));
      const json = JSON.stringify(accounts);
      const toSend = [...(this.state.unsent || []), ...out];
      if (toSend.length || json !== this.lastListJson || this.now() - this.lastReport > 30 * 60_000) {
        if (this.client.send({ type: 'accounts', accounts, events: toSend })) { this.lastListJson = json; this.lastReport = this.now(); delete this.state.unsent; } else if (toSend.length) this.state.unsent = toSend.slice(-100);
      }
      this.save();
    } catch (e) {
      this.log.warn('[accounts] check failed', e.message);
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { AccountWatcher, helperRunner, randomPassword, TYPES, RUNNER_ACCOUNT };
