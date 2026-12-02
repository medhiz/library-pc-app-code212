'use strict';
/**
 * Windows session helpers for the SYSTEM agent. The privileged Win32 calls
 * (WTSQueryUserToken / CreateProcessAsUser / WTSLogoffSession) live in LibraryPCService.exe.
 * Everything here is locale-independent (SIDs, registry), so it works on French/Arabic/… Windows.
 */
const { execFile, spawn } = require('child_process');

function run(file, args, timeout = 30_000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

function createWin({ serviceExe, uiExe, log = console }) {
  return {
    /** Active console session: { id, user } (id -1 when nobody is at the console). */
    async consoleSession() {
      const r = await run(serviceExe, ['--session'], 10_000);
      try { return JSON.parse(r.stdout.trim()); } catch { return { id: -1, user: '' }; }
    },

    /** Start the lock UI on the user's desktop. onExit fires when the UI process ends. */
    launchUi(sessionId, onExit) {
      const child = spawn(serviceExe, ['--launch', String(sessionId), uiExe, '--from-service'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', (d) => { const m = String(d).match(/pid (\d+)/); if (m) child.uiPid = Number(m[1]); });
      child.stderr.on('data', (d) => log.warn(`[ui-launch] ${String(d).trim()}`));
      child.on('exit', (code) => onExit(code));
      child.on('error', (e) => { log.warn(`[ui-launch] ${e.message}`); onExit(-1); });
      return child;
    },

    async logoff(sessionId) {
      const r = await run(serviceExe, ['--logoff', String(sessionId)]);
      if (!r.ok) log.warn(`[logoff] failed: ${r.stderr.trim()}`);
      return r.ok;
    },

    /** Full path of a process's executable (to check that a UI connection is really our UI). */
    async processPath(pid) {
      const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).Path`], 10_000);
      return r.stdout.trim();
    },

    /** { sid, path } of a local account's profile, from HKLM\...\ProfileList. */
    async profileOf(account) {
      const r = await run('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList', '/s', '/v', 'ProfileImagePath']);
      let sid = null;
      const want = String(account).toLowerCase();
      for (const line of r.stdout.split(/\r?\n/)) {
        const key = line.match(/\\ProfileList\\(S-1-5-21-[\d-]+)\s*$/);
        if (key) { sid = key[1]; continue; }
        const val = line.match(/^\s+ProfileImagePath\s+REG_\w+\s+(.+)$/);
        if (val && sid) {
          const p = val[1].trim().replace(/%SystemDrive%/i, process.env.SystemDrive || 'C:');
          const leaf = p.split('\\').pop().toLowerCase();
          if (leaf === want || leaf.startsWith(`${want}.`)) return { sid, path: p };
        }
      }
      return null;
    },

    /** Is the account a member of the local Administrators group (well-known SID S-1-5-32-544)? */
    async isLocalAdmin(account) {
      const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction SilentlyContinue).Name"], 15_000);
      const want = String(account).toLowerCase();
      return r.stdout.split(/\r?\n/).some((n) => n.trim().toLowerCase().split('\\').pop() === want);
    },

    async tcpPeerPid(localPort, remotePort) {
      if (!localPort || !remotePort) return -1;
      const r = await run(serviceExe, ['--tcp-pid', String(remotePort), String(localPort)], 5000);
      const pid = parseInt(r.stdout.trim(), 10);
      return Number.isFinite(pid) ? pid : -1;
    },

    verifyWindows(username, password, adGroup = '') {
      return new Promise((resolve) => {
        const args = ['--verify-windows', String(username || '')];
        if (adGroup) args.push('--ad-group', String(adGroup));
        const child = execFile(serviceExe, args, { windowsHide: true, timeout: 15_000 }, (err, stdout) => {
          if (err) return resolve({ ok: false, error: 'Verification failed.' });
          try { resolve(JSON.parse(String(stdout).trim())); } catch { resolve({ ok: false, error: 'Verification failed.' }); }
        });
        child.stdin.end(`${String(password || '').replace(/[\r\n]/g, '')}\n`);
      });
    },

    async fileInfo(filePath) {
      const r = await run(serviceExe, ['--file-info', String(filePath || '')], 15_000);
      try { return JSON.parse(r.stdout.trim()); } catch { return { ok: false }; }
    },

    runElevated(sessionId, username, password, exe, args = []) {
      return new Promise((resolve) => {
        const cmdArgs = ['--run-elevated', String(sessionId), String(username), String(exe), ...args.map(String)];
        const child = execFile(serviceExe, cmdArgs, { windowsHide: true, timeout: 20_000 }, (err, stdout, stderr) => {
          if (err) return resolve({ ok: false, error: String(stderr || err.message).trim() });
          const m = String(stdout).match(/pid (\d+)/);
          resolve({ ok: true, pid: m ? Number(m[1]) : null });
        });
        child.stdin.end(`${String(password || '').replace(/[\r\n]/g, '')}\n`);
      });
    },
  };
}

module.exports = { createWin };
