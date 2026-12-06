'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const WebSocket = require('ws');
const { createApp } = require('../src/app');
const { buildConfig } = require('../src/config');
const { verifyTotp } = require('../src/library-verify');

// Minimal CBOR encoder for building real WebAuthn ES256 attestation objects in tests.
function cborHead(major, n) {
  const m = major << 5;
  if (n < 24) return Buffer.from([m | n]);
  if (n < 256) return Buffer.from([m | 24, n]);
  const b = Buffer.alloc(3); b[0] = m | 25; b.writeUInt16BE(n, 1); return b;
}
function cborEncode(v) {
  if (typeof v === 'number') return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([cborHead(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v, 'utf8'); return Buffer.concat([cborHead(3, b.length), b]); }
  if (v instanceof Map) {
    const parts = [cborHead(5, v.size)];
    for (const [k, val] of v.entries()) parts.push(cborEncode(k), cborEncode(val));
    return Buffer.concat(parts);
  }
  throw new Error('unsupported test CBOR type');
}

function makeFakePasskey(rpId) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credId = crypto.randomBytes(16);
  const cose = new Map([
    [1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(jwk.x, 'base64url')],
    [-3, Buffer.from(jwk.y, 'base64url')],
  ]);
  const rpHash = crypto.createHash('sha256').update(rpId).digest();
  let counter = 1;

  function makeAttestation(challenge, origin) {
    const flags = Buffer.from([0x45]); // UP + UV + AT
    const cnt = Buffer.alloc(4); cnt.writeUInt32BE(counter, 0);
    const aaguid = Buffer.alloc(16, 0);
    const idLen = Buffer.alloc(2); idLen.writeUInt16BE(credId.length, 0);
    const authData = Buffer.concat([rpHash, flags, cnt, aaguid, idLen, credId, cborEncode(cose)]);
    const attObj = cborEncode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin })).toString('base64url');
    return { id: credId.toString('base64url'), response: { clientDataJSON, attestationObject: attObj.toString('base64url') } };
  }

  function makeAssertion(challenge, origin, { signCount = ++counter, tamperSig = false } = {}) {
    const flags = Buffer.from([0x05]); // UP + UV
    const cnt = Buffer.alloc(4); cnt.writeUInt32BE(signCount, 0);
    const authData = Buffer.concat([rpHash, flags, cnt]);
    const clientDataRaw = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
    const signedData = Buffer.concat([authData, crypto.createHash('sha256').update(clientDataRaw).digest()]);
    const sig = Buffer.from(crypto.sign('sha256', signedData, privateKey));
    if (tamperSig) sig[sig.length - 1] ^= 0xff;
    return {
      id: credId.toString('base64url'),
      response: {
        clientDataJSON: clientDataRaw.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: sig.toString('base64url'),
      },
    };
  }
  return { credId: credId.toString('base64url'), makeAttestation, makeAssertion };
}

async function startTestServer() {
  let clock = Date.UTC(2026, 10, 17, 12, 0, 0);
  const cfg = buildConfig({
    NODE_ENV: 'test',
    DEV_LOGIN: '1',
    ADMIN_EMAILS: 'super@code212.local',
    SESSION_SECRET: 'test-secret-test-secret-test-secret-1234',
    PUBLIC_URL: 'http://127.0.0.1:8080',
  });
  const ctx = await createApp(cfg, { databaseUrl: 'pglite:memory', now: () => clock });
  await new Promise((r) => ctx.server.listen(0, '127.0.0.1', r));
  const { port } = ctx.server.address();
  const base = `http://127.0.0.1:${port}`;
  cfg.publicUrl = base;
  ctx.library.publicUrl = base;

  async function loginAs(email, name = 'User') {
    const r = await fetch(`${base}/auth/dev`, {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `email=${encodeURIComponent(email)}&name=${encodeURIComponent(name)}&next=/admin/`,
    });
    return (r.headers.get('set-cookie') || '').split(';')[0];
  }
  async function api(cookie, method, url, body) {
    const r = await fetch(`${base}${url}`, {
      method,
      headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }
  return { ...ctx, base, port, loginAs, api, advance: (ms) => { clock += ms; } };
}

function waitMsg(ws, predicate, ms = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS message timeout')), ms);
    const onMsg = (raw) => {
      const m = JSON.parse(raw.toString());
      if (predicate(m)) { clearTimeout(t); ws.off('message', onMsg); resolve(m); }
    };
    ws.on('message', onMsg);
  });
}

test('V1 Verification Engine: WebAuthn Passkeys, Per-PC TOTP, One-Time Codes, Elevations, Dev Apps, and WS Security', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const superCookie = await srv.loginAs('super@code212.local', 'Super Admin');
  await srv.library.addPcs([{ id: 'PC-001', number: 1, name: 'Lab-01', location: 'Room A' }], 'super@code212.local');
  const pcToken = await srv.library.issueDeviceToken('PC-001', 'super@code212.local');

  // 1. Per-PC Offline TOTP
  const totpRes = await srv.api(superCookie, 'GET', '/api/admin/pcs/PC-001/totp');
  assert.equal(totpRes.status, 200);
  assert.match(totpRes.body.code, /^\d{6}$/);
  assert.ok(totpRes.body.base32.length >= 16);
  const st = await srv.library.clientState('PC-001');
  assert.ok(verifyTotp(Buffer.from(st.totpSecret, 'hex'), totpRes.body.code, srv.library.now()), 'TOTP matches PC secret');
  assert.equal(verifyTotp(Buffer.from(st.totpSecret, 'hex'), '000000', srv.library.now(), 0) && totpRes.body.code !== '000000', false);

  // 2. Pre-Approved Dev Apps whitelist (XAMPP / VMware)
  const devSave = await srv.api(superCookie, 'PUT', '/api/admin/dev-apps', {
    apps: [
      { name: 'XAMPP Control', path: 'C:\\xampp\\xampp-control.exe', sha256: 'a'.repeat(64) },
      { name: 'Bad Relative', path: '..\\evil.exe' },
    ],
  });
  assert.equal(devSave.status, 200);
  assert.equal(devSave.body.length, 1);
  assert.equal(devSave.body[0].name, 'XAMPP Control');
  assert.equal((await srv.library.clientState('PC-001')).approvedDevApps.length, 1);

  // 2b. University lab presets & Trusted Installer Publishers
  const presets = await srv.api(superCookie, 'GET', '/api/admin/dev-apps/presets');
  assert.equal(presets.status, 200);
  assert.ok(presets.body.devApps.length >= 10 && presets.body.publishers.length >= 10);

  const pubSave = await srv.api(superCookie, 'PUT', '/api/admin/trusted-publishers', {
    publishers: [{ name: 'Microsoft', cn: 'Microsoft Corporation' }, { name: 'Dup', cn: 'microsoft corporation' }],
  });
  assert.equal(pubSave.status, 200);
  assert.equal(pubSave.body.length, 1);
  assert.equal((await srv.library.clientState('PC-001')).approvedPublishers.length, 1);

  // 3. Connect PC WebSocket and Admin WebSocket
  const pcWs = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/pc`, { headers: { Authorization: `Bearer ${pcToken}` } });
  await new Promise((r) => pcWs.once('open', r));
  pcWs.send(JSON.stringify({ type: 'hello', pcId: 'PC-001', number: 1, name: 'Lab-01', version: '1.25.1' }));
  await waitMsg(pcWs, (m) => m.type === 'state');

  const adminWs = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/admin`, { headers: { cookie: superCookie, origin: srv.base } });
  const snapP = waitMsg(adminWs, (m) => m.type === 'snapshot');
  await new Promise((r) => adminWs.once('open', r));
  await snapP;
  t.after(() => { pcWs.close(); adminWs.close(); });

  // 4. Online One-Time Staff Code: single-use, PC-scoped, purpose-checked
  const otpRes = await srv.api(superCookie, 'POST', '/api/admin/otp', { pcId: 'PC-001', purpose: 'elevation', minutes: 3 });
  assert.equal(otpRes.status, 200);
  assert.match(otpRes.body.code, /^\d{6}$/);

  const wrongPurposeP = waitMsg(pcWs, (m) => m.type === 'otp_result' && m.reqId === 'o1');
  pcWs.send(JSON.stringify({ type: 'otp_verify', reqId: 'o1', code: otpRes.body.code, purpose: 'staff' }));
  assert.equal((await wrongPurposeP).ok, false, 'purpose mismatch rejected');

  const goodOtpP = waitMsg(pcWs, (m) => m.type === 'otp_result' && m.reqId === 'o2');
  pcWs.send(JSON.stringify({ type: 'otp_verify', reqId: 'o2', code: otpRes.body.code, purpose: 'elevation' }));
  const goodOtp = await goodOtpP;
  assert.equal(goodOtp.ok, true);
  assert.equal(goodOtp.by, 'super@code212.local');

  const replayP = waitMsg(pcWs, (m) => m.type === 'otp_result' && m.reqId === 'o3');
  pcWs.send(JSON.stringify({ type: 'otp_verify', reqId: 'o3', code: otpRes.body.code, purpose: 'elevation' }));
  assert.equal((await replayP).ok, false, 'reused OTP rejected');

  // 5. WebAuthn Passkey registration + Passkey-verified Elevation approval + clone/tamper rejection
  const passkey = makeFakePasskey('127.0.0.1');
  const regOpts = await srv.api(superCookie, 'POST', '/api/admin/passkeys/register/options');
  assert.equal(regOpts.status, 200);
  const att = passkey.makeAttestation(regOpts.body.challenge, srv.base);
  const regVerify = await srv.api(superCookie, 'POST', '/api/admin/passkeys/register/verify', { label: 'My Phone', response: att.response });
  assert.equal(regVerify.status, 200);
  assert.equal(regVerify.body.id, passkey.credId);

  // PC requests elevation -> dashboard gets live notification -> super admin approves with Passkey
  const elevCreatedP = waitMsg(pcWs, (m) => m.type === 'elevation_created' && m.reqId === 'e1');
  const adminGotReqP = waitMsg(adminWs, (m) => m.type === 'elevation_request');
  pcWs.send(JSON.stringify({
    type: 'elevation_request', reqId: 'e1', kind: 'install',
    fileName: 'vscode-setup.exe', filePath: 'C:\\Users\\Patron\\Downloads\\vscode-setup.exe',
    fileSha256: 'b'.repeat(64), publisher: 'Microsoft Corporation', trusted: true, reason: 'Need VS Code',
  }));
  const elevCreated = await elevCreatedP;
  const adminGotReq = await adminGotReqP;
  assert.ok(elevCreated.id && elevCreated.qrSvg.includes('<svg'));
  assert.equal(adminGotReq.data.fileName, 'vscode-setup.exe');

  // Tampered signature must fail
  const authOptsBad = await srv.api(superCookie, 'POST', `/api/admin/elevations/${elevCreated.id}/passkey/options`);
  const tampered = passkey.makeAssertion(authOptsBad.body.challenge, srv.base, { signCount: 2, tamperSig: true });
  const badDecide = await srv.api(superCookie, 'POST', `/api/admin/elevations/${elevCreated.id}/decide`, {
    decision: 'approved', mode: 'run_file', passkeyResponse: tampered,
  });
  assert.equal(badDecide.status, 403, 'tampered passkey signature rejected');

  // Valid Passkey approval succeeds and delivers command to PC
  const authOpts = await srv.api(superCookie, 'POST', `/api/admin/elevations/${elevCreated.id}/passkey/options`);
  const assertion = passkey.makeAssertion(authOpts.body.challenge, srv.base, { signCount: 2 });
  const pcDecisionP = waitMsg(pcWs, (m) => m.type === 'elevation_decision' && m.id === elevCreated.id);
  const decideRes = await srv.api(superCookie, 'POST', `/api/admin/elevations/${elevCreated.id}/decide`, {
    decision: 'approved', mode: 'run_file', keepApp: false, passkeyResponse: assertion,
  });
  assert.equal(decideRes.status, 200);
  assert.equal(decideRes.body.method, 'passkey');
  const pcDecision = await pcDecisionP;
  assert.equal(pcDecision.decision, 'approved');
  assert.equal(pcDecision.mode, 'run_file');
  assert.equal(pcDecision.method, 'passkey');

  // Cloned signCount (<= 2) on a second request must fail
  const ev2 = await srv.library.createElevationRequest('PC-001', { kind: 'dev_app', reason: 'XAMPP' });
  const authOpts2 = await srv.api(superCookie, 'POST', `/api/admin/elevations/${ev2.id}/passkey/options`);
  const cloned = passkey.makeAssertion(authOpts2.body.challenge, srv.base, { signCount: 2 });
  const cloneRes = await srv.api(superCookie, 'POST', `/api/admin/elevations/${ev2.id}/decide`, {
    decision: 'approved', mode: 'temp_admin', passkeyResponse: cloned,
  });
  assert.equal(cloneRes.status, 403, 'non-advancing signCount rejected as cloned key');

  // 6. WebSocket Origin check + RBAC + revoked admin disconnect
  const evilWsStatus = await new Promise((resolve) => {
    const w = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/admin`, { headers: { cookie: superCookie, origin: 'https://evil.example' } });
    w.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    w.on('open', () => { w.close(); resolve(200); });
  });
  assert.equal(evilWsStatus, 403, 'cross-site WebSocket Origin rejected');

  // Admin without elevation permission cannot generate OTP or reveal TOTP
  await srv.library.saveStaff({ email: 'viewer@code212.local', role: 'admin', permissions: [] }, 'super@code212.local');
  const viewerCookie = await srv.loginAs('viewer@code212.local', 'Viewer');
  assert.equal((await srv.api(viewerCookie, 'POST', '/api/admin/otp', {})).status, 403);
  assert.equal((await srv.api(viewerCookie, 'GET', '/api/admin/pcs/PC-001/totp')).status, 403);

  // Removing viewer disconnects their open /ws/admin socket immediately
  const viewerWs = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/admin`, { headers: { cookie: viewerCookie, origin: srv.base } });
  await new Promise((r) => viewerWs.once('open', r));
  const viewerClosed = new Promise((r) => viewerWs.once('close', (code) => r(code)));
  await srv.library.removeStaff('viewer@code212.local', 'super@code212.local');
  viewerWs.send(JSON.stringify({ type: 'remote_stop', pcId: 'PC-001' }));
  assert.equal(await viewerClosed, 4003, 'removed staff WS closed immediately');
});
