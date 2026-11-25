/* Patron phone flow: reserve at the entrance (/r) or scan a PC's lock screen (/p/:pcId?t=…). */
(function () {
  'use strict';
  const view = document.getElementById('view');
  const userBox = document.getElementById('user');
  let status = null;       // last /api/me response
  let fetchedAt = 0;       // Date.now() when status was fetched
  let notice = null;       // { kind: 'error'|'info', text }
  let pollTimer = null;
  let adminChoice = null;  // { pcId, pcNumber, t } when an admin scanned a PC's QR code

  // Confirmation as a dialog that fits the page (instead of the browser's plain box).
  window.LPC_confirm = (message) => new Promise((resolve) => {
    const m = String(message).match(/^(.*?\?)\s*([\s\S]*)$/);
    const d = document.createElement('dialog');
    d.className = 'confirm-dlg';
    d.innerHTML = '<form method="dialog"><h2></h2><p class="muted"></p><div class="confirm-actions"><button value="no" class="btn secondary">No</button><button value="yes" class="btn danger">Yes</button></div></form>';
    d.querySelector('h2').textContent = m ? m[1] : String(message);
    d.querySelector('p').textContent = m ? m[2] : '';
    document.body.appendChild(d);
    d.addEventListener('close', () => { resolve(d.returnValue === 'yes'); d.remove(); });
    d.showModal();
  });
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const mmss = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
  };
  const elapsed = () => Date.now() - fetchedAt;
  // Convert a server timestamp to the phone's clock (phones are often a bit off).
  const local = (serverT) => serverT - status.serverTime + fetchedAt;

  async function api(method, url, body) {
    const res = await fetch(url, {
      method, credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) { location.href = `/auth/google?next=${encodeURIComponent(location.pathname + location.search)}`; throw new Error('signin'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(data.message || 'Something went wrong.'); e.code = data.error; e.data = data; throw e; }
    return data;
  }

  // Action responses carry only the booking; keep who is signed in from /api/me.
  function setStatus(s) {
    const wasQueued = status && status.queue;
    status = { user: status && status.user, isAdmin: status && status.isAdmin, pushEnabled: status && status.pushEnabled, ...s };
    fetchedAt = Date.now();
    if (wasQueued && status.reservation) alertReady(status.reservation);
  }

  async function refresh() {
    try { setStatus(await api('GET', '/api/me')); } catch (e) { if (e.message !== 'signin') notice = { kind: 'error', text: 'Connection problem. Retrying…' }; }
    render();
  }

  async function start() {
    const m = location.pathname.match(/^\/p\/([^/]+)/);
    try {
      if (m) {
        const t = new URLSearchParams(location.search).get('t');
        const r = await api('POST', '/api/scan', { pcId: decodeURIComponent(m[1]), t });
        setStatus(r);
        if (r.result === 'started') notice = { kind: 'info', text: 'Unlocked! The computer is ready for you.' };
        if (r.result === 'admin_choice') adminChoice = { pcId: r.pcId, pcNumber: r.pcNumber, pcName: r.pcName, t: r.t };
        history.replaceState(null, '', '/r');
      } else {
        // Show an existing booking if there is one; otherwise book now.
        const s = await api('GET', '/api/me');
        setStatus(s);
        if (!s.reservation && !s.session && !s.user.banned) setStatus(await api('POST', '/api/reserve'));
      }
    } catch (e) {
      if (e.message === 'signin') return;
      notice = { kind: 'error', text: e.message };
      try { setStatus(await api('GET', '/api/me')); } catch { /* ignore */ }
      if (m) history.replaceState(null, '', '/r');
    }
    render();
    pollTimer = setInterval(refresh, 4000);
    setInterval(tickTimers, 1000);
  }

  function noticeHtml() {
    if (!notice) return '';
    return `<div class="alert ${notice.kind === 'error' ? 'error' : ''}" role="${notice.kind === 'error' ? 'alert' : 'status'}">${esc(notice.text)}</div>`;
  }

  // "Find your PC": floor map with the assigned PC highlighted and a walking path from the entrance.
  const mapCache = { pcId: null, html: '', loading: false };
  function mapBlock(pcId) {
    if (!pcId || !window.FloorMap) return '';
    if (mapCache.pcId !== pcId && !mapCache.loading) {
      mapCache.loading = true;
      api('GET', '/api/me/map').then((m) => {
        mapCache.pcId = pcId; mapCache.html = '';
        if (m.layout && m.target) {
          const FM = window.FloorMap;
          const item = (m.layout.data.items || []).find((i) => i.type === 'pc' && i.pcId === m.target);
          if (item) {
            const path = FM.findPath(m.layout.data, m.target);
            const extra = path ? FM.pathSvg(path, item) : '';
            mapCache.html = FM.render(m.layout.data, { pcs: m.pcs, assetUrl: (a) => `/api/map/asset/${a}`, selectedPcs: new Set([m.target]), extra, tooltips: false });
          }
        }
      }).catch(() => { mapCache.pcId = pcId; }).finally(() => { mapCache.loading = false; render(); });
    }
    return mapCache.pcId === pcId && mapCache.html
      ? `<details class="findpc" open><summary>Find your PC</summary><div class="phone-map">${mapCache.html}</div><p class="muted small center">Follow the line from the entrance.</p></details>`
      : '';
  }

  function render() {
    if (!status) { view.innerHTML = noticeHtml() || '<div class="spinner"></div>'; return; }
    const { reservation: r, session: s } = status;
    let html = noticeHtml();
    if (adminChoice) {
      html += `
        <div class="center"><span class="pill warn">Staff</span><div class="label" style="margin-top:10px">You scanned</div><div class="pc-number">${esc(adminChoice.pcName || `#${adminChoice.pcNumber}`)}</div></div>
        <p class="muted center">This computer stays on the guest account. As staff you can switch it to its admin account instead.</p>
        <button class="btn" id="goAdmin">Go to the admin account</button>
        <p class="muted center" style="margin:16px 0 6px">Or:</p>
        <label class="small muted">Maintenance duration
          <select id="maintMin" style="display:block;width:100%;margin:4px 0 12px;padding:10px;border-radius:10px;font:inherit">
            <option value="15">15 minutes</option><option value="30" selected>30 minutes</option><option value="60">1 hour</option><option value="120">2 hours</option>
          </select></label>
        <button class="btn secondary" id="maint">Start maintenance mode</button>
        <button class="btn secondary" id="asPatron">Use it as a guest instead</button>`;
      view.innerHTML = html;
      bind('goAdmin', () => act(async () => {
        const c = adminChoice; adminChoice = null;
        return api('POST', '/api/scan', { pcId: c.pcId, t: c.t, mode: 'admin' });
      }, (r2) => (r2.result === 'admin_account' ? `${r2.pcName || `PC #${r2.pcNumber}`}: the guest is being signed out. Sign in to the admin account on the computer. The guest comes back when you sign out.` : null)));
      bind('maint', () => act(async () => {
        const r2 = await api('POST', '/api/scan', { pcId: adminChoice.pcId, t: adminChoice.t, mode: 'maintenance', minutes: Number(document.getElementById('maintMin').value) });
        adminChoice = null;
        return r2;
      }, (r2) => `${r2.pcName || `PC #${r2.pcNumber}`} is in maintenance mode until ${clock(local(r2.until))}.`));
      bind('asPatron', () => act(async () => {
        const c = adminChoice; adminChoice = null;
        return api('POST', '/api/scan', { pcId: c.pcId, t: c.t, mode: 'patron' });
      }, (r2) => (r2.result === 'started' ? 'Unlocked! The computer is ready for you.' : null)));
      return;
    }
    if (s) {
      html += `
        <div class="center">
          <div class="label">You're on</div>
          <div class="pc-number">${esc(s.pcName)}</div>${s.location ? `<p class="muted">${esc(s.location)}</p>` : ''}
          <span class="pill ok">Session active</span>
        </div>
        <div class="center" style="margin:22px 0">
          <div class="label">Time left</div>
          <div class="big-time" data-until="${local(s.endsAt)}">${mmss(s.remainingMs - elapsed())}</div>
          <p class="muted small">Ends at ${esc(clock(local(s.endsAt)))}. Save your work before then – everything on the PC is erased when the session ends.</p>
        </div>
        ${s.canExtend
          ? `<button class="btn" id="extend">Add ${esc(s.extendMinutes)} minutes</button>`
          : (s.extendReason ? `<p class="muted small center">${esc(s.extendReason)}</p>` : '')}
        <button class="btn danger" id="end">End my session now</button>`;
    } else if (r) {
      html += `
        <div class="center">
          ${r.fromQueue ? '<span class="pill ok">Your turn!</span>' : ''}
          <div class="label">Your PC</div>
          <div class="pc-number">${esc(r.pcName)}</div>
          ${r.location ? `<p class="muted">${esc(r.location)}</p>` : ''}
        </div>
        <div class="facts">
          <div class="fact"><span class="label">Time</span><strong>${esc(r.durationMinutes)} min</strong></div>
          <div class="fact"><span class="label">Start before</span><strong>${esc(clock(local(r.arriveBy)))}</strong></div>
        </div>
        ${r.ticket ? `<p class="center muted small">Ticket <strong>#${esc(String(r.ticket).padStart(3, '0'))}</strong> – shown on the library screens</p>` : ''}
        ${mapBlock(r.pcId)}
        <div class="label">Code to type on the PC</div>
        <div class="code" aria-label="Code ${esc(r.code.split('').join(' '))}">${esc(r.code.slice(0, 3))} ${esc(r.code.slice(3))}</div>
        <p class="muted small center">Held for you for <strong data-until="${local(r.arriveBy)}">${mmss(r.arriveByRemainingMs - elapsed())}</strong>.
          You can also scan the QR code on ${esc(r.pcName)}'s screen with this phone.</p>
        <button class="btn secondary" id="cancel">I don't need it – cancel</button>`;
    } else if (status.queue) {
      const q = status.queue;
      html += `
        <div class="center">
          <div class="label">All computers are busy</div>
          <div class="pc-number">#${esc(q.position)}</div>
          <p>in the waiting line${q.waiting > 1 ? ` (${esc(q.waiting)} people waiting)` : ''}</p>
          ${q.estimateMinutes ? `<p class="muted">Estimated wait: about ${esc(q.estimateMinutes)} min</p>` : ''}
          ${q.ticket ? `<p>Your ticket: <strong class="ticket">#${esc(String(q.ticket).padStart(3, '0'))}</strong><br><span class="muted small">Watch for it on the library screens</span></p>` : ''}
        </div>
        ${notifyBlock()}
        <p class="muted small center">When a computer is free we hold it for you and show your PC number and code here. Keep your phone with you.</p>
        <button class="btn secondary" id="leave">Leave the waiting line</button>`;
    } else if (status.user && status.user.banned) {
      html += '<p>Your account can\'t book computers right now. Please ask at the help desk.</p>';
    } else if (status.hours && !status.hours.open) {
      html += `<h1>The library is closed</h1><p class="muted">${esc(status.hours.message)}</p>`;
    } else {
      const limits = [];
      if (status.dailyMaxSessions) limits.push(`${esc(status.sessionsToday)} of ${esc(status.dailyMaxSessions)} sessions`);
      if (status.dailyLimitMinutes) limits.push(`${esc(status.usedTodayMinutes)} of ${esc(status.dailyLimitMinutes)} min`);
      html += `
        <h1>No computer booked</h1>
        <p class="muted">Your session has ended or your reservation expired. Thanks for visiting!</p>
        ${limits.length ? `<p class="muted small">Used today: ${limits.join(' · ')}.</p>` : ''}
        <button class="btn" id="book">Get a computer</button>`;
    }
    view.innerHTML = html;

    if (status.user) {
      userBox.hidden = false;
      userBox.innerHTML = `<span>Signed in as ${esc(status.user.email)}</span>${status.isAdmin ? '<a href="/admin/">Admin</a>' : ''}<a href="/privacy">Privacy</a><a href="/auth/logout">Sign out</a>`;
    }
    bind('end', async () => {
      if (!await window.LPC_confirm('End your session now? The PC will be locked and your files erased.')) return;
      await act(() => api('POST', '/api/me/end'), 'Session ended.');
    });
    bind('cancel', async () => {
      if (!await window.LPC_confirm('Cancel this reservation?')) return;
      await act(() => api('POST', '/api/me/cancel'), 'Reservation cancelled.');
    });
    bind('book', () => act(() => api('POST', '/api/reserve'), null));
    bind('extend', () => act(() => api('POST', '/api/me/extend'), (r) => `Added ${r.extendedMinutes} minutes.`));
    bind('leave', async () => {
      if (!await window.LPC_confirm('Leave the waiting line? You will lose your place.')) return;
      await act(() => api('POST', '/api/me/leave-queue'), 'You left the waiting line.');
    });
    bind('notify', enableNotifications);
  }

  // ------------------------------------------------------------ notifications
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  let swReg = null;
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').then((r) => { swReg = r; }).catch(() => {});

  function notifyBlock() {
    if (pushSupported && status.pushEnabled && Notification.permission === 'granted') {
      return '<p class="alert center">🔔 Notifications are on – we\'ll alert this phone when your PC is ready.</p>';
    }
    if (pushSupported && Notification.permission !== 'denied' && (!isIOS || standalone)) {
      return '<button class="btn" id="notify">Notify me when my PC is ready</button>';
    }
    if (isIOS && !standalone) {
      return '<p class="alert small">To get a notification on iPhone: tap <strong>Share</strong> → <strong>Add to Home Screen</strong>, open it from there, and turn on notifications. Or keep this page open.</p>';
    }
    return '<p class="alert small">Keep this page open – it will ring and vibrate when your PC is ready.</p>';
  }

  async function enableNotifications() {
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { notice = { kind: 'error', text: 'Notifications are blocked. Keep this page open instead.' }; render(); return; }
      const reg = swReg || await navigator.serviceWorker.ready;
      const { publicKey } = await api('GET', '/api/push/key');
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
      await api('POST', '/api/push/subscribe', sub.toJSON());
      status.pushEnabled = true;
      notice = { kind: 'info', text: 'Notifications are on.' };
    } catch (e) {
      if (e.message !== 'signin') notice = { kind: 'error', text: 'Could not turn on notifications on this phone. Keep this page open instead.' };
    }
    render();
  }

  function b64ToBytes(s) {
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  /** In-page alert (works without push permission while the page is open). */
  function alertReady(r) {
    const title = `${r.pcName} is ready for you`;
    try { navigator.vibrate && navigator.vibrate([300, 120, 300, 120, 300]); } catch { /* ignore */ }
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.35, 0.7].forEach((t) => {
        const o = ctx.createOscillator(); const g = ctx.createGain();
        o.frequency.value = 880; g.gain.value = 0.2; o.connect(g); g.connect(ctx.destination);
        o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.2);
      });
    } catch { /* ignore */ }
    if (document.hidden && swReg && pushSupported && Notification.permission === 'granted' && !status.pushEnabled) {
      swReg.showNotification(title, { body: `Start before ${clock(local(r.arriveBy))}.`, tag: 'pc-ready', icon: '/assets/icon.svg' });
    }
    let on = false; const orig = 'Library Computers';
    clearInterval(alertReady.t);
    alertReady.t = setInterval(() => { document.title = (on = !on) ? `🔔 ${title}` : orig; }, 1000);
    setTimeout(() => { clearInterval(alertReady.t); document.title = orig; }, 60_000);
  }

  function bind(id, fn) { const el = document.getElementById(id); if (el) el.onclick = fn; }

  async function act(fn, okText) {
    view.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      const r = await fn();
      setStatus(r);
      const text = typeof okText === 'function' ? okText(r) : okText;
      notice = text ? { kind: 'info', text } : null;
    } catch (e) { if (e.message !== 'signin') notice = { kind: 'error', text: e.message }; }
    render();
  }

  function tickTimers() {
    let expired = false;
    document.querySelectorAll('[data-until]').forEach((el) => {
      const left = Number(el.dataset.until) - Date.now();
      el.textContent = mmss(left);
      if (left <= 0) expired = true;
    });
    if (expired) refresh();
  }

  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  start();
})();
