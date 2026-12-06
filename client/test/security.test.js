'use strict';
// Security unit tests for Version 1 (Packages 1–10: IPC, Rate-limiting, Per-PC TOTP, Master Offline TOTP,
// Windows/AD/LAPS, Pre-Approved Dev Apps, UAC auto-deny, LPC_Elevation guard, 401 backoff, NTFS junctions).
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
const { createBootstrap, SYS_POLICIES, CLASSIC_CTX_CLSID } = require('../src/service/bootstrap');
const { PcClient, AUTH_REJECTED_BACKOFF_MS } = require('../src/core');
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
  win.peerPid = 9999;
  const spoofed = new EventEmitter();
  spoofed.localPort = 47800; spoofed.remotePort = 54321;
  spoofed.out = []; spoofed.closed = false;
  spoofed.send = (m) => spoofed.out.push(m);
  spoofed.close = () => { spoofed.closed = true; spoofed.emit('close'); };

  agent.attachUi(spoofed);
  spoofed.emit('message', { type: 'hello', pid: 1234 });
  await until(() => spoofed.closed);
  assert.equal(agent.ui, null);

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
  assert.match(agent.staffUnlock('REMOVE-42', 30).error, /Too many wrong/);
  assert.match(agent.staffUnlock('GUEST-1', 30).error, /Too many wrong/);
  assert.match(agent.staffUnlock('ADMIN-1', 30).error, /Too many wrong/);

  advance(5 * 60_000 + 1);
  assert.deepEqual(agent.staffUnlock('GUEST-1', 30), { ok: true, guestForm: true });
});

test('Offline Per-PC 30s TOTP (pc_totp) unlocks maintenance & verifyStaffCode supports OTP + TOTP fallback', async () => {
  const { agent, client, now } = makeAgent();
  const secretHex = '0123456789abcdef0123456789abcdef01234567';
  client.server = { totpSecret: secretHex };
  agent.syncUninstallCode();

  const code = totpAt(Buffer.from(secretHex, 'hex'), now());
  assert.equal(verifyTotp(secretHex, code, now()), true);
  assert.equal(agent.staffUnlock(code, 20).ok, true);
  assert.equal(agent.maintenance.by, 'pc_totp');

  agent.maintenance = null;
  const r2 = await agent.verifyStaffCode({ code: '654321', purpose: 'staff', action: 'maintenance', minutes: 15 });
  assert.equal(r2.ok, true);
  assert.equal(r2.method, 'one-time code');
});

test('Master Offline Authenticator (master_totp): unlocks maintenance & approves offline elevation, rate-limited on wrong codes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-master-totp-'));
  try {
    const cfgFile = path.join(dir, 'config.json');
    fs.writeFileSync(cfgFile, '{}');
    const { agent, client, now } = makeAgent({ cfg: { devMode: true, file: cfgFile, stateDir: path.join(dir, 'state') } });
    const masterHex = 'fedcba9876543210fedcba9876543210fedcba98';
    client.server = { masterTotpSecret: masterHex };
    agent.syncUninstallCode();

    // Verify secret persisted into secrets.json
    const sec = JSON.parse(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8'));
    assert.equal(sec.masterTotpSecret, masterHex);

    // Go completely offline
    client.connection = 'offline';
    const masterCode = totpAt(Buffer.from(masterHex, 'hex'), now());

    // 1. Unlock lock screen Staff dialog offline
    const rMaint = agent.staffUnlock(masterCode, 25);
    assert.equal(rMaint.ok, true);
    assert.equal(rMaint.method, 'master_totp');
    assert.equal(agent.maintenance.by, 'master_totp');

    // 2. Approve student Rights / app elevation offline
    const dummyExe = path.join(dir, 'tool.exe');
    fs.writeFileSync(dummyExe, 'dummy');
    const sha = crypto.createHash('sha256').update('dummy').digest('hex');
    const rElev = await agent.verifyStaffCode({ code: masterCode, purpose: 'elevation', action: 'run_file', filePath: dummyExe, fileSha256: sha });
    assert.equal(rElev.ok, true);
    assert.equal(rElev.method, 'master_totp');
    assert.equal(rElev.by, 'master_totp');

    // 3. Rate-limiter blocks brute-force even against valid masterCode
    for (let i = 0; i < 5; i++) assert.equal((await agent.verifyStaffCode({ code: '999999', purpose: 'elevation', action: 'temp_admin' })).ok, false);
    const locked = await agent.verifyStaffCode({ code: masterCode, purpose: 'elevation', action: 'temp_admin' });
    assert.equal(locked.ok, false);
    assert.match(locked.error, /Too many wrong/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows / AD / LAPS verification, Pre-Approved Dev Apps, and TOCTOU file hash check', async () => {
  const { agent, client } = makeAgent({ cfg: { devMode: true } });
  assert.equal((await agent.verifyWindowsAuth({ username: 'UNI\\tech', password: 'wrong', action: 'maintenance' })).ok, false);
  const okWin = await agent.verifyWindowsAuth({ username: 'UNI\\tech', password: 'GoodPass!', action: 'maintenance', minutes: 15 });
  assert.equal(okWin.ok, true);
  assert.equal(okWin.by, 'UNI\\tech');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-devapp-'));
  try {
    const exe = path.join(dir, 'xampp-control.exe');
    fs.writeFileSync(exe, 'dummy-binary-v1');
    const sha = crypto.createHash('sha256').update('dummy-binary-v1').digest('hex');
    client.server = { approvedDevApps: [{ name: 'XAMPP Control', path: exe, sha256: sha }] };

    const pre = await agent.requestElevation({ kind: 'dev_app', filePath: exe });
    assert.equal(pre.ok, true);
    assert.equal(pre.preApproved, true);

    fs.writeFileSync(exe, 'tampered-binary-v2');
    const blocked = await agent.executeApprovedFile({ filePath: exe, fileSha256: sha, by: 'admin' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /changed after approval/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AccountWatcher: Windows LAPS disables rotation; LPC_Elevation is builtin when disabled and flagged when enabled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-laps-'));
  try {
    const list = [
      { name: 'Patron', sid: 'S-1-5-21-1-2-3-1001', enabled: true, admin: false },
      { name: 'LabAdmin', sid: 'S-1-5-21-1-2-3-1002', enabled: true, admin: true },
      { name: 'LPC_Elevation', sid: 'S-1-5-21-1-2-3-1003', enabled: false, admin: true },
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
    assert.equal(calls.includes('--set-password'), false);
    const rep1 = sent.find((m) => m.type === 'accounts').accounts;
    assert.equal(rep1.find((a) => a.name === 'LPC_Elevation').role, 'builtin');
    assert.equal(rep1.find((a) => a.name === 'LabAdmin').role, 'admin');

    sent.length = 0;
    list[2].enabled = true;
    await watcher.check();
    const rep2 = sent.find((m) => m.type === 'accounts').accounts;
    assert.equal(rep2.find((a) => a.name === 'LPC_Elevation').role, 'other');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrap.applyUacPolicy sets ConsentPromptBehaviorUser=0 without touching ConsentPromptBehaviorAdmin, and skips in devMode', async () => {
  const regCalls = [];
  const run = async (file, args) => { regCalls.push([file, args]); return { ok: true, stdout: '', stderr: '' }; };
  const boot = createBootstrap({ run, log: quiet, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-uac-')) });

  assert.equal(await boot.applyUacPolicy({ devMode: true }), false);
  assert.equal(regCalls.length, 0);

  assert.equal(await boot.applyUacPolicy({ devMode: false }), true);
  assert.deepEqual(regCalls[0], ['reg.exe', ['add', SYS_POLICIES, '/v', 'ConsentPromptBehaviorUser', '/t', 'REG_DWORD', '/d', '0', '/f']]);
  assert.equal(regCalls.some(([, a]) => a.includes('ConsentPromptBehaviorAdmin')), false);
});

test('PcClient handles HTTP 401 revoked token cleanly: emits auth-rejected and backs off to 5 min', () => {
  let lastWs = null;
  class FakeWs extends EventEmitter {
    constructor() { super(); this.readyState = 0; lastWs = this; }
    terminate() { if (this.onclose) this.onclose({ code: 1006 }); }
    close() {}
  }
  const client = new PcClient({ serverUrl: 'https://test.local', deviceToken: 'lpc_revoked', pcNumber: 1 }, { WebSocket: FakeWs });
  running.push(client);
  let rejected = null;
  client.on('auth-rejected', (e) => { rejected = e; });
  client.connect();
  lastWs.emit('unexpected-response', {}, { statusCode: 401, destroy() {} });
  assert.ok(rejected && rejected.statusCode === 401);
  assert.equal(client.authRejected, true);
  assert.equal(client.nextReconnectDelayMs(), AUTH_REJECTED_BACKOFF_MS);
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
    assert.equal(fs.existsSync(precious), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Package 11: Windows 11 classic right-click menu in Patron hive, Trusted Publishers signature verification, and user-writable path guard', async () => {
  const regCalls = [];
  const boot = createBootstrap({ run: async (f, a) => { regCalls.push([f, ...a]); return { ok: true, stdout: '', stderr: '' }; }, log: quiet });
  await boot.applyPatronPolicies('S-1-5-21-1-2-3-1001', {});
  assert.ok(regCalls.some((c) => c[1] === 'add' && c[2] === `HKU\\S-1-5-21-1-2-3-1001\\Software\\${CLASSIC_CTX_CLSID}` && c[7] === ''),
    'sets classic Windows 11 context menu CLSID in Patron hive only');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-pub-'));
  try {
    const { agent, client } = makeAgent({ cfg: { devMode: true } });
    // Unhashed dev app inside \Users\ must NOT auto-launch
    const unsafeDir = path.join(dir, 'Users', 'Patron');
    fs.mkdirSync(unsafeDir, { recursive: true });
    const fakeXampp = path.join(unsafeDir, 'xampp-control.exe');
    fs.writeFileSync(fakeXampp, 'evil');
    client.server = {
      approvedDevApps: [{ name: 'Unhashed User Path', path: fakeXampp, sha256: '' }],
      approvedPublishers: [{ name: 'Microsoft', cn: 'Microsoft Corporation' }],
    };
    assert.equal(agent.matchApprovedDevApp(fakeXampp, 'a'.repeat(64)), null, 'rejects unhashed user-writable dev app path');

    // Trusted Publishers: exact CN match + signed && trusted required
    const installer = path.join(dir, 'VSCodeSetup.exe');
    fs.writeFileSync(installer, 'signed-installer');
    const sha = crypto.createHash('sha256').update('signed-installer').digest('hex');

    // Spoofed CN / untrusted signature must fall through to server approval (not auto-launch)
    agent.inspectFile = async () => ({ ok: true, name: 'VSCodeSetup.exe', size: 16, sha256: sha, signed: true, trusted: false, publisher: 'CN=Microsoft Corporation' });
    let serverRequested = false;
    client.requestElevation = async () => { serverRequested = true; return { ok: true, id: 'req1', qrSvg: '<svg/>' }; };
    const rUntrusted = await agent.requestElevation({ kind: 'install', filePath: installer });
    assert.equal(rUntrusted.preApproved, undefined);
    assert.equal(serverRequested, true, 'untrusted signature must require staff approval');

    // Spoofed substring CN must be rejected even if trusted
    agent.inspectFile = async () => ({ ok: true, name: 'Fake.exe', size: 16, sha256: sha, signed: true, trusted: true, publisher: 'CN=Not Microsoft Corporation' });
    assert.equal(agent.matchApprovedPublisher(await agent.inspectFile(installer)), null);

    // Valid Windows-trusted signature matching CN auto-launches and emits audit
    agent.inspectFile = async () => ({ ok: true, name: 'VSCodeSetup.exe', size: 16, sha256: sha, signed: true, trusted: true, publisher: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond' });
    const rTrusted = await agent.requestElevation({ kind: 'install', filePath: installer });
    assert.equal(rTrusted.ok, true);
    assert.equal(rTrusted.preApproved, true);
    assert.equal(rTrusted.publisher, 'Microsoft');
    assert.ok(client.sent.some((m) => m.type === 'elevation_auto' && m.fileName === 'VSCodeSetup.exe'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
