'use strict';
const fs = require('fs');
const path = require('path');

// Minimal .env loader (no dependency). Real environment variables win.
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

function buildConfig(env = process.env) {
  const isProd = env.NODE_ENV === 'production';
  const port = Number(env.PORT || (env.TLS_CERT_FILE ? 8443 : 8080));
  const config = {
    isProd,
    port,
    publicUrl: (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
    googleClientId: env.GOOGLE_CLIENT_ID || '',
    googleClientSecret: env.GOOGLE_CLIENT_SECRET || '',
    adminEmails: (env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    sessionSecret: env.SESSION_SECRET || '',
    // postgres://user:pass@host:5432/library   (production)   |   pglite:memory  /  pglite:./data/pg   (tests, local dev)
    databaseUrl: env.DATABASE_URL || (isProd ? '' : `pglite:${path.resolve(__dirname, '..', 'data', 'pg')}`),
    devLogin: !isProd && (env.DEV_LOGIN === '1' || env.DEV_LOGIN === 'true'),
    trustProxy: env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true',
    // TLS: either terminate here (cert + key files) or behind a reverse proxy (TRUST_PROXY=1).
    tlsCertFile: env.TLS_CERT_FILE || '',
    tlsKeyFile: env.TLS_KEY_FILE || '',
    // Production accepts only HTTPS/WSS (plain-HTTP requests are refused). REQUIRE_TLS=1 turns this on outside production too.
    requireTls: isProd || env.REQUIRE_TLS === '1',
    // Shown in the privacy notice (/privacy).
    libraryName: env.LIBRARY_NAME || 'the library',
    downloadsDir: env.DOWNLOADS_DIR || path.resolve(__dirname, '..', '..', 'release'), // LibraryPC-<version>.msi for the public /install page
    wolDirect: env.WOL_DIRECT !== '0', // the server also broadcasts Wake-on-LAN packets itself (useful when it is in the library's network)
    privacyContact: env.PRIVACY_CONTACT || 'the library help desk',
    privacyUpdated: env.PRIVACY_UPDATED || '',
  };

  const problems = [];
  if (!config.sessionSecret || config.sessionSecret.startsWith('change-me') || config.sessionSecret.length < 32) problems.push('SESSION_SECRET (at least 32 random characters)');
  if (!config.devLogin && (!config.googleClientId || !config.googleClientSecret)) problems.push('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET');
  if (isProd) {
    if (!/^postgres(ql)?:\/\//.test(config.databaseUrl)) problems.push('DATABASE_URL (postgres://… is required in production)');
    if (!config.publicUrl.startsWith('https://')) problems.push('PUBLIC_URL must start with https:// in production');
    if (!config.tlsCertFile && !config.trustProxy) problems.push('TLS: set TLS_CERT_FILE/TLS_KEY_FILE, or run behind an HTTPS reverse proxy with TRUST_PROXY=1');
  }
  if (problems.length) {
    const msg = `Missing or unsafe configuration: ${problems.join('; ')}. See .env.example.`;
    if (isProd) throw new Error(msg);
    console.warn(`[config] WARNING: ${msg}`);
    if (!config.sessionSecret || config.sessionSecret.length < 32) config.sessionSecret = 'dev-only-secret-dev-only-secret-dev-only';
  }
  return config;
}

loadDotEnv(path.join(__dirname, '..', '.env'));

module.exports = buildConfig();
module.exports.buildConfig = buildConfig;
