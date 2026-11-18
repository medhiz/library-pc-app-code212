'use strict';
/**
 * Staff password for maintenance mode. Stored only as a salted PBKDF2-SHA256 hash:
 *   "pbkdf2-sha256$<iterations>$<salt base64>$<hash base64>"
 * (deploy/setup-pc.ps1 and tools/hash-password.js produce this format.)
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

module.exports = { hashPassword, verifyPassword, AttemptLimiter };
