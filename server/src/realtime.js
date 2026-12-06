'use strict';
/**
 * WebSocket endpoints:
 *   /ws/pc     – one connection per library PC. Authenticated BEFORE the upgrade with the PC's own
 *                device token:  Authorization: Bearer lpc_…   (only its SHA-256 is stored server-side)
 *   /ws/admin  – admin dashboards (cookie session, admin accounts only, Origin-checked)
 *   /ws/display / /ws/tv – public read-only TV screens
 * In production only secure connections (WSS) are accepted.
 */
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

function createRealtime({ server, library, config, auth, isSecure }) {
  const pcWss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  const adminWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const tvWss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const pcSockets = new Map(); // pcId -> ws
  const badAuth = new Map();   // ip -> { n, until }
  let shuttingDown = false;

  const allowedOrigin = (() => { try { return new URL(config.publicUrl).origin; } catch { return null; } })();
  const clientIp = (req) => {
    if (config.trustProxy && req.headers['x-forwarded-for']) {
      return String(req.headers['x-forwarded-for']).split(',')[0].trim();
    }
    return req.socket.remoteAddress || '';
  };

  const reject = (socket, status, text) => { socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`); socket.destroy(); };

  server.on('upgrade', async (req, socket, head) => {
    try {
      const { pathname } = new URL(req.url, 'http://x');
      if (config.requireTls && !isSecure(req)) return reject(socket, 403, 'WSS required');
      if (pathname === '/ws/pc') {
        const ip = clientIp(req);
        const b = badAuth.get(ip);
        if (b && b.until > Date.now()) return reject(socket, 429, 'Too Many Requests');
        const m = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i);
        const pc = m ? await library.authenticateDevice(m[1]) : null;
        if (!pc) {
          const n = (b && b.until > Date.now() - 60_000 ? b.n : 0) + 1;
          badAuth.set(ip, { n, until: n >= 10 ? Date.now() + 5 * 60_000 : 0 });
          console.warn(`[ws] rejected PC connection from ${ip}: invalid device token`);
          return reject(socket, 401, 'Unauthorized');
        }
        badAuth.delete(ip);
        pcWss.handleUpgrade(req, socket, head, (ws) => pcWss.emit('connection', ws, req, pc));
      } else if (pathname === '/ws/display' || pathname === '/ws/tv') {
        if (tvWss.clients.size >= 200) return reject(socket, 503, 'Too many displays');
        tvWss.handleUpgrade(req, socket, head, (ws) => tvWss.emit('connection', ws, req));
      } else if (pathname === '/ws/admin') {
        const origin = req.headers.origin;
        if (origin) {
          const hostOrigin = req.headers.host ? `${isSecure(req) ? 'https' : 'http'}://${req.headers.host}` : '';
          if (origin !== allowedOrigin && origin !== hostOrigin) {
            return reject(socket, 403, 'Forbidden Origin');
          }
        }
        const user = await auth.userFromReq(req);
        if (!auth.isAdmin(user)) return reject(socket, 403, 'Forbidden');
        adminWss.handleUpgrade(req, socket, head, (ws) => adminWss.emit('connection', ws, req, user));
      } else {
        socket.destroy();
      }
    } catch (e) {
      console.error('[ws] upgrade', e);
      socket.destroy();
    }
  });

  const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };

  // Pushes are serialized per PC so an older state (slow QR render) never overtakes a newer one.
  const chains = new Map();
  function enqueue(pcId, fn) {
    const prev = chains.get(pcId) || Promise.resolve();
    const next = prev.then(fn).catch((e) => { if (!shuttingDown) console.error('[ws] push failed', e); });
    chains.set(pcId, next);
    next.finally(() => { if (chains.get(pcId) === next) chains.delete(pcId); });
    return next;
  }
  function pushState(pcId) {
    return enqueue(pcId, async () => {
      const ws = pcSockets.get(pcId);
      if (!ws || shuttingDown) return;
      const st = await library.clientState(pcId);
      if (!st) return;
      if (st.qrUrl) st.qrSvg = await QRCode.toString(st.qrUrl, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
      send(ws, st);
    });
  }

  // ------------------------------------------------------------- PC clients
  pcWss.on('connection', (ws, req, pc) => {
    const pcId = pc.id;
    ws.isAlive = true;
    ws.isPc = true;
    ws.lastSeen = Date.now();
    ws.on('pong', () => { ws.isAlive = true; });
    const old = pcSockets.get(pcId);
    if (old && old !== ws) old.close(4000, 'replaced by new connection');
    pcSockets.set(pcId, ws);
    let ready = false;

    ws.on('message', async (data) => {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      ws.lastSeen = Date.now();
      try {
        if (!ready) {
          if (msg.type !== 'hello') return;
          ready = true;
          await library.setOnline(pcId, true, msg.version);
          if (msg.net) await library.setNetInfo(pcId, msg.net).catch(() => {});
          const fresh = await library.getPc(pcId);
          if (msg.maintenanceUntil > Date.now() && !await library.openSessionForPc(pcId)) {
            await library.startMaintenance(pcId, { until: Number(msg.maintenanceUntil), by: String(msg.maintenanceBy || 'staff password'), notifyPc: false }, `${pcId} (pc)`).catch((e) => console.warn('[ws] maintenance sync', e.message));
          } else if (!msg.maintenanceUntil && fresh.maintenance_until > Date.now()) {
            await library.endMaintenance(pcId, `${pcId} (pc restarted)`, { notifyPc: false });
          }
          if (msg.activeSessionId) {
            const open = await library.openSessionForPc(pcId);
            if (!open || open.id !== msg.activeSessionId) send(ws, { type: 'end', sessionId: msg.activeSessionId, reason: 'time_up' });
          }
          pushState(pcId);
          setTimeout(() => library.autoDeviceScan(pcId).catch(() => {}), 1500);
          return;
        }
        library.touch(pcId);
        switch (msg.type) {
          case 'heartbeat':
            send(ws, { type: 'pong', serverTime: Date.now() });
            break;
          case 'confirm_code':
            try { await library.confirmCode(pcId, String(msg.code || '')); send(ws, { type: 'code_result', ok: true }); } catch (e) { send(ws, { type: 'code_result', ok: false, error: e.message }); }
            break;
          case 'extend_request':
            try { const r = await library.extendForPc(pcId); send(ws, { type: 'extend_result', ok: true, minutes: r.minutes }); } catch (e) { send(ws, { type: 'extend_result', ok: false, error: e.message }); }
            break;
          case 'session_ended': {
            const s = await library.openSessionForPc(pcId);
            if (s && s.id === Number(msg.sessionId)) await library.endSession(s.id, msg.reason === 'time_up' ? 'time_up' : 'user', `${pcId} (pc)`);
            else pushState(pcId);
            break;
          }
          case 'maintenance_started':
            try { await library.startMaintenance(pcId, { until: Number(msg.until), by: String(msg.by || 'staff password'), notifyPc: false }, `${pcId} (pc)`); } catch (e) { send(ws, { type: 'error', error: e.message }); }
            break;
          case 'maintenance_ended':
            await library.endMaintenance(pcId, `${pcId} (pc: ${String(msg.reason || 'ended').slice(0, 40)})`, { notifyPc: false });
            break;
          case 'state_request':
            pushState(pcId);
            break;
          case 'uninstall_attempt':
            await library.reportUninstall(pcId, msg.by).catch(() => {});
            break;
          case 'offline_sessions': {
            const list = Array.isArray(msg.sessions) ? msg.sessions : [];
            try { await library.recordOfflineSessions(pcId, list); send(ws, { type: 'offline_sessions_ack', refs: list.map((s) => String((s && s.ref) || '')).filter(Boolean) }); } catch (e) { send(ws, { type: 'error', error: e.message }); }
            break;
          }
          case 'accounts':
            await library.accountsReport(pcId, msg);
            break;
          case 'admin_password':
            if (await library.storeAdminPassword(pcId, msg)) send(ws, { type: 'admin_password_ack', account: String(msg.account || '') });
            break;
          case 'activity':
            await library.recordActivity(pcId, msg);
            break;
          case 'devices_list':
            await library.saveDeviceBaseline(pcId, msg.devices);
            break;
          case 'devices_status':
            await library.deviceStatus(pcId, msg.missing);
            break;
          case 'apps_list':
            await library.setPcApps(pcId, msg.apps);
            break;
          case 'app_result':
            break;
          case 'elevation_request':
            try {
              const view = await library.createElevationRequest(pcId, msg);
              const qrSvg = await QRCode.toString(view.verifyUrl, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
              send(ws, { type: 'elevation_created', reqId: msg.reqId || null, id: view.id, verifyUrl: view.verifyUrl, qrSvg, expiresAt: view.expiresAt });
            } catch (e) {
              send(ws, { type: 'elevation_created', reqId: msg.reqId || null, error: e.message });
            }
            break;
          case 'elevation_auto':
            await library.auditAutoElevation(pcId, msg).catch(() => {});
            break;
          case 'otp_verify':
            try {
              const r = await library.consumeOneTimeCode(pcId, String(msg.code || ''), String(msg.purpose || 'any'));
              send(ws, { type: 'otp_result', reqId: msg.reqId || null, ...r });
            } catch (e) {
              send(ws, { type: 'otp_result', reqId: msg.reqId || null, ok: false, error: e.message });
            }
            break;
          case 'remote_status':
            await remoteStatusFromPc(pcId, msg);
            break;
          case 'remote_frame': {
            const r = remotes.get(pcId);
            if (!r || r.id !== msg.id || r.status !== 'live' || typeof msg.data !== 'string' || msg.data.length > 480_000) break;
            if (r.admin.readyState === 1 && r.admin.bufferedAmount < 2 * 1024 * 1024) {
              r.admin.send(JSON.stringify({ type: 'remote_frame', pcId, w: Number(msg.w) || 0, h: Number(msg.h) || 0, data: msg.data }));
            }
            break;
          }
          default:
            break;
        }
      } catch (e) {
        if (!shuttingDown) send(ws, { type: 'error', error: e.message });
      }
    });

    ws.on('close', () => {
      if (shuttingDown) return;
      if (pcSockets.get(pcId) === ws) {
        pcSockets.delete(pcId);
        library.setOnline(pcId, false).catch(() => {});
        endRemote(pcId, 'The PC disconnected.', false);
      }
    });
  });

  library.on('pc', (pcId) => { pushState(pcId); });
  library.on('end', (pcId, sessionId, reason) => enqueue(pcId, () => send(pcSockets.get(pcId), { type: 'end', sessionId, reason })));
  library.on('maintenance', (pcId, until, by, install) => enqueue(pcId, () => send(pcSockets.get(pcId), { type: 'maintenance', until, by, install: !!install })));
  library.on('command', (pcId, cmd) => enqueue(pcId, () => send(pcSockets.get(pcId), cmd)));
  library.on('maintenance-end', (pcId) => enqueue(pcId, () => send(pcSockets.get(pcId), { type: 'maintenance_end' })));
  library.on('show', () => { for (const id of pcSockets.keys()) pushState(id); });
  library.on('pc-revoked', (pcId) => { const ws = pcSockets.get(pcId); if (ws) ws.close(4003, 'device token changed'); });

  // ------------------------------------------------------------- admins
  function pruneRevokedAdmin(c) {
    if (auth.isAdmin(c.user)) return false;
    for (const [pcId, r] of remotes) if (r.admin === c) endRemote(pcId, 'Staff access revoked.', true);
    c.close(4003, 'no longer staff');
    return true;
  }

  let pending = null;
  function broadcastAdmins() {
    if (pending || adminWss.clients.size === 0 || shuttingDown) return;
    pending = setTimeout(async () => {
      pending = null;
      try {
        const snap = JSON.stringify({ type: 'snapshot', data: await library.snapshot() });
        for (const c of adminWss.clients) {
          if (c.readyState !== 1 || pruneRevokedAdmin(c)) continue;
          c.send(snap);
        }
      } catch (e) { if (!shuttingDown) console.error('[ws] snapshot', e); }
    }, 300);
  }
  library.on('changed', broadcastAdmins);
  library.on('account-alert', (a) => { const msg = JSON.stringify({ type: 'alert', data: { ...a, category: 'account' } }); for (const c of adminWss.clients) if (c.readyState === 1 && !pruneRevokedAdmin(c)) c.send(msg); });
  library.on('staff-alert', (a) => { const msg = JSON.stringify({ type: 'alert', data: { ...a, category: 'report' } }); for (const c of adminWss.clients) if (c.readyState === 1 && !pruneRevokedAdmin(c) && auth.isSuper(c.user)) c.send(msg); });
  library.on('device-alert', (a) => { const msg = JSON.stringify({ type: 'alert', data: a }); for (const c of adminWss.clients) if (c.readyState === 1 && !pruneRevokedAdmin(c)) c.send(msg); });
  library.on('app-alert', (a) => { const msg = JSON.stringify({ type: 'alert', data: { ...a, category: 'app' } }); for (const c of adminWss.clients) if (c.readyState === 1 && !pruneRevokedAdmin(c)) c.send(msg); });
  library.on('pc-apps', (pcId) => { const msg = JSON.stringify({ type: 'apps', pcId }); for (const c of adminWss.clients) if (c.readyState === 1 && !pruneRevokedAdmin(c)) c.send(msg); });
  library.on('elevation-request', (ev) => {
    const msg = JSON.stringify({ type: 'elevation_request', data: ev });
    for (const c of adminWss.clients) if (c.readyState === 1 && !pruneRevokedAdmin(c) && auth.can(c.user, 'elevation')) c.send(msg);
  });
  library.on('elevation-updated', (ev) => {
    const msg = JSON.stringify({ type: 'elevation_updated', data: ev });
    for (const c of adminWss.clients) if (c.readyState === 1 && !pruneRevokedAdmin(c) && auth.can(c.user, 'elevation')) c.send(msg);
  });

  adminWss.on('connection', async (ws, req, user) => {
    ws.isAlive = true;
    ws.user = user || {};
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data) => {
      if (pruneRevokedAdmin(ws)) return;
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      if (String(msg.type || '').startsWith('remote_') && msg.type !== 'remote_stop' && !auth.can(ws.user, 'remote')) {
        return send(ws, { type: 'remote', pcId: msg.pcId, status: 'refused', reason: 'A super admin has not allowed you to use the live screen.' });
      }
      handleAdminRemote(ws, msg).catch((e) => send(ws, { type: 'remote', pcId: msg.pcId, status: 'ended', reason: e.message }));
    });
    ws.on('close', () => { for (const [pcId, r] of remotes) if (r.admin === ws) endRemote(pcId, 'Staff closed the viewer.', true); });
    try { send(ws, { type: 'snapshot', data: await library.snapshot() }); } catch { /* next broadcast */ }
  });

  // ------------------------------------------------------------- live screen view / remote control
  const remotes = new Map();
  const who = (ws) => ws.user.name || ws.user.email || 'staff';
  const actorOf = (ws) => ws.user.email || 'staff';
  const KEYS = new Set(['move', 'down', 'up', 'wheel', 'key', 'text']);

  function cleanInput(ev) {
    if (!ev || !KEYS.has(ev.t)) return null;
    const num = (v, a, b) => { const n = Number(v); return Number.isFinite(n) ? Math.min(b, Math.max(a, n)) : null; };
    switch (ev.t) {
      case 'move': { const x = num(ev.x, 0, 1); const y = num(ev.y, 0, 1); return x === null || y === null ? null : { t: 'move', x, y }; }
      case 'down': case 'up': return { t: ev.t, b: [0, 1, 2].includes(ev.b) ? ev.b : 0 };
      case 'wheel': { const dy = num(ev.dy, -1200, 1200); return dy === null ? null : { t: 'wheel', dy: Math.round(dy) }; }
      case 'key': { const vk = num(ev.vk, 1, 254); return vk === null ? null : { t: 'key', vk: Math.round(vk), down: !!ev.down }; }
      case 'text': return typeof ev.s === 'string' && ev.s.length ? { t: 'text', s: ev.s.slice(0, 200) } : null;
      default: return null;
    }
  }

  async function handleAdminRemote(ws, msg) {
    const pcId = String(msg.pcId || '');
    const r = remotes.get(pcId);
    switch (msg.type) {
      case 'remote_start': {
        const mode = library.settings().remoteView;
        if (mode === 'off') return send(ws, { type: 'remote', pcId, status: 'refused', reason: 'Live screen view is turned off (Settings → Privacy).' });
        const pcWs = pcSockets.get(pcId);
        if (!pcWs) return send(ws, { type: 'remote', pcId, status: 'refused', reason: 'The PC is offline.' });
        if (r && r.admin !== ws) return send(ws, { type: 'remote', pcId, status: 'refused', reason: `${r.by} is already viewing this PC.` });
        if (r) endRemote(pcId, null, true);
        const ask = mode === 'ask' && !!(await library.openSessionForPc(pcId));
        const silent = mode === 'silent';
        const id = require('crypto').randomBytes(9).toString('base64url');
        remotes.set(pcId, { id, admin: ws, by: who(ws), status: ask ? 'asking' : 'connecting', control: false, ask, silent, startedAt: Date.now() });
        send(pcWs, { type: 'remote_start', id, by: who(ws), ask, silent });
        send(ws, { type: 'remote', pcId, status: ask ? 'asking' : 'connecting', control: false, silent });
        await library.audit(actorOf(ws), 'remote.request', `${pcId}${ask ? ' (asking the patron)' : ''}${silent ? ' (silent – not shown at the PC)' : ''}`);
        return undefined;
      }
      case 'remote_control': {
        if (!r || r.admin !== ws || r.status !== 'live') return undefined;
        const ask = library.settings().remoteView === 'ask' && !!(await library.openSessionForPc(pcId));
        send(pcSockets.get(pcId), { type: 'remote_control', id: r.id, on: !!msg.on, ask: !!msg.on && ask });
        if (msg.on) send(ws, { type: 'remote', pcId, status: 'live', control: r.control, pending: ask ? 'Asking the patron to allow control…' : 'Taking control…' });
        return undefined;
      }
      case 'remote_input': {
        if (!r || r.admin !== ws || r.status !== 'live' || !r.control) return undefined;
        const ev = cleanInput(msg.ev);
        if (ev) send(pcSockets.get(pcId), { type: 'remote_input', id: r.id, ev });
        return undefined;
      }
      case 'remote_stop':
        if (r && r.admin === ws) endRemote(pcId, null, true);
        return undefined;
      default:
        return undefined;
    }
  }

  async function remoteStatusFromPc(pcId, msg) {
    const r = remotes.get(pcId);
    if (!r || r.id !== msg.id) return;
    const reason = String(msg.reason || '').slice(0, 200);
    if (msg.status === 'live') {
      const wasLive = r.status === 'live'; const hadControl = r.control;
      r.status = 'live'; r.control = !!msg.control;
      send(r.admin, { type: 'remote', pcId, status: 'live', control: r.control, reason });
      if (!wasLive) await library.audit(actorOf(r.admin), 'remote.start', `${pcId}${r.ask ? ' (patron allowed)' : ''}`);
      if (r.control !== hadControl) await library.audit(actorOf(r.admin), r.control ? 'remote.control' : 'remote.view_only', pcId);
      else if (reason) await library.audit(actorOf(r.admin), 'remote.control_denied', `${pcId}: ${reason}`);
      return;
    }
    remotes.delete(pcId);
    const status = ['denied', 'unavailable'].includes(msg.status) ? msg.status : 'ended';
    send(r.admin, { type: 'remote', pcId, status, reason });
    await library.audit(actorOf(r.admin), status === 'denied' ? 'remote.denied' : 'remote.stop', `${pcId}${reason ? `: ${reason}` : ''}`);
  }

  function endRemote(pcId, reason, tellPc) {
    const r = remotes.get(pcId);
    if (!r) return;
    remotes.delete(pcId);
    if (tellPc) send(pcSockets.get(pcId), { type: 'remote_stop', id: r.id });
    if (reason) send(r.admin, { type: 'remote', pcId, status: 'ended', reason });
    library.audit(actorOf(r.admin), 'remote.stop', `${pcId}${reason ? `: ${reason}` : ''}`).catch(() => {});
  }

  // ------------------------------------------------------------- TV screens (/display)
  let tvPending = null;
  function broadcastTv() {
    if (tvPending || tvWss.clients.size === 0 || shuttingDown) return;
    tvPending = setTimeout(async () => {
      tvPending = null;
      const bySlug = new Map();
      for (const c of tvWss.clients) if (c.readyState === 1) { if (!bySlug.has(c.screen)) bySlug.set(c.screen, []); bySlug.get(c.screen).push(c); }
      for (const [slug, clients] of bySlug) {
        try {
          const data = await library.publicDisplay(slug || null);
          const msg = JSON.stringify({ type: 'display', data });
          for (const c of clients) { c.zones = data.screen.zones; c.send(msg); }
        } catch {
          for (const c of clients) c.close(4004, 'unknown screen');
        }
      }
    }, 250);
  }
  library.on('changed', broadcastTv);
  library.on('display', broadcastTv);
  library.on('layout', () => { broadcastTv(); broadcastAdmins(); });
  library.on('assigned', (a) => {
    const ann = library.publicAnnouncement(a);
    if (!ann) return;
    const msg = JSON.stringify({ type: 'announce', data: ann });
    for (const c of tvWss.clients) if (c.readyState === 1 && (!c.zones || !c.zones.length || c.zones.includes(ann.zone))) c.send(msg);
  });
  tvWss.on('connection', async (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', () => {});
    ws.screen = String(new URL(req.url, 'http://x').searchParams.get('screen') || '').slice(0, 40);
    try {
      const data = await library.publicDisplay(ws.screen || null);
      ws.zones = data.screen.zones;
      send(ws, { type: 'display', data });
    } catch { ws.close(4004, 'unknown screen'); }
  });

  // ------------------------------------------------------------- timers
  const intervals = [];
  intervals.push(setInterval(() => {
    for (const wss of [pcWss, adminWss, tvWss]) {
      for (const ws of wss.clients) {
        if (!ws.isAlive) { ws.terminate(); continue; }
        if (ws.isPc && Date.now() - ws.lastSeen > 90_000) { ws.terminate(); continue; }
        ws.isAlive = false;
        ws.ping();
      }
    }
  }, 20_000));
  intervals.push(setInterval(() => { for (const id of pcSockets.keys()) pushState(id); }, 60_000));
  intervals.push(setInterval(broadcastAdmins, 15_000));
  intervals.push(setInterval(broadcastTv, 30_000));

  return {
    sendMessage(pcId, text, seconds = 60) {
      const ws = pcSockets.get(pcId);
      if (!ws) return false;
      send(ws, { type: 'message', text: String(text).slice(0, 500), seconds: Math.min(3600, Math.max(5, Number(seconds) || 60)) });
      return true;
    },
    isConnected: (pcId) => pcSockets.has(pcId),
    connectedCount: () => pcSockets.size,
    close() {
      shuttingDown = true;
      intervals.forEach(clearInterval);
      clearTimeout(pending); clearTimeout(tvPending);
      for (const wss of [pcWss, adminWss, tvWss]) { for (const ws of wss.clients) ws.terminate(); wss.close(); }
    },
  };
}

module.exports = { createRealtime };
