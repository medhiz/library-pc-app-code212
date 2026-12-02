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
  // Work/school and Microsoft accounts added in Windows or apps, Teams, OneDrive sign-in, programs started at sign-in
  '%LOCALAPPDATA%\\Packages\\Microsoft.AAD.BrokerPlugin_cw5n1h2txyewy\\LocalState',
  '%LOCALAPPDATA%\\Packages\\Microsoft.AAD.BrokerPlugin_cw5n1h2txyewy\\AC\\TokenBroker',
  '%APPDATA%\\Microsoft\\Teams',
  '%LOCALAPPDATA%\\Microsoft\\Teams',
  '%LOCALAPPDATA%\\Microsoft\\OneDrive\\settings',
  '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup',
];

/**
 * Folders emptied EXCEPT the names listed: everything else in them belongs to the patron, such as programs
 * installed into the profile (Telegram, Zoom, Discord, WhatsApp desktop, games…) with their sign-ins and
 * data, and their Start-menu shortcuts. Windows' own folders and Library PC are kept.
 */
const SWEEP = [
  { dir: '%APPDATA%', keep: ['Microsoft', 'Library PC', 'library-pc-client'] },
  { dir: '%LOCALAPPDATA%', keep: ['Microsoft', 'Packages', 'Temp', 'Library PC', 'library-pc-client'] },
  { dir: '%USERPROFILE%\\AppData\\LocalLow', keep: ['Microsoft'] },
  { dir: '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs', keep: ['Accessibility', 'Accessories', 'Administrative Tools', 'Maintenance', 'System Tools', 'Windows PowerShell', 'Windows Tools', 'Startup', 'File Explorer.lnk', 'OneDrive.lnk'] },
];

// Patron's registry (HKCU): keys under Software that are kept; every other program's settings are removed.
const KEEP_REGISTRY = ['Microsoft', 'Classes', 'Policies', 'Wow6432Node', 'AppDataLow'];
const DEFAULT_USER_FOLDERS = ['Desktop', 'Downloads', 'Documents', 'Pictures', 'Videos', 'Music'];

// Processes in the patron's session that must survive "close all apps" (standalone kill-apps mode).
const KEEP_PROCESSES = ['explorer', 'sihost', 'ctfmon', 'dwm', 'csrss', 'winlogon', 'fontdrvhost', 'svchost', 'runtimebroker',
  'taskhostw', 'textinputhost', 'startmenuexperiencehost', 'shellexperiencehost', 'searchhost', 'searchapp', 'conhost',
  'smartscreen', 'securityhealthsystray', 'dllhost', 'applicationframehost', 'systemsettingsbroker', 'lockapp', 'useroobebroker'];

function run(file, args, timeout = 60_000, env = null) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout, ...(env ? { env: { ...process.env, ...env } } : {}) }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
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
    this.run = opts.run || run; // tests pass a fake
    this.appBaselineFile = opts.appBaselineFile || null; // apps on the PC before patrons (never removed)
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

  /** Folders emptied except Windows' own entries (see SWEEP). Only inside the patron's profile. */
  sweeps() {
    const w = this.cfg.wipe || {};
    if (w.sweepAppData === false) return [];
    const extraKeep = (w.keepAppData || []).map((s) => String(s).toLowerCase());
    return SWEEP.map(({ dir, keep }) => ({ dir: path.resolve(this.expand(dir)), keep: new Set([...keep.map((k) => k.toLowerCase()), ...extraKeep]) }))
      .filter(({ dir }) => { const rel = path.relative(this.home, dir); return rel && !rel.startsWith('..') && !path.isAbsolute(rel); });
  }

  async isSafeDir(dir) {
    let st;
    try { st = await fs.promises.lstat(dir); } catch { return null; }
    if (st.isSymbolicLink()) return false;
    try {
      const homeReal = await fs.promises.realpath(this.home);
      const real = await fs.promises.realpath(dir);
      const rel = path.relative(homeReal, real);
      return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    } catch { return false; }
  }

  /** Delete the contents of every target folder. Locked files are skipped. */
  async wipeFiles() {
    let removed = 0; let failed = 0;
    const jobs = [...this.targets().map((dir) => ({ dir, keep: new Set() })), ...this.sweeps()];
    for (const { dir, keep } of jobs) {
      if (dir !== this.recycleBinDir()) {
        const safe = await this.isSafeDir(dir);
        if (safe === null) continue;
        if (!safe) { this.log.warn(`[cleanup] skipping unsafe/reparse dir: ${dir}`); continue; }
      }
      let entries;
      try { entries = await fs.promises.readdir(dir); } catch { continue; }
      for (const e of entries) {
        // Keep the shell's desktop.ini so folder names/icons stay correct.
        if (e.toLowerCase() === 'desktop.ini' || keep.has(e.toLowerCase())) continue;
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
    await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
  }

  /** End programs running from the patron's profile (per-user installs such as Telegram or Zoom) so they can be deleted. */
  async stopProfileApps() {
    const ownDir = path.dirname(process.execPath);
    const ps = `
      $ErrorActionPreference = 'SilentlyContinue'
      $home_ = $env:LPC_HOME.TrimEnd('\\') + '\\'
      Get-CimInstance Win32_Process | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath.StartsWith($home_, 'OrdinalIgnoreCase') -and
        -not $_.ExecutablePath.StartsWith($env:LPC_OWN, 'OrdinalIgnoreCase') -and $_.ProcessId -ne ${process.pid}
      } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.Name }`;
    const r = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 60_000, { LPC_HOME: this.home, LPC_OWN: `${ownDir.replace(/\\+$/, '')}\\` });
    const names = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (names.length) this.log.info(`[cleanup] closed programs from the profile: ${[...new Set(names)].join(', ')}`);
  }

  /**
   * Service mode: uninstall Store apps the patron installed (WhatsApp, Facebook, Instagram, Messenger, TikTok…),
   * with their data and sign-ins. Apps installed for every user (provisioned), frameworks, Windows' own apps and
   * wipe.keepApps stay.
   */
  /** Names of the apps (Store packages) registered for the patron now. */
  async listStoreApps() {
    const ps = "$ErrorActionPreference = 'Stop'; Get-AppxPackage -User $env:LPC_SID | ForEach-Object { 'app ' + $_.Name }";
    const r = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 120_000, { LPC_SID: this.sid });
    if (!r.ok) return null;
    return [...new Set(r.stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('app ')).map((s) => s.slice(4)))].sort();
  }

  /** Apps in the guest account with a "removable" flag (Store, not a Windows/system app). For the dashboard. */
  async listAppsDetailed() {
    if (!this.serviceMode || !this.sid) return null;
    const ps = `$ErrorActionPreference = 'SilentlyContinue'
      $prov = @(Get-AppxProvisionedPackage -Online | ForEach-Object { $_.DisplayName })
      Get-AppxPackage -User $env:LPC_SID | Where-Object { -not $_.IsFramework } | ForEach-Object {
        $rem = (-not $_.NonRemovable) -and ($_.SignatureKind -eq 'Store') -and ($prov -notcontains $_.Name)
        (&{ if ($rem) { '1' } else { '0' } }) + '|' + $_.Name }`;
    const r = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 120_000, { LPC_SID: this.sid });
    if (!r.ok) return null;
    const seen = new Set(); const out = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^([01])\|(.+)$/);
      if (!m || seen.has(m[2])) continue;
      seen.add(m[2]); out.push({ name: m[2], removable: m[1] === '1' });
    }
    return out.sort((a, b) => (a.removable === b.removable ? a.name.localeCompare(b.name) : a.removable ? -1 : 1));
  }

  /** Uninstall one app (by package Name) from the guest account. Only removable Store apps. */
  async removeApp(name) {
    if (!this.serviceMode || !this.sid) return { ok: false, result: 'no-sid' };
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(String(name))) return { ok: false, result: 'bad-name' };
    const ps = `$ErrorActionPreference = 'Stop'
      $p = Get-AppxPackage -User $env:LPC_SID -Name $env:LPC_APP
      if (-not $p) { 'notfound'; return }
      if ($p.NonRemovable -or $p.SignatureKind -ne 'Store') { 'protected'; return }
      try { Remove-AppxPackage -Package $p.PackageFullName -User $env:LPC_SID -ErrorAction Stop; 'removed' } catch { 'failed' }`;
    const r = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 120_000, { LPC_SID: this.sid, LPC_APP: String(name) });
    const result = r.stdout.trim();
    if (/removed/.test(result)) this.log.info(`[apps] removed ${name}`); else this.log.warn(`[apps] could not remove ${name}: ${result || 'error'}`);
    return { ok: /removed/.test(result), result: result || 'error' };
  }

  loadAppBaseline() { try { const b = JSON.parse(fs.readFileSync(this.appBaselineFile, 'utf8')); return Array.isArray(b.apps) ? b.apps : null; } catch { return null; } }

  /**
   * Remember the apps the PC has now (they are never removed). Taken automatically the first time, and again
   * when a staff maintenance session ends, so apps staff install then stay.
   */
  async saveAppBaseline() {
    if (!this.serviceMode || !this.sid || !this.appBaselineFile) return null;
    const apps = await this.listStoreApps();
    if (!apps) return null;
    fs.mkdirSync(path.dirname(this.appBaselineFile), { recursive: true });
    fs.writeFileSync(this.appBaselineFile, JSON.stringify({ at: new Date().toISOString(), apps }, null, 1));
    this.log.info(`[cleanup] app baseline saved (${apps.length} apps kept on this PC)`);
    return apps;
  }

  async removeStoreApps() {
    if (!this.serviceMode || !this.sid || !this.appBaselineFile) return [];
    const baseline = this.loadAppBaseline();
    if (!baseline) { await this.saveAppBaseline(); return []; } // first time: nothing is removed
    const keep = [...baseline, ...((this.cfg.wipe && this.cfg.wipe.keepApps) || [])];
    const ps = `
      $ErrorActionPreference = 'SilentlyContinue'
      $sid = $env:LPC_SID
      $keep = @($env:LPC_KEEP -split '\\|')
      $prov = @(Get-AppxProvisionedPackage -Online | ForEach-Object { $_.DisplayName })
      Get-AppxPackage -User $sid | Where-Object {
        -not $_.IsFramework -and -not $_.NonRemovable -and $_.SignatureKind -eq 'Store' -and
        $prov -notcontains $_.Name -and $keep -notcontains $_.Name
      } | ForEach-Object {
        try { Remove-AppxPackage -Package $_.PackageFullName -User $sid -ErrorAction Stop; 'removed ' + $_.Name } catch { 'failed ' + $_.Name }
      }`;
    const r = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 180_000, { LPC_SID: this.sid, LPC_KEEP: keep.join('|') });
    const lines = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const removed = lines.filter((l) => l.startsWith('removed ')).map((l) => l.slice(8));
    const failed = lines.filter((l) => l.startsWith('failed ')).map((l) => l.slice(7));
    if (removed.length) this.log.info(`[cleanup] removed apps: ${removed.join(', ')}`);
    if (failed.length) this.log.warn(`[cleanup] could not remove apps: ${failed.join(', ')}`);
    return removed;
  }

  /**
   * The patron's registry: programs started at sign-in, per-user uninstall entries and the settings of every
   * other program under Software (Microsoft, Policies and Classes stay). Service mode: only while the
   * patron's registry is loaded (it is never loaded by us, so Windows' own sign-in can't be disturbed).
   */
  async wipeRegistry() {
    let root;
    if (this.serviceMode) {
      if (!/^S-1-5-21-[\d-]+$/.test(String(this.sid))) return 0;
      root = `HKU\\${this.sid}`;
      if (!(await this.run('reg.exe', ['query', root])).ok) return 0; // not signed in: done at the next sign-in
    } else {
      root = 'HKCU';
    }
    const cv = `${root}\\Software\\Microsoft\\Windows\\CurrentVersion`;
    await this.run('reg.exe', ['delete', `${cv}\\Run`, '/va', '/f']);
    await this.run('reg.exe', ['delete', `${cv}\\RunOnce`, '/va', '/f']);
    await this.run('reg.exe', ['delete', `${cv}\\Uninstall`, '/f']);
    const keep = new Set([...KEEP_REGISTRY, ...((this.cfg.wipe && this.cfg.wipe.keepRegistry) || [])].map((k) => String(k).toLowerCase()));
    const list = await this.run('reg.exe', ['query', `${root}\\Software`]);
    let n = 0;
    for (const line of list.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/\\Software\\([^\\]+)$/i);
      if (!m || keep.has(m[1].toLowerCase())) continue;
      if ((await this.run('reg.exe', ['delete', `${root}\\Software\\${m[1]}`, '/f'])).ok) n++;
    }
    if (n) this.log.info(`[cleanup] removed the settings of ${n} programs from the patron's registry`);
    return n;
  }

  /** Full wipe (service mode after logoff, or at sign-in). */
  async wipeAll() {
    const why = this.refusal();
    if (why) { this.log.info(`[cleanup] wipe skipped: ${why}`); return false; }
    const step = async (name, fn) => { try { await fn(); } catch (e) { this.log.warn(`[cleanup] ${name} failed`, e.message || e); } };
    await step('closing profile programs', () => this.stopProfileApps());
    await step('removing apps', () => this.removeStoreApps());
    await step('files', () => this.wipeFiles());
    await step('registry', () => this.wipeRegistry());
    await step('recycle bin', () => this.clearRecycleBinAndCredentials());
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
    await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
  }

  /** Standalone: called when a session ends. Returns 'logoff' if Windows is logging off, else 'done'. */
  async endOfSession() {
    const why = this.refusal();
    if (why) { this.log.info(`[cleanup] skipped destructive cleanup: ${why}`); return 'done'; }
    if ((this.cfg.endAction || 'logoff') === 'logoff') {
      await this.run('shutdown.exe', ['/l', '/f']); // files are wiped at the next start, when nothing holds them open
      return 'logoff';
    }
    await this.closeApps();
    await new Promise((r) => setTimeout(r, 1500));
    await this.wipeAll();
    return 'done';
  }
}

module.exports = { Cleaner, DEFAULT_TARGETS, DEFAULT_USER_FOLDERS, SWEEP, KEEP_REGISTRY, isLocalSystem };
