'use strict';
/**
 * Self-update: download the newest installer the server offers and install it silently (msiexec /i),
 * which upgrades Library PC in place (the WiX MajorUpgrade) and restarts the service on the new version.
 * Only done by the SYSTEM service, on Windows, while the PC is free (no session / maintenance / exam).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** Compare "x.y.z" -> -1 / 0 / 1. */
function cmpVersion(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d < 0 ? -1 : 1; }
  return 0;
}

/** "1.14.0 (service)" -> "1.14.0", or null. */
function parseVersion(v) {
  const m = String(v || '').match(/\d+\.\d+\.\d+/);
  return m ? m[0] : null;
}

function downloadTo(url, dest, { ca } = {}) {
  return new Promise((resolve, reject) => {
    const mod = String(url).startsWith('https') ? require('https') : require('http');
    const file = fs.createWriteStream(dest);
    const fail = (e) => { file.close(); fs.rm(dest, { force: true }, () => {}); reject(e); };
    const req = mod.get(url, { ca: ca || undefined }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return fail(new Error(`HTTP ${res.statusCode}`)); }
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve()));
      file.on('error', fail);
    });
    req.on('error', fail);
    req.setTimeout(10 * 60_000, () => req.destroy(new Error('download timed out')));
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/** Download the installer (verifying its SHA-256) and launch the silent upgrade. */
async function runUpdate(update, { dir, ca, log = console, spawn = require('child_process').spawn } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `LibraryPC-${parseVersion(update.version) || 'new'}.msi`);
  log.info(`[update] downloading ${update.version}`);
  await downloadTo(update.url, dest, { ca });
  const got = await sha256File(dest);
  if (update.sha256 && got.toLowerCase() !== String(update.sha256).toLowerCase()) {
    fs.rmSync(dest, { force: true });
    throw new Error('installer checksum did not match – not installing');
  }
  log.warn(`[update] installing ${update.version} (the service will restart)`);
  spawn('msiexec.exe', ['/i', dest, '/qn', '/norestart', '/l*v', path.join(dir, 'msi.log')], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
}

module.exports = { cmpVersion, parseVersion, runUpdate, downloadTo, sha256File };
