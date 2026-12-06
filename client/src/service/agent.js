'use strict';
/**
 * The PC's "brain". In a normal install it runs inside the LibraryPC Windows service as LocalSystem
 * (started at boot, before anyone signs in) and:
 *   - keeps the connection to the server (heartbeat every 30 s) and enforces session time locally when offline,
 *   - starts the full-screen lock UI on the patron's desktop and restarts it at once if it is killed,
 *   - verifies the UI's real OS TCP peer PID on 127.0.0.1:47800 before trusting IPC messages,
 *   - logs the patron off if the lock UI can't be kept running while the PC should be locked,
 *   - at session end: tells the UI to lock, logs the patron off, removes session-only MSIs and wipes the profile as SYSTEM,
 *   - handles multi-method staff verification (Passkey QR, One-Time Code, Per-PC 30s TOTP, Master Offline
 *     Authenticator TOTP, Windows/AD/LAPS, legacy staff password) and zero-UAC student app elevation.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const { verifyPassword, verifyTotp, AttemptLimiter } = require('../maintenance');

const MIN = 60_000;

class Agent extends EventEmitter {
  constructor({ cfg, client, cleaner, win = null, serviceMode = false, uiExe = null, log = console, now = () => Date.now(), uiGraceMs = 10_000, superviseMs = 2000 }) {
    super();
    Object.assign(this, { cfg, client, cleaner, win, serviceMode, uiExe, log, now, uiGraceMs, superviseMs });
    this.phase = 'preparing';
    this.patronSession = null;
    this.ui = null;
    this.uiLaunch = null;
    this.uiLaunchTimes = [];
    this.uiDeadSince = null;
    this.ending = false;
    this.maintenance = null;
    this.limiter = new AttemptLimiter({ now });
    this.maintFile = cfg.stateDir ? path.join(cfg.stateDir, 'maintenance.json') : null;
    this.uninstallFile = cfg.stateDir ? path.join(cfg.stateDir, 'uninstall.json') : null;
    this.guestCodeFile = cfg.stateDir ? path.join(cfg.stateDir, 'guest-code.json') : null;
    this.adminCodeFile = cfg.stateDir ? path.join(cfg.stateDir, 'admin-code.json') : null;
    this.totpFile = cfg.stateDir ? path.join(cfg.stateDir, 'totp.json') : null;
    this.masterTotpFile = cfg.stateDir ? path.join(cfg.stateDir, 'master-totp.json') : null;
    this.tempMsiFile = cfg.stateDir ? path.join(cfg.stateDir, 'temp-msi.json') : null;
    this.sessionMinutesFile = cfg.stateDir ? path.join(cfg.stateDir, 'session-minutes.json') : null;
    this.offlineLogFile = cfg.stateDir ? path.join(cfg.stateDir, 'offline-sessions.json') : null;
    this.guestFile = cfg.stateDir ? path.join(cfg.stateDir, 'guest-session.json') : null;
    this.updateDir = cfg.stateDir ? path.join(cfg.stateDir, 'update') : null;
    const readText = (f) => { try { return f ? (fs.readFileSync(f, 'utf8').trim() || null) : null; } catch { return null; } };
    this.uninstallHash = readText(this.uninstallFile);
    this.guestHash = readText(this.guestCodeFile);
    this.adminHash = readText(this.adminCodeFile);
    this.totpSecret = cfg.totpSecret || readText(this.totpFile);
    this.masterTotpSecret = cfg.masterTotpSecret || readText(this.masterTotpFile);
    this.tempMsiCodes = (() => { try { return JSON.parse(fs.readFileSync(this.tempMsiFile, 'utf8')); } catch { return []; } })();
    this.sessionMinutes = (() => { try { return Math.max(5, parseInt(fs.readFileSync(this.sessionMinutesFile, 'utf8'), 10)) || 60; } catch { return 60; } })();
    this.guestSession = null;
    this.offlineLog = (() => { try { return JSON.parse(fs.readFileSync(this.offlineLogFile, 'utf8')); } catch { return []; } })();
    this.restoreMaintenance();
    this.restoreGuestSession();
  }

  // ------------------------------------------------------------------ lifecycle
  start() {
    const c = this.client;
    c.on('update', () => { this.syncUninstallCode(); this.syncOfflineSessions(); this.pushView(); });
    c.on('auth-rejected', () => { this.log.warn('[agent] device token rejected by server (401/4003) – awaiting staff reset'); this.pushView(); });
    c.on('offline_sessions_ack', (refs) => this.onOfflineAck(refs));
    c.on('session-start', (s) => { this.sessionInfo = { id: s.id, startedAt: this.now() }; });
    c.on('session-end', (e) => this.endFlow(e.reason, e));
    c.on('warning', (m) => this.sendUi({ type: 'notice', ...this.warningNotice(m) }));
    c.on('message', (m) => this.onStaffMessage(m));
    c.on('maintenance', (m) => this.startMaintenance(m.until, m.by, false, m.install));
    c.on('maintenance-end', () => this.endMaintenance('staff (remote)', false));
    c.on('command', (cmd) => this.runCommand(cmd));
    c.on('remote', (m) => this.onRemote(m));
    c.start();
    this.timers = [setInterval(() => this.tick(), 1000)];
    this.timers.push(setInterval(() => this.checkDevices().catch(() => {}), this.deviceCheckMs || 15_000));
    this.timers.push(setInterval(() => this.maybeUpdate(), this.updateCheckMs || 2 * MIN));
    if (!this.listDevicesFn) this.stopDeviceWatch = require('../devices').watchDevices(this.helperExe(), () => this.onDeviceChange(), this.log);
    c.on('update', () => {
      const w = JSON.stringify((c.server && c.server.devices) || null);
      if (w !== this.lastWatch) { this.lastWatch = w; this.lastMissing = null; setTimeout(() => this.checkDevices().catch(() => {}), 500); }
    });
    if (this.serviceMode) {
      this.timers.push(setInterval(() => this.supervise(), this.superviseMs));
      this.supervise();
    } else {
      this.prepareStandalone();
    }
  }

  stop() {
    for (const t of this.timers || []) clearInterval(t);
    if (this.stopDeviceWatch) this.stopDeviceWatch();
    this.client.stop();
  }

  async prepareStandalone() {
    if (!this.client.session) { try { await this.cleaner.wipeAll(); } catch (e) { this.log.warn('[cleanup] startup wipe failed', e); } }
    this.phase = 'ready';
    this.pushView();
  }

  // ------------------------------------------------------------------ supervision (service mode)
  isPatron(s) {
    return s && s.id >= 0 && s.user && s.user.toLowerCase() === String(this.cfg.patronAccount).toLowerCase();
  }

  async supervise() {
    if (this.supervising || this.ending) return;
    this.supervising = true;
    try {
      const s = await this.win.consoleSession();
      if (this.adminSwitch) {
        const signedIn = s && s.id >= 0 && s.user;
        if ((signedIn && !this.isPatron(s)) || this.isPatron(s) || this.now() > this.adminSwitch.deadline) {
          this.log.info(`[admin-switch] restoring guest auto-sign-in (${this.isPatron(s) ? 'guest is back' : signedIn ? 'admin signed in' : 'timed out'})`);
          await this.endAdminSwitch();
        }
      }
      if (!this.isPatron(s)) {
        this.patronSession = null;
        this.uiDeadSince = null;
        return;
      }
      if (this.patronSession !== s.id) {
        this.patronSession = s.id;
        if (this.autoReturnToGuest && this.boot && this.boot.setForceAutoLogon) {
          this.autoReturnToGuest = false;
          await this.boot.setForceAutoLogon(false).catch(() => {});
          await this.boot.setAutoLogon(false).catch(() => {});
        }
        this.phase = 'preparing';
        this.pushView();
        this.ensureUi(s.id);
        if (this.onPatronSignIn) { try { await this.onPatronSignIn(s); } catch (e) { this.log.warn('[supervise] sign-in hook', e.message); } }
        if (!this.client.session && !this.maintenance) {
          try { await this.cleaner.wipeAll(); } catch (e) { this.log.warn('[cleanup] sign-in wipe failed', e); }
        }
        this.phase = 'ready';
        this.pushView();
      }
      this.ensureUi(s.id);
      if (this.ui) { this.uiDeadSince = null; return; }
      if (this.uiDeadSince === null) this.uiDeadSince = this.now();
      const locked = !this.client.session && !this.maintenance;
      if (locked && this.now() - this.uiDeadSince > this.uiGraceMs) {
        this.log.warn('[supervise] lock UI not running – logging the patron off');
        this.uiDeadSince = null;
        await this.win.logoff(s.id);
        this.patronSession = null;
      }
    } catch (e) {
      this.log.warn('[supervise]', e.message);
    } finally {
      this.supervising = false;
    }
  }

  ensureUi(sessionId) {
    if (this.ui || this.uiLaunch) return;
    const t = this.now();
    this.uiLaunchTimes = this.uiLaunchTimes.filter((x) => t - x < 30_000);
    if (this.uiLaunchTimes.length >= 10) return;
    this.uiLaunchTimes.push(t);
    this.log.info(`[supervise] starting lock UI in session ${sessionId}`);
    this.uiLaunch = this.win.launchUi(sessionId, () => {
      this.uiLaunch = null;
      if (!this.ui) setImmediate(() => this.supervise());
    });
  }

  // ------------------------------------------------------------------ UI link (hardened with real OS TCP PID)
  attachUi(conn) {
    let verified = false;
    const timer = setTimeout(() => { if (!verified) conn.close(); }, 10_000);
    conn.on('message', async (msg) => {
      if (!verified) {
        if (msg.type !== 'hello') return conn.close();
        if (this.serviceMode && this.uiExe && !this.cfg.devMode) {
          let pidToCheck = msg.pid;
          if (this.win.tcpPeerPid && conn.localPort && conn.remotePort) {
            const realPid = await this.win.tcpPeerPid(conn.localPort, conn.remotePort);
            if (realPid <= 0 || realPid !== Number(msg.pid)) {
              this.log.warn(`[ui] refused spoofed pid ${msg.pid} (actual socket pid ${realPid})`);
              return conn.close();
            }
            pidToCheck = realPid;
          }
          const p = await this.win.processPath(pidToCheck);
          if (!p || path.resolve(p).toLowerCase() !== path.resolve(this.uiExe).toLowerCase()) {
            this.log.warn(`[ui] refused connection from pid ${pidToCheck} (${p || 'unknown'})`);
            return conn.close();
          }
        }
        verified = true;
        clearTimeout(timer);
        if (this.ui && this.ui !== conn) this.ui.close();
        this.ui = conn;
        this.uiDeadSince = null;
        conn.send({
          type: 'hello',
          pcNumber: this.cfg.pcNumber,
          serviceExe: process.env.LIBRARYPC_SERVICE_EXE || null,
          staffPassword: !!this.cfg.staffPasswordHash,
          hasTotp: !!(this.totpSecret || this.masterTotpSecret),
          windowsAuth: !!(this.serviceMode && !this.cfg.devMode && process.platform === 'win32'),
        });
        this.pushView();
        return;
      }
      const reply = (result) => conn.send({ type: 'reply', id: msg.id, result });
      try {
        reply(await this.handleUi(msg));
      } catch (e) {
        reply({ ok: false, error: e.message });
      }
    });
    conn.on('close', () => {
      clearTimeout(timer);
      if (this.ui === conn) {
        this.ui = null;
        if (this.remote) {
          this.client.send({ type: 'remote_status', id: this.remote.id, status: 'ended', reason: 'The lock screen app restarted (for example after a log-off).' });
          this.remote = null;
        }
        if (this.serviceMode) setImmediate(() => this.supervise());
      }
    });
  }

  async handleUi(msg) {
    switch (msg.type) {
      case 'confirm_code':
        if (this.phase !== 'ready') return { ok: false, error: 'Please wait a moment…' };
        if (!/^\d{6}$/.test(String(msg.code))) return { ok: false, error: 'Enter the 6-digit code from your phone.' };
        return this.client.confirmCode(String(msg.code));
      case 'extend':
        return this.client.requestExtend();
      case 'end':
        this.client.requestEnd();
        return { ok: true };
      case 'staff_unlock':
        return this.staffUnlock(msg.password, msg.minutes);
      case 'admin_switch':
        return this.requestAdminSwitch(msg.password);
      case 'reset_setup':
        return this.resetToSetup(msg.password);
      case 'guest_start':
        return this.startGuestSession(msg.name);
      case 'end_maintenance':
        this.endMaintenance('staff', true);
        return { ok: true };
      case 'file_info':
        return this.inspectFile(msg.filePath);
      case 'list_dev_apps':
        return { ok: true, apps: this.installedDevApps() };
      case 'launch_dev_app':
        return this.launchDevApp(msg.filePath);
      case 'request_elevation':
        return this.requestElevation(msg);
      case 'verify_staff_code':
        return this.verifyStaffCode(msg);
      case 'verify_windows':
        return this.verifyWindowsAuth(msg);
      case 'remote_status': {
        if (!this.remote || msg.viewId !== this.remote.id) return { ok: false };
        const status = ['live', 'denied', 'ended'].includes(msg.status) ? msg.status : 'ended';
        this.client.send({ type: 'remote_status', id: msg.viewId, status, control: !!msg.control, reason: String(msg.reason || '').slice(0, 200) });
        if (status !== 'live') this.remote = null;
        return { ok: true };
      }
      case 'activity_apps': {
        const s = this.client.session;
        if (!this.tracking() || !s || !Array.isArray(msg.apps)) return { ok: false };
        return { ok: this.client.send({ type: 'activity', sessionId: s.id, apps: msg.apps.slice(0, 50) }) };
      }
      case 'remote_frame': {
        if (!this.remote || msg.viewId !== this.remote.id || typeof msg.data !== 'string') return { ok: false, stop: true };
        const ws = this.client.ws;
        if (ws && ws.bufferedAmount > 1024 * 1024) return { ok: true, slow: true };
        return { ok: this.client.send({ type: 'remote_frame', id: msg.viewId, w: msg.w, h: msg.h, data: msg.data }) };
      }
      default:
        return { ok: false, error: 'unknown request' };
    }
  }

  sendUi(msg) { if (this.ui) this.ui.send(msg); }

  view() {
    const m = this.maintenance;
    const cv = this.client.view();
    const g = this.guestSession;
    const session = cv.session || (g ? { id: 'offline', displayName: g.name, remainingMs: Math.max(0, g.endsAt - this.now()), offline: true } : null);
    return {
      ...cv,
      session,
      phase: this.phase,
      maintenance: m ? { until: m.until, by: m.by, install: !!m.install, remainingMs: Math.max(0, m.until - this.now()) } : null,
      staffLockedMs: this.limiter.lockedForMs(),
    };
  }

  pushView() { this.sendUi({ type: 'view', view: this.view() }); this.emit('view', this.view()); }

  tick() {
    if (this.maintenance && this.now() >= this.maintenance.until) this.endMaintenance('time up', true);
    if (this.guestSession && this.now() >= this.guestSession.endsAt) { this.endGuestSession('time up'); return; }
    const s = this.client.session;
    if (!s && !this.maintenance && !this.guestSession) return;
    this.sendUi({
      type: 'timer',
      pcNumber: this.cfg.pcNumber,
      pcName: (this.client.server && this.client.server.pc && this.client.server.pc.name) || this.cfg.pcName || `PC ${this.cfg.pcNumber}`,
      remainingMs: s ? this.client.remainingMs() : (this.guestSession ? Math.max(0, this.guestSession.endsAt - this.now()) : 0),
      displayName: s ? s.displayName : (this.guestSession ? this.guestSession.name : ''),
      extend: s ? s.extend || null : null,
      maintenance: this.maintenance ? { until: this.maintenance.until, by: this.maintenance.by, remainingMs: Math.max(0, this.maintenance.until - this.now()) } : null,
    });
  }

  warningNotice(m) {
    const ext = this.client.session && this.client.session.extend;
    return {
      title: m === 1 ? '1 minute left' : `${m} minutes left`,
      text: (m === 1
        ? 'Your session ends in 1 minute. Save your work now – you will be logged out and everything on this PC will be erased.'
        : `Your session ends in ${m} minutes. Save your work to a USB stick, email or cloud storage – files left on this PC are erased.`)
        + (ext && ext.canExtend ? ` Need more time? Press “+${ext.minutes} min” on the timer.` : ''),
      level: m <= 1 ? 'danger' : m <= 5 ? 'warn' : 'info',
      autoCloseMs: m <= 1 ? 0 : 30_000,
    };
  }

  // ------------------------------------------------------------------ session end & temp MSI cleanup
  async uninstallTempMsis() {
    if (!this.tempMsiCodes.length || !this.serviceMode || this.cfg.devMode || process.platform !== 'win32') return;
    const codes = [...this.tempMsiCodes];
    this.tempMsiCodes = [];
    this.saveTempMsis();
    for (const guid of codes) {
      if (!/^\{[0-9A-Fa-f-]{36}\}$/.test(guid)) continue;
      this.log.info(`[cleanup] removing session-only MSI ${guid}`);
      await new Promise((resolve) => {
        execFile('msiexec.exe', ['/x', guid, '/qn', '/norestart'], { windowsHide: true, timeout: 120_000 }, () => resolve());
      });
    }
  }

  saveTempMsis() {
    try {
      if (!this.tempMsiFile) return;
      if (this.tempMsiCodes.length) {
        fs.mkdirSync(path.dirname(this.tempMsiFile), { recursive: true });
        fs.writeFileSync(this.tempMsiFile, JSON.stringify(this.tempMsiCodes));
      } else {
        fs.rmSync(this.tempMsiFile, { force: true });
      }
    } catch { /* best effort */ }
  }

  listInstalledMsiGuids() {
    return new Promise((resolve) => {
      if (process.platform !== 'win32') return resolve([]);
      const ps = "$ErrorActionPreference='SilentlyContinue'; Get-ChildItem 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall' | ForEach-Object { $_.PSChildName } | Where-Object { $_ -match '^\\{[0-9A-Fa-f-]{36}\\}$' }";
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 20_000 }, (_e, out) => {
        resolve(String(out || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      });
    });
  }

  async endFlow(reason, ended = {}) {
    const info = this.sessionInfo && (!ended.sessionId || ended.sessionId === this.sessionInfo.id) ? { ...this.sessionInfo, endedAt: this.now() } : null;
    this.sessionInfo = null;
    if (this.ending) return;
    this.ending = true;
    this.phase = 'ending';
    this.pushView();
    this.log.info(`[session] ended (${reason})`);
    try {
      if (this.serviceMode) {
        const why = this.cleaner.refusal();
        if (why) {
          this.log.info(`[session] log-off and wipe skipped: ${why}`);
        } else {
          const sid = this.patronSession;
          if (sid !== null) {
            if (this.boot && this.boot.setAutoLogon && this.boot.setForceAutoLogon) {
              await this.boot.setAutoLogon(true).catch(() => {});
              await this.boot.setForceAutoLogon(true).catch(() => {});
              this.autoReturnToGuest = true;
            }
            await this.win.logoff(sid);
            const t0 = this.now();
            while (this.now() - t0 < 30_000) {
              const s = await this.win.consoleSession();
              if (!this.isPatron(s) || s.id !== sid) break;
              await new Promise((r) => setTimeout(r, 500));
            }
            this.patronSession = null;
          }
          if (info) await this.reportSites(info);
          if (reason === 'maintenance ended' && this.cleaner.saveAppBaseline) await this.cleaner.saveAppBaseline().catch(() => {});
          if (reason === 'maintenance ended' && ended.install) {
            this.log.info('[cleanup] install mode ended: keeping everything on this PC (no wipe)');
          } else {
            await this.uninstallTempMsis();
            await this.cleaner.wipeAll();
          }
        }
      } else {
        const r = await this.cleaner.endOfSession();
        if (r === 'logoff') return;
      }
    } catch (e) {
      this.log.warn('[session] cleanup failed', e);
    } finally {
      this.ending = false;
    }
    this.phase = 'ready';
    this.pushView();
  }

  // ------------------------------------------------------------------ V1 Elevation & Pre-Approved Dev Apps
  approvedDevApps() {
    return (this.client.server && Array.isArray(this.client.server.approvedDevApps)) ? this.client.server.approvedDevApps : [];
  }

  installedDevApps() {
    const list = this.approvedDevApps();
    if (this.cfg.devMode || process.platform !== 'win32') return list;
    return list.filter((a) => a && a.path && fs.existsSync(a.path));
  }

  approvedPublishers() {
    return (this.client.server && Array.isArray(this.client.server.approvedPublishers)) ? this.client.server.approvedPublishers : [];
  }

  isUserWritablePath(resolvedLowerPath) {
    return /\\(users|temp|tmp|public|appdata)\\/i.test(resolvedLowerPath);
  }

  extractCertCn(subject) {
    const s = String(subject || '');
    const m = s.match(/(?:^|,\s*)CN\s*=\s*(?:"([^"]+)"|([^,]+))/i);
    return m ? (m[1] || m[2] || '').trim() : '';
  }

  matchApprovedPublisher(info) {
    if (!info || info.signed !== true || info.trusted !== true || !info.publisher) return null;
    const cn = this.extractCertCn(info.publisher).toLowerCase();
    if (!cn) return null;
    for (const p of this.approvedPublishers()) {
      if (p && p.cn && String(p.cn).trim().toLowerCase() === cn) return p;
    }
    return null;
  }

  async inspectFile(filePath) {
    const fp = String(filePath || '').trim();
    if (!fp) return { ok: false, error: 'Choose a file first.' };
    if (this.win && this.win.fileInfo && process.platform === 'win32') {
      const info = await this.win.fileInfo(fp);
      if (!info || !info.ok) return { ok: false, error: 'File not found or unreadable.' };
      return info;
    }
    try {
      const st = fs.statSync(fp);
      const sha256 = require('crypto').createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
      return { ok: true, name: path.basename(fp), size: st.size, sha256, signed: false, trusted: false, publisher: '' };
    } catch {
      return { ok: false, error: 'File not found or unreadable.' };
    }
  }

  matchApprovedDevApp(filePath, sha256 = '') {
    const want = path.resolve(String(filePath || '')).toLowerCase();
    for (const app of this.approvedDevApps()) {
      if (!app || !app.path) continue;
      if (path.resolve(String(app.path)).toLowerCase() !== want) continue;
      if (!app.sha256 && this.isUserWritablePath(want)) continue;
      if (app.sha256 && sha256 && app.sha256.toLowerCase() !== String(sha256).toLowerCase()) continue;
      if (app.sha256 && !sha256) continue;
      return app;
    }
    return null;
  }

  async launchDevApp(filePath) {
    const info = await this.inspectFile(filePath);
    if (!info.ok) return info;
    const matched = this.matchApprovedDevApp(filePath, info.sha256);
    if (!matched) return { ok: false, error: 'This app is not on the pre-approved list. Ask staff to approve it.' };
    this.log.info(`[dev-app] launching pre-approved app elevated: ${matched.name} (${filePath})`);
    if (this.cfg.devMode || process.platform !== 'win32') {
      this.emit('dev-app-launch', { name: matched.name, path: filePath });
      return { ok: true, name: matched.name, simulated: true };
    }
    const s = this.win ? await this.win.consoleSession().catch(() => ({ id: -1 })) : { id: -1 };
    if (this.serviceMode && s.id >= 0 && this.win && this.win.runApproved) {
      const r = await this.win.runApproved(s.id, filePath, []);
      if (!r.ok) return r;
    }
    return { ok: true, name: matched.name };
  }

  async requestElevation({ kind = 'install', filePath = '', reason = '' } = {}) {
    let info = null;
    if (filePath) {
      info = await this.inspectFile(filePath);
      if (!info.ok) return info;
      const pre = this.matchApprovedDevApp(filePath, info.sha256);
      if (pre) {
        const launched = await this.launchDevApp(filePath);
        return { ...launched, preApproved: true, appName: pre.name };
      }
      const pub = this.matchApprovedPublisher(info);
      if (pub) {
        this.log.info(`[elevation] auto-approved via trusted publisher "${pub.name}": ${info.name}`);
        const launched = await this.executeApprovedFile({ filePath, fileSha256: info.sha256, keepApp: false, by: `trusted_publisher:${pub.name}` });
        if (!launched.ok) return launched;
        if (this.client && this.client.send) {
          this.client.send({ type: 'elevation_auto', fileName: info.name, publisher: pub.cn, fileSha256: info.sha256 });
        }
        return { ...launched, preApproved: true, appName: `${info.name} (${pub.name})`, publisher: pub.name };
      }
    }
    if (!this.client.requestElevation) return { ok: false, error: 'Server elevation not available.' };
    const r = await this.client.requestElevation({
      kind,
      filePath: filePath || '',
      fileName: info ? info.name : '',
      fileSha256: info ? info.sha256 : '',
      publisher: info ? info.publisher : '',
      trusted: info ? !!info.trusted : false,
      reason: String(reason || '').slice(0, 400),
    });
    return { ...r, fileInfo: info };
  }

  async executeApprovedFile({ filePath, fileSha256 = '', keepApp = false, username = '', password = '', by = 'staff' }) {
    const fp = String(filePath || '').trim();
    if (!fp) return { ok: false, error: 'No file specified.' };
    if (fileSha256) {
      const check = await this.inspectFile(fp);
      if (!check.ok || check.sha256.toLowerCase() !== String(fileSha256).toLowerCase()) {
        this.log.warn(`[elevation] file hash changed since request: ${fp}`);
        return { ok: false, error: 'The file changed after approval was requested. Blocked for safety.' };
      }
    }
    if (this.cfg.devMode || process.platform !== 'win32') {
      this.log.info(`[elevation] devMode/non-Windows: approved launch of ${fp} by ${by}`);
      this.emit('elevation-launch', { filePath: fp, keepApp, by });
      return { ok: true, simulated: true };
    }
    const ext = path.extname(fp).toLowerCase();
    if (ext === '.msi' && !username) {
      const before = keepApp ? [] : await this.listInstalledMsiGuids();
      const res = await new Promise((resolve) => {
        execFile('msiexec.exe', ['/i', fp, '/qn', '/norestart'], { windowsHide: true, timeout: 300_000 }, (err) => resolve({ ok: !err, error: err ? err.message : '' }));
      });
      if (!res.ok) return { ok: false, error: `Installer failed: ${res.error}` };
      if (keepApp) {
        if (this.cleaner && this.cleaner.saveAppBaseline) await this.cleaner.saveAppBaseline().catch(() => {});
      } else {
        const after = await this.listInstalledMsiGuids();
        const beforeSet = new Set(before);
        const added = after.filter((g) => !beforeSet.has(g));
        if (added.length) { this.tempMsiCodes.push(...added); this.saveTempMsis(); }
      }
      return { ok: true };
    }
    const s = this.win ? await this.win.consoleSession().catch(() => ({ id: -1 })) : { id: -1 };
    if (s.id < 0) return { ok: false, error: 'No active desktop session.' };
    const exe = ext === '.msi' ? 'msiexec.exe' : fp;
    const args = ext === '.msi' ? ['/i', fp] : [];
    if (username && password && this.win && this.win.runElevated) {
      return this.win.runElevated(s.id, username, password, exe, args);
    }
    if (this.win && this.win.runApproved) {
      return this.win.runApproved(s.id, exe, args);
    }
    return { ok: false, error: 'Elevation helper not available on this PC.' };
  }

  async handleElevationDecision(cmd) {
    this.sendUi({ type: 'elevation_decision', decision: cmd });
    if (cmd.decision !== 'approved') {
      this.sendUi({ type: 'notice', title: 'Request not approved', text: cmd.note || `Staff (${cmd.by}) did not approve the request.`, level: 'warn', autoCloseMs: 12_000 });
      return;
    }
    if (cmd.mode === 'run_file' && cmd.filePath) {
      const r = await this.executeApprovedFile({ filePath: cmd.filePath, fileSha256: cmd.fileSha256, keepApp: cmd.keepApp, by: cmd.by });
      this.sendUi({
        type: 'notice',
        title: r.ok ? 'Approved by staff' : 'Could not run approved file',
        text: r.ok ? `${path.basename(cmd.filePath)} was launched with admin rights (approved by ${cmd.by}${cmd.keepApp ? ', kept permanently' : ', this session only'}).` : r.error,
        level: r.ok ? 'info' : 'warn',
        autoCloseMs: 15_000,
      });
    } else if (cmd.mode === 'temp_admin') {
      this.sendUi({
        type: 'notice',
        title: 'Approved by staff',
        text: `Staff (${cmd.by}) approved elevated access (${cmd.minutes || 15} min).${cmd.note ? ` ${cmd.note}` : ''}`,
        level: 'info',
        autoCloseMs: 15_000,
      });
    }
  }

  /** Match 6-digit RFC 6238 TOTP against either this PC's unique secret ('pc_totp') or the Master secret ('master_totp'). */
  matchTotp(entered) {
    if (this.totpSecret && verifyTotp(this.totpSecret, entered, this.now())) return 'pc_totp';
    if (this.masterTotpSecret && verifyTotp(this.masterTotpSecret, entered, this.now())) return 'master_totp';
    return null;
  }

  async verifyStaffCode({ code = '', purpose = 'staff', action = 'maintenance', minutes = 30, filePath = '', fileSha256 = '', keepApp = false } = {}) {
    const locked = this.limiter.lockedForMs();
    if (locked) return { ok: false, error: `Too many wrong attempts. Try again in ${Math.ceil(locked / MIN)} min.` };
    const entered = String(code || '').trim();
    if (!entered) return { ok: false, error: 'Enter a code or password.' };

    if (purpose === 'staff') {
      if (this.isUninstallCode(entered)) { this.limiter.success(); this.uninstallSelf('uninstall code at the PC'); return { ok: true, uninstall: true }; }
      if (this.isAdminCode(entered)) { this.limiter.success(); return this.doAdminSwitch('admin code at the PC'); }
      if (this.isGuestCode(entered)) { this.limiter.success(); return { ok: true, guestForm: true }; }
    }

    let by = null;
    let method = '';
    if (/^\d{6}$/.test(entered) && this.client && this.client.connection === 'online' && typeof this.client.verifyOtp === 'function') {
      const r = await this.client.verifyOtp(entered, purpose);
      if (r && r.ok) { by = r.by || 'staff'; method = 'one-time code'; }
    }
    if (!by) {
      const totpKind = this.matchTotp(entered);
      if (totpKind) {
        by = totpKind;
        method = totpKind;
        this.log.info(`[verify] approved ${action} via ${totpKind}`);
      }
    }
    if (!by && this.cfg.staffPasswordHash && verifyPassword(entered, this.cfg.staffPasswordHash)) {
      by = 'staff password';
      method = 'password';
    }
    if (!by) {
      this.limiter.fail();
      return { ok: false, error: 'Invalid code or password.' };
    }
    this.limiter.success();
    return this.executeVerifiedAction({ action, minutes, filePath, fileSha256, keepApp, by, method });
  }

  async verifyWindowsAuth({ username = '', password = '', action = 'maintenance', minutes = 30, filePath = '', fileSha256 = '', keepApp = false } = {}) {
    const locked = this.limiter.lockedForMs();
    if (locked) return { ok: false, error: `Too many wrong attempts. Try again in ${Math.ceil(locked / MIN)} min.` };
    if (!this.win || !this.win.verifyWindows) return { ok: false, error: 'Windows verification is only available on installed PCs.' };
    const r = await this.win.verifyWindows(username, password, this.cfg.adAdminGroup || '');
    if (!r || !r.ok) {
      this.limiter.fail();
      return { ok: false, error: (r && r.error) || 'Invalid Windows credentials.' };
    }
    this.limiter.success();
    return this.executeVerifiedAction({ action, minutes, filePath, fileSha256, keepApp, by: r.user || username, method: 'windows_auth', username, password });
  }

  async executeVerifiedAction({ action, minutes, filePath, fileSha256, keepApp, by, method, username = '', password = '' }) {
    if (action === 'admin_switch') return this.doAdminSwitch(`${method} (${by})`);
    if (action === 'maintenance' || action === 'install_mode') {
      if (this.client.session) return { ok: false, error: 'A patron session is running. End it from the dashboard first.' };
      const m = Math.min(240, Math.max(5, parseInt(minutes, 10) || 30));
      const label = by === method ? method : `${method} (${by})`;
      this.startMaintenance(this.now() + m * MIN, label, true, action === 'install_mode');
      return { ok: true, by, method, until: this.maintenance.until };
    }
    if (action === 'run_file') {
      const r = await this.executeApprovedFile({ filePath, fileSha256, keepApp, username, password, by });
      return { ...r, by, method };
    }
    return { ok: true, by, method };
  }

  // ------------------------------------------------------------------ remote commands
  runCommand(cmd) {
    switch (cmd.type) {
      case 'elevation_decision':
        this.handleElevationDecision(cmd).catch((e) => this.log.warn('[elevation] handle failed', e.message));
        return;
      case 'restart':
      case 'shutdown': {
        const off = cmd.type === 'shutdown';
        const secs = cmd.delaySeconds ?? (off ? 30 : 15);
        this.log.info(`[command] ${cmd.type} in ${secs} s (requested by staff)`);
        this.sendUi({
          type: 'notice',
          title: off ? 'This computer is shutting down' : 'This computer is restarting',
          text: `Library staff ${off ? 'switched this computer off' : 'restarted this computer'}. It ${off ? 'shuts down' : 'restarts'} in ${secs} seconds.`,
          level: 'warn',
        });
        if (this.cfg.devMode || process.platform !== 'win32') { this.log.info(`[command] devMode/non-Windows: not doing ${cmd.type}`); this.emit(cmd.type, secs); return; }
        const fn = off ? this.shutdownFn : this.restartFn;
        (fn || ((s) => execFile('shutdown.exe', [off ? '/s' : '/r', '/f', '/t', String(s), '/c', `${off ? 'Shut down' : 'Restart'} requested by library staff`], { windowsHide: true }, (e) => { if (e) this.log.warn(`[command] ${cmd.type} failed`, e.message); })))(secs);
        return;
      }
      case 'wake':
        this.log.info(`[command] sending Wake-on-LAN for ${cmd.mac}`);
        (this.wakeFn || require('../netinfo').sendWake)(cmd.mac, cmd.broadcast);
        return;
      case 'devices_scan':
        this.registerDevices();
        return;
      case 'apps_scan':
        this.reportApps().catch((e) => this.log.warn('[apps] scan', e.message));
        return;
      case 'app_remove':
        (async () => {
          const r = await this.cleaner.removeApp(cmd.name).catch((e) => ({ ok: false, result: e.message }));
          this.client.send({ type: 'app_result', name: cmd.name, ok: !!r.ok, result: r.result || '' });
          await this.reportApps().catch(() => {});
        })();
        return;
      case 'uninstall':
        this.uninstallSelf('dashboard');
        return;
      case 'admin_account':
        this.doAdminSwitch(`admin QR${cmd.by ? ` (${cmd.by})` : ''}`).then((r) => {
          if (!r.ok) this.log.warn('[admin-switch] admin QR refused:', r.error);
        }).catch((e) => this.log.warn('[admin-switch] admin QR', e.message));
        return;
      case 'admin_password_rotate':
        if (this.accountWatcher) this.accountWatcher.rotateNow();
        return;
      case 'admin_password_ack':
        if (this.accountWatcher) this.accountWatcher.acknowledged(cmd.account);
        return;
      default:
    }
  }

  // ------------------------------------------------------------------ apps & website names
  tracking() { return !!(this.client.server && this.client.server.tracking); }

  async reportSites(info) {
    if (!this.tracking()) return;
    const home = this.cleaner && this.cleaner.home;
    if (!home || !this.serviceMode) return;
    try {
      const read = this.readSitesFn || ((o) => require('../activity').readBrowserSites(o));
      const sites = await read({ home, from: info.startedAt, to: info.endedAt, log: this.log });
      if (sites.length) this.client.send({ type: 'activity', sessionId: info.id, sites });
      this.log.info(`[activity] ${sites.length} website names reported for session ${info.id}`);
    } catch (e) { this.log.warn('[activity] reading browser history failed', e.message); }
  }

  // ------------------------------------------------------------------ peripherals
  async reportApps() {
    if (!this.serviceMode || !this.cleaner || !this.cleaner.listAppsDetailed) return;
    const apps = await this.cleaner.listAppsDetailed();
    if (apps) this.client.send({ type: 'apps_list', apps });
  }

  async registerDevices() {
    if (this.client.session) { this.log.info('[devices] registration refused: a session is running'); return; }
    const list = await this.listDevices();
    if (!list) { this.log.warn('[devices] could not read the devices'); return; }
    this.client.send({ type: 'devices_list', devices: list });
    this.lastMissing = null;
  }

  async checkDevices() {
    const watch = this.client.server && this.client.server.devices;
    if (!Array.isArray(watch) || this.checkingDevices) return;
    this.checkingDevices = true;
    try {
      const present = await this.listDevices();
      if (!present) return;
      const miss = require('../devices').missing(watch, present).sort();
      const key = miss.join('\n');
      if (key !== this.lastMissing || this.now() - (this.lastDeviceReport || 0) > 5 * MIN) {
        if (this.client.send({ type: 'devices_status', missing: miss })) { this.lastMissing = key; this.lastDeviceReport = this.now(); }
      }
    } finally {
      this.checkingDevices = false;
    }
  }

  helperExe() {
    return process.env.LIBRARYPC_SERVICE_EXE || this.cfg.serviceExe
      || [path.join(process.resourcesPath || '', 'LibraryPCService.exe'), path.join(__dirname, '..', '..', 'service', 'bin', 'LibraryPCService.exe')].find((p) => fs.existsSync(p));
  }

  onDeviceChange() {
    clearTimeout(this.devTimerA); clearTimeout(this.devTimerB);
    this.devTimerA = setTimeout(() => this.checkDevices().catch(() => {}), 700);
    this.devTimerB = setTimeout(() => this.checkDevices().catch(() => {}), 3000);
  }

  listDevices() {
    if (this.listDevicesFn) return this.listDevicesFn();
    return require('../devices').listDevices(this.helperExe());
  }

  // ------------------------------------------------------------------ live screen view / remote control
  onRemote(m) {
    if (m.type === 'remote_start') {
      if (!this.ui) {
        this.client.send({ type: 'remote_status', id: m.id, status: 'unavailable', reason: 'Nobody is signed in on this PC yet (the lock screen app is not running).' });
        return;
      }
      this.remote = { id: m.id, by: m.by };
      this.log.info(`[remote] ${m.by} opened the live screen view${m.ask ? ' (asking the patron)' : ''}`);
      this.sendUi({ type: 'remote', msg: m });
      return;
    }
    if (!this.remote || m.id !== this.remote.id) return;
    if (m.type === 'remote_stop') { this.log.info('[remote] view closed by staff'); this.remote = null; }
    this.sendUi({ type: 'remote', msg: m });
  }

  // ------------------------------------------------------------------ maintenance mode & offline codes
  staffUnlock(password, minutes) {
    const locked = this.limiter.lockedForMs();
    if (locked) return { ok: false, error: `Too many wrong passwords. Try again in ${Math.ceil(locked / MIN)} min.` };
    if (this.isUninstallCode(password)) { this.limiter.success(); this.uninstallSelf('uninstall code at the PC'); return { ok: true, uninstall: true }; }
    if (this.isAdminCode(password)) { this.limiter.success(); return this.doAdminSwitch('admin code at the PC'); }
    if (this.isGuestCode(password)) { this.limiter.success(); return { ok: true, guestForm: true }; }
    const totpKind = this.matchTotp(password);
    if (totpKind) {
      this.limiter.success();
      if (this.client.session) return { ok: false, error: 'A patron session is running. End it from the dashboard first.' };
      const m = Math.min(240, Math.max(5, parseInt(minutes, 10) || 30));
      this.log.info(`[maintenance] unlocked via ${totpKind}`);
      this.startMaintenance(this.now() + m * MIN, totpKind, true);
      return { ok: true, until: this.maintenance.until, method: totpKind };
    }
    if (!this.cfg.staffPasswordHash) { this.limiter.fail(); return { ok: false, error: 'No staff password is set on this PC (staffPasswordHash in config.json).' }; }
    if (!verifyPassword(password, this.cfg.staffPasswordHash)) {
      this.limiter.fail();
      this.log.warn('[maintenance] wrong staff password');
      return { ok: false, error: 'Wrong password.' };
    }
    this.limiter.success();
    if (this.client.session) return { ok: false, error: 'A patron session is running. End it from the dashboard first.' };
    const m = Math.min(240, Math.max(5, parseInt(minutes, 10) || 30));
    this.startMaintenance(this.now() + m * MIN, 'staff password', true);
    return { ok: true, until: this.maintenance.until };
  }

  async requestAdminSwitch(password) {
    const locked = this.limiter.lockedForMs();
    if (locked) return { ok: false, error: `Too many wrong passwords. Try again in ${Math.ceil(locked / MIN)} min.` };
    if (this.isUninstallCode(password)) { this.limiter.success(); this.uninstallSelf('uninstall code at the PC'); return { ok: true, uninstall: true }; }
    const totpKind = this.matchTotp(password);
    if (totpKind) { this.limiter.success(); this.log.info(`[admin-switch] authorized via ${totpKind}`); return this.doAdminSwitch(totpKind); }
    if (!this.cfg.staffPasswordHash) { this.limiter.fail(); return { ok: false, error: 'No staff password is set on this PC (staffPasswordHash in config.json).' }; }
    if (!verifyPassword(password, this.cfg.staffPasswordHash)) { this.limiter.fail(); this.log.warn('[admin-switch] wrong staff password'); return { ok: false, error: 'Wrong password.' }; }
    this.limiter.success();
    return this.doAdminSwitch('staff password');
  }

  async doAdminSwitch(by) {
    if (!this.serviceMode || this.cfg.devMode || process.platform !== 'win32' || !this.boot || !this.boot.setAutoLogon) return { ok: false, error: 'Switching to the admin account only works on an installed PC.' };
    if (this.client.session) return { ok: false, error: 'A patron session is running. End it from the dashboard first.' };
    const s = await this.win.consoleSession().catch(() => null);
    this.adminSwitch = { phase: 'waiting', deadline: this.now() + 10 * MIN };
    await this.boot.setAutoLogon(false);
    this.log.info(`[admin-switch] admin account requested (${by}): auto-sign-in off, logging the guest off`);
    if (s && s.id >= 0) await this.win.logoff(s.id).catch((e) => this.log.warn('[admin-switch] logoff', e.message));
    return { ok: true };
  }

  async resetToSetup(password) {
    const locked = this.limiter.lockedForMs();
    if (locked) return { ok: false, error: `Too many wrong passwords. Try again in ${Math.ceil(locked / MIN)} min.` };
    const ok = this.isAdminCode(password) || !!this.matchTotp(password) || (this.cfg.staffPasswordHash && verifyPassword(String(password || ''), this.cfg.staffPasswordHash));
    if (!ok) { this.limiter.fail(); return { ok: false, error: 'Wrong password.' }; }
    this.limiter.success();
    if (this.cfg.devMode || !this.serviceMode || !this.boot || !this.boot.resetEnrollment) { this.log.info('[setup] test mode: would forget the key and register again'); return { ok: true, simulated: true }; }
    await this.boot.resetEnrollment();
    this.log.info('[setup] key forgotten: restarting to register as a new PC');
    setTimeout(() => process.exit(0), 500);
    return { ok: true };
  }

  async endAdminSwitch() {
    if (!this.adminSwitch) return;
    this.adminSwitch = null;
    if (this.boot && this.boot.setAutoLogon) await this.boot.setAutoLogon(false).catch(() => {});
  }

  myVersion() { return require('../updater').parseVersion((this.client && this.client.version) || ''); }

  maybeUpdate() {
    if (!this.serviceMode || this.cfg.devMode || process.platform !== 'win32' || !this.updateDir) return;
    const u = this.client.server && this.client.server.update;
    if (!u || !u.version || !u.url) return;
    const mine = this.myVersion();
    const { cmpVersion, runUpdate } = require('../updater');
    if (!mine || cmpVersion(u.version, mine) <= 0) return;
    if (this.client.session || this.maintenance || (this.client.server && this.client.server.exam) || this.phase !== 'ready') return;
    if (this._updating) return;
    if (this._updateFailVer === u.version && this._updateFailAt && this.now() - this._updateFailAt < 30 * MIN) return;
    this._updating = true;
    this.log.info(`[update] ${mine} -> ${u.version}`);
    runUpdate(u, { dir: this.updateDir, ca: this.cfg.ca, log: this.log })
      .catch((e) => { this._updating = false; this._updateFailAt = this.now(); this._updateFailVer = u.version; this.log.warn('[update] failed', e.message); });
  }

  /** Persist a secret key into ACL-locked secrets.json (SYSTEM + Admins only) when cfg.file is present. */
  _saveSecretField(key, val) {
    if (!this.cfg || !this.cfg.file) return;
    try {
      const sf = path.join(path.dirname(this.cfg.file), 'secrets.json');
      let sec = {};
      try { sec = JSON.parse(fs.readFileSync(sf, 'utf8').replace(/^\uFEFF/, '')); } catch { /* new */ }
      if (sec[key] === val) return;
      if (val) sec[key] = val; else delete sec[key];
      fs.writeFileSync(sf, JSON.stringify(sec, null, 2));
    } catch { /* fallback to stateDir */ }
  }

  syncUninstallCode() {
    const srv = this.client.server || {};
    this._syncCode('uninstall', srv.uninstallCode, this.uninstallFile, (h) => { this.uninstallHash = h; });
    this._syncCode('guest', srv.guestCode, this.guestCodeFile, (h) => { this.guestHash = h; });
    this._syncCode('admin', srv.adminCode, this.adminCodeFile, (h) => { this.adminHash = h; });
    if (srv.totpSecret && /^[a-f0-9]{32,128}$/i.test(String(srv.totpSecret)) && srv.totpSecret !== this.totpSecret) {
      this.totpSecret = String(srv.totpSecret);
      this._saveSecretField('totpSecret', this.totpSecret);
      try { if (this.totpFile) { fs.mkdirSync(path.dirname(this.totpFile), { recursive: true }); fs.writeFileSync(this.totpFile, this.totpSecret); } } catch { /* keep in memory */ }
    }
    if (srv.masterTotpSecret && /^[a-f0-9]{32,128}$/i.test(String(srv.masterTotpSecret)) && srv.masterTotpSecret !== this.masterTotpSecret) {
      this.masterTotpSecret = String(srv.masterTotpSecret);
      this._saveSecretField('masterTotpSecret', this.masterTotpSecret);
      try { if (this.masterTotpFile) { fs.mkdirSync(path.dirname(this.masterTotpFile), { recursive: true }); fs.writeFileSync(this.masterTotpFile, this.masterTotpSecret); } } catch { /* keep in memory */ }
    }
    const mins = Number(srv.sessionMinutes);
    if (Number.isFinite(mins) && mins > 0 && mins !== this.sessionMinutes) {
      this.sessionMinutes = mins;
      try { if (this.sessionMinutesFile) fs.writeFileSync(this.sessionMinutesFile, String(mins)); } catch { /* next time */ }
    }
  }

  _syncCode(name, code, file, set) {
    const sig = code || '';
    if (sig === this[`_${name}Sig`]) return;
    this[`_${name}Sig`] = sig;
    const { hashPassword } = require('../maintenance');
    const hash = code ? hashPassword(code, 100_000) : null;
    set(hash);
    try { if (file) { if (hash) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, hash); } else fs.rmSync(file, { force: true }); } } catch { /* keep in memory */ }
  }

  isTotp(entered) { return !!this.matchTotp(entered); }
  isUninstallCode(entered) { return !!(this.uninstallHash && verifyPassword(String(entered || ''), this.uninstallHash)); }
  isGuestCode(entered) { return !!(this.guestHash && verifyPassword(String(entered || ''), this.guestHash)); }
  isAdminCode(entered) { return !!(this.adminHash && verifyPassword(String(entered || ''), this.adminHash)); }

  // ---------------------------------------------------------------- guest-code sessions (work offline)
  startGuestSession(name) {
    const nm = String(name || '').trim().slice(0, 40);
    if (!nm) return { ok: false, error: 'Please enter a name.' };
    if (this.client.session) return { ok: false, error: 'This computer is already in use.' };
    if (this.maintenance) return { ok: false, error: 'This computer is in maintenance mode.' };
    if (this.guestSession) return { ok: false, error: 'A session is already running on this computer.' };
    const startedAt = this.now();
    const endsAt = startedAt + Math.max(5, this.sessionMinutes || 60) * MIN;
    const ref = `${this.cfg.pcId || 'pc'}-${startedAt}-${Math.random().toString(36).slice(2, 8)}`;
    this.guestSession = { ref, name: nm, startedAt, endsAt };
    this.persistGuestSession();
    this.appendOffline({ ref, name: nm, startedAt, endsAt, endedAt: null });
    this.log.info(`[guest] session for "${nm}" until ${new Date(endsAt).toISOString()}`);
    this.pushView();
    return { ok: true, endsAt };
  }

  async endGuestSession(reason) {
    const g = this.guestSession;
    if (!g) return;
    this.guestSession = null;
    this.persistGuestSession();
    this.finalizeOffline(g.ref, Math.min(this.now(), g.endsAt));
    this.log.info(`[guest] session ended (${reason})`);
    this.syncOfflineSessions();
    await this.endFlow('guest session ended');
  }

  persistGuestSession() {
    try { if (this.guestFile) { if (this.guestSession) fs.writeFileSync(this.guestFile, JSON.stringify(this.guestSession)); else fs.rmSync(this.guestFile, { force: true }); } } catch { /* keep in memory */ }
  }
  restoreGuestSession() {
    try {
      const g = JSON.parse(fs.readFileSync(this.guestFile, 'utf8'));
      if (g && g.endsAt > this.now()) this.guestSession = g;
      else if (g && g.ref) this.finalizeOffline(g.ref, g.endsAt);
    } catch { /* none */ }
  }

  appendOffline(entry) { this.offlineLog.push(entry); this.saveOffline(); }
  finalizeOffline(ref, endedAt) {
    const e = this.offlineLog.find((x) => x.ref === ref);
    if (e && e.endedAt == null) { e.endedAt = endedAt; this.saveOffline(); }
  }
  saveOffline() { try { if (this.offlineLogFile) fs.writeFileSync(this.offlineLogFile, JSON.stringify(this.offlineLog)); } catch { /* next time */ } }
  syncOfflineSessions() {
    if (!this.client || this.client.connection !== 'online') return;
    const ready = this.offlineLog.filter((e) => e.endedAt != null && !e.synced);
    if (ready.length) this.client.send({ type: 'offline_sessions', sessions: ready.map((e) => ({ ref: e.ref, name: e.name, startedAt: e.startedAt, endsAt: e.endsAt, endedAt: e.endedAt })) });
  }
  onOfflineAck(refs) {
    const set = new Set(refs || []);
    const before = this.offlineLog.length;
    this.offlineLog = this.offlineLog.filter((e) => !set.has(e.ref));
    if (this.offlineLog.length !== before) this.saveOffline();
  }

  uninstallSelf(by) {
    if (this._uninstalling) return;
    this._uninstalling = true;
    this.log.warn(`[uninstall] removing Library PC (${by})`);
    try { this.client.send({ type: 'uninstall_attempt', by: String(by || '') }); } catch { /* offline */ }
    this.sendUi({ type: 'notice', title: 'Removing Library PC', text: 'Library staff are removing this software from this computer. It will restart to a normal Windows sign-in.', level: 'warn' });
    if (this.cfg.devMode || process.platform !== 'win32') { this.log.info('[uninstall] devMode/non-Windows: not actually uninstalling'); this.emit('uninstall', by); return; }
    (async () => {
      try { if (this.boot && this.boot.setAutoLogon) await this.boot.setAutoLogon(false); } catch { /* best effort */ }
      try { if (this.boot && this.boot.resetEnrollment) await this.boot.resetEnrollment(); } catch { /* best effort */ }
      const ps = `$ErrorActionPreference = 'SilentlyContinue'
        $k = Get-ChildItem 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall' |
          ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object { $_.DisplayName -eq 'Library PC' } | Select-Object -First 1
        if ($k -and $k.PSChildName -match '^\\{.+\\}$') { Start-Process msiexec.exe -ArgumentList '/x', $k.PSChildName, '/qn', '/norestart' -Wait }`;
      require('child_process').spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
    })();
  }

  onStaffMessage({ text, seconds }) {
    this.sendUi({ type: 'notice', title: 'Message from library staff', text, level: 'info', autoCloseMs: seconds * 1000 });
    if (!this.serviceMode || this.cfg.devMode || process.platform !== 'win32') return;
    this.win.consoleSession().then((s) => {
      if (s && s.id >= 0 && s.user && !this.isPatron(s)) {
        execFile('msg.exe', [String(s.id), `/TIME:${seconds}`, `Message from library staff: ${text}`], { windowsHide: true }, (e) => {
          if (e) this.log.warn('[message] could not show it on the admin desktop', e.message);
        });
      }
    }).catch(() => {});
  }

  startMaintenance(until, by, report, install = false) {
    if (!(until > this.now())) return;
    this.maintenance = { until, by, install: !!install };
    this.persistMaintenance();
    this.log.info(`[maintenance] ${install ? 'install mode ' : ''}on until ${new Date(until).toISOString()} (${by})`);
    if (report) this.client.send({ type: 'maintenance_started', until, by });
    this.pushView();
  }

  endMaintenance(reason, report) {
    if (!this.maintenance) return;
    const install = !!this.maintenance.install;
    this.maintenance = null;
    this.persistMaintenance();
    this.log.info(`[maintenance] off (${reason})`);
    if (report) this.client.send({ type: 'maintenance_ended', reason });
    this.endFlow('maintenance ended', { install });
  }

  persistMaintenance() {
    if (!this.maintFile) return;
    try {
      if (this.maintenance) { fs.mkdirSync(path.dirname(this.maintFile), { recursive: true }); fs.writeFileSync(this.maintFile, JSON.stringify(this.maintenance)); } else fs.rmSync(this.maintFile, { force: true });
    } catch { /* best effort */ }
  }

  restoreMaintenance() {
    if (!this.maintFile) return;
    try {
      const m = JSON.parse(fs.readFileSync(this.maintFile, 'utf8'));
      if (m.until > this.now()) this.maintenance = m;
    } catch { /* none */ }
  }

  helloExtra() {
    return this.maintenance ? { maintenanceUntil: this.maintenance.until, maintenanceBy: this.maintenance.by } : {};
  }
}

// ---------------------------------------------------------------------- service entry point
function startProtection(serviceExe, uiExe, cfg, log) {
  if (process.platform !== 'win32' || !serviceExe || cfg.protectProcesses === false) return null;
  const { helperRunner } = require('../accounts');
  const run = helperRunner(serviceExe);
  const names = [...new Set([path.basename(uiExe), path.basename(serviceExe)])];
  let warned = false;
  const tick = async () => {
    const r = await run(['--protect', ...names]);
    if (!r.ok && !warned) { warned = true; log.warn('[protect] could not protect the app processes', r.stderr || ''); }
  };
  setTimeout(tick, 3000);
  return setInterval(tick, 10_000);
}

async function main() {
  const os = require('os');
  const WebSocket = require('ws');
  const { loadConfig } = require('../config');
  const { PcClient } = require('../core');
  const { Cleaner } = require('../cleanup');
  const { createWin } = require('./winsession');
  const { createUiServer } = require('./ipc');

  const log = {
    info: (...a) => console.log(new Date().toISOString(), ...a),
    warn: (...a) => console.warn(new Date().toISOString(), ...a),
  };
  const { createBootstrap } = require('./bootstrap');
  const serviceExe = process.env.LIBRARYPC_SERVICE_EXE;
  if (!serviceExe) throw new Error('LIBRARYPC_SERVICE_EXE not set – the agent must be started by LibraryPCService.exe');
  const boot = createBootstrap({ log });

  let cfg;
  for (let attempt = 0; ; attempt++) {
    let result = { configured: false };
    try { result = await boot.apply(); } catch (e) { log.warn('[agent] setup step failed', e.message); }
    try {
      cfg = loadConfig(process.argv, path.join(__dirname, '..', '..'));
      break;
    } catch (e) {
      if (result.setup) return runSetupMode();
      if (attempt % 10 === 0) log.warn(`[agent] not configured yet (${e.message}). Set ServerUrl + EnrollmentCode via the MSI or Group Policy. Retrying every 60 s.`);
      if (result.configured) log.warn('[agent] setup reported configured but config.json is invalid');
      const tmpWin = createWin({ serviceExe, uiExe: process.execPath, log });
      const s = await tmpWin.consoleSession().catch(() => ({ id: -1 }));
      const patron = String((result.settings && result.settings.PatronAccount) || 'Patron').toLowerCase();
      if (s.id >= 0 && String(s.user || '').toLowerCase() === patron) await tmpWin.logoff(s.id);
      await new Promise((r) => setTimeout(r, 60_000));
    }
  }

  async function runSetupMode() {
    const { SetupClient } = require('../setup');
    const scfg = loadConfig(process.argv, path.join(__dirname, '..', '..'), { allowNoToken: true });
    const sUiExe = scfg.uiExe || process.execPath;
    const swin = createWin({ serviceExe, uiExe: sUiExe, log });
    const cleaner = new Cleaner(scfg, log, { serviceMode: true, home: os.homedir(), sid: null, patronIsAdmin: false });
    const client = new SetupClient({
      log,
      intervalMs: 5000,
      poll: async () => { const r = await boot.apply(); return { setup: r.setup, rejected: r.rejected, online: r.online, enrolled: r.configured ? { configured: true } : null }; },
    });
    const sagent = new Agent({ cfg: scfg, client, cleaner, win: swin, serviceMode: true, uiExe: sUiExe, log });
    sagent.onPatronSignIn = async () => {
      const prof = scfg.patronAccount ? await swin.profileOf(scfg.patronAccount) : null;
      if (prof) await boot.applyPatronPolicies(prof.sid);
    };
    client.on('enrolled', () => { log.info('[setup] placed by staff - restarting in normal mode'); setTimeout(() => process.exit(0), 300); });
    const sserver = createUiServer({ port: scfg.uiPort || undefined });
    sserver.on('connection', (conn) => sagent.attachUi(conn));
    await sserver.listen();
    sagent.start();
    startProtection(serviceExe, sUiExe, scfg, log);
    boot.setUninstallLock(false).catch(() => {});
    log.info('[setup] waiting for staff to place this PC (QR code on the screen)');
  }

  const uiExe = cfg.uiExe || process.execPath;
  const win = createWin({ serviceExe, uiExe, log });

  const resolveProfile = async () => {
    const profile = cfg.patronAccount ? await win.profileOf(cfg.patronAccount) : null;
    const patronIsAdmin = cfg.patronAccount ? await win.isLocalAdmin(cfg.patronAccount) : false;
    if (!profile) log.warn(`[agent] no Windows profile yet for "${cfg.patronAccount}" – wipe waits until the first sign-in`);
    if (patronIsAdmin) log.warn(`[agent] "${cfg.patronAccount}" is a local administrator – wipe disabled. Make it a standard user!`);
    return { profile, patronIsAdmin };
  };
  const first = await resolveProfile();
  const cleaner = new Cleaner(cfg, log, { serviceMode: true, home: first.profile ? first.profile.path : os.homedir(), sid: first.profile ? first.profile.sid : null, patronIsAdmin: first.patronIsAdmin, appBaselineFile: path.join(cfg.stateDir, 'apps-baseline.json') });

  let agent;
  const version = (() => { try { return require('../../package.json').version; } catch { return 'unknown'; } })();
  const client = new PcClient(cfg, { WebSocket, stateFile: path.join(cfg.stateDir, 'session.json'), version: `${version} (service)`, helloExtra: () => agent.helloExtra() });
  agent = new Agent({ cfg, client, cleaner, win, serviceMode: true, uiExe, log });
  agent.boot = boot;
  const { AccountWatcher, helperRunner } = require('../accounts');
  agent.accountWatcher = new AccountWatcher({ run: helperRunner(serviceExe), clearGuestPassword: (a) => boot.clearPatronPassword(a), client, cfg, stateFile: path.join(cfg.stateDir, 'accounts.json'), log });
  setTimeout(() => agent.accountWatcher.check(), 20_000);
  setInterval(() => agent.accountWatcher.check(), 60_000);

  const policyFile = path.join(cfg.stateDir, 'policy.json');
  const savedPolicy = (() => { try { return JSON.parse(fs.readFileSync(policyFile, 'utf8')); } catch { return {}; } })();
  let lastTaskManager = savedPolicy.taskManager !== undefined ? !!savedPolicy.taskManager : true;
  let lastSecurityLevel = savedPolicy.securityLevel === 'low' ? 'low' : 'high';
  const policyNow = () => {
    const s = client.server;
    if (s && typeof s.taskManager === 'boolean') lastTaskManager = s.taskManager;
    if (s && (s.securityLevel === 'low' || s.securityLevel === 'high')) lastSecurityLevel = s.securityLevel;
    try { fs.writeFileSync(policyFile, JSON.stringify({ taskManager: lastTaskManager, securityLevel: lastSecurityLevel })); } catch { /* next time */ }
    return { taskManager: lastSecurityLevel === 'low' ? true : lastTaskManager, securityLevel: lastSecurityLevel };
  };
  let applied = null;
  agent.onPatronSignIn = async () => {
    const { profile, patronIsAdmin } = await resolveProfile();
    if (profile) { cleaner.home = path.resolve(profile.path); cleaner.sid = profile.sid; }
    cleaner.patronIsAdmin = patronIsAdmin;
    const deploy = await boot.deploySettings().catch(() => ({}));
    const apply = deploy.ApplyPatronPolicies === undefined ? true : Number(deploy.ApplyPatronPolicies) !== 0;
    if (apply && profile) {
      const pol = policyNow();
      await boot.applyPatronPolicies(profile.sid, pol);
      applied = { sid: profile.sid, ...pol };
    }
    if (profile) setTimeout(() => agent.reportApps().catch(() => {}), 25_000);
  };
  setInterval(() => {
    const pol = policyNow();
    if (applied && (applied.taskManager !== pol.taskManager || applied.securityLevel !== pol.securityLevel)) {
      Object.assign(applied, pol);
      boot.applyPatronPolicies(applied.sid, pol).catch(() => {});
    }
  }, 30_000);
  startProtection(serviceExe, uiExe, cfg, log);
  boot.setUninstallLock(true).catch(() => {});
  if (boot.registerContextMenu) boot.registerContextMenu(uiExe).catch(() => {});
  setInterval(() => { boot.apply().catch((e) => log.warn('[agent] periodic setup', e.message)); }, 30 * 60_000);

  const server = createUiServer({ port: cfg.uiPort || undefined });
  server.on('connection', (conn) => agent.attachUi(conn));
  await server.listen();
  agent.start();
  log.info(`[agent] running as ${os.userInfo().username}; PC #${cfg.pcNumber}; server ${cfg.serverUrl}`);

  const shutdown = () => { agent.stop(); server.close(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('uncaughtException', (e) => { log.warn('[agent] uncaught', e); process.exit(1); });
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { Agent };
