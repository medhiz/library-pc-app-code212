




/* Lock screen renderer. Talks to the main process only through window.lpc (preload). */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const lpc = window.lpc || demoBridge();
  let code = '';
  let busy = false;
  let view = null;
  let revealed = false;
  let resTimerBase = null;
  let idleTimer = null;
  let examTick = null;
  let activeStaffReqId = null;
  let resetMode = false;

  const mmss = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const svgToDataUri = (svg) => `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;

  function setMessage(title, text, { spinner = false, danger = false } = {}) {
    $('qrPanel').hidden = true; $('codePanel').hidden = true; $('setupPanel').hidden = true;
    $('message').hidden = false;
    $('message').classList.toggle('danger', danger);
    $('msgSpinner').hidden = !spinner;
    $('msgTitle').textContent = title;
    $('msgText').textContent = text || '';
  }

  function render() {
    if (!view) return;
    const showOn = view.show && !view.session && view.state !== 'in_use' && view.state !== 'exam';
    applyShow(showOn ? view.show : null, view.clockOffset || 0);
    clearInterval(examTick); examTick = null;
    applyBackground();
    if (view.state !== 'free') revealed = false;
    $('useBtn').hidden = true; document.body.classList.remove('idle-hidden');
    $('trackNote').hidden = !view.tracking;
    $('pcNumber').textContent = view.pc.name || `#${view.pc.number}`;
    const ready = view.phase === 'ready';
    if (view.phase === 'preparing') return setMessage('Preparing this computer…', 'One moment please.', { spinner: true });
    if (view.phase === 'ending') return setMessage('Session ended', 'Logging out and erasing files. Thank you for visiting the library!', { spinner: true });
    if (view.connection === 'service') return setMessage('Starting…', 'Waiting for the Library PC service. If this lasts more than a minute, please tell staff.', { spinner: true });
    if (view.fatal) return setMessage('This computer is not available', view.fatal, { danger: true });
    if (view.state === 'setup') return renderSetup();
    if (view.state === 'closed') return setMessage('The library is closed', view.closedMessage || 'Computers are closed for today.');
    $('resetBtn').hidden = !(view.state === 'disabled' || /revoked/i.test(view.fatal || ''));
    if (view.state === 'disabled') return setMessage('Out of service', view.disabledReason || 'Please use another computer.', { danger: true });
    if (view.connection !== 'online') return setMessage('Connecting…', 'This computer cannot reach the library server right now. If this lasts, please ask staff.', { spinner: true });
    if (view.exam && view.exam.phase !== 'open' && !view.session) return renderExamWait();

    $('message').hidden = true;
    $('setupPanel').hidden = true;
    $('qrPanel').hidden = !view.qrSvg;
    $('codePanel').hidden = false;
    if (view.qrSvg) $('qrImg').src = svgToDataUri(view.qrSvg);
    const reserved = view.state === 'reserved';
    const showPanels = reserved || revealed;
    document.body.classList.toggle('idle-hidden', !showPanels);
    $('useBtn').hidden = showPanels;
    $('lockMessage').textContent = view.lockMessage || '';
    const badge = $('statusBadge');
    if (view.state === 'reserved') {
      badge.className = 'status reserved';
      resTimerBase = { ms: view.reservationRemainingMs, at: Date.now() };
      updateReservationBadge();
      $('qrTitle').textContent = 'Reserved? Scan with the same account';
    } else {
      badge.className = 'status';
      badge.textContent = 'Available';
      resTimerBase = null;
      $('qrTitle').textContent = 'Scan to use this computer';
    }
    document.querySelectorAll('#keypad button').forEach((b) => { b.disabled = !ready || busy; });
  }

  // ------------------------------------------------------------ show mode
  let curShowId = null;
  let showTimer = null;
  const clearShowTimer = () => { if (showTimer) { clearTimeout(showTimer); showTimer = null; } };

  function stopShow() {
    clearShowTimer();
    curShowId = null;
    const w = $('show'); if (!w) return;
    w.hidden = true; w.className = '';
    const v = $('showVid'); const a = $('showSnd');
    try { v.pause(); v.onloadedmetadata = null; v.removeAttribute('src'); v.load(); } catch { /* ignore */ }
    try { a.pause(); a.onloadedmetadata = null; a.removeAttribute('src'); a.load(); } catch { /* ignore */ }
    $('showImg').removeAttribute('src'); $('showImg').style.cssText = '';
    $('showVid').style.cssText = '';
    $('showAudio').hidden = true; $('showWait').hidden = true;
  }

  function applyShow(sh, offset) {
    if (!sh) { if (curShowId) stopShow(); return; }
    if (sh.id === curShowId) return;
    startShow(sh, offset || 0);
  }

  function cropStyle(el, wall) {
    if (!wall) { el.style.cssText = ''; return; }
    el.style.position = 'absolute';
    el.style.width = `${wall.cols * 100}%`;
    el.style.height = `${wall.rows * 100}%`;
    el.style.left = `${-wall.col * 100}%`;
    el.style.top = `${-wall.row * 100}%`;
    el.style.objectFit = 'cover';
  }

  function startShow(sh, offset) {
    stopShow();
    curShowId = sh.id;
    const wrap = $('show');
    wrap.hidden = false;
    const startLocal = (sh.startAt || 0) - offset;
    const wait = startLocal - Date.now();
    if (sh.blank) { wrap.className = ''; return; }
    if (sh.kind === 'image') {
      wrap.className = 'kind-image';
      const img = $('showImg');
      cropStyle(img, sh.wall);
      img.style.visibility = wait > 0 ? 'hidden' : 'visible';
      $('showWait').hidden = !(wait > 0);
      img.src = sh.url;
      if (wait > 0) showTimer = setTimeout(() => { $('showWait').hidden = true; img.style.visibility = 'visible'; }, Math.min(wait, 60000));
      return;
    }
    if (sh.kind === 'video') {
      wrap.className = 'kind-video';
      const v = $('showVid');
      cropStyle(v, sh.wall);
      v.loop = !!sh.loop; v.muted = !!sh.muted; v.playsInline = true;
      const begin = () => playMedia(v, startLocal, sh.loop);
      v.onloadedmetadata = begin;
      v.src = sh.url;
      if (v.readyState >= 1) begin();
      return;
    }
    if (sh.kind === 'audio') {
      wrap.className = ''; $('showAudio').hidden = false;
      const a = $('showSnd');
      a.loop = !!sh.loop; a.muted = !!sh.muted;
      const begin = () => playMedia(a, startLocal, sh.loop);
      a.onloadedmetadata = begin;
      a.src = sh.url;
      if (a.readyState >= 1) begin();
    }
  }

  function playMedia(el, startLocal, loop) {
    clearShowTimer();
    const go = () => {
      const elapsed = (Date.now() - startLocal) / 1000;
      const dur = el.duration || 0;
      if (elapsed <= 0) { try { el.currentTime = 0; } catch { /* ignore */ } el.play().catch(() => {}); return; }
      if (loop && dur > 0) { try { el.currentTime = elapsed % dur; } catch { /* ignore */ } }
      else if (dur > 0 && elapsed >= dur) return;
      else { try { el.currentTime = elapsed; } catch { /* ignore */ } }
      el.play().catch(() => {});
    };
    const wait = startLocal - Date.now();
    $('showWait').hidden = !(wait > 0);
    if (wait > 0) showTimer = setTimeout(() => { $('showWait').hidden = true; go(); }, Math.min(wait, 60000));
    else { $('showWait').hidden = true; go(); }
  }

  function renderSetup() {
    if (view.setupRejected) return setMessage('Not accepted', 'Library staff turned this computer down. It asks again in a few minutes.', { danger: true });
    if (!view.setup) {
      return setMessage('Setting up…', view.connection === 'online' ? 'Contacting the library server…' : 'This computer cannot reach the library server. Check the network cable, or tell staff.', { spinner: true });
    }
    $('message').hidden = true; $('codePanel').hidden = true;
    $('qrPanel').hidden = false; $('setupPanel').hidden = false;
    if (view.setup.qrSvg) $('qrImg').src = svgToDataUri(view.setup.qrSvg);
    $('qrTitle').textContent = 'Staff: scan to place this computer';
    $('lockMessage').textContent = '';
    $('setupCode').textContent = view.setup.code || '';
    $('setupUrl').textContent = String(view.setup.url || '').replace(/\/setup\/.*$/, '/setup');
  }

  function updateReservationBadge() {
    if (!resTimerBase) return;
    const left = resTimerBase.ms - (Date.now() - resTimerBase.at);
    $('statusBadge').textContent = `Reserved – waiting ${mmss(left)}`;
  }

  function renderExamWait() {
    const ex = view.exam;
    $('message').hidden = true; $('setupPanel').hidden = true; $('qrPanel').hidden = true;
    $('codePanel').hidden = false;
    $('trackNote').hidden = true;
    const badge = $('statusBadge'); badge.className = 'status reserved'; badge.textContent = 'Exam';
    const ready = ex.phase === 'ready' || Date.now() >= ex.startsAt;
    const at = new Date(ex.startsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (ready) {
      $('codeHint').textContent = `${ex.title} — enter your exam code to begin.`;
      if (!busy) setResult('');
    } else {
      $('codeHint').textContent = `${ex.title} — starts at ${at}.`;
      setResult(`Starts in ${mmss(ex.startsAt - Date.now())}`, true);
      examTick = setInterval(render, 1000);
    }
    document.querySelectorAll('#keypad button').forEach((b) => { b.disabled = !ready || busy; });
  }

  function drawDigits() {
    const cells = $('digits').children;
    for (let i = 0; i < 6; i++) { cells[i].textContent = code[i] || ''; cells[i].classList.toggle('filled', i < code.length); }
  }

  function setResult(text, ok) { $('result').textContent = text || ''; $('result').classList.toggle('ok', !!ok); }

  async function submit() {
    busy = true; render();
    setResult('Checking…', true);
    const r = await lpc.confirmCode(code);
    busy = false;
    if (r.ok) setResult('Unlocked – welcome!', true);
    else {
      setResult(r.error || 'That code did not work.');
      $('digits').classList.remove('shake'); void $('digits').offsetWidth; $('digits').classList.add('shake');
    }
    code = ''; drawDigits(); render();
  }

  function press(k) {
    if (busy || !view || view.phase !== 'ready') return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { code = ''; drawDigits(); setResult(''); }, 30_000);
    if (k === 'back') code = code.slice(0, -1);
    else if (k === 'clear') code = '';
    else if (/^\d$/.test(k) && code.length < 6) code += k;
    if (code.length > 0 && k !== 'back' && k !== 'clear') setResult('');
    drawDigits();
    if (code.length === 6) submit();
  }

  $('keypad').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) press(b.dataset.k); });
  document.addEventListener('keydown', (e) => {
    if ($('staff').open || $('guest').open) return;
    if (e.ctrlKey && e.altKey && e.shiftKey && e.key === 'F12') { resetMode = false; openStaff(); return; }
    if (/^\d$/.test(e.key)) press(e.key);
    else if (e.key === 'Backspace') press('back');
    else if (e.key === 'Escape') press('clear');
  });

  // ------------------------------------------------------------ Upgraded Staff Dialog
  function setStaffErr(msg, ok = false) {
    $('staffErr').textContent = msg || '';
    $('staffErr').classList.toggle('ok', !!ok);
  }

  function selectStaffTab(tab) {
    document.querySelectorAll('#staffTabs button').forEach((b) => b.classList.toggle('on', b.dataset.stab === tab));
    $('stab-qr').hidden = tab !== 'qr';
    $('staffForm').hidden = tab !== 'code';
    $('staffWinForm').hidden = tab !== 'win';
    setStaffErr('');
    if (tab === 'qr') loadStaffQr();
    else if (tab === 'code') $('staffPw').focus();
    else if (tab === 'win') $('staffWinUser').focus();
  }

  async function loadStaffQr() {
    if (!lpc.requestElevation) {
      $('staffQrBox').innerHTML = '<span class="dlg-hint">Unavailable in demo mode.</span>';
      return;
    }
    $('staffQrBox').innerHTML = '<span class="dlg-hint">Requesting QR…</span>';
    $('staffQrStatus').textContent = '';
    const r = await lpc.requestElevation({ kind: 'staff_unlock', reason: 'Lock screen Staff button' });
    if (!r || !r.ok) {
      $('staffQrBox').innerHTML = '<span class="dlg-hint">Offline</span>';
      $('staffQrStatus').textContent = (r && r.error) || 'Server unreachable — use Code/TOTP or Windows/AD tab.';
      return;
    }
    activeStaffReqId = r.id;
    const img = document.createElement('img');
    img.alt = 'Staff Passkey QR';
    img.src = svgToDataUri(r.qrSvg);
    $('staffQrBox').innerHTML = '';
    $('staffQrBox').appendChild(img);
    $('staffQrStatus').textContent = 'Waiting for staff approval (valid 5 min)…';
  }

  function openStaff() {
    if (!view || view.phase !== 'ready') return;
    $('staffTitle').textContent = resetMode ? 'Reset Setup (Staff)' : 'Staff Verification';
    $('staffTabs').hidden = resetMode;
    $('staffPw').value = '';
    $('staffWinPw').value = '';
    $('staff').showModal();
    if (resetMode) {
      selectStaffTab('code');
      setStaffErr('Enter the staff password, admin code, or offline TOTP to reset setup.');
    } else if (view.connection === 'online' && lpc.requestElevation) {
      selectStaffTab('qr');
    } else {
      selectStaffTab('code');
    }
    if (view.staffLockedMs) setStaffErr(`Locked for ${Math.ceil(view.staffLockedMs / 60000)} min after wrong attempts.`);
  }

  $('staffTabs').onclick = (e) => { const b = e.target.closest('[data-stab]'); if (b) selectStaffTab(b.dataset.stab); };
  $('staffQrRefresh').onclick = loadStaffQr;
  $('staffBtn').onclick = () => { resetMode = false; openStaff(); };
  $('resetBtn').onclick = () => { resetMode = true; openStaff(); };
  $('staffCancel').onclick = () => $('staff').close();
  $('staffCancelQr').onclick = () => $('staff').close();
  $('staffCancelWin').onclick = () => $('staff').close();
  $('staffWinAction').onchange = () => { $('staffWinMinWrap').hidden = $('staffWinAction').value === 'admin_switch'; };

  lpc.on('staff', () => { resetMode = false; openStaff(); });
  if (lpc.on) {
    lpc.on('elevation-decision', (d) => {
      if (!$('staff').open || !d || (activeStaffReqId && d.id !== activeStaffReqId)) return;
      if (d.decision === 'approved') {
        setStaffErr(`Approved by ${d.by || 'staff'} (${d.method || ''}).`, true);
        setTimeout(() => $('staff').close(), 600);
      } else {
        setStaffErr(d.note || 'Request denied by staff.');
      }
    });
  }

  async function submitCodeAction(action) {
    const val = $('staffPw').value;
    if (!val) { setStaffErr('Enter a code or password first.'); $('staffPw').focus(); return; }
    setStaffErr('Checking…');
    if (resetMode) {
      const r2 = lpc.resetSetup ? await lpc.resetSetup(val) : { ok: false, error: 'Not available here.' };
      $('staffPw').value = '';
      if (r2 && r2.ok) { resetMode = false; $('staff').close(); setStaffErr(''); }
      else setStaffErr((r2 && r2.error) || 'Wrong code or password.');
      return;
    }
    const mins = Number($('staffMin').value) || 30;
    const r = lpc.verifyStaffCode
      ? await lpc.verifyStaffCode({ code: val, purpose: 'staff', action, minutes: mins })
      : (action === 'admin_switch' ? await lpc.adminSwitch(val) : await lpc.staffUnlock(val, mins));
    $('staffPw').value = '';
    if (r && r.uninstall) setStaffErr('Removing Library PC from this computer…', true);
    else if (r && r.guestForm) { $('staff').close(); openGuestForm(); }
    else if (r && r.ok) $('staff').close();
    else setStaffErr((r && r.error) || 'Invalid code or password.');
  }

  $('staffForm').onsubmit = (e) => { e.preventDefault(); submitCodeAction('maintenance'); };
  $('staffInstall').onclick = () => submitCodeAction('install_mode');
  $('staffAdmin').onclick = () => submitCodeAction('admin_switch');

  $('staffWinForm').onsubmit = async (e) => {
    e.preventDefault();
    const username = $('staffWinUser').value.trim();
    const password = $('staffWinPw').value;
    if (!username || !password) { setStaffErr('Enter Windows username and password.'); return; }
    setStaffErr('Verifying Windows credentials…');
    const r = lpc.verifyWindows
      ? await lpc.verifyWindows({ username, password, action: $('staffWinAction').value, minutes: Number($('staffWinMin').value) || 30 })
      : { ok: false, error: 'Windows verification not available here.' };
    $('staffWinPw').value = '';
    if (r && r.ok) $('staff').close();
    else setStaffErr((r && r.error) || 'Invalid Windows credentials.');
  };

  function openGuestForm() {
    $('guestName').value = ''; $('guestErr').textContent = '';
    $('guest').showModal(); setTimeout(() => $('guestName').focus(), 50);
  }
  if (lpc.guestStart) {
    $('guestCancel').onclick = () => $('guest').close();
    $('guestForm').onsubmit = async (e) => {
      e.preventDefault();
      const name = $('guestName').value.trim();
      if (!name) { $('guestErr').textContent = 'Please enter your name.'; return; }
      $('guestErr').textContent = 'Starting…';
      const r = await lpc.guestStart(name);
      if (r && r.ok) $('guest').close();
      else $('guestErr').textContent = (r && r.error) || 'Could not start.';
    };
  }

  function applyBackground() {
    if (view && view.lockBackground) { document.body.style.setProperty('--lock-bg', `url("${view.lockBackground}")`); document.body.classList.add('has-bg'); }
    else document.body.classList.remove('has-bg');
  }
  $('useBtn').onclick = () => { revealed = true; render(); };

  lpc.on('state', (v) => { view = v; render(); });

  function tickClock() { $('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  tickClock(); setInterval(tickClock, 5000);
  setInterval(updateReservationBadge, 1000);
  drawDigits();

  function demoBridge() {
    const mode = new URLSearchParams(location.search).get('demo') || 'free';
    const qr = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"><rect width="29" height="29" fill="#fff"/><path d="M1 1h7v7H1zM21 1h7v7h-7zM1 21h7v7H1z" fill="none" stroke="#000" stroke-width="1.6"/></svg>';
    const handlers = {};
    setTimeout(() => handlers.state && handlers.state({
      phase: ['ending', 'preparing'].includes(mode) ? mode : 'ready',
      connection: mode === 'offline' ? 'offline' : 'online',
      state: ['reserved', 'disabled', 'closed'].includes(mode) ? mode : 'free',
      closedMessage: 'Computers open at 09:00.',
      pc: { number: 47, name: 'PC 47' }, qrSvg: qr, lockMessage: 'Scan the QR code with your phone to get a computer.',
      disabledReason: 'Out of order – sorry!', reservationRemainingMs: 8 * 60_000 + 42_000,
      show: null, clockOffset: 0,
    }), 50);
    return {
      on: (ch, cb) => { handlers[ch] = cb; },
      confirmCode: async (c) => (c === '123456' ? { ok: true } : { ok: false, error: 'That code is not right.' }),
      staffUnlock: async () => ({ ok: false, error: 'Wrong password.' }),
    };
  }
})();
