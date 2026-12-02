'use strict';
/**
 * Windows accounts on a library PC (SYSTEM agent, installed PCs only): only the guest account (no password) and
 * the admin account should exist.
 *
 * Every minute: list the local accounts and read the account changes since the last check from the Security log
 * (who did what). Then:
 *   - guest got a password            -> remove it again, report who did it;
 *   - admin password changed by someone -> if the library manages it: set a NEW random password and send it to the
 *     server (encrypted there, shown to admins). Windows never reveals a typed password, so this is how staff always
 *     know the password that works;
 *   - account created / enabled / deleted / added to Administrators -> report who did it.
 * Changes made by SYSTEM (this service, Windows itself) are not reported.
 * A new admin password is only set while the server is reachable, kept in the SYSTEM-only state folder until the
 * server confirms it, and sent again until then – it can't get lost.
 */
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');

const TYPES = { 4720: 'account_created', 4722: 'account_enabled', 4723: 'password_changed', 4724: 'password_reset', 4725: 'account_disabled', 4726: 'account_deleted', 4732: 'added_to_admins' };
const ADMINS_SID = 'S-1-5-32-544';
const SYSTEM_SID = 'S-1-5-18';
const BUILTIN_RID = /-(500|501|503|504)$/; // Administrator, Guest, DefaultAccount, WDAGUtilityAccount

/** 20 characters, upper + lower + digits + symbols (meets Windows complexity rules), no look-alike characters. */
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

  /** The admin account the library manages: the configured name, or the PC's only enabled admin account. */
  adminAccount(list) {
    const p = this.policy();
    const guest = String(this.cfg.patronAccount || 'Patron').toLowerCase();
    if (p.adminAccount) return list.find((a) => a.name.toLowerCase() === p.adminAccount.toLowerCase()) || null;
    const c = list.filter((a) => a.enabled && a.admin && a.name.toLowerCase() !== guest);
    return c.length === 1 ? c[0] : null;
  }

  role(a, admin) {
    const guest = String(this.cfg.patronAccount || 'Patron').toLowerCase();
    if (a.name.toLowerCase() === guest) return 'guest';
    if (admin && a.name.toLowerCase() === admin.name.toLowerCase()) return 'admin';
    if (BUILTIN_RID.test(a.sid || '') && !a.enabled) return 'builtin';
    return 'other';
  }

  /** Set a new random admin password (only while the server can receive it) and send it. */
  async rotate(account, reason) {
    if (!this.online()) { this.log.warn('[accounts] not rotating the admin password while offline'); return false; }
    const pw = this.makePassword();
    const r = await this.run(['--set-password', account], pw);
    if (!r.ok) { this.log.warn(`[accounts] could not set the password of ${account}: ${(r.stderr || '').trim()}`); return false; }
    this.state.pending = { account, password: pw, reason, at: this.now() }; // until the server confirms
    this.state.managedFor = account;
    this.save();
    this.client.send({ type: 'admin_password', account, password: pw, reason });
    this.log.info(`[accounts] new admin password set for ${account} (${reason})`);
    return true;
  }

  /** "New password" pressed on the dashboard. */
  async rotateNow(reason = 'requested from the dashboard') {
    const list = await this.listAccounts();
    const admin = list && this.adminAccount(list);
    if (!admin) { this.log.warn('[accounts] no admin account to manage'); return false; }
    return this.rotate(admin.name, reason);
  }

  /** The server stored the password: forget our copy. */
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
        if (e.bySid === SYSTEM_SID) continue;                    // this service or Windows itself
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
      this.state.since = this.now() - 60_000; // overlap; duplicates are skipped by lastAt
      if (p.manageAdmin && admin && this.state.managedFor !== admin.name && !this.state.pending) await this.rotate(admin.name, 'first managed password');
      if (this.state.pending && this.online()) this.client.send({ type: 'admin_password', account: this.state.pending.account, password: this.state.pending.password, reason: this.state.pending.reason });
      if (p.manageAdmin && !admin && !this.warnedMissing) {
        this.warnedMissing = true;
        out.push({ type: 'admin_account_missing', account: p.adminAccount || '(more than one or no admin account)', by: '', at: this.now(), action: 'set the admin account name in Settings → Privacy' });
      }
      if (!p.manageAdmin) this.warnedMissing = false;
      const accounts = list.map((a) => ({ name: a.name, enabled: !!a.enabled, admin: !!a.admin, role: this.role(a, admin) }));
      const json = JSON.stringify(accounts);
      const toSend = [...(this.state.unsent || []), ...out];  // reports from while the server was unreachable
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

module.exports = { AccountWatcher, helperRunner, randomPassword, TYPES };
