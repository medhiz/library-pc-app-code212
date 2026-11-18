'use strict';
/**
 * First start of a new PC (no device token, no enrollment code): the lock screen shows a QR code.
 * Staff scan it with their phone, pick where the PC stands on the map, and the PC receives its device token
 * within a few seconds – then the app restarts in normal mode as that place (name, zone, position).
 *
 * SetupClient looks like a PcClient to the Agent and the lock UI (view(), events, no session), so the PC stays
 * locked the whole time; only the "setup" screen is shown. How the server is asked is pluggable:
 *   - installed PCs (Windows service): the bootstrap registers, keeps the request token in secrets.json and
 *     returns the QR (poll = boot.apply);
 *   - development / standalone: httpPoll() below talks to the server directly.
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

class SetupClient extends EventEmitter {
  /** poll(): Promise<{ setup: {code,url,qrSvg}|null, rejected?: boolean, enrolled?: object|boolean, online?: boolean }> */
  constructor({ poll, intervalMs = 5000, log = console } = {}) {
    super();
    Object.assign(this, { poll, intervalMs, log });
    this.session = null; this.server = null; this.ws = null;
    this.setup = null; this.online = false; this.rejected = false; this.stopped = true;
  }

  start() { this.stopped = false; this.tick(); }
  stop() { this.stopped = true; clearTimeout(this.timer); }

  async tick() {
    if (this.stopped) return;
    try {
      const r = (await this.poll()) || {};
      if (r.enrolled) { this.stopped = true; this.emit('enrolled', r.enrolled); return; }
      const before = JSON.stringify([this.setup && this.setup.code, this.online, this.rejected]);
      if (r.setup) this.setup = r.setup;
      this.online = r.online !== false;
      this.rejected = !!r.rejected;
      if (JSON.stringify([this.setup && this.setup.code, this.online, this.rejected]) !== before) this.emit('update', this.view());
    } catch (e) {
      if (this.online) { this.online = false; this.emit('update', this.view()); }
      this.log.warn('[setup] cannot reach the server', e.message);
    }
    if (!this.stopped) this.timer = setTimeout(() => this.tick(), this.intervalMs);
  }

  view() {
    return {
      connection: this.online ? 'online' : 'offline', fatal: null, state: 'setup',
      pc: { number: null, name: 'New computer' }, lockMessage: '', qrSvg: null, session: null,
      setup: this.setup ? { code: this.setup.code, url: this.setup.url, qrSvg: this.setup.qrSvg } : null,
      setupRejected: this.rejected,
    };
  }

  // The Agent / lock UI call these; nothing can unlock a PC that isn't set up (except the staff password).
  send() { return false; }
  remainingMs() { return 0; }
  async confirmCode() { return { ok: false, error: 'This computer is not set up yet. Library staff: scan the QR code on the screen.' }; }
  async requestExtend() { return { ok: false, error: 'No session.' }; }
  requestEnd() {}
}

/** Register + wait, talking to the server directly (development / standalone). State kept in stateFile. */
function httpPoll({ base, stateFile, hostname, pcNumber = null, post, ca }) {
  const read = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };
  const write = (s) => { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(s)); };
  const url = String(base).replace(/\/+$/, '');
  return async () => {
    const s = read();
    if (!s.requestToken) {
      if (s.rejectedAt && Date.now() - s.rejectedAt < 10 * 60_000) return { setup: null, rejected: true };
      const r = await post(`${url}/api/devices/register`, { hostname, pcNumber }, { ca });
      if (r.status !== 200 || !r.body.requestToken) throw new Error(`registration refused (${r.status})`);
      write({ requestToken: r.body.requestToken, setup: { code: r.body.setupCode, url: r.body.setupUrl, qrSvg: r.body.qrSvg } });
      return { setup: { code: r.body.setupCode, url: r.body.setupUrl, qrSvg: r.body.qrSvg } };
    }
    const r = await post(`${url}/api/devices/register/status`, { requestToken: s.requestToken }, { ca });
    const st = r.body.status;
    if (st === 'approved' && r.body.deviceToken) {
      write({});
      return { enrolled: { deviceToken: r.body.deviceToken, pcId: r.body.pcId, number: r.body.number, name: r.body.name } };
    }
    if (st === 'rejected' || st === 'unknown') { write({ rejectedAt: Date.now() }); return { setup: null, rejected: true }; }
    if (r.body.setupCode && (!s.setup || s.setup.code !== r.body.setupCode)) {
      s.setup = { code: r.body.setupCode, url: r.body.setupUrl, qrSvg: r.body.qrSvg }; write(s);
    }
    return { setup: s.setup || null };
  };
}

module.exports = { SetupClient, httpPoll };
