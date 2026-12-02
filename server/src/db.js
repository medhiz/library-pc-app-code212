'use strict';
/**
 * PostgreSQL data layer.
 *   - Production: real PostgreSQL via `pg` (DATABASE_URL=postgres://…).
 *   - Tests / local development: PGlite, the real PostgreSQL engine running inside Node
 *     (DATABASE_URL=pglite:memory or pglite:./data/pg) – no database server to install.
 *
 * API (SQL uses ? placeholders, converted to $1, $2, …):
 *   await db.all(sql, params)  -> rows
 *   await db.one(sql, params)  -> first row or null
 *   await db.run(sql, params)  -> { rowCount, rows }
 *   await db.tx(async () => …) -> runs in one transaction; nested calls join it
 *   db.afterCommit(fn)         -> run fn after the outermost transaction commits (or now, outside one)
 * Timestamps are stored as BIGINT milliseconds since the epoch.
 */
const { AsyncLocalStorage } = require('async_hooks');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS pcs (
    id                TEXT PRIMARY KEY,             -- "PC-047"
    number            INTEGER NOT NULL UNIQUE,      -- shown to patrons as "#47"
    name              TEXT NOT NULL,
    location          TEXT NOT NULL DEFAULT '',
    disabled          INTEGER NOT NULL DEFAULT 0,
    disabled_reason   TEXT NOT NULL DEFAULT '',
    maintenance_until BIGINT,
    maintenance_by    TEXT NOT NULL DEFAULT '',
    token_hash        TEXT UNIQUE,                  -- SHA-256 of this PC's device token (the token itself is never stored)
    token_created_at  BIGINT,
    last_seen         BIGINT,
    client_version    TEXT,
    created_at        BIGINT NOT NULL
  );

  -- Patrons and staff. Only what is needed: email and name (plus a block flag).
  CREATE TABLE IF NOT EXISTS users (
    id         BIGSERIAL PRIMARY KEY,
    email      TEXT NOT NULL UNIQUE,                -- lower-case
    name       TEXT NOT NULL DEFAULT '',
    banned     INTEGER NOT NULL DEFAULT 0,
    ban_reason TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    last_login BIGINT
  );

  CREATE TABLE IF NOT EXISTS web_sessions (
    token_hash TEXT PRIMARY KEY,                    -- SHA-256 of the cookie value
    user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS reservations (
    id           BIGSERIAL PRIMARY KEY,
    user_id      BIGINT REFERENCES users(id) ON DELETE SET NULL,
    pc_id        TEXT NOT NULL REFERENCES pcs(id) ON DELETE CASCADE,
    code         TEXT NOT NULL,
    status       TEXT NOT NULL,                     -- pending | started | expired | cancelled
    duration_min INTEGER NOT NULL,
    created_at   BIGINT NOT NULL,
    arrive_by    BIGINT NOT NULL,
    closed_at    BIGINT,
    source       TEXT NOT NULL DEFAULT 'entrance'   -- entrance | walkup | queue
  );
  -- The database itself guarantees: one pending reservation per PC and per patron, unique live codes.
  CREATE UNIQUE INDEX IF NOT EXISTS res_one_pending_per_pc   ON reservations(pc_id)   WHERE status = 'pending';
  CREATE UNIQUE INDEX IF NOT EXISTS res_one_pending_per_user ON reservations(user_id) WHERE status = 'pending';
  CREATE UNIQUE INDEX IF NOT EXISTS res_unique_live_code     ON reservations(code)    WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS res_created ON reservations(created_at);

  CREATE TABLE IF NOT EXISTS sessions (
    id             BIGSERIAL PRIMARY KEY,
    reservation_id BIGINT REFERENCES reservations(id) ON DELETE SET NULL,
    user_id        BIGINT REFERENCES users(id) ON DELETE SET NULL,
    pc_id          TEXT NOT NULL REFERENCES pcs(id) ON DELETE CASCADE,
    guest_label    TEXT,
    started_at     BIGINT NOT NULL,
    ends_at        BIGINT NOT NULL,
    ended_at       BIGINT,
    end_reason     TEXT,
    extensions     INTEGER NOT NULL DEFAULT 0
  );
  -- One running session per PC and per patron.
  CREATE UNIQUE INDEX IF NOT EXISTS sess_one_open_per_pc   ON sessions(pc_id)   WHERE ended_at IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS sess_one_open_per_user ON sessions(user_id) WHERE ended_at IS NULL AND user_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS sess_started ON sessions(started_at);

  CREATE TABLE IF NOT EXISTS queue (
    id             BIGSERIAL PRIMARY KEY,
    user_id        BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status         TEXT NOT NULL,                   -- waiting | assigned | left | removed | closed
    created_at     BIGINT NOT NULL,
    closed_at      BIGINT,
    reservation_id BIGINT REFERENCES reservations(id) ON DELETE SET NULL,
    note           TEXT NOT NULL DEFAULT ''
  );
  CREATE UNIQUE INDEX IF NOT EXISTS queue_one_waiting_per_user ON queue(user_id) WHERE status = 'waiting';
  CREATE INDEX IF NOT EXISTS queue_status ON queue(status, id);

  -- Phone notification endpoints; deleted as soon as the patron no longer waits for a PC.
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint   TEXT PRIMARY KEY,
    user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );

  -- Time-limited codes that let setup-pc.ps1 obtain a device token for a PC.
  CREATE TABLE IF NOT EXISTS enrollment_codes (
    id         BIGSERIAL PRIMARY KEY,
    code_hash  TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    max_uses   INTEGER NOT NULL,
    uses       INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS secrets  (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS audit (
    id     BIGSERIAL PRIMARY KEY,
    ts     BIGINT NOT NULL,
    actor  TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts);

  -- Per-patron overrides of the daily limits (NULL = use the library-wide setting).
  ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_max_sessions INTEGER;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_limit_minutes INTEGER;
  CREATE INDEX IF NOT EXISTS sess_user ON sessions(user_id, started_at);

  -- Floor plans for the map editor and the TV display. Exactly one may be active.
  CREATE TABLE IF NOT EXISTS layouts (
    id         BIGSERIAL PRIMARY KEY,
    name       TEXT NOT NULL,
    data       TEXT NOT NULL,                       -- JSON: size, grid, background, items
    active     BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at BIGINT NOT NULL,
    updated_by TEXT NOT NULL DEFAULT ''
  );
  CREATE UNIQUE INDEX IF NOT EXISTS layouts_one_active ON layouts(active) WHERE active;

  -- Uploaded floor-plan images (base64).
  CREATE TABLE IF NOT EXISTS assets (
    id         TEXT PRIMARY KEY,
    mime       TEXT NOT NULL,
    data       TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );

  -- New PCs that registered themselves and wait for staff approval.
  CREATE TABLE IF NOT EXISTS device_requests (
    id               BIGSERIAL PRIMARY KEY,
    token_hash       TEXT NOT NULL UNIQUE,          -- SHA-256 of the request token the PC holds
    hostname         TEXT NOT NULL,
    ip               TEXT NOT NULL DEFAULT '',
    suggested_number INTEGER,
    status           TEXT NOT NULL,                 -- pending | approved | rejected | collected
    created_at       BIGINT NOT NULL,
    decided_at       BIGINT,
    decided_by       TEXT,
    pc_id            TEXT,
    device_token     TEXT                           -- handed to the PC once, then erased
  );
  CREATE INDEX IF NOT EXISTS devreq_status ON device_requests(status);
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS hostname TEXT NOT NULL DEFAULT '';
  -- Short code shown as a QR on a new PC's screen: staff scan it and pick the PC's place on the map.
  ALTER TABLE device_requests ADD COLUMN IF NOT EXISTS setup_code TEXT;

  -- Power: network card of each PC (reported by the PC), for Wake-on-LAN.
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS mac TEXT;
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS ip TEXT;
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS netmask TEXT;
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS wake_requested_at BIGINT;
  -- The library's own peripherals on each PC (registered by staff while nobody uses the PC) and which are missing now.
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS devices_baseline TEXT;
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS devices_baseline_at BIGINT;
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS devices_missing TEXT;
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS devices_checked_at BIGINT;

  -- Apps and website names used during a session (only when Settings → Privacy turns it on; names only, no
  -- addresses, titles or typing). Deleted after activityDays, with its session, or when the patron deletes their data.
  CREATE TABLE IF NOT EXISTS activity (
    id         BIGSERIAL PRIMARY KEY,
    session_id BIGINT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    user_id    BIGINT REFERENCES users(id) ON DELETE CASCADE,
    pc_id      TEXT NOT NULL,
    kind       TEXT NOT NULL,                       -- app | site
    name       TEXT NOT NULL,                       -- "Microsoft Word" / "wikipedia.org"
    seconds    INTEGER NOT NULL DEFAULT 0,          -- apps: time in front
    visits     INTEGER NOT NULL DEFAULT 0,          -- sites: page visits
    first_at   BIGINT,
    last_at    BIGINT,
    created_at BIGINT NOT NULL,
    UNIQUE (session_id, kind, name)
  );
  CREATE INDEX IF NOT EXISTS activity_created ON activity(created_at);

  -- Windows accounts on each PC: only the guest (no password) and the admin account should exist.
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS accounts TEXT;               -- last list reported by the PC (names, enabled, admin)
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS admin_pw_enc TEXT;           -- managed admin password, AES-256-GCM encrypted
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS admin_pw_account TEXT;
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS admin_pw_set_at BIGINT;
  CREATE TABLE IF NOT EXISTS account_events (
    id         BIGSERIAL PRIMARY KEY,
    pc_id      TEXT NOT NULL,
    type       TEXT NOT NULL,                       -- password_changed | password_reset | account_created | account_enabled | ...
    account    TEXT NOT NULL,                       -- the account that was changed
    by_name    TEXT NOT NULL,                       -- who did it (Windows account), from the Security log
    at         BIGINT NOT NULL,
    action     TEXT NOT NULL DEFAULT '',            -- what the service did about it
    created_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS account_events_at ON account_events(at);

  -- Daily ticket numbers (shown on the phone and the TV queue screen).
  ALTER TABLE reservations ADD COLUMN IF NOT EXISTS ticket INTEGER;
  ALTER TABLE queue ADD COLUMN IF NOT EXISTS ticket INTEGER;

  -- Named TV screens: each shows the full map or some zones.
  CREATE TABLE IF NOT EXISTS displays (
    id         BIGSERIAL PRIMARY KEY,
    slug       TEXT NOT NULL UNIQUE,              -- /display/<slug>
    name       TEXT NOT NULL,
    config     TEXT NOT NULL,                     -- JSON: zones, layoutId, showQueue, showQr
    created_at BIGINT NOT NULL
  );
  -- Staff added in the dashboard: super admins (everything) and admins (only what a super admin allowed).
  -- ADMIN_EMAILS in the server settings are always super admins.
  CREATE TABLE IF NOT EXISTS staff (
    email       TEXT PRIMARY KEY,                 -- lower-case Google account
    role        TEXT NOT NULL,                    -- 'admin' | 'superadmin'
    permissions TEXT NOT NULL DEFAULT '[]',       -- JSON list (admins)
    added_by    TEXT NOT NULL,
    created_at  BIGINT NOT NULL,
    updated_at  BIGINT NOT NULL
  );
  -- Reports about patrons: admins write them, super admins decide (block or dismiss). Blocks always have one.
  CREATE TABLE IF NOT EXISTS patron_reports (
    id            BIGSERIAL PRIMARY KEY,
    user_id       BIGINT REFERENCES users(id) ON DELETE CASCADE,
    author        TEXT NOT NULL,
    reason        TEXT NOT NULL,
    text          TEXT NOT NULL,
    status        TEXT NOT NULL,                  -- open | blocked | dismissed
    decided_by    TEXT,
    decision_note TEXT,
    created_at    BIGINT NOT NULL,
    decided_at    BIGINT
  );
  CREATE INDEX IF NOT EXISTS patron_reports_user ON patron_reports(user_id);
  -- Library peripherals unplugged / plugged back in, linked to the session (and patron) using the PC at that moment.
  CREATE TABLE IF NOT EXISTS device_events (
    id         BIGSERIAL PRIMARY KEY,
    pc_id      TEXT NOT NULL,
    session_id BIGINT REFERENCES sessions(id) ON DELETE CASCADE,
    user_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
    kind       TEXT NOT NULL,
    name       TEXT NOT NULL,
    status     TEXT NOT NULL,                     -- removed | returned
    at         BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS device_events_session ON device_events(session_id);
  -- Online exams: a super admin reserves PCs, sets the exam link, time and duration, and the lockdown.
  -- Candidates enter one shared code at a reserved PC and the exam opens.
  CREATE TABLE IF NOT EXISTS exams (
    id               BIGSERIAL PRIMARY KEY,
    title            TEXT NOT NULL,
    url              TEXT NOT NULL,
    lockdown         TEXT NOT NULL,                  -- locked | sites | free
    allowed          TEXT NOT NULL DEFAULT '[]',     -- JSON: extra allowed site domains (lockdown = sites)
    per_candidate    INTEGER NOT NULL DEFAULT 0,     -- 1 = each candidate has their own code (and maybe their own link)
    candidates       TEXT NOT NULL DEFAULT '[]',     -- JSON: [{ name, email, url?, code?, usedAt? }]
    starts_at        BIGINT NOT NULL,                -- window opens
    window_ends_at   BIGINT NOT NULL,                -- window closes (may be hours or days after it opens)
    duration_minutes INTEGER NOT NULL,               -- each candidate's own time, from when they start
    code             TEXT NOT NULL DEFAULT '',       -- shared 6-digit code (empty when per_candidate)
    pc_ids           TEXT NOT NULL,                  -- JSON: reserved PC ids
    cancelled        INTEGER NOT NULL DEFAULT 0,
    created_by       TEXT NOT NULL,
    created_at       BIGINT NOT NULL
  );
  ALTER TABLE exams ADD COLUMN IF NOT EXISTS per_candidate INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE exams ADD COLUMN IF NOT EXISTS window_ends_at BIGINT;
  UPDATE exams SET window_ends_at = starts_at + duration_minutes * 60000 WHERE window_ends_at IS NULL;
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS exam_id BIGINT REFERENCES exams(id) ON DELETE SET NULL;
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS exam_url TEXT;
  -- Install/software mode: a maintenance window that keeps everything (no wipe) and keeps apps installed.
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS maintenance_install INTEGER NOT NULL DEFAULT 0;
  -- Apps the PC reports in the guest account (for the dashboard's uninstall list).
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS apps TEXT;
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS apps_at BIGINT;

  -- Show mode: images / audio / video a super admin pushes to every PC at once (a synchronized show),
  -- same on all, split across the room (video wall) or one file per PC. Stored base64 like plan images.
  CREATE TABLE IF NOT EXISTS show_media (
    id         TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,                     -- image | audio | video
    mime       TEXT NOT NULL,
    name       TEXT NOT NULL,
    bytes      BIGINT NOT NULL,
    data       TEXT NOT NULL,                     -- base64
    created_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS show_media_created ON show_media(created_at);

  -- Sessions a PC started with the guest code while the server was unreachable: logged on the PC and
  -- uploaded to the history when the server is back. offline_ref is the PC's own id, for dedupe on re-sync.
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS source TEXT;        -- 'offline' = guest-code session started while offline
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS offline_ref TEXT;   -- PC-generated id (unique per PC)
  CREATE UNIQUE INDEX IF NOT EXISTS sessions_offline_ref ON sessions(pc_id, offline_ref) WHERE offline_ref IS NOT NULL;

  -- Per-PC offline TOTP secret (AES-256-GCM encrypted using Library.encryptPw)
  ALTER TABLE pcs ADD COLUMN IF NOT EXISTS totp_enc TEXT;

  -- Staff WebAuthn Passkeys (FIDO2 ES256 / RS256)
  CREATE TABLE IF NOT EXISTS staff_passkeys (
    id           TEXT PRIMARY KEY,
    email        TEXT NOT NULL,
    label        TEXT NOT NULL DEFAULT 'Passkey',
    public_key   TEXT NOT NULL,
    alg          INTEGER NOT NULL,
    sign_count   BIGINT NOT NULL DEFAULT 0,
    created_at   BIGINT NOT NULL,
    last_used_at BIGINT
  );
  CREATE INDEX IF NOT EXISTS passkeys_email ON staff_passkeys(email);

  -- Online single-use staff verification codes
  CREATE TABLE IF NOT EXISTS one_time_codes (
    id         BIGSERIAL PRIMARY KEY,
    code_hash  TEXT NOT NULL UNIQUE,
    pc_id      TEXT REFERENCES pcs(id) ON DELETE CASCADE,
    purpose    TEXT NOT NULL DEFAULT 'any',
    created_by TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    used_at    BIGINT,
    used_on    TEXT
  );
  CREATE INDEX IF NOT EXISTS otp_expires ON one_time_codes(expires_at);

  -- Live elevation / app-install / lock-screen staff verification requests
  CREATE TABLE IF NOT EXISTS elevation_requests (
    id               TEXT PRIMARY KEY,
    pc_id            TEXT NOT NULL REFERENCES pcs(id) ON DELETE CASCADE,
    session_id       BIGINT REFERENCES sessions(id) ON DELETE SET NULL,
    user_id          BIGINT REFERENCES users(id) ON DELETE SET NULL,
    kind             TEXT NOT NULL,
    file_path        TEXT NOT NULL DEFAULT '',
    file_name        TEXT NOT NULL DEFAULT '',
    file_sha256      TEXT NOT NULL DEFAULT '',
    publisher        TEXT NOT NULL DEFAULT '',
    trusted          INTEGER NOT NULL DEFAULT 0,
    reason           TEXT NOT NULL DEFAULT '',
    status           TEXT NOT NULL DEFAULT 'pending',
    decision_mode    TEXT NOT NULL DEFAULT '',
    decision_minutes INTEGER NOT NULL DEFAULT 0,
    keep_app         INTEGER NOT NULL DEFAULT 0,
    decided_by       TEXT,
    decision_method  TEXT NOT NULL DEFAULT '',
    decision_note    TEXT NOT NULL DEFAULT '',
    created_at       BIGINT NOT NULL,
    expires_at       BIGINT NOT NULL,
    decided_at       BIGINT
  );
  CREATE INDEX IF NOT EXISTS elev_status ON elevation_requests(status, created_at);
`;

function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

// ---------------------------------------------------------------- drivers
async function pgDriver(url) {
  const pg = require('pg');
  pg.types.setTypeParser(20, (v) => Number(v));    // int8 (BIGINT, COUNT)
  pg.types.setTypeParser(1700, (v) => Number(v));  // numeric (AVG)
  const ssl = /[?&]sslmode=(require|verify-full|verify-ca)/.test(url) ? { rejectUnauthorized: !/sslmode=require/.test(url) } : undefined;
  const pool = new pg.Pool({ connectionString: url, max: 10, ssl });
  pool.on('error', (e) => console.error('[db] idle client error', e.message));
  await pool.query('SELECT 1');
  return {
    kind: 'postgres',
    query: (sql, params) => pool.query(sql, params).then((r) => ({ rows: r.rows, rowCount: r.rowCount })),
    exec: (sql) => pool.query(sql),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const q = (sql, params) => client.query(sql, params).then((r) => ({ rows: r.rows, rowCount: r.rowCount }));
        const r = await fn(q);
        await client.query('COMMIT');
        return r;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function pgliteDriver(location) {
  const { PGlite, Mutex } = require('@electric-sql/pglite');
  const db = new PGlite(location === 'memory' ? undefined : location, { parsers: { 20: (v) => Number(v), 1700: (v) => Number(v) } });
  await db.waitReady;
  // PGlite has a single connection: run plain queries and transactions one at a time.
  const mutex = new Mutex();
  const wrap = (r) => ({ rows: r.rows, rowCount: r.affectedRows ?? r.rows.length });
  return {
    kind: 'pglite',
    query: (sql, params) => mutex.runExclusive(() => db.query(sql, params)).then(wrap),
    exec: (sql) => mutex.runExclusive(() => db.exec(sql)),
    transaction: (fn) => mutex.runExclusive(() => db.transaction((tx) => fn((sql, params) => tx.query(sql, params).then(wrap)))),
    close: () => db.close(),
  };
}

// ---------------------------------------------------------------- database
class Database {
  constructor(driver) {
    this.driver = driver;
    this.kind = driver.kind;
    this.als = new AsyncLocalStorage();
  }

  q(sql, params = []) {
    const ctx = this.als.getStore();
    const run = ctx && ctx.q ? ctx.q : this.driver.query;
    return run(toPg(sql), params);
  }

  async all(sql, params) { return (await this.q(sql, params)).rows; }
  async one(sql, params) { return (await this.q(sql, params)).rows[0] || null; }
  async run(sql, params) { return this.q(sql, params); }

  inTx() { const c = this.als.getStore(); return !!(c && c.q); }

  async tx(fn) {
    if (this.inTx()) return fn();
    const ctx = { q: null, after: [] };
    const result = await this.driver.transaction((q) => { ctx.q = q; return this.als.run(ctx, fn); });
    // Committed: now run deferred work (events, notifications) outside the transaction context.
    this.als.exit(() => { for (const f of ctx.after) { try { f(); } catch (e) { console.error('[db] afterCommit', e); } } });
    return result;
  }

  afterCommit(fn) {
    const ctx = this.als.getStore();
    if (ctx && ctx.q) ctx.after.push(fn);
    else this.als.exit(fn);
  }

  close() { return this.driver.close(); }
}

/** Open the database and create/upgrade the schema. */
async function open(url) {
  let driver;
  if (!url || url.startsWith('pglite:')) driver = await pgliteDriver((url || 'pglite:memory').slice('pglite:'.length) || 'memory');
  else if (/^postgres(ql)?:\/\//.test(url)) driver = await pgDriver(url);
  else throw new Error(`Unsupported DATABASE_URL: ${url.replace(/:[^:@/]*@/, ':***@')}`);
  await driver.exec(SCHEMA);
  return new Database(driver);
}

module.exports = { open, toPg };
