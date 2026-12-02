# GEMINI.md — Coding Rules, Security Invariants & Agent Constraints

You are assisting on **`library-pc-app`** (university lab PC management system, branded **code212**), actively developing on branch **`feat/security-verification`**. Read `SPEC.md` before making changes and strictly follow every rule below.

---

## 1. Hard Platform & Compiler Constraints

1. **Strict C# 5 ONLY in `client/service/LibraryPCService.cs`:**
   * `LibraryPCService.cs` is compiled by the built-in `.NET Framework 4.x` compiler (`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` via `client/service/build-service.ps1`).
   * **FORBIDDEN syntax:** `$"..."` string interpolation, `out var x`, `?.` null-conditional operator, `??=`, `nameof(...)`, expression-bodied methods (`=>`), top-level statements, `using var` without braces.
   * **REQUIRED:** Classic C# 5 syntax (`"a" + b`, explicit variable declarations before `out`, explicit `!= null` checks, `using (...) { ... }`, explicit `CloseHandle` / `Marshal.FreeHGlobal` in `finally`).
   * After ANY edit to `LibraryPCService.cs`, verify compilation with `cd client && npm run build:service`.
2. **Zero New NPM Dependencies by Default:**
   * Do NOT add npm packages (such as `@simplewebauthn/server`, `otplib`, `helmet`, `passport`) unless the user explicitly approves them.
   * Use Node.js `>=22.13` built-in APIs (`crypto`, `fs`, `net`, `http`/`https`, `node:test`, `node:assert`).
3. **Module System & Packaging:**
   * Use CommonJS (`'use strict';`, `require`, `module.exports`) across both `server/` and `client/`. Do not introduce TypeScript, ESM (`import`/`export`), or build bundlers.
   * Keep `client/package.json` `"asar": false` intact.
4. **Database Abstraction (`server/src/db.js`):**
   * Always write parameterized SQL using `?` placeholders (`db.js` converts `?` to `$1, $2, ...` for both PostgreSQL `pg` and in-process `PGlite`). Never interpolate user input into SQL strings.
   * All state-changing `Library` methods MUST run inside `this.locked(async () => { ... })` (single lock + SQL transaction) and emit events ONLY via `this.fire(...)` (deferred until after transaction commit).
   * Keep schema changes idempotent (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`).

---

## 2. Non-Negotiable Security Invariants

1. **NEVER Run Interactive User GUIs as `LocalSystem`:**
   * `LibraryPCService.exe` runs as `LocalSystem` in Session 0. Launching interactive GUI apps (XAMPP, VMware, `.exe` setup wizards with File/Browse dialogs) as `LocalSystem` on `winsta0\default` allows trivial `SYSTEM` privilege escalation.
   * Always use `--run-elevated` (which logs on a verified Administrator account via `LogonUser`, extracts its elevated `TokenLinkedToken`, sets `TokenSessionId`, and calls `CreateProcessAsUser`), OR run non-interactive silent MSI installs (`/qn`) with no window.
2. **NEVER Trust Self-Reported IPC PIDs:**
   * On the local IPC server (`127.0.0.1:47800`), `agent.js` MUST verify the connecting socket's real OS owning PID via `win.tcpPeerPid(conn.localPort, conn.remotePort)` (`GetExtendedTcpTable`) before validating `win.processPath(realPid)` against `this.uiExe`.
3. **NEVER Pass Secrets or Passwords on Command-Line Arguments:**
   * Process command lines are visible via WMI/Task Manager/Event Logs.
   * Always pass passwords (`--set-password`, `--verify-windows`, `--run-elevated`) via `stdin` (`child.stdin.end(...)`), stripping `\r` and `\n`.
   * When passing variables to PowerShell, pass them through environment variables (`env: { ...process.env, LPC_... }`)—never interpolate untrusted values into `-Command` strings.
4. **Rate-Limit BEFORE Checking Any Secret or Code:**
   * In `agent.js`, `this.limiter.lockedForMs()` MUST be checked at the very top of `staffUnlock()`, `requestAdminSwitch()`, and any new code/Windows verification handlers—before checking `uninstallCode`, `adminCode`, `guestCode`, TOTP, OTP, `staffPasswordHash`, or Windows credentials.
   * Always use `crypto.timingSafeEqual` for secret/code comparisons and `crypto.randomInt` / `crypto.randomBytes` (never `Math.random()`) for security codes and tokens.
5. **Prevent NTFS Junction / Reparse-Point Traversal as `LocalSystem`:**
   * Before `LocalSystem` reads or deletes any directory inside the Patron profile (`client/src/cleanup.js`), verify via `fs.promises.lstat` (not a symlink/reparse point) and `fs.promises.realpath` that the resolved path stays strictly inside `realpath(this.home)`.
6. **Never Fight Microsoft Windows LAPS:**
   * `client/src/accounts.js` MUST respect `this.lapsActive` (detected from `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\LAPS` and `HKLM\SOFTWARE\Policies\LAPS`). When Windows LAPS is active, `manageAdminPassword` must automatically disable rotation while continuing to report Security Event Log changes.
7. **Secrets Storage & Encryption:**
   * Store PC tokens/hashes/TOTP secrets ONLY in `%ProgramData%\LibraryPC\secrets.json` or `state\` (ACL locked to `SYSTEM` + `Administrators` only; never readable by `Patron`).
   * On the server, store device tokens, session cookies, enrollment codes, and one-time codes ONLY as SHA-256 hashes; encrypt reversible secrets (`admin_pw_enc`, `totp_enc`) with `AES-256-GCM` (`Library.encryptPw` / `decryptPw`). Never log raw passwords, tokens, or codes.
   * Set `Cache-Control: no-store` on endpoints returning sensitive secrets (`/admin-password`, `/totp`).
8. **Web & Electron Hardening:**
   * All Electron `BrowserWindow` instances MUST set `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, and `devTools: !!cfg.devMode` (including `examWin`).
   * In `examWin`, block `will-navigate`, `will-redirect`, `will-download`, `setWindowOpenHandler`, non-`http:`/`https:` protocols, and DevTools shortcuts (`Ctrl+Shift+I`, `Ctrl+Shift+J`, `Ctrl+Shift+C`, `F12`).
   * Validate `Origin` on `/ws/admin` WebSocket upgrades against `new URL(config.publicUrl).origin`, and re-check live `auth.isAdmin` / `auth.can` on admin WS messages so revoked/demoted staff lose access immediately.
   * In `server/src/auth.js`, require `claims.email_verified === true` (reject `claims.email_verified !== true`).
   * Always escape dynamic HTML in vanilla JS UIs (`esc(...)`) and neutralize CSV formula injection (`=`, `+`, `-`, `@`).

---

## 3. Codebase Conventions & Architecture Patterns

* **Server Domain Mixins:** New server domain logic belongs in `server/src/library-<topic>.js` exporting `function installX(Library, AppError)` mixed into `Library.prototype` at the bottom of `server/src/library.js`.
* **Error Handling:** Throw `new AppError(code, userFriendlyMessage)` (mapped to HTTP status codes in `STATUS` inside `server/src/app.js`). Never leak stack traces to HTTP clients.
* **RBAC in `server/src/app.js`:** Every new `/api/admin/*` route MUST have an explicit permission entry in `RULES` inside `app.js` (e.g., `'elevation'`, `'passwords'`, `'settings'`, `'superadmin'`). Remember `RULES` is evaluated top-to-bottom!
* **Audit Everything:** Every staff verification, approval, denial, OTP creation/use, TOTP reveal, Passkey registration/deletion, and Dev App list change MUST write an entry via `await this.audit(actor, '<group>.<action>', detail)`.
* **Testability & Dependency Injection:** Always accept injectable `run`, `now`, `detectLaps`, `win`, etc. in client classes so unit tests run safely on developer laptops without modifying real Windows accounts, registry keys, or files.

---

## 4. Branch & VPS Deployment Safety Rules

* **Git Branch:** Work exclusively on `feat/security-verification`. Never force-push or rewrite `main`.
* **VPS Safety (Production/Test Server):**
  * NEVER stop, disable, or edit the existing **Python3** service on port 80, **Xray**, or existing Nginx site configs.
  * NEVER run the Docker `caddy` container on the VPS—bind only `db` and `server` to `127.0.0.1:8080` via `deploy/docker-compose.override.yml`.
* **Never Run Destructive Client Actions on Host Dev PC:** Test `setup-pc.ps1`, service installation, lock screen, and profile wipes ONLY inside a snapshotted Windows VM (`LIB-PC-001`) or with `devMode: true` (`npm run demo`).

---

## 5. Mandatory Verification Checklist Before Completing Any Task

Before considering any step finished:
1. If `client/service/LibraryPCService.cs` changed:
   ```powershell
   cd client && npm run build:service
   ```
   Confirm zero `csc.exe` compiler errors or warnings.
2. If any `client/` file changed:
   ```powershell
   cd client && npm test
   ```
   Confirm 100% pass (0 failures).
3. If any `server/` file changed:
   ```powershell
   cd server && npm test
   ```
   Confirm 100% pass (0 failures, including `test/verify.test.js` once added).
4. Review `git status` and `git diff` to ensure no temporary scripts, secrets, `.env` files, or unrelated formatting changes are committed.