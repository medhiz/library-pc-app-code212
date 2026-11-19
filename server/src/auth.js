'use strict';
/**
 * Google OAuth 2.0 (authorization-code flow, server side) + cookie sessions.
 * No third-party auth library: the ID token is received directly from Google's
 * token endpoint over TLS, so per Google's docs its claims can be trusted after
 * checking iss / aud / exp.
 */
const crypto = require('crypto');
const express = require('express');

const COOKIE = 'lpc_sid';
const STATE_COOKIE = 'lpc_oauth';
const SESSION_DAYS = 30;

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookieStr(name, value, { maxAge, secure, path = '/' }) {
  let s = `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; SameSite=Lax`;
  if (maxAge !== undefined) s += `; Max-Age=${Math.floor(maxAge)}`;
  if (secure) s += '; Secure';
  return s;
}

function safeNext(next) {
  // Only allow local paths to avoid open redirects.
  return typeof next === 'string' && /^\/(?!\/)[\w\-./?=&%]*$/.test(next) ? next : '/r';
}

function createAuth({ config, library, db }) {
  const secure = config.publicUrl.startsWith('https://');
  const sign = (v) => crypto.createHmac('sha256', config.sessionSecret).update(v).digest('base64url');

  // Only a SHA-256 of the cookie value is stored, so a database leak doesn't hand out logins.
  const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

  async function createSession(res, userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const t = Date.now();
    await db.run('INSERT INTO web_sessions(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      [hashToken(token), userId, t, t + SESSION_DAYS * 86400_000]);
    res.append('Set-Cookie', cookieStr(COOKIE, token, { maxAge: SESSION_DAYS * 86400, secure }));
  }

  async function userFromReq(req) {
    const token = parseCookies(req)[COOKIE];
    if (!token || token.length > 100) return null;
    const row = await db.one('SELECT user_id FROM web_sessions WHERE token_hash = ? AND expires_at > ?', [hashToken(token), Date.now()]);
    return row ? library.getUser(row.user_id) : null;
  }

  /**
   * Staff role: { role: 'superadmin' | 'admin', permissions: [...] } or null for patrons.
   * ADMIN_EMAILS (server settings) are always super admins; others are added in the dashboard (Staff tab).
   */
  function roleOf(user) {
    if (!user || !user.email) return null;
    const email = String(user.email).toLowerCase();
    if (config.adminEmails.includes(email)) return { role: 'superadmin', permissions: [], fixed: true };
    const m = library.staffMember && library.staffMember(email);
    if (m) return { role: m.role, permissions: m.role === 'superadmin' ? [] : m.permissions };
    if (config.devLogin && config.adminEmails.length === 0) return { role: 'superadmin', permissions: [], fixed: true }; // local testing convenience
    return null;
  }
  function isAdmin(user) { return !!roleOf(user); }
  function isSuper(user) { const r = roleOf(user); return !!r && r.role === 'superadmin'; }
  /** May this staff member do it? Super admins may do everything. */
  function can(user, perm) {
    const r = roleOf(user);
    if (!r) return false;
    if (r.role === 'superadmin') return true;
    return perm !== 'superadmin' && r.permissions.includes(perm);
  }

  /** Attach req.user. Pages redirect to sign-in, APIs get 401. */
  function requireUser(req, res, next) {
    userFromReq(req).then((u) => {
      if (u) { req.user = u; return next(); }
      if (req.path.startsWith('/api/') || req.baseUrl.startsWith('/api')) return res.status(401).json({ error: 'signin_required' });
      return res.redirect(`/auth/google?next=${encodeURIComponent(req.originalUrl)}`);
    }, next);
  }

  function requireAdmin(req, res, next) {
    requireUser(req, res, () => {
      if (isAdmin(req.user)) return next();
      if (req.originalUrl.startsWith('/api/')) return res.status(403).json({ error: 'forbidden' });
      return res.status(403).send(page('Not allowed', `<p>${esc(req.user.email)} is not an administrator.</p><p><a href="/auth/logout">Sign out</a></p>`));
    });
  }

  const router = express.Router();

  router.get('/auth/google', (req, res) => {
    const next = safeNext(req.query.next);
    if (config.devLogin) return res.redirect(`/auth/dev?next=${encodeURIComponent(next)}`);
    const state = crypto.randomBytes(16).toString('base64url');
    const payload = `${state}|${next}`;
    res.append('Set-Cookie', cookieStr(STATE_COOKIE, `${payload}|${sign(payload)}`, { maxAge: 600, secure }));
    const p = new URLSearchParams({
      client_id: config.googleClientId,
      redirect_uri: `${config.publicUrl}/auth/google/callback`,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
    });
    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${p}`);
  });

  router.get('/auth/google/callback', async (req, res) => {
    try {
      const raw = parseCookies(req)[STATE_COOKIE] || '';
      const [state, next, sig] = raw.split('|');
      res.append('Set-Cookie', cookieStr(STATE_COOKIE, '', { maxAge: 0, secure }));
      if (!state || sig !== sign(`${state}|${next}`) || state !== req.query.state) {
        return res.status(400).send(page('Sign-in failed', '<p>Your sign-in link expired. Please scan the QR code again.</p>'));
      }
      if (req.query.error || !req.query.code) {
        return res.status(400).send(page('Sign-in cancelled', '<p>Sign-in was cancelled. Scan the QR code to try again.</p>'));
      }
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: String(req.query.code),
          client_id: config.googleClientId,
          client_secret: config.googleClientSecret,
          redirect_uri: `${config.publicUrl}/auth/google/callback`,
          grant_type: 'authorization_code',
        }),
      });
      if (!tokenRes.ok) throw new Error(`token endpoint ${tokenRes.status}`);
      const { id_token: idToken } = await tokenRes.json();
      const claims = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
      if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) throw new Error('bad iss');
      if (claims.aud !== config.googleClientId) throw new Error('bad aud');
      if (claims.exp * 1000 < Date.now()) throw new Error('expired token');
      if (!claims.email || claims.email_verified === false) throw new Error('email not verified');
      // Data minimization: only the email and name are kept (no Google ID, no profile photo).
      const user = await library.upsertUser({ email: claims.email, name: claims.name });
      await createSession(res, user.id);
      res.redirect(safeNext(next));
    } catch (e) {
      console.error('[auth] Google callback failed:', e.message);
      res.status(500).send(page('Sign-in failed', '<p>Something went wrong signing in with Google. Please try again.</p>'));
    }
  });

  if (config.devLogin) {
    router.get('/auth/dev', (req, res) => {
      const next = safeNext(req.query.next);
      res.send(page('Dev sign-in', `
        <p class="warn">Development mode – Google sign-in is replaced by this form.</p>
        <form method="post" action="/auth/dev">
          <input type="hidden" name="next" value="${esc(next)}">
          <label>Email<input name="email" type="email" required value="patron@gmail.com"></label>
          <label>Name<input name="name" value="Test Patron"></label>
          <button class="btn">Sign in</button>
        </form>`));
    });
    router.post('/auth/dev', express.urlencoded({ extended: false }), (req, res) => {
      const email = String(req.body.email || '').trim().toLowerCase();
      if (!email.includes('@')) return res.status(400).send('email required');
      library.upsertUser({ email, name: String(req.body.name || email) })
        .then((user) => createSession(res, user.id))
        .then(() => res.redirect(safeNext(req.body.next)))
        .catch((e) => res.status(500).send(e.message));
    });
  }

  router.get('/auth/logout', (req, res) => {
    const token = parseCookies(req)[COOKIE];
    if (token) db.run('DELETE FROM web_sessions WHERE token_hash = ?', [hashToken(token)]).catch(() => {});
    res.append('Set-Cookie', cookieStr(COOKIE, '', { maxAge: 0, secure }));
    res.redirect('/');
  });

  return { router, requireUser, requireAdmin, userFromReq, isAdmin, isSuper, roleOf, can };
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><link rel="stylesheet" href="/assets/app.css"></head>
<body><main class="card"><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

module.exports = { createAuth, parseCookies, esc, page };
