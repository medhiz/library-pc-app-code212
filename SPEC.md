# SPEC.md — Library PC Session Management & Multi-Method Verification System (`code212`)

## 1. Product Overview & Context

`library-pc-app` (branded **code212**) manages ~200 Windows 10/11 (x64) university computer-lab PCs (replacing Libki).

* **Core Patron Flow (Existing):** Patrons scan an entrance QR (`/r`) or PC QR (`/p/:pcId`), sign in via Google OAuth 2.0, receive an assigned PC and a 6-digit code, unlock the PC, see an always-on-top session timer, and are automatically logged off and wiped when the session ends.
* **Environment Roadmap:**
  * **Today:** Standalone workgroup Windows PCs (no Active Directory yet).
  * **Later:** Active Directory (AD) domain-joined PCs with **Microsoft Windows LAPS** and AppLocker/GPO.
  * Every security feature must work 100% standalone today and seamlessly transition to AD + Windows LAPS later without rewrites.

### Primary Goals Added on `feat/security-verification`
1. **Student Elevation & App Install Verification Window:**
   * Instead of Windows silently blocking students (standard non-admin `Patron` account) or exposing a permanent shared admin password, students can request approval to install apps (`.exe`/`.msi`) or run elevated dev tools (e.g., **XAMPP** local servers, **VMware** configuration).
   * Supports **both** a staff-configurable **Pre-Approved Dev Apps** whitelist (zero wait for trusted installed tools) **and** an **On-Demand Verification Window** supporting:
     1. Live remote approval from the Admin Dashboard (`/admin/`)
     2. WebAuthn / FIDO2 **Passkey** via short-lived phone QR (`/verify/:id`)
     3. Online **One-Time Staff Code** (single-use, expiring 6-digit code)
     4. Offline backup: **Per-PC 30s Rotating TOTP** (RFC 6238)
     5. **Windows Admin / AD / Windows LAPS** credentials verified directly by `LibraryPCService.exe`
2. **Hardened Lock-Screen `Staff` Button (`lock.html`):**
   * Upgrades the lock-screen Staff dialog from a single static shared password/code to the same multi-method verification engine (Passkey QR, One-Time Code, Per-PC 30s Offline TOTP, and Windows Admin / AD / LAPS), with per-staff audit accountability.
3. **Core Client/Server Security Hardening:**
   * Real OS TCP socket PID verification on local IPC (`127.0.0.1:47800`), brute-force rate-limiting across all unlock codes, NTFS junction/symlink protection during `LocalSystem` profile wipes, Windows LAPS auto-detection, WebSocket `Origin` + live permission re-checks, strict OAuth `email_verified === true`, and exam-browser lockdown hardening.

---

## 2. Fail-Safe Backup Matrix

No single point of failure; no static shared password across 200 PCs:

| Failure Scenario | Backup Verification Path | Security Preserved |
|---|---|---|
| **Server / Network down** | 1) Per-PC 30s rotating TOTP (`secrets.json` / `state` on PC)<br>2) Local Windows Admin (`accounts.js` today / Windows LAPS later) via `LibraryPCService.exe --verify-windows` | Unique per PC, 30s expiry, rate-limited, no shared static secret |
| **Passkeys / Phones unavailable** | 1) Dashboard Live Approval / One-Time Code<br>2) Local Windows Admin / AD Technician / LAPS credentials | Logged with staff identity |
| **Active Directory DC unreachable (future)** | 1) Passkey QR / Dashboard Approval (independent of AD)<br>2) Cached AD creds / Windows LAPS local admin / Per-PC TOTP | Library PC server and AD operate independently |
| **LibraryPC Service / UI broken on a PC** | Sign in directly at Windows logon screen using unique local Admin password (`accounts.js` today / Windows LAPS in AD later) | Per-PC rotated password |

---

## 3. Tech Stack & Zero-Dependency Policy

* **Server (`server/`):**
  * Runtime: Node.js `>=22.13` (CommonJS, `'use strict'`)
  * Packages (existing): `express ^4.21.2`, `pg ^8.23.1`, `@electric-sql/pglite ^0.5.16` (dev/tests), `ws ^8.18.0`, `qrcode ^1.5.4`, `web-push ^3.6.7`
  * **Zero new npm dependencies:** Google OAuth (`auth.js`), WebAuthn/FIDO2 Passkeys (`webauthn.js`, ES256 & RS256 + CBOR decoder), and RFC 6238 TOTP (`library-verify.js`) are implemented with Node's built-in `crypto`.
* **Client (`client/`):**
  * Runtime: Electron `^33.2.1` (`asar: false`), `ws ^8.18.0`, `sql.js ^1.12.0`
  * Native Service: Single-file C# (`client/service/LibraryPCService.cs`) compiled via built-in `.NET Framework 4.x` `csc.exe` (**strict C# 5 syntax**).
  * Packaging: WiX Toolset 3.11+ per-machine x64 MSI (`client/installer/LibraryPC.wxs`), NSIS (`electron-builder`), ADMX Group Policy (`client/installer/admx/LibraryPC.admx`).
* **Deployment (`deploy/`):**
  * Docker Compose (`postgres:17-alpine`, `node:22-alpine`).
  * Test VPS runs existing **Nginx (port 443)** + **Python3 (port 80)** + **Xray**, so Library PC runs only `db` + `server` bound to `127.0.0.1:8080` via `deploy/docker-compose.override.yml`, proxied on a dedicated subdomain in Nginx.

---

## 4. Folder Structure

```text
library-pc-app/
├── SPEC.md                          # This specification
├── GEMINI.md                        # Strict AI agent coding rules & constraints
├── deploy/
│   ├── docker-compose.yml           # PostgreSQL + server + Caddy (override skips Caddy on VPS)
│   ├── deploy-msi.ps1               # WinRM bulk MSI deployment
│   └── setup-pc.ps1                 # Per-PC setup script
├── client/
│   ├── service/
│   │   ├── LibraryPCService.cs      # LocalSystem Windows service + native Win32 helpers
│   │   └── build-service.ps1        # Compiles via .NET 4.x csc.exe (C# 5)
│   ├── installer/                   # WiX MSI (.wxs, build-msi.ps1, stage-app.ps1) & ADMX/ADML
│   ├── src/
│   │   ├── accounts.js              # AccountWatcher + Windows LAPS auto-detection
│   │   ├── activity.js              # Optional app/site tracking
│   │   ├── cleanup.js               # Profile/Store/registry wipe + NTFS junction guard
│   │   ├── config.js                # config.json + secrets.json loader (HTTPS enforced)
│   │   ├── core.js                  # PcClient WebSocket + monotonic offline timer
│   │   ├── devices.js               # Peripheral baseline & unplug monitor
│   │   ├── main.js                  # Electron lock/timer/notice/exam/verify windows
│   │   ├── maintenance.js           # PBKDF2, AttemptLimiter, [Step 3: TOTP verification]
│   │   ├── preload.js               # contextBridge IPC API (window.lpc)
│   │   ├── remote.js                # Live screen view & SendInput remote control
│   │   ├── setup.js                 # First-start setup QR client
│   │   ├── updater.js               # Silent MSI auto-updater with SHA-256 check
│   │   ├── service/
│   │   │   ├── agent.js             # LocalSystem brain (IPC, supervision, sessions, elevation)
│   │   │   ├── bootstrap.js         # Unattended GPO/MSI config, Patron account & policies
│   │   │   ├── ipc.js               # 127.0.0.1:47800 NDJSON link (exposes socket ports)
│   │   │   └── winsession.js        # Win32 helper wrappers (--tcp-pid, --verify-windows, etc.)
│   │   └── ui/
│   │       ├── lock.html / lock.js / lock.css
│   │       ├── timer.html / timer.js / timer.css
│   │       ├── verify.html / verify.js   # [Step 3 — NEW] Student elevation/install window
│   │       ├── consent.html / notice.html / remote-bar.html / blank.html
│   └── test/                        # Node test runner unit tests
└── server/
    ├── src/
    │   ├── app.js                   # Express HTTP routes, RBAC, security headers
    │   ├── auth.js                  # Google OAuth 2.0 + hashed cookie sessions
    │   ├── config.js                # Environment & production TLS enforcement
    │   ├── db.js                    # PostgreSQL/PGlite wrapper + schema migrations
    │   ├── library.js               # Core domain state machine (single lock + tx)
    │   ├── library-accounts.js      # Encrypted per-PC admin passwords (AES-256-GCM)
    │   ├── library-activity.js      # App & site usage storage
    │   ├── library-apps.js          # Guest Store apps list & uninstall commands
    │   ├── library-display.js       # Public TV screens
    │   ├── library-exams.js         # Online exams & per-candidate codes
    │   ├── library-map.js           # Floor layouts, assets, self-registration
    │   ├── library-power.js         # Wake-on-LAN, shutdown, peripheral alerts
    │   ├── library-show.js          # Synchronized show mode
    │   ├── library-staff.js         # Roles (superadmin/admin), permissions, patron reports
    │   ├── library-verify.js        # [Step 2A — NEW] TOTP, OTP, Passkeys, Elevations, Dev Apps
    │   ├── webauthn.js              # [Step 2A — NEW] Zero-dep WebAuthn ES256/RS256 verifier
    │   ├── push.js                  # Web Push VAPID notifications
    │   └── realtime.js              # WebSockets (/ws/pc, /ws/admin, /ws/display)
    ├── public/
    │   ├── app.html / display.html / install.html / kiosk.html / setup.html / privacy.html
    │   ├── verify.html              # [Step 2B — NEW] Staff phone Passkey verification page
    │   └── admin/                   # index.html, admin.js, admin.css, map-editor.js, etc.
    └── test/
        ├── e2e.test.js              # Existing E2E tests
        └── verify.test.js           # [Step 2B — NEW] Verification engine & WebAuthn tests
```

---

## 5. Data Schemas

### 5.1 Database Additions (`server/src/db.js`)
Existing core tables (`pcs`, `users`, `web_sessions`, `reservations`, `sessions`, `queue`, `push_subscriptions`, `enrollment_codes`, `secrets`, `settings`, `audit`, `layouts`, `assets`, `device_requests`, `activity`, `account_events`, `displays`, `staff`, `patron_reports`, `device_events`, `exams`, `show_media`) remain unchanged.

Added in **Step 2A**:

```sql
-- Per-PC offline TOTP secret (AES-256-GCM encrypted using Library.encryptPw)
ALTER TABLE pcs ADD COLUMN IF NOT EXISTS totp_enc TEXT;

-- Staff WebAuthn Passkeys (FIDO2 ES256 / RS256)
CREATE TABLE IF NOT EXISTS staff_passkeys (
  id           TEXT PRIMARY KEY,              -- base64url credentialId
  email        TEXT NOT NULL,                 -- lower-case staff Google email
  label        TEXT NOT NULL DEFAULT 'Passkey',
  public_key   TEXT NOT NULL,                 -- SPKI PEM
  alg          INTEGER NOT NULL,              -- -7 (ES256) or -257 (RS256)
  sign_count   BIGINT NOT NULL DEFAULT 0,     -- anti-cloning counter
  created_at   BIGINT NOT NULL,
  last_used_at BIGINT
);
CREATE INDEX IF NOT EXISTS passkeys_email ON staff_passkeys(email);

-- Online single-use staff verification codes
CREATE TABLE IF NOT EXISTS one_time_codes (
  id         BIGSERIAL PRIMARY KEY,
  code_hash  TEXT NOT NULL UNIQUE,            -- SHA-256 of 6-digit code
  pc_id      TEXT REFERENCES pcs(id) ON DELETE CASCADE, -- NULL = any PC
  purpose    TEXT NOT NULL DEFAULT 'any',     -- any | staff | elevation
  created_by TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at    BIGINT,
  used_on    TEXT
);
CREATE INDEX IF NOT EXISTS otp_expires ON one_time_codes(expires_at);

-- Live elevation / app-install / lock-screen staff verification requests
CREATE TABLE IF NOT EXISTS elevation_requests (
  id               TEXT PRIMARY KEY,          -- 16-byte random base64url
  pc_id            TEXT NOT NULL REFERENCES pcs(id) ON DELETE CASCADE,
  session_id       BIGINT REFERENCES sessions(id) ON DELETE SET NULL,
  user_id          BIGINT REFERENCES users(id) ON DELETE SET NULL,
  kind             TEXT NOT NULL,             -- install | dev_app | staff_unlock
  file_path        TEXT NOT NULL DEFAULT '',
  file_name        TEXT NOT NULL DEFAULT '',
  file_sha256      TEXT NOT NULL DEFAULT '',
  publisher        TEXT NOT NULL DEFAULT '',
  trusted          INTEGER NOT NULL DEFAULT 0,
  reason           TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'pending', -- pending | approved | denied | expired
  decision_mode    TEXT NOT NULL DEFAULT '',  -- run_file | temp_admin | maintenance | admin_switch
  decision_minutes INTEGER NOT NULL DEFAULT 0,
  keep_app         INTEGER NOT NULL DEFAULT 0,
  decided_by       TEXT,
  decision_method  TEXT NOT NULL DEFAULT '',  -- dashboard | passkey | otp
  decision_note    TEXT NOT NULL DEFAULT '',
  created_at       BIGINT NOT NULL,
  expires_at       BIGINT NOT NULL,
  decided_at       BIGINT
);
CREATE INDEX IF NOT EXISTS elev_status ON elevation_requests(status, created_at);
```

* **`settings` key `approved_dev_apps`:** JSON array of up to 50 objects: `[{ "name": "XAMPP Control", "path": "C:\\xampp\\xampp-control.exe", "sha256": "<optional 64-hex>" }]`.
* **New Staff Permission (`library-staff.js`):** `'elevation'` — *"Approve student install/elevation requests and issue one-time staff codes"*.

### 5.2 Client Disk Layout (`%ProgramData%\LibraryPC\`)
* `config.json` (SYSTEM/Admins: F, Users: RX) — `serverUrl`, `pcNumber`, `patronAccount`, `wipe`, `mode`.
* `secrets.json` (SYSTEM/Admins ONLY) — `deviceToken`, `staffPasswordHash`.
* `state/` (SYSTEM/Admins ONLY) — `session.json`, `maintenance.json`, `accounts.json`, `apps-baseline.json`, `uninstall.json`, `guest-code.json`, `admin-code.json`, `totp.json` *(Step 3: per-PC TOTP hex)*, `temp-msi.json` *(Step 3: MSI ProductCodes installed for current session only)*.
* `logs/agent.log` (SYSTEM/Admins ONLY).

---

## 6. API, WebSocket, IPC & Native CLI Contracts

### 6.1 Native C# Service Helpers (`client/service/LibraryPCService.exe`)
Implemented in **Step 1**:
* `--tcp-pid <peerLocalPort> <serverPort>` → prints real OS `dwOwningPid` (or `-1`) for `127.0.0.1` TCP connection via `iphlpapi.dll` `GetExtendedTcpTable`.
* `--verify-windows <username> [--ad-group <group>]` (reads password from `stdin`) → validates via `LogonUser`, checks `WindowsBuiltInRole.Administrator` or `adGroup`; outputs `{"ok":true,"user":"...","admin":true}` or `{"ok":false,"error":"..."}`.
* `--file-info <path>` → computes SHA-256, size, and Authenticode signer + `WinVerifyTrust`; outputs `{"ok":true,"name":"...","size":123,"sha256":"...","signed":true,"trusted":true,"publisher":"..."}`.
* `--run-elevated <sessionId> <account> <exe> [args...]` (reads password from `stdin`) → authenticates admin via `LogonUser`, extracts elevated `TokenLinkedToken`, sets `TokenSessionId`, launches on `winsta0\default` via `CreateProcessAsUser`, outputs `pid <n>`. *(Never runs interactive GUIs as `LocalSystem`.)*

### 6.2 Server HTTP Endpoints (Step 2B)
All admin endpoints require `auth.requireAdmin` + RBAC rule in `app.js`:

* **Staff Passkeys (WebAuthn):**
  * `GET /api/admin/passkeys` — list current staff member's registered passkeys.
  * `POST /api/admin/passkeys/register/options` — generate WebAuthn creation options + store challenge (2 min TTL, bound to session/email).
  * `POST /api/admin/passkeys/register/verify` — verify attestation (`webauthn.verifyRegistration`), store SPKI PEM in `staff_passkeys`.
  * `DELETE /api/admin/passkeys/:id` — remove own passkey.
* **One-Time Codes & Offline TOTP:**
  * `POST /api/admin/otp` (`elevation` perm) — body `{ pcId?, purpose?, minutes? }` → `{ code, pcId, purpose, expiresAt }`.
  * `GET /api/admin/pcs/:id/totp` (`passwords` or `elevation` perm, `Cache-Control: no-store`) → `{ pcId, pcName, code, validForSeconds, base32 }` (audited as `totp.view`).
* **Elevation / Verification Requests:**
  * `GET /verify/:id` (`auth.requireAdmin`) — serves `server/public/verify.html` (phone QR landing page).
  * `GET /api/admin/elevations?status=pending` — list pending/recent requests.
  * `GET /api/admin/elevations/:id` — fetch single request details (used by `verify.html`).
  * `POST /api/admin/elevations/:id/passkey/options` — generate WebAuthn assertion options for current admin's passkeys.
  * `POST /api/admin/elevations/:id/decide` (`elevation` perm) — body `{ decision: 'approved'|'denied', mode: 'run_file'|'temp_admin'|'maintenance'|'admin_switch', minutes?, keepApp?, note?, passkeyResponse? }`. If `passkeyResponse` is present, verifies WebAuthn assertion (`webauthn.verifyAssertion`), updates `sign_count`, and records `method: 'passkey'`; otherwise records `method: 'dashboard'`.
* **Pre-Approved Dev Apps:**
  * `GET /api/admin/dev-apps` — returns `library.approvedDevApps()`.
  * `PUT /api/admin/dev-apps` (`settings` perm) — updates `approved_dev_apps` and pushes updated `clientState` to all PCs.

### 6.3 WebSocket Contracts (`server/src/realtime.js`)
* **`/ws/pc` (PC → Server):**
  * `{ type: 'elevation_request', kind, filePath?, fileName?, fileSha256?, publisher?, trusted?, reason? }` → creates `elevation_requests` row, replies `{ type: 'elevation_created', id, verifyUrl, qrSvg, expiresAt }`, and broadcasts `{ type: 'elevation_request', data: view }` to `/ws/admin`.
  * `{ type: 'otp_verify', reqId, code, purpose }` → calls `library.consumeOneTimeCode(pcId, code, purpose)`, replies `{ type: 'otp_result', reqId, ok, by?, error? }`.
* **`/ws/pc` (Server → PC):**
  * In `state` (`clientState`): includes `totpSecret` (hex) and `approvedDevApps`.
  * Command `{ type: 'elevation_decision', id, decision, mode, minutes, keepApp, filePath, fileSha256, note, by, method }`.
* **`/ws/admin` (Server → Dashboard):**
  * `{ type: 'elevation_request', data: view }` (triggers popup + beep).
  * `{ type: 'elevation_updated', data: view }`.
  * Security: Validate `Origin` header matches `new URL(config.publicUrl).origin` during upgrade; re-evaluate `auth.isAdmin(ws.user)` and `auth.can(ws.user, perm)` dynamically on messages.

### 6.4 Local IPC (`127.0.0.1:47800`) & Preload (`window.lpc`) (Step 3)
* `request_elevation` (`{ kind, filePath?, reason? }`) → agent runs `--file-info`, checks `approvedDevApps` first (if exact path + optional SHA-256 match, launches immediately!), else sends `elevation_request` over WSS and returns `{ id, verifyUrl, qrSvg, expiresAt }`.
* `verify_code` (`{ requestId?, code, purpose }`) → checks rate limiter → online OTP (if online) → local 30s TOTP (offline backup) → legacy `staffPasswordHash`.
* `verify_windows` (`{ requestId?, username, password, action, minutes? }`) → checks rate limiter → calls `win.verifyWindows` → executes approved action (`--run-elevated`, `maintenance`, or `admin_switch`).

---

## 7. Deployment & Testing Setup

* **Git Workflow:** All work happens on branch `feat/security-verification` inside `library-pc-app-test` (leaving `main` untouched).
* **VPS Deployment (Test Subdomain):**
  * `deploy/docker-compose.override.yml` binds `server` to `127.0.0.1:8080:8080`.
  * Run `sudo docker compose --env-file .env up -d --build db server` (never start `caddy`).
  * Host Nginx (`443 ssl http2`) proxies `https://<subdomain>` → `http://127.0.0.1:8080` with `Upgrade`, `Connection "upgrade"`, `X-Forwarded-Proto https`, `proxy_read_timeout 86400s`, `client_max_body_size 100M`.
  * Existing Python3 (port 80) and Xray configs remain untouched.
* **Windows VM Testing:**
  * Windows 10/11 x64 VM named `LIB-PC-001` with clean snapshots before installation.
  * Fast dev loop: `Stop-Service LibraryPC` → copy updated `client/src/*` and `LibraryPCService.exe` → `Start-Service LibraryPC` → tail `C:\ProgramData\LibraryPC\logs\agent.log`.

---

## 8. Implementation Roadmap & Current Progress

* **Step 1 — Client Service & IPC Hardening + Windows/AD/LAPS Engine:** **DONE** (`LibraryPCService.exe` compiled, 48/48 client unit tests passing).
* **Step 2A — Server Verification Modules & DB Schema:** **DONE / SCRIPT READY** (`webauthn.js`, `library-verify.js`, `db.js`, `library.js`, `library-staff.js`).
* **Step 2B — Server Routes, WebSockets, Mobile Verify Page & Tests:** **NEXT** (`auth.js`, `app.js`, `realtime.js`, `server/public/verify.html`, `server/test/verify.test.js`).
* **Step 3 — Lock-Screen `Staff` Dialog, Student `verify.html` Window, Exam Lockdown & Temp MSI Cleanup:** **PENDING** (`client/src/maintenance.js`, `agent.js`, `main.js`, `preload.js`, `ui/lock.*`, `ui/timer.*`, `ui/verify.*`, `bootstrap.js`).
* **Step 4 — Admin Dashboard UI & End-to-End Tests:** **PENDING** (`server/public/admin/index.html`, `admin.js`, `admin.css`, `client/test/`, `server/test/`).