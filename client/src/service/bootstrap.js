'use strict';
/**
 * Unattended setup, run by the SYSTEM agent at every start – this is what makes "install the MSI on
 * 200 PCs" enough. Deployment settings come from the registry:
 *   HKLM\SOFTWARE\Policies\LibraryPC   – Group Policy (ADMX template in client/installer/admx); wins
 *   HKLM\SOFTWARE\LibraryPC            – MSI properties (msiexec … SERVERURL=… ENROLLMENTCODE=…)
 *
 * UAC Policy:
 *   Outside devMode, sets ConsentPromptBehaviorUser = 0 (auto-deny UAC for standard users like Patron)
 *   while leaving ConsentPromptBehaviorAdmin untouched (so LabAdmin keeps normal UAC when signed in).
 *   Staff-approved launches via LibraryPCService.exe --run-approved (LPC_Elevation) bypass UAC cleanly.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const POLICY_KEY = 'HKLM\\SOFTWARE\\Policies\\LibraryPC';
const MSI_KEY = 'HKLM\\SOFTWARE\\LibraryPC';
const WINLOGON = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon';
const SYS_POLICIES = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System';
const CLASSIC_CTX_CLSID = 'Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}\\InprocServer32';

const PATRON_POLICIES = [
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'DisableTaskMgr', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'DisableLockWorkstation', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'DisableChangePassword', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\System', 'DisableRegistryTools', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoLogoff', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoControlPanel', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoRun', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoWinKeys', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoClose', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoDriveTypeAutoRun', 255],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'DisallowRun', 1],
  ['Policies\\Microsoft\\Windows\\System', 'DisableCMD', 1],
];
const DISALLOW_RUN = ['powershell.exe', 'powershell_ise.exe', 'pwsh.exe', 'cmd.exe', 'wt.exe', 'regedit.exe', 'regedt32.exe', 'mmc.exe',
  'taskmgr.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe', 'msconfig.exe', 'control.exe'];

function defaultRun(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 60_000, ...opts }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

function parseReg(stdout) {
  const out = {};
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^\s{2,}(\S+)\s+(REG_\w+)\s+(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2] === 'REG_DWORD' ? parseInt(m[3], 16) : m[3].trim();
  }
  return out;
}

function postJson(url, body, { ca } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? require('https') : require('http');
    const data = Buffer.from(JSON.stringify(body));
    const req = mod.request(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length }, timeout: 20_000, ...(ca ? { ca } : {}) }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { let json = {}; try { json = JSON.parse(buf); } catch { /* ignore */ } resolve({ status: res.statusCode, body: json }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

function createBootstrap({ run = defaultRun, post = postJson, log = console, dataDir = path.join(process.env.ProgramData || 'C:\\ProgramData', 'LibraryPC'), hostname = os.hostname } = {}) {
  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
  const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

  async function deploySettings() {
    const msi = parseReg((await run('reg.exe', ['query', MSI_KEY])).stdout);
    const gpo = parseReg((await run('reg.exe', ['query', POLICY_KEY])).stdout);
    return { ...msi, ...gpo, _sources: { msi: Object.keys(msi).length > 0, gpo: Object.keys(gpo).length > 0 } };
  }

  async function secureDirs() {
    const state = path.join(dataDir, 'state');
    const logs = path.join(dataDir, 'logs');
    const fresh = !fs.existsSync(dataDir);
    for (const d of [dataDir, state, logs]) fs.mkdirSync(d, { recursive: true });
    if (fresh || !fs.existsSync(path.join(dataDir, '.acl'))) {
      await run('icacls.exe', [dataDir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX']);
      for (const d of [state, logs]) await run('icacls.exe', [d, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
      fs.writeFileSync(path.join(dataDir, '.acl'), '1');
    }
  }

  async function writeSecrets(secrets) {
    const f = path.join(dataDir, 'secrets.json');
    writeJson(f, secrets);
    await run('icacls.exe', [f, '/inheritance:r', '/grant:r', '*S-1-5-18:F', '*S-1-5-32-544:F']);
  }

  /**
   * Auto-deny native Windows UAC prompts for standard users (Patron) so students never see the LabAdmin
   * password dialog. ConsentPromptBehaviorAdmin is intentionally left untouched so LabAdmin keeps normal UAC.
   */
  async function applyUacPolicy({ devMode = false } = {}) {
    if (devMode) return false;
    if (process.platform !== 'win32' && run === defaultRun) return false;
    const r = await run('reg.exe', ['add', SYS_POLICIES, '/v', 'ConsentPromptBehaviorUser', '/t', 'REG_DWORD', '/d', '0', '/f']);
    if (!r.ok) log.warn(`[uac] could not set ConsentPromptBehaviorUser=0: ${r.stderr.trim()}`);
    return r.ok;
  }

  async function apply() {
    if (process.platform !== 'win32' && run === defaultRun) return { configured: false, reason: 'not Windows' };
    const s = await deploySettings();
    await secureDirs();
    const cfgFile = path.join(dataDir, 'config.json');
    const cfg = readJson(cfgFile) || {};
    let changed = false;
    const set = (k, v) => { if (v !== undefined && v !== '' && cfg[k] !== v) { cfg[k] = v; changed = true; } };
    set('serverUrl', s.ServerUrl);
    set('patronAccount', s.PatronAccount || cfg.patronAccount || 'Patron');
    if (s.PcNumber) set('pcNumber', Number(s.PcNumber));
    if (s.CaFile) set('caFile', s.CaFile);
    if (s.ServerUrl || !cfg.mode) set('mode', 'service');
    if (!cfg.wipe) { cfg.wipe = { enabled: true }; changed = true; }
    if (!cfg.endAction) set('endAction', 'logoff');
    if (changed) writeJson(cfgFile, cfg);

    const secrets = readJson(path.join(dataDir, 'secrets.json')) || {};
    let secretsChanged = false;
    if (s.StaffPasswordHash && secrets.staffPasswordHash !== s.StaffPasswordHash) { secrets.staffPasswordHash = s.StaffPasswordHash; secretsChanged = true; }

    if (!secrets.deviceToken && s.EnrollmentCode && cfg.serverUrl) {
      let number = cfg.pcNumber;
      if (!number) { const m = hostname().match(/(\d+)\s*$/); if (m) number = parseInt(m[1], 10); }
      if (!number) {
        log.warn('[bootstrap] cannot enroll: no PcNumber setting and the computer name does not end in a number');
      } else if (!/^https:\/\//.test(cfg.serverUrl) && !cfg.devMode) {
        log.warn('[bootstrap] cannot enroll: ServerUrl must start with https://');
      } else {
        try {
          const ca = cfg.caFile ? fs.readFileSync(cfg.caFile) : undefined;
          const r = await post(`${cfg.serverUrl.replace(/\/+$/, '')}/api/devices/enroll`, { code: s.EnrollmentCode, pcNumber: number, pcName: `PC ${number}` }, { ca });
          if (r.status === 200 && r.body.deviceToken) {
            secrets.deviceToken = r.body.deviceToken;
            secretsChanged = true;
            if (cfg.pcId !== r.body.pcId || cfg.pcNumber !== r.body.number) { cfg.pcId = r.body.pcId; cfg.pcNumber = r.body.number; writeJson(cfgFile, cfg); }
            log.info(`[bootstrap] enrolled as ${r.body.pcId}`);
            await run('reg.exe', ['delete', MSI_KEY, '/v', 'EnrollmentCode', '/f']);
          } else {
            log.warn(`[bootstrap] enrollment refused (${r.status}): ${r.body.message || ''}`);
          }
        } catch (e) {
          log.warn(`[bootstrap] enrollment failed: ${e.message}`);
        }
      }
    }

    let offline = false;
    if (!secrets.deviceToken && !s.EnrollmentCode && cfg.serverUrl && (/^https:\/\//.test(cfg.serverUrl) || cfg.devMode)) {
      const base = cfg.serverUrl.replace(/\/+$/, '');
      const ca = cfg.caFile ? (() => { try { return fs.readFileSync(cfg.caFile); } catch { return undefined; } })() : undefined;
      const recentlyRejected = secrets.requestRejectedAt && Date.now() - secrets.requestRejectedAt < 3600_000;
      try {
        if (!secrets.requestToken && !recentlyRejected) {
          let number = cfg.pcNumber;
          if (!number) { const m = hostname().match(/(\d+)\s*$/); if (m) number = parseInt(m[1], 10); }
          const r = await post(`${base}/api/devices/register`, { hostname: hostname(), pcNumber: number || null }, { ca });
          if (r.status === 200 && r.body.requestToken) {
            secrets.requestToken = r.body.requestToken;
            if (r.body.setupCode) secrets.setup = { code: r.body.setupCode, url: r.body.setupUrl, qrSvg: r.body.qrSvg || null };
            secretsChanged = true;
            log.info(`[bootstrap] registered – waiting for staff (setup code ${r.body.setupCode || '–'})`);
          } else log.warn(`[bootstrap] registration refused (${r.status}): ${r.body.message || ''}`);
        } else if (secrets.requestToken) {
          const r = await post(`${base}/api/devices/register/status`, { requestToken: secrets.requestToken }, { ca });
          const st = r.body.status;
          if (st === 'approved' && r.body.deviceToken) {
            secrets.deviceToken = r.body.deviceToken;
            delete secrets.requestToken; delete secrets.requestRejectedAt; delete secrets.setup;
            secretsChanged = true;
            cfg.pcId = r.body.pcId; cfg.pcNumber = r.body.number; if (r.body.name) cfg.pcName = r.body.name;
            writeJson(cfgFile, cfg);
            log.info(`[bootstrap] approved by staff as ${r.body.name || r.body.pcId}`);
          } else if (st === 'rejected' || st === 'unknown') {
            delete secrets.requestToken; delete secrets.setup; secrets.requestRejectedAt = Date.now(); secretsChanged = true;
            log.warn('[bootstrap] registration was rejected or expired – asking again in an hour');
          } else if (r.body.setupCode && (!secrets.setup || secrets.setup.code !== r.body.setupCode)) {
            secrets.setup = { code: r.body.setupCode, url: r.body.setupUrl, qrSvg: r.body.qrSvg || null }; secretsChanged = true;
          }
        }
      } catch (e) {
        offline = true;
        log.warn(`[bootstrap] registration failed: ${e.message}`);
      }
    }
    if (secretsChanged) await writeSecrets(secrets);

    const enrolled = !!secrets.deviceToken;
    const configured = enrolled && !!cfg.serverUrl;
    const setup = !enrolled && secrets.requestToken && secrets.setup ? secrets.setup : null;
    const manage = s.ManagePatronAccount === undefined ? true : Number(s.ManagePatronAccount) !== 0;
    if (manage) await ensurePatronSignIn(cfg.patronAccount || 'Patron', configured || !!setup);
    if (configured || !!setup) await applyUacPolicy({ devMode: !!cfg.devMode });
    return { configured, enrolled, settings: s, setup, rejected: !enrolled && !secrets.requestToken && !!secrets.requestRejectedAt, online: !offline };
  }

  async function ensurePatronSignIn(account, enable) {
    const wl = parseReg((await run('reg.exe', ['query', WINLOGON])).stdout);
    const blankMarker = path.join(dataDir, 'state', 'patron-nopassword');
    const active = String(wl.AutoAdminLogon) === '1' && String(wl.DefaultUserName || '').toLowerCase() === account.toLowerCase() && fs.existsSync(blankMarker);
    if (!enable) {
      if (String(wl.AutoAdminLogon) === '1' && String(wl.DefaultUserName || '').toLowerCase() === account.toLowerCase()) {
        await run('reg.exe', ['add', WINLOGON, '/v', 'AutoAdminLogon', '/t', 'REG_SZ', '/d', '0', '/f']);
        log.warn('[bootstrap] PC not configured – automatic patron sign-in turned off');
      }
      return;
    }
    if (active) {
      await run('reg.exe', ['add', WINLOGON, '/v', 'AutoAdminLogon', '/t', 'REG_SZ', '/d', '0', '/f']);
      log.info('[bootstrap] automatic sign-in turned off (the account list shows at start-up)');
      return;
    }
    if (!/^[A-Za-z0-9._-]{1,20}$/.test(account)) { log.warn(`[bootstrap] invalid patron account name "${account}"`); return; }
    const ps = `
      $ErrorActionPreference = 'Stop'
      $name = $env:LPC_ACCOUNT
      if (-not (Get-LocalUser -Name $name -ErrorAction SilentlyContinue)) {
        New-LocalUser -Name $name -NoPassword -FullName 'Library Guest' -Description 'Public PC account (Library PC) - no password' -UserMayNotChangePassword | Out-Null
      }
      ([ADSI]"WinNT://./$name,user").SetPassword('')
      Set-LocalUser -Name $name -PasswordNeverExpires $true -UserMayChangePassword $false`;
    const psGroups = `
      $ErrorActionPreference = 'Stop'
      $name = $env:LPC_ACCOUNT
      $users = Get-LocalGroup -SID 'S-1-5-32-545'; $admins = Get-LocalGroup -SID 'S-1-5-32-544'
      if (-not (Get-LocalGroupMember -Group $users -Member $name -ErrorAction SilentlyContinue)) { Add-LocalGroupMember -Group $users -Member $name }
      if (Get-LocalGroupMember -Group $admins -Member $name -ErrorAction SilentlyContinue) { Remove-LocalGroupMember -Group $admins -Member $name }`;
    const env = { ...process.env, LPC_ACCOUNT: account };
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { env });
    if (!r.ok) { log.warn(`[bootstrap] patron account setup failed: ${r.stderr.trim()}`); return; }
    const g = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psGroups], { env });
    if (!g.ok) log.warn(`[bootstrap] patron account groups: ${g.stderr.trim()}`);
    for (const [name, value] of [['AutoAdminLogon', '0'], ['DefaultUserName', account], ['DefaultDomainName', '.'], ['ForceAutoLogon', '0']]) {
      await run('reg.exe', ['add', WINLOGON, '/v', name, '/t', 'REG_SZ', '/d', value, '/f']);
    }
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Set-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' -Name DefaultPassword -Value '' -Type String`]);
    await run('reg.exe', ['add', SYS_POLICIES, '/v', 'HideFastUserSwitching', '/t', 'REG_DWORD', '/d', '1', '/f']);
    try { fs.mkdirSync(path.dirname(blankMarker), { recursive: true }); fs.writeFileSync(blankMarker, '1'); } catch { /* next time */ }
    log.info(`[bootstrap] guest account "${account}" ready: no password`);
  }

  async function clearPatronPassword(account) {
    if (!/^[A-Za-z0-9._-]{1,20}$/.test(account)) return false;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '([ADSI]"WinNT://./$env:LPC_ACCOUNT,user").SetPassword(\'\')'], { env: { ...process.env, LPC_ACCOUNT: account } });
    return r.ok;
  }

  async function applyPatronPolicies(sid, { taskManager = false, securityLevel = 'high' } = {}) {
    if (!/^S-1-5-21-[\d-]+$/.test(String(sid))) return false;
    const root = `HKU\\${sid}\\Software`;
    for (const [key, name, value] of patronPolicies({ taskManager, securityLevel })) {
      await run('reg.exe', ['add', `${root}\\${key}`, '/v', name, '/t', 'REG_DWORD', '/d', String(value), '/f']);
    }
    const listKey = `${root}\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer\\DisallowRun`;
    await run('reg.exe', ['delete', listKey, '/f']);
    const list = disallowRun({ taskManager, securityLevel });
    for (let i = 0; i < list.length; i++) {
      await run('reg.exe', ['add', listKey, '/v', String(i + 1), '/t', 'REG_SZ', '/d', list[i], '/f']);
    }
    // Enable classic Windows Explorer context menu for Patron so "Install / Run with Staff Approval (code212)"
    // appears directly on right-click in Windows 11 (without clicking "Show more options"). Leaves LabAdmin untouched.
    await run('reg.exe', ['add', `${root}\\${CLASSIC_CTX_CLSID}`, '/ve', '/t', 'REG_SZ', '/d', '', '/f']);
    return true;
  }

  /**
   * Register Windows Explorer right-click menu on .exe and .msi files to open our Verification Window.
   * Combined with CLASSIC_CTX_CLSID in Patron's hive above, this appears directly on right-click in Windows 10 & 11.
   */
  async function registerContextMenu(uiExe) {
    if ((process.platform !== 'win32' && run === defaultRun) || !uiExe) return false;
    const exe = path.resolve(uiExe);
    const label = 'Install / Run with Staff Approval (code212)';
    for (const progId of ['exefile', 'Msi.Package']) {
      const base = `HKLM\\SOFTWARE\\Classes\\${progId}\\shell\\LibraryPCApprove`;
      await run('reg.exe', ['add', base, '/ve', '/t', 'REG_SZ', '/d', label, '/f']);
      await run('reg.exe', ['add', base, '/v', 'Icon', '/t', 'REG_SZ', '/d', exe, '/f']);
      await run('reg.exe', ['add', `${base}\\command`, '/ve', '/t', 'REG_SZ', '/d', `"${exe}" --request-file="%1"`, '/f']);
    }
    log.info('[bootstrap] Explorer right-click menu registered for .exe and .msi');
    return true;
  }

  async function setForceAutoLogon(on) {
    const r = await run('reg.exe', ['add', WINLOGON, '/v', 'ForceAutoLogon', '/t', 'REG_SZ', '/d', on ? '1' : '0', '/f']);
    if (!r.ok) log.warn(`[autologon] could not set ForceAutoLogon ${on ? 'on' : 'off'}: ${r.stderr.trim()}`);
    return r.ok;
  }

  async function setAutoLogon(on) {
    const r = await run('reg.exe', ['add', WINLOGON, '/v', 'AutoAdminLogon', '/t', 'REG_SZ', '/d', on ? '1' : '0', '/f']);
    if (!r.ok) log.warn(`[autologon] could not set to ${on ? 'on' : 'off'}: ${r.stderr.trim()}`);
    return r.ok;
  }

  async function setUninstallLock(on) {
    if (process.platform !== 'win32' && run === defaultRun) return false;
    const val = on ? '1' : '0';
    const ps = `$ErrorActionPreference='SilentlyContinue'
      Get-ChildItem 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall' |
        ForEach-Object { $p=$_.PSPath; if ((Get-ItemProperty $p).DisplayName -eq 'Library PC') {
          New-ItemProperty -Path $p -Name NoRemove -PropertyType DWord -Value ${val} -Force | Out-Null
          New-ItemProperty -Path $p -Name NoModify -PropertyType DWord -Value ${val} -Force | Out-Null } }`;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
    if (!r.ok) log.warn(`[uninstall-lock] could not turn ${on ? 'on' : 'off'}: ${r.stderr.trim()}`);
    else log.info(`[uninstall-lock] Windows uninstall button ${on ? 'disabled (PC is linked)' : 'left enabled (not linked yet)'}`);
    return r.ok;
  }

  async function resetEnrollment() {
    const f = path.join(dataDir, 'secrets.json');
    const secrets = readJson(f) || {};
    for (const k of ['deviceToken', 'requestToken', 'requestRejectedAt', 'setup']) delete secrets[k];
    await writeSecrets(secrets);
    log.warn('[bootstrap] key forgotten: this PC asks staff to set it up again');
    return true;
  }

  return { apply, applyUacPolicy, deploySettings, applyPatronPolicies, registerContextMenu, ensurePatronSignIn, clearPatronPassword, setAutoLogon, setForceAutoLogon, setUninstallLock, resetEnrollment };
}

const BASE_POLICIES = [
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'RemoveWindowsStore', 1],
  ['Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'NoDriveTypeAutoRun', 255],
];
const patronPolicies = ({ taskManager = false, securityLevel = 'high' } = {}) => {
  if (securityLevel === 'low') {
    const cleared = PATRON_POLICIES.filter(([, n]) => n !== 'NoDriveTypeAutoRun').map(([k, n]) => [k, n, 0]);
    return [...BASE_POLICIES, ...cleared];
  }
  const strict = PATRON_POLICIES.map(([k, n, v]) => [k, n, n === 'DisableTaskMgr' && taskManager ? 0 : v]);
  return [...BASE_POLICIES, ...strict];
};
const disallowRun = ({ taskManager = false, securityLevel = 'high' } = {}) => (securityLevel === 'low' ? [] : DISALLOW_RUN.filter((x) => !(taskManager && x === 'taskmgr.exe')));

module.exports = { createBootstrap, parseReg, postJson, PATRON_POLICIES, DISALLOW_RUN, patronPolicies, disallowRun, POLICY_KEY, MSI_KEY, SYS_POLICIES, CLASSIC_CTX_CLSID };
