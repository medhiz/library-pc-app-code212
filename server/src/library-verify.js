'use strict';
/**
 * Multi-method staff verification & student elevation/install approval engine:
 *   1. Per-PC Offline TOTP (RFC 6238, 30 s rotating 6-digit code, encrypted in pcs.totp_enc)
 *   2. Master Offline Staff Authenticator TOTP (single shared 30 s TOTP for all PCs, encrypted in settings.master_totp_enc)
 *   3. Online One-Time Staff Codes (single-use, 3 min expiry, tied to staff email)
 *   4. WebAuthn Passkeys per staff member (staff_passkeys)
 *   5. Live Elevation / Staff Verification Requests (dashboard + phone QR /verify/:id)
 *   6. Pre-Approved Dev Apps whitelist (e.g., XAMPP, VMware)
 */
const crypto = require('crypto');

const MIN = 60_000;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);

function toBase32(buf) {
  let bits = 0;
  let val = 0;
  let out = '';
  for (const byte of buf) {
    val = (val << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s step). */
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

function verifyTotp(secretBuf, code, timeMs = Date.now(), windowSteps = 1) {
  const c = String(code || '').trim();
  if (!/^\d{6}$/.test(c)) return false;
  for (let w = -windowSteps; w <= windowSteps; w++) {
    const expect = totpAt(secretBuf, timeMs + w * 30_000);
    if (crypto.timingSafeEqual(Buffer.from(c), Buffer.from(expect))) return true;
  }
  return false;
}

function buildOtpauthUri({ base32, issuer = 'code212', label = 'MasterStaff' }) {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?secret=${base32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

module.exports = function installVerify(Library, AppError) {
  Object.assign(Library.prototype, {
    // ------------------------------------------------------------ Per-PC Offline TOTP
    async ensurePcTotp(pcId) {
      const pc = await this.getPc(pcId);
      if (!pc) return null;
      if (pc.totp_enc) {
        try { return this.decryptPw(pc.totp_enc); } catch { /* regenerate if server secret rotated */ }
      }
      const hex = crypto.randomBytes(20).toString('hex');
      await this.db.run('UPDATE pcs SET totp_enc = ? WHERE id = ?', [this.encryptPw(hex), pcId]);
      return hex;
    },

    async revealPcTotp(pcId, actor) {
      const pc = await this.mustPc(pcId);
      const hex = await this.ensurePcTotp(pcId);
      const buf = Buffer.from(hex, 'hex');
      const t = this.now();
      const code = totpAt(buf, t);
      const validForSeconds = 30 - (Math.floor(t / 1000) % 30);
      await this.audit(actor, 'totp.view', pc.name);
      return { pcId: pc.id, pcName: pc.name, code, validForSeconds, base32: toBase32(buf) };
    },

    // ------------------------------------------------------------ Master Offline Staff Authenticator (All PCs)
    masterTotpHex() {
      if (!this.raw.master_totp_enc) return null;
      try {
        const hex = this.decryptPw(this.raw.master_totp_enc);
        return /^[a-f0-9]{40}$/i.test(hex) ? hex : null;
      } catch {
        return null;
      }
    },

    getMasterTotp(actor) {
      return this.locked(async () => {
        let hex = this.masterTotpHex();
        let created = false;
        if (!hex) {
          hex = crypto.randomBytes(20).toString('hex');
          const enc = this.encryptPw(hex);
          await this.db.run(
            'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
            ['master_totp_enc', enc]
          );
          this.raw.master_totp_enc = enc;
          created = true;
        }
        const buf = Buffer.from(hex, 'hex');
        const base32 = toBase32(buf);
        const issuer = 'code212';
        const label = 'MasterStaff';
        const otpauthUri = buildOtpauthUri({ base32, issuer, label });
        await this.audit(actor, 'totp.master_view', created ? 'initialized and viewed' : 'viewed');
        if (created) {
          for (const pc of await this.listPcs()) this.fire('pc', pc.id);
          this.fire('changed');
        }
        return { configured: true, base32, otpauthUri, issuer, label };
      });
    },

    rotateMasterTotp(actor) {
      return this.locked(async () => {
        const hex = crypto.randomBytes(20).toString('hex');
        const enc = this.encryptPw(hex);
        await this.db.run(
          'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
          ['master_totp_enc', enc]
        );
        this.raw.master_totp_enc = enc;
        const buf = Buffer.from(hex, 'hex');
        const base32 = toBase32(buf);
        const issuer = 'code212';
        const label = 'MasterStaff';
        const otpauthUri = buildOtpauthUri({ base32, issuer, label });
        await this.audit(actor, 'totp.master_rotate', 'rotated master offline authenticator secret');
        for (const pc of await this.listPcs()) this.fire('pc', pc.id);
        this.fire('changed');
        return { configured: true, base32, otpauthUri, issuer, label };
      });
    },

    // ------------------------------------------------------------ One-Time Staff Codes (Online)
    createOneTimeCode({ pcId = null, purpose = 'any', minutes = 3 } = {}, actor) {
      return this.locked(async () => {
        if (pcId) await this.mustPc(pcId);
        const p = ['staff', 'elevation', 'any'].includes(purpose) ? purpose : 'any';
        const mins = Math.min(15, Math.max(1, Math.round(Number(minutes) || 3)));
        const t = this.now();
        let code;
        for (let i = 0; i < 30; i++) {
          const c = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
          if (!await this.db.one('SELECT 1 FROM one_time_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?', [sha256(c), t])) {
            code = c;
            break;
          }
        }
        if (!code) throw new AppError('conflict', 'Could not create code, try again.');
        const expiresAt = t + mins * MIN;
        await this.db.run(
          'INSERT INTO one_time_codes(code_hash, pc_id, purpose, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
          [sha256(code), pcId || null, p, actor, t, expiresAt]
        );
        await this.audit(actor, 'otp.create', `${pcId || 'any PC'} (${p}, ${mins} min)`);
        return { code, pcId: pcId || null, purpose: p, expiresAt };
      });
    },

    consumeOneTimeCode(pcId, code, purpose = 'any') {
      return this.locked(async () => {
        const c = String(code || '').trim();
        if (!/^\d{6}$/.test(c)) return { ok: false, error: 'Enter a 6-digit staff code.' };
        const t = this.now();
        const row = await this.db.one(
          'SELECT * FROM one_time_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?',
          [sha256(c), t]
        );
        if (!row) return { ok: false, error: 'Invalid or expired one-time code.' };
        if (row.pc_id && row.pc_id !== pcId) return { ok: false, error: 'This code was issued for another computer.' };
        if (row.purpose !== 'any' && purpose !== 'any' && row.purpose !== purpose) {
          return { ok: false, error: `This code is only for ${row.purpose}.` };
        }
        await this.db.run('UPDATE one_time_codes SET used_at = ?, used_on = ? WHERE id = ?', [t, pcId, row.id]);
        await this.audit(row.created_by, 'otp.use', `${pcId} (${purpose})`);
        return { ok: true, by: row.created_by, purpose: row.purpose };
      });
    },

    // ------------------------------------------------------------ Staff Passkeys (WebAuthn)
    async listPasskeys(email) {
      const rows = await this.db.all(
        'SELECT id, email, label, alg, sign_count, created_at, last_used_at FROM staff_passkeys WHERE email = ? ORDER BY created_at DESC',
        [String(email).toLowerCase()]
      );
      return rows.map((r) => ({ id: r.id, label: r.label, alg: r.alg, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
    },

    getPasskey(id, email = null) {
      return email
        ? this.db.one('SELECT * FROM staff_passkeys WHERE id = ? AND email = ?', [String(id), String(email).toLowerCase()])
        : this.db.one('SELECT * FROM staff_passkeys WHERE id = ?', [String(id)]);
    },

    savePasskey({ id, email, label, publicKeyPem, alg, signCount }, actor) {
      return this.locked(async () => {
        const e = String(email).toLowerCase();
        const lbl = clean(label, 60) || 'Passkey';
        await this.db.run(
          `INSERT INTO staff_passkeys(id, email, label, public_key, alg, sign_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label`,
          [String(id), e, lbl, String(publicKeyPem), Number(alg), Number(signCount || 0), this.now()]
        );
        await this.audit(actor, 'passkey.register', `${e} (${lbl})`);
        return { id, label: lbl };
      });
    },

    touchPasskey(id, signCount) {
      return this.db.run('UPDATE staff_passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?', [Number(signCount), this.now(), String(id)]);
    },

    deletePasskey(id, email, actor) {
      return this.locked(async () => {
        const r = await this.db.run('DELETE FROM staff_passkeys WHERE id = ? AND email = ?', [String(id), String(email).toLowerCase()]);
        if (!r.rowCount) throw new AppError('not_found', 'Passkey not found.');
        await this.audit(actor, 'passkey.delete', String(email).toLowerCase());
      });
    },

    // ------------------------------------------------------------ Live Elevation & Staff Verification Requests
    verifyUrl(id) {
      return `${String(this.publicUrl || '').replace(/\/+$/, '')}/verify/${encodeURIComponent(id)}`;
    },

    elevationView(r, pc = null, user = null) {
      return {
        id: r.id,
        pcId: r.pc_id,
        pcName: (pc && pc.name) || r.pc_name || r.pc_id,
        zone: (pc && pc.location) || r.pc_zone || '',
        sessionId: r.session_id || null,
        user: (user || r.user_email)
          ? { id: r.user_id, email: (user && user.email) || r.user_email, name: (user && user.name) || r.user_name || '' }
          : null,
        kind: r.kind,
        filePath: r.file_path || '',
        fileName: r.file_name || '',
        fileSha256: r.file_sha256 || '',
        publisher: r.publisher || '',
        trusted: !!r.trusted,
        reason: r.reason || '',
        status: r.status,
        mode: r.decision_mode || '',
        minutes: r.decision_minutes || 0,
        keepApp: !!r.keep_app,
        decidedBy: r.decided_by || null,
        method: r.decision_method || '',
        note: r.decision_note || '',
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        decidedAt: r.decided_at || null,
        verifyUrl: this.verifyUrl(r.id),
      };
    },

    createElevationRequest(pcId, input = {}) {
      return this.locked(async () => {
        const pc = await this.mustPc(pcId);
        const t = this.now();
        const kind = ['install', 'dev_app', 'staff_unlock'].includes(input.kind) ? input.kind : 'install';
        await this.db.run(
          "UPDATE elevation_requests SET status = 'expired', decided_at = ? WHERE pc_id = ? AND status = 'pending'",
          [t, pcId]
        );
        const sess = await this.openSessionForPc(pcId);
        const user = sess && sess.user_id ? await this.getUser(sess.user_id) : null;
        const id = crypto.randomBytes(16).toString('base64url');
        const expiresAt = t + 5 * MIN;
        const sha = /^[a-f0-9]{64}$/i.test(String(input.fileSha256 || '')) ? String(input.fileSha256).toLowerCase() : '';
        await this.db.run(
          `INSERT INTO elevation_requests(
             id, pc_id, session_id, user_id, kind, file_path, file_name, file_sha256,
             publisher, trusted, reason, status, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          [
            id, pcId, sess ? sess.id : null, user ? user.id : null, kind,
            clean(input.filePath, 400), clean(input.fileName, 160), sha,
            clean(input.publisher, 200), input.trusted ? 1 : 0, clean(input.reason, 400), t, expiresAt,
          ]
        );
        const row = await this.db.one('SELECT * FROM elevation_requests WHERE id = ?', [id]);
        const view = this.elevationView(row, pc, user);
        await this.audit(
          user ? user.email : `${pcId} (pc)`,
          'elevation.request',
          `${pc.name}: ${kind}${view.fileName ? ` (${view.fileName})` : ''}${view.reason ? ` — ${view.reason}` : ''}`
        );
        this.fire('elevation-request', view);
        this.fire('changed');
        return view;
      });
    },

    async getElevationRequest(id) {
      const r = await this.db.one(
        `SELECT e.*, p.name pc_name, p.location pc_zone, u.email user_email, u.name user_name
         FROM elevation_requests e
         LEFT JOIN pcs p ON p.id = e.pc_id
         LEFT JOIN users u ON u.id = e.user_id
         WHERE e.id = ?`,
        [String(id || '')]
      );
      return r ? this.elevationView(r) : null;
    },

    async listElevationRequests({ status = 'pending', limit = 50 } = {}) {
      const t = this.now();
      await this.db.run("UPDATE elevation_requests SET status = 'expired', decided_at = ? WHERE status = 'pending' AND expires_at <= ?", [t, t]);
      const lim = Math.min(200, Math.max(1, Number(limit) || 50));
      const rows = await this.db.all(
        `SELECT e.*, p.name pc_name, p.location pc_zone, u.email user_email, u.name user_name
         FROM elevation_requests e
         LEFT JOIN pcs p ON p.id = e.pc_id
         LEFT JOIN users u ON u.id = e.user_id
         ${status ? 'WHERE e.status = ?' : ''}
         ORDER BY e.created_at DESC LIMIT ?`,
        status ? [status, lim] : [lim]
      );
      return rows.map((r) => this.elevationView(r));
    },

    decideElevationRequest(id, { decision, mode = 'run_file', minutes = 15, keepApp = false, note = '', method = 'dashboard' } = {}, actor) {
      return this.locked(async () => {
        const r = await this.db.one('SELECT * FROM elevation_requests WHERE id = ?', [String(id || '')]);
        if (!r) throw new AppError('not_found', 'Verification request not found.');
        const t = this.now();
        if (r.status !== 'pending') throw new AppError('conflict', `This request was already ${r.status}.`);
        if (r.expires_at <= t) {
          await this.db.run("UPDATE elevation_requests SET status = 'expired', decided_at = ? WHERE id = ?", [t, r.id]);
          throw new AppError('conflict', 'This verification request has expired.');
        }
        const ok = decision === 'approved';
        const status = ok ? 'approved' : 'denied';
        const m = ['run_file', 'temp_admin', 'maintenance', 'admin_switch'].includes(mode) ? mode : 'run_file';
        const mins = Math.min(240, Math.max(5, Math.round(Number(minutes) || 15)));
        const cleanNote = clean(note, 200);
        const cleanMethod = clean(method, 30) || 'dashboard';
        await this.db.run(
          `UPDATE elevation_requests
           SET status = ?, decision_mode = ?, decision_minutes = ?, keep_app = ?,
               decided_by = ?, decision_method = ?, decision_note = ?, decided_at = ?
           WHERE id = ?`,
          [status, m, mins, keepApp ? 1 : 0, actor, cleanMethod, cleanNote, t, r.id]
        );
        await this.audit(
          actor,
          ok ? 'elevation.approve' : 'elevation.deny',
          `${r.pc_id}: ${r.kind} ${r.file_name || ''} via ${cleanMethod} (${m})${cleanNote ? ` — ${cleanNote}` : ''}`.trim()
        );

        if (ok && m === 'maintenance') {
          await this.startMaintenance(r.pc_id, { minutes: mins, install: !!keepApp, by: `${cleanMethod} (${actor})` }, actor);
        } else if (ok && m === 'admin_switch') {
          await this.goToAdminAccount(r.pc_id, actor);
        } else {
          this.fire('command', r.pc_id, {
            type: 'elevation_decision',
            id: r.id,
            decision: status,
            mode: m,
            minutes: mins,
            keepApp: !!keepApp,
            filePath: r.file_path || '',
            fileSha256: r.file_sha256 || '',
            note: cleanNote,
            by: actor,
            method: cleanMethod,
          });
        }
        const view = await this.getElevationRequest(r.id);
        this.fire('elevation-updated', view);
        this.fire('changed');
        return view;
      });
    },

    // ------------------------------------------------------------ Pre-Approved Dev Apps (XAMPP, VMware, etc.)
    approvedDevApps() {
      try {
        const list = JSON.parse(this.raw.approved_dev_apps || '[]');
        return Array.isArray(list) ? list : [];
      } catch { return []; }
    },

    setApprovedDevApps(list, actor) {
      return this.locked(async () => {
        const out = [];
        for (const item of (Array.isArray(list) ? list : []).slice(0, 50)) {
          if (!item || typeof item !== 'object') continue;
          const name = clean(item.name, 60);
          const exePath = clean(item.path, 300);
          const sha = /^[a-f0-9]{64}$/i.test(String(item.sha256 || '').trim()) ? String(item.sha256).trim().toLowerCase() : '';
          if (!name || !/^[A-Za-z]:\\/.test(exePath)) continue;
          out.push({ name, path: exePath, sha256: sha });
        }
        const json = JSON.stringify(out);
        await this.db.run(
          'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
          ['approved_dev_apps', json]
        );
        this.raw.approved_dev_apps = json;
        await this.audit(actor, 'dev_apps.update', `${out.length} pre-approved app(s)`);
        for (const pc of await this.listPcs()) this.fire('pc', pc.id);
        this.fire('changed');
        return out;
      });
    },

    // ------------------------------------------------------------ Trusted Installer Publishers (Case B: signed official .exe/.msi)
    approvedPublishers() {
      try {
        const list = JSON.parse(this.raw.approved_publishers || '[]');
        return Array.isArray(list) ? list : [];
      } catch { return []; }
    },

    setApprovedPublishers(list, actor) {
      return this.locked(async () => {
        const out = [];
        const seen = new Set();
        for (const item of (Array.isArray(list) ? list : []).slice(0, 100)) {
          if (!item || typeof item !== 'object') continue;
          const name = clean(item.name, 60);
          const cn = clean(item.cn, 120);
          if (!name || !cn) continue;
          const key = cn.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ name, cn });
        }
        const json = JSON.stringify(out);
        await this.db.run(
          'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
          ['approved_publishers', json]
        );
        this.raw.approved_publishers = json;
        await this.audit(actor, 'trusted_publishers.update', `${out.length} trusted publisher(s)`);
        for (const pc of await this.listPcs()) this.fire('pc', pc.id);
        this.fire('changed');
        return out;
      });
    },

    auditAutoElevation(pcId, { fileName = '', publisher = '', fileSha256 = '' } = {}) {
      return this.locked(async () => {
        const pc = await this.db.get('SELECT name FROM pcs WHERE id = ?', [pcId]);
        await this.audit('auto:trusted_publisher', 'elevation.auto_publisher',
          `${pc ? pc.name : pcId}: ${clean(fileName, 120)} (${clean(publisher, 120)} · ${clean(fileSha256, 16)})`);
      });
    },
  });
};

// Standard university computer-lab dev tools (protected admin-owned install paths)
const PRESET_DEV_APPS = [
  { name: 'XAMPP Control Panel', path: 'C:\\xampp\\xampp-control.exe', sha256: '' },
  { name: 'VMware Workstation', path: 'C:\\Program Files (x86)\\VMware\\VMware Workstation\\vmware.exe', sha256: '' },
  { name: 'VMware Workstation (x64)', path: 'C:\\Program Files\\VMware\\VMware Workstation\\vmware.exe', sha256: '' },
  { name: 'VMware Player', path: 'C:\\Program Files (x86)\\VMware\\VMware Player\\vmplayer.exe', sha256: '' },
  { name: 'Oracle VM VirtualBox', path: 'C:\\Program Files\\Oracle\\VirtualBox\\VirtualBox.exe', sha256: '' },
  { name: 'Wireshark', path: 'C:\\Program Files\\Wireshark\\Wireshark.exe', sha256: '' },
  { name: 'Docker Desktop', path: 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe', sha256: '' },
  { name: 'Cisco Packet Tracer', path: 'C:\\Program Files\\Cisco Packet Tracer 8.2.2\\bin\\PacketTracer.exe', sha256: '' },
  { name: 'Arduino IDE', path: 'C:\\Program Files\\Arduino IDE\\Arduino IDE.exe', sha256: '' },
  { name: 'MySQL Workbench', path: 'C:\\Program Files\\MySQL\\MySQL Workbench 8.0 CE\\MySQLWorkbench.exe', sha256: '' },
  { name: 'pgAdmin 4', path: 'C:\\Program Files\\pgAdmin 4\\runtime\\pgAdmin4.exe', sha256: '' },
  { name: 'Git Bash', path: 'C:\\Program Files\\Git\\git-bash.exe', sha256: '' },
  { name: 'Visual Studio Code', path: 'C:\\Program Files\\Microsoft VS Code\\Code.exe', sha256: '' },
  { name: 'WinSCP', path: 'C:\\Program Files (x86)\\WinSCP\\WinSCP.exe', sha256: '' },
  { name: 'PuTTY', path: 'C:\\Program Files\\PuTTY\\putty.exe', sha256: '' },
];

// Official Windows-signed software publishers for student-downloaded installers (matched only when WinVerifyTrust passes)
const PRESET_TRUSTED_PUBLISHERS = [
  { name: 'Microsoft (VS Code, .NET, SQL tools)', cn: 'Microsoft Corporation' },
  { name: 'Oracle America (VirtualBox, Java, MySQL)', cn: 'Oracle America, Inc.' },
  { name: 'Oracle Corporation', cn: 'Oracle Corporation' },
  { name: 'VMware (Workstation, Player)', cn: 'VMware, Inc.' },
  { name: 'Wireshark Foundation (Wireshark, Npcap)', cn: 'Wireshark Foundation' },
  { name: 'Docker Inc (Docker Desktop)', cn: 'Docker Inc' },
  { name: 'Python Software Foundation', cn: 'Python Software Foundation' },
  { name: 'OpenJS Foundation (Node.js)', cn: 'OpenJS Foundation' },
  { name: 'Git for Windows', cn: 'Git Development Community' },
  { name: 'Arduino SA (Arduino IDE & drivers)', cn: 'ARDUINO SA' },
  { name: 'EnterpriseDB (PostgreSQL, pgAdmin)', cn: 'EnterpriseDB Corporation' },
  { name: 'Cisco Systems (Packet Tracer)', cn: 'Cisco Systems, Inc.' },
  { name: 'JetBrains (IntelliJ, PyCharm, CLion)', cn: 'JetBrains s.r.o.' },
  { name: '7-Zip (Igor Pavlov)', cn: 'Igor Pavlov' },
  { name: 'PuTTY (Simon Tatham)', cn: 'Simon Tatham' },
  { name: 'VideoLAN (VLC)', cn: 'VideoLAN' },
];

module.exports.totpAt = totpAt;
module.exports.verifyTotp = verifyTotp;
module.exports.toBase32 = toBase32;
module.exports.buildOtpauthUri = buildOtpauthUri;
module.exports.PRESET_DEV_APPS = PRESET_DEV_APPS;
module.exports.PRESET_TRUSTED_PUBLISHERS = PRESET_TRUSTED_PUBLISHERS;
