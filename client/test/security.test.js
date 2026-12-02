'use strict';
// Security unit tests for Version 1:
//   - Real OS TCP socket PID check on IPC (blocks PID spoofing)
//   - Rate-limiting across offline uninstall/admin/guest codes
//   - Per-PC RFC 6238 offline TOTP & online OTP fallback
//   - Windows / AD / LAPS credential verification & TOCTOU hash check
//   - Pre-Approved Dev Apps whitelist matching
//   - Windows LAPS auto-detection in AccountWatcher
//   - NTFS junction / symlink traversal protection in Cleaner.wipeFiles()
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Agent } = require('../src/service/agent');
const { Cleaner } = require('../src/cleanup');
const { AccountWatcher } = require('../src/accounts');
const { hashPassword, totpAt, verifyTotp } = require('../src/maintenance');

const quiet = { info() {}, warn() {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 1500) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (await fn()) return; await wait(10); }
  throw new Error('timeout');
}

class FakeClient extends EventEmitter {
  constructor() { super(); this.session = null; this.server = {}; this.sent = []; this.connection = 'online'; }
  start() {} stop() {}
  view() { return { state: 'free', connection: this.connection, pc: { number: 1 }, session: this.session }; }
  remainingMs() { return 0; }
  send(m) { this.sent.push(m); return true; }
  async verifyOtp(code) { return code === '654321' ? { ok: true, by: 'admin@code212.local' } : { ok: false, error: 'bad otp' }; }
  async requestElevation(p) { return { ok: true, id: 'req1', verifyUrl: 'https://test/verify/req1', qrSvg: '<svg/>', payload: p }; }
}

const running = [];
test.afterEach(() => { while (running.length) running.pop().stop(); });

function makeAgent(over = {}) {
  let t = Date.UTC(2026, 10, 17, 12, 0, 0);
  const win = {
    current: { id: 1, user: 'Patron' },
    paths: { 1234: 'C:\\Program Files\\Library PC\\Library PC.exe' },
    peerPid: 1234,
    async consoleSession() { return { ...win.current }; },
    launchUi() { return {}; },
    async logoff() { return true; },
    async processPath(pid) { return win.paths[pid] || ''; },
    async tcpPeerPid() { return win.peerPid; },
    async verifyWindows(u, pw) {
      return u === 'UNI\\tech' && pw === 'GoodPass!'
        ? { ok: true, user: 'UNI\\tech', admin: true }
        : { ok: false, error: 'Invalid Windows username or password.' };
    },
    ...(over.win || {}),
  };
  const client = new FakeClient();
  const cleaner = { refusal: () => null, async wipeAll() { return true; } };
  const cfg = { patronAccount: 'Patron', pcNumber: 1, staffPasswordHash: hashPassword('correct horse', 10_000), ...(over.cfg || {}) };
  const agent = new Agent({ cfg, client, cleaner, win, serviceMode: true, uiExe: 'C:\\Program Files\\Library PC\\Library PC.exe', log: quiet, superviseMs: 5000, now: () => t });
  running.push(agent);
  return { agent, win, client, advance: (ms) => { t += ms; }, now: () => t };
}

test('IPC hardening: attachUi rejects a local process that spoofs Library PC.exe PID', async () => {
  const { agent, win } = makeAgent();
  win.peerPid = 9999; // OS says the TCP socket actually belongs to attacker PID 9999
  const spoofed = new EventEmitter();
  spoofed.localPort = 47800; spoofed.remotePort = 54321;
  spoofed.out = []; spoofed.closed = false;
  spoofed.send = (m) => spoofed.out.push(m);
  spoofed.close = () => { spoofed.closed = true; spoofed.emit('close'); };

  agent.attachUi(spoofed);
  spoofed.emit('message', { type: 'hello', pid: 1234 }); // attacker lies and claims PID 1234
  await until(() => spoofed.closed);
  assert.equal(agent.ui, null, 'spoofed UI connection rejected');

  // Genuine PID matches OS socket owner -> accepted
  win.peerPid = 1234;
  const legit = new EventEmitter();
  legit.localPort = 47800; legit.remotePort = 54322;
  legit.out = []; legit.closed = false;
  legit.send = (m) => legit.out.push(m);
  legit.close = () => { legit.closed = true; legit.emit('close'); };
  agent.attachUi(legit);
  legit.emit('message', { type: 'hello', pid: 1234 });
  await until(() => agent.ui === legit);
  assert.equal(legit.closed, false);
});

test('Rate-limiter blocks brute-forcing offline uninstall, guest, and admin codes', () => {
  const { agent, client, advance } = makeAgent({ cfg: { devMode: true } });
  client.server = { uninstallCode: 'REMOVE-42', guestCode: 'GUEST-1', adminCode: 'ADMIN-1' };
  agent.syncUninstallCode();

  for (let i = 0; i < 5; i++) assert.equal(agent.staffUnlock('wrong', 30).ok, false);

  // Even the real offline codes must be blocked while locked out
  assert.match(agent.staffUnlock('REMOVE-42', 30).error, /Too many wrong/);
  assert.match(agent.staffUnlock('GUEST-1', 30).error, /Too many wrong/);
  assert.match(agent.staffUnlock('ADMIN-1', 30).error, /Too many wrong/);

  advance(5 * 60_000 + 1);
  assert.deepEqual(agent.staffUnlock('GUEST-1', 30), { ok: true, guestForm: true });
});

test('Offline Per-PC 30s TOTP unlocks maintenance & verifyStaffCode supports OTP + TOTP fallback', async () => {
  const { agent, client, now } = makeAgent();
  const secretHex = '0123456789abcdef0123456789abcdef01234567';
  client.server = { totpSecret: secretHex };
  agent.syncUninstallCode();

  const code = totpAt(Buffer.from(secretHex, 'hex'), now());
  assert.equal(verifyTotp(secretHex, code, now()), true);
  assert.equal(verifyTotp(secretHex, '000000', now(), 0) && code !== '000000', false);

  const r1 = agent.staffUnlock(code, 20);
  assert.equal(r1.ok, true);
  assert.equal(agent.maintenance.by, 'offline TOTP');

  // Online OTP via verifyStaffCode
  agent.maintenance = null;
  const r2 = await agent.verifyStaffCode({ code: '654321', purpose: 'staff', action: 'maintenance', minutes: 15 });
  assert.equal(r2.ok, true);
  assert.equal(r2.method, 'one-time code');
  assert.equal(r2.by, 'admin@code212.local');
});

test('Windows / AD / LAPS verification, Pre-Approved Dev Apps, and TOCTOU file hash check', async () => {
  const { agent, client } = makeAgent({ cfg: { devMode: true } });

  const badWin = await agent.verifyWindowsAuth({ username: 'UNI\\tech', password: 'wrong', action: 'maintenance', minutes: 15 });
  assert.equal(badWin.ok, false);
  const okWin = await agent.verifyWindowsAuth({ username: 'UNI\\tech', password: 'GoodPass!', action: 'maintenance', minutes: 15 });
  assert.equal(okWin.ok, true);
  assert.equal(okWin.by, 'UNI\\tech');

  // Pre-Approved Dev App matching + TOCTOU tamper check
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-devapp-'));
  try {
    const exe = path.join(dir, 'xampp-control.exe');
    fs.writeFileSync(exe, 'dummy-binary-v1');
    const sha = crypto.createHash('sha256').update('dummy-binary-v1').digest('hex');
    client.server = { approvedDevApps: [{ name: 'XAMPP Control', path: exe, sha256: sha }] };

    const pre = await agent.requestElevation({ kind: 'dev_app', filePath: exe });
    assert.equal(pre.ok, true);
    assert.equal(pre.preApproved, true);

    // Tamper file after approval hash -> TOCTOU guard must block execution
    fs.writeFileSync(exe, 'tampered-binary-v2');
    const blocked = await agent.executeApprovedFile({ filePath: exe, fileSha256: sha, by: 'admin' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /changed after approval/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AccountWatcher automatically disables admin password rotation when Windows LAPS is active', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-laps-'));
  try {
    const list = [
      { name: 'Patron', sid: 'S-1-5-21-1-2-3-1001', enabled: true, admin: false },
      { name: 'LibAdmin', sid: 'S-1-5-21-1-2-3-1002', enabled: true, admin: true },
    ];
    const calls = [];
    const sent = [];
    const client = { connection: 'online', server: { accounts: { manageAdmin: true, adminAccount: '' } }, send: (m) => { sent.push(m); return true; } };
    const watcher = new AccountWatcher({
      run: async (args) => {
        calls.push(args[0]);
        if (args[0] === '--accounts') return { ok: true, stdout: JSON.stringify(list) };
        if (args[0] === '--account-events') return { ok: true, stdout: '[]' };
        return { ok: true, stdout: 'ok' };
      },
      clearGuestPassword: async () => true,
      client,
      cfg: { patronAccount: 'Patron' },
      stateFile: path.join(dir, 'accounts.json'),
      log: quiet,
      detectLaps: async () => true,
    });

    await watcher.check();
    assert.equal(calls.includes('--set-password'), false, 'must NOT overwrite Windows LAPS password');
    assert.equal(sent.some((m) => m.type === 'admin_password'), false);
    assert.equal(sent.some((m) => m.type === 'accounts'), true, 'still reports account inventory');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Cleaner.wipeFiles refuses to follow NTFS junctions / symlinks escaping the Patron profile', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-junc-'));
  const home = path.join(base, 'Patron');
  const outside = path.join(base, 'ProtectedFolder');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const precious = path.join(outside, 'precious.txt');
  fs.writeFileSync(precious, 'do-not-delete');

  try {
    const downloadsLink = path.join(home, 'Downloads');
    fs.symlinkSync(outside, downloadsLink, process.platform === 'win32' ? 'junction' : 'dir');
    const cleaner = new Cleaner({ patronAccount: 'Patron', wipe: { enabled: true } }, quiet, { home });
    await cleaner.wipeFiles();
    assert.equal(fs.existsSync(precious), true, 'files outside profile behind a junction/symlink must NOT be deleted');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
