'use strict';
/**
 * End-of-session cleanup for the patron Windows account:
 *   - close the patron's apps (or log the account off),
 *   - erase temp files, browser profiles, downloads, saved credentials and other personal data.
 *
 * Two modes:
 *   - service mode (normal install): runs inside the LibraryPC service as LocalSystem and wipes the
 *     patron's profile folder after the patron has been logged off (nothing is locked then).
 *   - standalone mode (no service): runs as the patron itself.
 *
 * SAFETY: destructive steps only run when ALL of these hold:
 *   - Windows, config.devMode is false, config.wipe.enabled is true;
 *   - service mode: running as LocalSystem, the profile folder belongs to config.patronAccount
 *     (looked up by SID) and that account is NOT a local administrator;
 *   - standalone mode: the current Windows user is config.patronAccount.
 * Every path is resolved and must be inside the patron's profile folder (the only exception is
 * that account's own Recycle Bin folder, C:\$Recycle.Bin\<SID>).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const DEFAULT_TARGETS = [
  // Temp
  '%TEMP%',
  // Browsers (whole profile = history, cookies, saved passwords, cache, sign-ins)
  '%LOCALAPPDATA%\\Google\\Chrome\\User Data',
  '%LOCALAPPDATA%\\Microsoft\\Edge\\User Data',
  '%APPDATA%\\Mozilla\\Firefox',
  '%LOCALAPPDATA%\\Mozilla\\Firefox',
  '%APPDATA%\\Opera Software',
  '%LOCALAPPDATA%\\BraveSoftware',
  // Windows web caches / recent items
  '%LOCALAPPDATA%\\Microsoft\\Windows\\INetCache',
  '%LOCALAPPDATA%\\Microsoft\\Windows\\INetCookies',
  '%LOCALAPPDATA%\\Microsoft\\Windows\\History',
  '%LOCALAPPDATA%\\Microsoft\\Windows\\WebCache',
  '%APPDATA%\\Microsoft\\Windows\\Recent',
  // Microsoft account / Office sign-in caches and Windows Credential Manager
  '%LOCALAPPDATA%\\Microsoft\\IdentityCache',
  '%LOCALAPPDATA%\\Microsoft\\OneAuth',
  '%LOCALAPPDATA%\\Microsoft\\TokenBroker',
  '%LOCALAPPDATA%\\Microsoft\\Credentials',
  '%APPDATA%\\Microsoft\\Credentials',
  '%LOCALAPPDATA%\\Microsoft\\Vault',
];
const DEFAULT_USER_FOLDERS = ['Desktop', 'Downloads', 'Documents', 'Pictures', 'Videos', 'Music'];

// Processes in the patron's session that must survive "close all apps" (standalone kill-apps mode).
const KEEP_PROCESSES = ['explorer', 'sihost', 'ctfmon', 'dwm', 'csrss', 'winlogon', 'fontdrvhost', 'svchost', 'runtimebroker',
  'taskhostw', 'textinputhost', 'startmenuexperiencehost', 'shellexperiencehost', 'searchhost', 'searchapp', 'conhost',
  'smartscreen', 'securityhealthsystray', 'dllhost', 'applicationframehost', 'systemsettingsbroker', 'lockapp', 'useroobebroker'];

function run(file, args, timeout = 60_000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

function isLocalSystem() {
  const u = os.userInfo().username;
  return u.toUpperCase() === 'SYSTEM' || u.endsWith('$') || /systemprofile/i.test(process.env.USERPROFILE || '');
}

class Cleaner {
  /**
   * @param cfg   client config
   * @param log   { info, warn }
   * @param opts  service mode: { serviceMode: true, home, sid, patronIsAdmin }
   */
  constructor(cfg, log = console, opts = {}) {
    this.cfg = cfg;
    this.log = log;
    this.serviceMode = !!opts.serviceMode;
    this.sid = opts.sid || null;
    this.patronIsAdmin = !!opts.patronIsAdmin;
    this.home = path.resolve(opts.home || os.homedir());
  }

  /** Why destructive cleanup is refused, or null when it is allowed. */
  refusal() {
    const c = this.cfg;
    if (process.platform !== 'win32') return 'not Windows';
    if (c.devMode) return 'devMode is on';
    if (!c.wipe || !c.wipe.enabled) return 'wipe.enabled is false';
    if (!c.patronAccount) return 'patronAccount is not set';
    if (this.serviceMode) {
      if (!isLocalSystem()) return 'service mode but not running as LocalSystem';
      if (!this.sid) return `no profile found for "${c.patronAccount}"`;
      if (path.basename(this.home).toLowerCase() !== String(c.patronAccount).toLowerCase() && !path.basename(this.home).toLowerCase().startsWith(`${String(c.patronAccount).toLowerCase()}.`)) {
        return `profile folder ${this.home} does not belong to ${c.patronAccount}`;
      }
      if (this.patronIsAdmin) return `"${c.patronAccount}" is a local administrator – refusing to wipe`;
      return null;
    }
    const user = os.userInfo().username;
    if (user.toLowerCase() !== String(c.patronAccount).toLowerCase()) return `current user "${user}" is not the patron account "${c.patronAccount}"`;
    return null;
  }

  /** Expand %VARS% relative to the patron's profile (works the same as SYSTEM and as the patron). */
  expand(p) {
    const map = {
      USERPROFILE: this.home,
      APPDATA: path.join(this.home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(this.home, 'AppData', 'Local'),
      TEMP: path.join(this.home, 'AppData', 'Local', 'Temp'),
      TMP: path.join(this.home, 'AppData', 'Local', 'Temp'),
    };
    return p.replace(/%([^%]+)%/g, (_, name) => map[name.toUpperCase()] ?? `%${name}%`);
  }

  recycleBinDir() {
    return this.sid ? path.join(`${process.env.SystemDrive || 'C:'}\\`, '$Recycle.Bin', this.sid) : null;
  }

  targets() {
    const w = this.cfg.wipe || {};
    const folders = (w.userFolders || DEFAULT_USER_FOLDERS).map((f) => path.join(this.home, f));
    const list = [...DEFAULT_TARGETS.map((p) => this.expand(p)), ...folders, ...(w.extraPaths || []).map((p) => this.expand(p))];
    const out = [...new Set(list.map((p) => path.resolve(p)))].filter((p) => {
      const rel = path.relative(this.home, p);
      const inside = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
      if (!inside) this.log.warn(`[cleanup] skipping path outside profile: ${p}`);
      return inside;
    });
    if (this.serviceMode && this.recycleBinDir()) out.push(this.recycleBinDir());
    return out;
  }

  /** Delete the contents of every target folder. Locked files are skipped. */
  async wipeFiles() {
    let removed = 0; let failed = 0;
    for (const dir of this.targets()) {
      let entries;
      try { entries = await fs.promises.readdir(dir); } catch { continue; }
      for (const e of entries) {
        // Keep the shell's desktop.ini so folder names/icons stay correct.
        if (e.toLowerCase() === 'desktop.ini') continue;
        try { await fs.promises.rm(path.join(dir, e), { recursive: true, force: true, maxRetries: 2 }); removed++; } catch { failed++; }
      }
    }
    this.log.info(`[cleanup] removed ${removed} items, ${failed} locked/skipped`);
    return { removed, failed };
  }

  /** Standalone only: Recycle Bin + Credential Manager via the patron's own tools. (Service mode wipes the folders.) */
  async clearRecycleBinAndCredentials() {
    if (this.serviceMode) return;
    const ps = `
      $ErrorActionPreference = 'SilentlyContinue'
      Clear-RecycleBin -Force
      cmdkey /list | Select-String 'Target:' | ForEach-Object {
        $t = ($_ -split 'Target:\\s*')[1].Trim()
        if ($t -and $t -notmatch 'virtualapp/didlogical') { cmdkey /delete:$t | Out-Null }
      }`;
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
  }

  /** Full wipe (service mode after logoff, or at sign-in). */
  async wipeAll() {
    const why = this.refusal();
    if (why) { this.log.info(`[cleanup] wipe skipped: ${why}`); return false; }
    await this.wipeFiles();
    await this.clearRecycleBinAndCredentials();
    return true;
  }

  // ---------------------------------------------------------------- standalone mode only
  /** Close every app the patron opened in this Windows session (not ourselves, not the shell). */
  async closeApps() {
    const keep = [...KEEP_PROCESSES, ...(this.cfg.keepProcesses || [])].map((s) => s.toLowerCase());
    const selfName = path.parse(process.execPath).name.toLowerCase();
    const ps = `
      $ErrorActionPreference = 'SilentlyContinue'
      $sid = (Get-Process -Id $PID).SessionId
      $keep = @(${[...keep, selfName].map((k) => `'${k.replace(/'/g, "''")}'`).join(',')}, 'powershell')
      Get-Process | Where-Object { $_.SessionId -eq $sid -and $keep -notcontains $_.ProcessName.ToLower() -and $_.Id -ne $PID } |
        Stop-Process -Force`;
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
  }

  /** Standalone: called when a session ends. Returns 'logoff' if Windows is logging off, else 'done'. */
  async endOfSession() {
    const why = this.refusal();
    if (why) { this.log.info(`[cleanup] skipped destructive cleanup: ${why}`); return 'done'; }
    if ((this.cfg.endAction || 'logoff') === 'logoff') {
      await run('shutdown.exe', ['/l', '/f']); // files are wiped at the next start, when nothing holds them open
      return 'logoff';
    }
    await this.closeApps();
    await new Promise((r) => setTimeout(r, 1500));
    await this.wipeAll();
    return 'done';
  }
}

module.exports = { Cleaner, DEFAULT_TARGETS, DEFAULT_USER_FOLDERS, isLocalSystem };
