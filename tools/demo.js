#!/usr/bin/env node
'use strict';
/*
 * Safe windowed demo — run the whole system on your own machine without locking it:
 *
 *     node tools/demo.js
 *
 * It (1) starts the server in dev mode (in-memory database, Google sign-in replaced by a simple form),
 * (2) enrolls one virtual PC and writes its token to client/config.demo.json, and (3) opens the PC's
 * lock screen in a normal window (devMode: no kiosk, no lockdown, no wipe).
 *
 * Then open http://localhost:8080/admin/ , sign in with any name, and drive the PC from the dashboard
 * (reserve it, send a show, set the lock background, type the guest/admin code in the window's Staff box…).
 * Press Ctrl+C here to stop everything. Nothing on your computer is changed.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SERVER_DIR = path.join(ROOT, 'server');
const CLIENT_DIR = path.join(ROOT, 'client');
const PORT = Number(process.env.PORT) || 8080;
const BASE = `http://localhost:${PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let serverProc = null;
let electronProc = null;
let stopping = false;

function killTree(proc) {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  if (process.platform === 'win32' && proc.pid) {
    try { spawn('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { stdio: 'ignore' }); return; } catch { /* fall through */ }
  }
  try { proc.kill(); } catch { /* gone */ }
}
function stopAll(code = 0) {
  if (stopping) return;
  stopping = true;
  killTree(electronProc);
  killTree(serverProc);
  setTimeout(() => process.exit(code), 500);
}
process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));

async function serverUp() {
  try { const r = await fetch(`${BASE}/`, { redirect: 'manual' }); return r.status > 0; } catch { return false; }
}

async function startServer() {
  if (await serverUp()) { console.log(`[demo] reusing the server already on ${BASE}`); return false; }
  console.log('[demo] starting the server (dev mode, in-memory database)…');
  serverProc = spawn(process.execPath, ['src/index.js'], {
    cwd: SERVER_DIR,
    env: { ...process.env, DEV_LOGIN: '1', DATABASE_URL: 'pglite:memory', PORT: String(PORT), SESSION_SECRET: 'demo-only-secret-demo-only-secret-123' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  serverProc.on('exit', (c) => { if (!stopping) { console.error(`[demo] server exited (${c})`); stopAll(1); } });
  for (let i = 0; i < 60; i++) { if (await serverUp()) return true; await wait(500); }
  throw new Error('the server did not come up on ' + BASE);
}

async function enrollOnePc() {
  // Sign in to the dev form (becomes a super admin), make an enrollment code, enroll one PC.
  const login = await fetch(`${BASE}/auth/dev`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=demo@code212.ma&name=Demo&next=/r' });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  if (!cookie) throw new Error('could not sign in to the dev server');
  const codeRes = await fetch(`${BASE}/api/admin/enrollment-codes`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ hours: 24, maxUses: 20 }) });
  if (!codeRes.ok) throw new Error('could not create an enrollment code');
  const { code } = await codeRes.json();
  for (const n of [201, 202, 203, 204, 205]) {
    const r = await fetch(`${BASE}/api/devices/enroll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, pcNumber: n, pcName: `Demo PC ${n}` }) });
    const body = await r.json().catch(() => ({}));
    if (r.ok && body.deviceToken) return { token: body.deviceToken, number: n }; // enrolling with a code is auto-approved
  }
  throw new Error('could not enroll a demo PC');
}

function writeDemoConfig(token, number) {
  const base = JSON.parse(fs.readFileSync(path.join(CLIENT_DIR, 'config.dev.json'), 'utf8'));
  const cfg = { ...base, serverUrl: BASE, deviceToken: token, pcNumber: number, pcName: `Demo PC ${number}`, devMode: true, wipe: { enabled: false } };
  const out = path.join(CLIENT_DIR, 'config.demo.json');
  fs.writeFileSync(out, JSON.stringify(cfg, null, 2));
  return out;
}

function startElectron() {
  // The electron npm package exports the path to electron.exe when required outside Electron.
  // Spawning the exe directly (no shell) means Ctrl+C here cleanly closes the window too.
  const electronExe = require(path.join(CLIENT_DIR, 'node_modules', 'electron'));
  console.log('[demo] opening the PC window (devMode: windowed, no lockdown)…');
  electronProc = spawn(electronExe, ['.', '--config=config.demo.json'], { cwd: CLIENT_DIR, stdio: 'inherit' });
  electronProc.on('exit', () => { if (!stopping) { console.log('[demo] window closed — stopping.'); stopAll(0); } });
}

(async () => {
  try {
    await startServer();
    const { token, number } = await enrollOnePc();
    writeDemoConfig(token, number);
    startElectron();
    console.log('\n[demo] Ready.');
    console.log(`[demo]   Dashboard : ${BASE}/admin/   (sign in with any name)`);
    console.log(`[demo]   PC window : "Demo PC ${number}" is open; reserve it from the dashboard to see it react.`);
    console.log('[demo] Press Ctrl+C to stop everything.\n');
  } catch (e) {
    console.error('[demo] failed:', e.message);
    stopAll(1);
  }
})();
