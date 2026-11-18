'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Config lookup order:
 *   1. --config=<path> on the command line
 *   2. %ProgramData%\LibraryPC\config.json   (normal install; readable by the patron, not writable)
 *   3. config.json next to the executable / project folder
 * Secrets (deviceToken, staffPasswordHash) live in secrets.json in the same folder, readable only by
 * SYSTEM and Administrators. The service reads both; the lock UI (running as the patron) cannot read
 * secrets.json and doesn't need it.
 */
function findConfigFile(argv, appDir) {
  const arg = argv.find((a) => a.startsWith('--config='));
  const candidates = [
    arg && arg.slice('--config='.length),
    process.env.ProgramData && path.join(process.env.ProgramData, 'LibraryPC', 'config.json'),
    path.join(path.dirname(process.execPath), 'config.json'),
    path.join(appDir, 'config.json'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));

/** opts.allowNoToken: a new PC without a device token yet (it shows the setup QR) – c.needsSetup is set. */
function loadConfig(argv, appDir, opts = {}) {
  const file = findConfigFile(argv, appDir);
  if (!file) throw new Error('config.json not found. Copy config.example.json to %ProgramData%\\LibraryPC\\config.json and edit it.');
  const c = readJson(file);
  const secrets = path.join(path.dirname(file), 'secrets.json');
  try { Object.assign(c, readJson(secrets)); } catch { /* not present, or not readable by this account */ }

  // The lock UI in service mode never talks to the server itself.
  const uiOnly = argv.includes('--from-service');
  const errors = [];
  if (!/^https?:\/\//.test(c.serverUrl || '')) errors.push('serverUrl');
  // All traffic must be HTTPS/WSS; plain http:// is only accepted in devMode.
  else if (!c.serverUrl.startsWith('https://') && !c.devMode) errors.push('serverUrl must start with https:// (plain http is only allowed with devMode)');
  if (!c.deviceToken && !uiOnly) {
    if (opts.allowNoToken) c.needsSetup = true;
    else errors.push('deviceToken (in secrets.json – setup-pc.ps1 obtains it with an enrollment code)');
  }
  if (c.needsSetup && !c.pcNumber && !/(\d+)\s*$/.test(os.hostname())) { c.pcNumber = 0; c.pcId = 'NEW'; c.pcName = 'New computer'; }
  if (c.caFile) { try { c.ca = fs.readFileSync(c.caFile); } catch (e) { errors.push(`caFile (${e.message})`); } }
  // pcId/pcNumber may be derived from the Windows computer name, e.g. "LIB-PC-047" -> 47.
  if (!c.pcNumber) {
    const m = os.hostname().match(/(\d+)\s*$/);
    if (m) c.pcNumber = parseInt(m[1], 10);
  }
  if (!c.pcNumber && !c.needsSetup) errors.push('pcNumber (or a computer name ending in a number)');
  if (!c.pcId && c.pcNumber) c.pcId = `PC-${String(c.pcNumber).padStart(3, '0')}`;
  if (!c.pcName) c.pcName = `PC ${c.pcNumber}`;
  if (errors.length) throw new Error(`config.json (${file}) is missing: ${errors.join(', ')}`);
  c.stateDir = c.stateDir || (process.env.ProgramData ? path.join(process.env.ProgramData, 'LibraryPC', 'state') : path.join(os.tmpdir(), 'LibraryPC'));
  c.endAction = c.endAction || 'logoff';
  c.wipe = { enabled: true, ...(c.wipe || {}) };
  c.file = file;
  return c;
}

module.exports = { loadConfig };
