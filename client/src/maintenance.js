'use strict';
/**
 * Staff password & offline per-PC TOTP verification.
 *   - Password hash format: "pbkdf2-sha256$<iterations>$<salt base64>$<hash base64>"
 *   - Offline TOTP: RFC 6238 (SHA-1, 6 digits, 30 s step), secret synced as hex from server
 *     and stored only in %ProgramData%\LibraryPC\state\ (SYSTEM + Administrators only).
 */
const crypto = require('crypto');

function hashPassword(password, iterations = 200_000) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(String(password), salt, iterations, 32, 'sha256');
  return `pbkdf2-sha256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
  const iterations = parseInt(parts[1], 10);
  if (!(iterations >= 10_000 && iterations <= 10_000_000)) return false;
  const salt = Buffer.from(parts[2], 'base64');
  const expect = Buffer.from(parts[3], 'base64');
  const got = crypto.pbkdf2Sync(String(password), salt, iterations, expect.length, 'sha256');
  return got.length === expect.length && crypto.timingSafeEqual(got, expect);
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s step) — matches server/src/library-verify.js. */
function totpAt(secretBuf, timeMs = Date.now(), stepSec = 30) {
  const counter = BigInt(Math.floor(timeMs / 1000 / stepSec));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const h = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24)
    | ((h[off + 1] & 0xff) << 16)
    | ((h[off + 2] & 0xff) << 8)
    | (h[off + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, '0');
}

function verifyTotp(secretHex, code, timeMs = Date.now(), windowSteps = 1) {
  if (!/^[a-f0-9]{32,128}$/i.test(String(secretHex || ''))) return false;
  const c = String(code || '').trim();
  if (!/^\d{6}$/.test(c)) return false;
  const buf = Buffer.from(secretHex, 'hex');
  for (let w = -windowSteps; w <= windowSteps; w++) {
    const expect = totpAt(buf, timeMs + w * 30_000);
    if (crypto.timingSafeEqual(Buffer.from(c), Buffer.from(expect))) return true;
  }
  return false;
}

/** 5 wrong attempts -> locked 5 min, doubling each time (max 1 h). */
class AttemptLimiter {
  constructor({ maxFails = 5, baseLockMs = 5 * 60_000, now = () => Date.now() } = {}) {
    Object.assign(this, { maxFails, baseLockMs, now, fails: 0, lockedUntil: 0, lockouts: 0 });
  }
  lockedForMs() { return Math.max(0, this.lockedUntil - this.now()); }
  fail() {
    this.fails++;
    if (this.fails >= this.maxFails) {
      this.fails = 0;
      this.lockouts++;
      this.lockedUntil = this.now() + Math.min(3600_000, this.baseLockMs * 2 ** (this.lockouts - 1));
    }
  }
  success() { this.fails = 0; this.lockouts = 0; this.lockedUntil = 0; }
}

module.exports = { hashPassword, verifyPassword, AttemptLimiter, totpAt, verifyTotp };
