'use strict';
/**
 * Simulate many library PCs (uses the real client core) – for demos and load tests.
 *   node tools/simulate-pcs.js [count=200] [serverUrl=http://localhost:8080] [enrollmentCode]
 * Each virtual PC enrolls with the code and gets its own device token (cached in data/sim-tokens.json).
 * Without a code, and if the server runs with DEV_LOGIN=1, the simulator creates one itself.
 */
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { PcClient } = require('../../client/src/core');

const count = Number(process.argv[2] || 200);
const serverUrl = (process.argv[3] || process.env.SERVER_URL || 'http://localhost:8080').replace(/\/+$/, '');
let code = process.argv[4] || process.env.ENROLLMENT_CODE || '';
const cacheFile = path.join(__dirname, '..', 'data', 'sim-tokens.json');

async function devEnrollmentCode() {
  const r = await fetch(`${serverUrl}/auth/dev`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=simulator@library.local&name=Simulator&next=/r' });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  const c = await fetch(`${serverUrl}/api/admin/enrollment-codes`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ hours: 1, maxUses: count + 10 }) });
  if (!c.ok) throw new Error('Pass an enrollment code (dashboard > PCs > Enroll PCs), or run the server with DEV_LOGIN=1.');
  return (await c.json()).code;
}

(async () => {
  let tokens = {};
  try { tokens = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* none yet */ }
  const missing = [];
  for (let n = 1; n <= count; n++) if (!tokens[n]) missing.push(n);
  if (missing.length) {
    if (!code) code = await devEnrollmentCode();
    for (const n of missing) {
      const r = await fetch(`${serverUrl}/api/devices/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, pcNumber: n }) });
      const body = await r.json();
      if (!r.ok) throw new Error(`Enrolling PC ${n} failed: ${body.message}`);
      tokens[n] = body.deviceToken;
    }
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(tokens));
  }

  const clients = [];
  for (let n = 1; n <= count; n++) {
    const c = new PcClient({ serverUrl, deviceToken: tokens[n], pcNumber: n, pcId: `PC-${String(n).padStart(3, '0')}`, pcName: `PC ${n}` }, { WebSocket, version: 'simulator' });
    c.on('session-start', (s) => console.log(`#${n} unlocked for ${s.displayName}`));
    c.on('warning', (m) => console.log(`#${n} warning: ${m} min left`));
    c.on('message', (t) => console.log(`#${n} staff message: ${t}`));
    c.on('session-end', ({ reason }) => console.log(`#${n} session ended (${reason}) – logging off & wiping`));
    setTimeout(() => c.start(), n * 15); // stagger like a real morning boot
    clients.push(c);
  }
  console.log(`Simulating ${count} PCs against ${serverUrl}`);
  process.on('SIGINT', () => { clients.forEach((c) => c.stop()); process.exit(0); });
})().catch((e) => { console.error(e.message); process.exit(1); });
