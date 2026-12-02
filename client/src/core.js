'use strict';
/**
 * Connection + session state machine for one library PC. No Electron here, so it
 * can be unit-tested and reused by the simulator.
 *
 * Fail-safe rules:
 *  - The PC keeps counting down and ends the session locally even if the server is unreachable.
 *  - A session is persisted to disk so a crash/restart of the app doesn't unlock or lose it.
 *  - Time is tracked on a monotonic clock, so changing the Windows clock doesn't add time.
 *
 * Events:
 *   'update'  (view)                  – anything on screen should change
 *   'warning' (minutesLeft)           – 10/5/1-minute warnings (from server settings)
 *   'message' (text)                  – staff message
 *   'session-start' (session)
 *   'session-end'   ({ reason, sessionId })
 *   'remote'  (msg)                   – live screen view / remote control from the dashboard
 *   'command' (cmd)                   – server commands (restart, shutdown, wake, elevation_decision, …)
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const mono = () => performance.now();

class PcClient extends EventEmitter {
  constructor(cfg, { WebSocket, stateFile = null, version = 'dev', helloExtra = () => ({}), heartbeatMs = 30_000 } = {}) {
    super();
    this.cfg = cfg;
    this.helloExtra = helloExtra;
    this.heartbeatMs = heartbeatMs;
    this.WebSocket = WebSocket;
    this.stateFile = stateFile;
    this.version = version;
    this.ws = null;
    this.connection = 'connecting'; // connecting | online | offline
    this.server = null;             // last 'state' message from the server
    this.session = null;            // { id, displayName, endsAtMono }
    this.warnMinutes = [10, 5, 1];
    this.lastRemaining = null;
    this.backoff = 1000;
    this.pendingCode = null;
    this.pendingOtp = new Map();
    this.pendingElev = new Map();
    this.stopped = false;
    this.endedIds = new Set();
    this.restoreSession();
  }

  start() {
    this.stopped = false;
    this.connect();
    this.timer = setInterval(() => this.tick(), 1000);
    this.hb = setInterval(() => this.send({ type: 'heartbeat', sessionId: this.session ? this.session.id : null }), this.heartbeatMs);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.hb);
    clearTimeout(this.reconnectTimer);
    if (this.ws) this.ws.close();
  }

  // ------------------------------------------------------------ connection
  connect() {
    const url = `${this.cfg.serverUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}/ws/pc`;
    let ws;
    const options = { headers: { Authorization: `Bearer ${this.cfg.deviceToken || ''}` }, handshakeTimeout: 15_000 };
    if (this.cfg.ca) options.ca = this.cfg.ca;
    try { ws = new this.WebSocket(url, options); } catch { return this.scheduleReconnect(); }
    this.ws = ws;
    if (typeof ws.on === 'function') {
      ws.on('unexpected-response', (_req, res) => {
        if (res.statusCode === 401) this.fatal = 'This PC is not enrolled or its device token was revoked. Please tell staff.';
        else if (res.statusCode === 403) this.fatal = 'The server requires a secure (WSS) connection.';
        try { res.destroy(); } catch { /* ignore */ }
        ws.terminate();
      });
    }
    ws.onopen = () => {
      this.backoff = 1000;
      let net = null;
      try { net = require('./netinfo').netInfoFor(ws._socket && ws._socket.localAddress); } catch { /* not available */ }
      this.send({
        type: 'hello', pcId: this.cfg.pcId, number: this.cfg.pcNumber,
        name: this.cfg.pcName, version: this.version, activeSessionId: this.session ? this.session.id : null,
        net,
        ...this.helloExtra(),
      });
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); } catch { return; }
      this.handle(msg);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connection = 'offline';
      if (ev && ev.code === 4003) this.fatal = 'This PC\'s device token was changed or revoked. Please tell staff.';
      this.failPendingCode('Not connected to the server.');
      for (const p of this.pendingOtp.values()) { clearTimeout(p.timer); p.resolve({ ok: false, offline: true, error: 'Not connected to the server.' }); }
      this.pendingOtp.clear();
      for (const p of this.pendingElev.values()) { clearTimeout(p.timer); p.resolve({ ok: false, offline: true, error: 'Not connected to the server.' }); }
      this.pendingElev.clear();
      this.emitUpdate();
      this.scheduleReconnect();
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  scheduleReconnect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const delay = this.backoff + Math.random() * 1000;
    this.backoff = Math.min(this.backoff * 2, 30_000);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  send(msg) {
    if (this.ws && this.ws.readyState === 1) { this.ws.send(JSON.stringify(msg)); return true; }
    return false;
  }

  handle(msg) {
    switch (msg.type) {
      case 'state': {
        this.connection = 'online';
        this.fatal = null;
        this.server = msg;
        if (typeof msg.serverTime === 'number') this.clockOffset = msg.serverTime - Date.now();
        if (Array.isArray(msg.warnMinutes)) this.warnMinutes = msg.warnMinutes;
        const hasSession = !!msg.session && (msg.state === 'in_use' || msg.state === 'exam');
        if (hasSession && this.endedIds.has(msg.session.id)) {
          this.send({ type: 'session_ended', sessionId: msg.session.id, reason: 'time_up' });
        } else if (hasSession) {
          const endsAtMono = mono() + msg.session.remainingMs;
          if (!this.session || this.session.id !== msg.session.id) {
            if (this.session) this.endSession('replaced');
            this.session = { id: msg.session.id, displayName: msg.session.displayName, endsAtMono, extend: extendInfo(msg.session) };
            this.lastRemaining = msg.session.remainingMs;
            this.persist();
            this.emit('session-start', { ...this.session });
          } else {
            this.session.endsAtMono = endsAtMono;
            this.session.displayName = msg.session.displayName;
            this.session.extend = extendInfo(msg.session);
            if (msg.session.remainingMs > this.lastRemaining) this.lastRemaining = msg.session.remainingMs;
            this.persist();
          }
        } else if (this.session) {
          this.endSession('server');
        }
        this.emitUpdate();
        break;
      }
      case 'end':
        if (this.session && (!msg.sessionId || msg.sessionId === this.session.id)) this.endSession(msg.reason || 'server');
        else if (!this.session && msg.sessionId) this.clearPersisted();
        break;
      case 'code_result':
        if (this.pendingCode) {
          const p = this.pendingCode; this.pendingCode = null; clearTimeout(p.timer);
          p.resolve(msg.ok ? { ok: true } : { ok: false, error: msg.error });
        }
        break;
      case 'extend_result':
        if (this.pendingExtend) {
          const p = this.pendingExtend; this.pendingExtend = null; clearTimeout(p.timer);
          p.resolve(msg.ok ? { ok: true, minutes: msg.minutes } : { ok: false, error: msg.error });
        }
        break;
      case 'otp_result':
        if (msg.reqId && this.pendingOtp.has(msg.reqId)) {
          const p = this.pendingOtp.get(msg.reqId);
          this.pendingOtp.delete(msg.reqId);
          clearTimeout(p.timer);
          p.resolve(msg.ok ? { ok: true, by: msg.by, purpose: msg.purpose } : { ok: false, error: msg.error });
        }
        break;
      case 'elevation_created':
        if (msg.reqId && this.pendingElev.has(msg.reqId)) {
          const p = this.pendingElev.get(msg.reqId);
          this.pendingElev.delete(msg.reqId);
          clearTimeout(p.timer);
          p.resolve(msg.error
            ? { ok: false, error: msg.error }
            : { ok: true, id: msg.id, verifyUrl: msg.verifyUrl, qrSvg: msg.qrSvg, expiresAt: msg.expiresAt });
        }
        break;
      case 'elevation_decision':
        this.emit('command', {
          type: 'elevation_decision',
          id: msg.id,
          decision: msg.decision,
          mode: msg.mode,
          minutes: msg.minutes,
          keepApp: !!msg.keepApp,
          filePath: msg.filePath || '',
          fileSha256: msg.fileSha256 || '',
          note: msg.note || '',
          by: msg.by || 'staff',
          method: msg.method || 'dashboard',
        });
        break;
      case 'message':
        this.emit('message', { text: String(msg.text || ''), seconds: Math.min(3600, Math.max(5, Number(msg.seconds) || 60)) });
        break;
      case 'maintenance':
        this.emit('maintenance', { until: Number(msg.until), by: String(msg.by || 'staff'), install: !!msg.install });
        break;
      case 'maintenance_end':
        this.emit('maintenance-end', { by: String(msg.by || 'staff') });
        break;
      case 'remote_start':
      case 'remote_control':
      case 'remote_input':
      case 'remote_stop':
        this.emit('remote', msg);
        break;
      case 'restart':
      case 'shutdown':
        this.emit('command', { type: msg.type, delaySeconds: Math.min(300, Math.max(0, Number(msg.delaySeconds) || (msg.type === 'shutdown' ? 30 : 15))) });
        break;
      case 'wake':
        this.emit('command', { type: 'wake', mac: String(msg.mac || ''), broadcast: msg.broadcast ? String(msg.broadcast) : null });
        break;
      case 'admin_account':
        this.emit('command', { type: 'admin_account', by: msg.by ? String(msg.by) : '' });
        break;
      case 'offline_sessions_ack':
        this.emit('offline_sessions_ack', Array.isArray(msg.refs) ? msg.refs : []);
        break;
      case 'admin_password_rotate':
      case 'admin_password_ack':
        this.emit('command', { type: msg.type, account: msg.account ? String(msg.account) : null });
        break;
      case 'devices_scan':
        this.emit('command', { type: 'devices_scan' });
        break;
      case 'apps_scan':
        this.emit('command', { type: 'apps_scan' });
        break;
      case 'app_remove':
        this.emit('command', { type: 'app_remove', name: String(msg.name || '') });
        break;
      case 'uninstall':
        this.emit('command', { type: 'uninstall' });
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------ actions
  confirmCode(code) {
    return new Promise((resolve) => {
      if (this.pendingCode) return resolve({ ok: false, error: 'Please wait…' });
      if (!this.send({ type: 'confirm_code', code })) return resolve({ ok: false, error: 'Not connected to the server. Please ask staff.' });
      const timer = setTimeout(() => this.failPendingCode('The server did not answer. Try again.'), 10_000);
      this.pendingCode = { resolve, timer };
    });
  }

  failPendingCode(error) {
    if (!this.pendingCode) return;
    const p = this.pendingCode; this.pendingCode = null; clearTimeout(p.timer);
    p.resolve({ ok: false, error });
  }

  requestExtend() {
    return new Promise((resolve) => {
      if (!this.session) return resolve({ ok: false, error: 'No active session.' });
      if (this.pendingExtend) return resolve({ ok: false, error: 'Please wait…' });
      if (!this.send({ type: 'extend_request' })) return resolve({ ok: false, error: 'Not connected to the server. Please ask staff.' });
      const timer = setTimeout(() => {
        if (!this.pendingExtend) return;
        const p = this.pendingExtend; this.pendingExtend = null;
        p.resolve({ ok: false, error: 'The server did not answer. Try again.' });
      }, 10_000);
      this.pendingExtend = { resolve, timer };
    });
  }

  /** Ask the server to verify a single-use 6-digit staff OTP. */
  verifyOtp(code, purpose = 'any') {
    return new Promise((resolve) => {
      const reqId = crypto.randomBytes(6).toString('hex');
      if (!this.send({ type: 'otp_verify', reqId, code: String(code || ''), purpose })) {
        return resolve({ ok: false, offline: true, error: 'Not connected to the server.' });
      }
      const timer = setTimeout(() => {
        if (!this.pendingOtp.has(reqId)) return;
        this.pendingOtp.delete(reqId);
        resolve({ ok: false, error: 'The server did not answer.' });
      }, 10_000);
      this.pendingOtp.set(reqId, { resolve, timer });
    });
  }

  /** Create a live verification/elevation request (generates QR + notifies dashboard). */
  requestElevation(payload = {}) {
    return new Promise((resolve) => {
      const reqId = crypto.randomBytes(6).toString('hex');
      if (!this.send({ type: 'elevation_request', reqId, ...payload })) {
        return resolve({ ok: false, offline: true, error: 'Not connected to the server. Use an offline TOTP code or Windows Admin password.' });
      }
      const timer = setTimeout(() => {
        if (!this.pendingElev.has(reqId)) return;
        this.pendingElev.delete(reqId);
        resolve({ ok: false, error: 'The server did not answer.' });
      }, 10_000);
      this.pendingElev.set(reqId, { resolve, timer });
    });
  }

  requestEnd() {
    if (!this.session) return;
    this.endSession('user');
  }

  // ------------------------------------------------------------ timekeeping
  remainingMs() {
    return this.session ? Math.max(0, this.session.endsAtMono - mono()) : 0;
  }

  tick() {
    if (!this.session) return;
    const rem = this.remainingMs();
    if (rem <= 0) { this.endSession('time_up'); return; }
    const prev = this.lastRemaining ?? rem;
    for (const w of this.warnMinutes) {
      const th = w * 60_000;
      if (prev > th && rem <= th) { this.emit('warning', w); break; }
    }
    this.lastRemaining = rem;
  }

  endSession(reason) {
    if (!this.session) return;
    const sessionId = this.session.id;
    this.endedIds.add(sessionId);
    this.session = null;
    this.lastRemaining = null;
    this.clearPersisted();
    if (this.stateFile) try { fs.writeFileSync(`${this.stateFile}.ended`, String(sessionId)); } catch { /* best effort */ }
    if (reason === 'user' || reason === 'time_up') this.send({ type: 'session_ended', sessionId, reason });
    this.emit('session-end', { reason, sessionId });
    this.emitUpdate();
  }

  // ------------------------------------------------------------ persistence
  persist() {
    if (!this.stateFile || !this.session) return;
    const data = { id: this.session.id, displayName: this.session.displayName, endsAtWall: Date.now() + this.remainingMs() };
    try { fs.mkdirSync(path.dirname(this.stateFile), { recursive: true }); fs.writeFileSync(this.stateFile, JSON.stringify(data)); } catch { /* best effort */ }
  }

  restoreSession() {
    if (!this.stateFile) return;
    try { this.endedIds.add(Number(fs.readFileSync(`${this.stateFile}.ended`, 'utf8'))); } catch { /* none */ }
    try {
      const d = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const rem = d.endsAtWall - Date.now();
      if (d.id && rem > 0 && rem < 24 * 3600_000) {
        this.session = { id: d.id, displayName: d.displayName, endsAtMono: mono() + rem };
        this.lastRemaining = rem;
      } else this.clearPersisted();
    } catch { /* no saved session */ }
  }

  clearPersisted() {
    if (this.stateFile) try { fs.unlinkSync(this.stateFile); } catch { /* none */ }
  }

  // ------------------------------------------------------------ view model
  view() {
    const s = this.server;
    let state = s ? s.state : 'free';
    const examOpen = !!(s && s.exam && s.exam.phase === 'open');
    if (this.session) state = examOpen ? 'exam' : 'in_use';
    else if (state === 'in_use') state = 'free';
    return {
      connection: this.connection,
      fatal: this.fatal || null,
      state,
      pc: s ? s.pc : { id: this.cfg.pcId, number: this.cfg.pcNumber, name: this.cfg.pcName },
      tracking: !!(s && s.tracking),
      approvedDevApps: (s && Array.isArray(s.approvedDevApps)) ? s.approvedDevApps : [],
      lockMessage: s ? s.lockMessage : '',
      disabledReason: s ? s.disabledReason : '',
      closedMessage: s ? s.closedMessage || '' : '',
      qrSvg: s && this.connection === 'online' ? s.qrSvg || null : null,
      reservationRemainingMs: s && s.reservation ? s.reservation.arriveByRemainingMs : null,
      exam: s ? s.exam || null : null,
      show: s && this.connection === 'online' ? s.show || null : null,
      lockBackground: s ? s.lockBackground || null : null,
      clockOffset: this.clockOffset || 0,
      session: this.session ? { id: this.session.id, displayName: this.session.displayName, remainingMs: this.remainingMs(), extend: this.session.extend || null } : null,
    };
  }

  emitUpdate() { this.emit('update', this.view()); }
}

function extendInfo(s) {
  return { canExtend: !!s.canExtend, minutes: s.extendMinutes || 0, reason: s.extendReason || '' };
}

module.exports = { PcClient };
