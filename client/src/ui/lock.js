/* Lock screen renderer. Talks to the main process only through window.lpc (preload). */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const lpc = window.lpc || demoBridge();
  let code = '';
  let busy = false;
  let view = null;
  let resTimerBase = null; // { ms, at }
  let idleTimer = null;
  let examTick = null;

  const mmss = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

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
    clearInterval(examTick); examTick = null;
    $('trackNote').hidden = !view.tracking;
    $('pcNumber').textContent = view.pc.name || `#${view.pc.number}`;
    const ready = view.phase === 'ready';
    if (view.phase === 'preparing') return setMessage('Preparing this computer…', 'One moment please.', { spinner: true });
    if (view.phase === 'ending') return setMessage('Session ended', 'Logging out and erasing files. Thank you for visiting the library!', { spinner: true });
    if (view.connection === 'service') return setMessage('Starting…', 'Waiting for the Library PC service. If this lasts more than a minute, please tell staff.', { spinner: true });
    if (view.fatal) return setMessage('This computer is not available', view.fatal, { danger: true });
    if (view.state === 'setup') return renderSetup();
    if (view.state === 'closed') return setMessage('The library is closed', view.closedMessage || 'Computers are closed for today.');
    if (view.state === 'disabled') return setMessage('Out of service', view.disabledReason || 'Please use another computer.', { danger: true });
    if (view.connection !== 'online') return setMessage('Connecting…', 'This computer cannot reach the library server right now. If this lasts, please ask staff.', { spinner: true });
    // Online exam: this PC is reserved. Candidates type the shared exam code to begin (open exam is shown by the exam window).
    if (view.exam && view.exam.phase !== 'open' && !view.session) return renderExamWait();

    $('message').hidden = true;
    $('setupPanel').hidden = true;
    $('qrPanel').hidden = !view.qrSvg;
    $('codePanel').hidden = false;
    if (view.qrSvg) {
      // Rendered as an <img> data URI so the SVG can never run script.
      $('qrImg').src = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(view.qrSvg)))}`;
    }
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

  /** New PC: QR code for staff, who tap its place on the map; the PC is locked meanwhile. */
  function renderSetup() {
    if (view.setupRejected) return setMessage('Not accepted', 'Library staff turned this computer down. It asks again in a few minutes.', { danger: true });
    if (!view.setup) {
      return setMessage('Setting up…', view.connection === 'online' ? 'Contacting the library server…' : 'This computer cannot reach the library server. Check the network cable, or tell staff.', { spinner: true });
    }
    $('message').hidden = true; $('codePanel').hidden = true;
    $('qrPanel').hidden = false; $('setupPanel').hidden = false;
    if (view.setup.qrSvg) $('qrImg').src = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(view.setup.qrSvg)))}`;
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
    if (r.ok) {
      setResult('Unlocked – welcome!', true);
    } else {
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
    if ($('staff').open) return;
    if (e.ctrlKey && e.altKey && e.shiftKey && e.key === 'F12') { openStaff(); return; }
    if (/^\d$/.test(e.key)) press(e.key);
    else if (e.key === 'Backspace') press('back');
    else if (e.key === 'Escape') press('clear');
  });

  // Staff maintenance mode (button in the footer, or Ctrl+Alt+Shift+F12)
  function openStaff() {
    if (!view || view.phase !== 'ready') return;
    $('staffErr').textContent = view.staffLockedMs ? `Locked for ${Math.ceil(view.staffLockedMs / 60000)} min after wrong passwords.` : '';
    $('staffPw').value = '';
    $('staff').showModal();
    $('staffPw').focus();
  }
  lpc.on('staff', openStaff);
  $('staffBtn').onclick = openStaff;
  $('staffCancel').onclick = () => $('staff').close();
  $('staffForm').onsubmit = async (e) => {
    e.preventDefault();
    $('staffErr').textContent = 'Checking…';
    const r = await lpc.staffUnlock($('staffPw').value, Number($('staffMin').value));
    $('staffPw').value = '';
    if (r && r.uninstall) $('staffErr').textContent = 'Removing Library PC from this computer…';
    else if (r && r.ok) $('staff').close();
    else $('staffErr').textContent = (r && r.error) || 'Wrong password.';
  };
  $('staffAdmin').onclick = async () => {
    if (!$('staffPw').value) { $('staffErr').textContent = 'Enter the staff password first.'; $('staffPw').focus(); return; }
    $('staffErr').textContent = 'Signing out the guest…';
    const r = await lpc.adminSwitch($('staffPw').value);
    $('staffPw').value = '';
    if (r && r.uninstall) $('staffErr').textContent = 'Removing Library PC from this computer…';
    else if (r && r.ok) { $('staff').close(); }
    else $('staffErr').textContent = (r && r.error) || 'Could not switch.';
  };

  lpc.on('state', (v) => { view = v; render(); });

  function tickClock() { $('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  tickClock(); setInterval(tickClock, 5000);
  setInterval(updateReservationBadge, 1000);
  drawDigits();

  // Browser preview without Electron: open lock.html?demo=free|reserved|offline|ending|disabled|preparing
  function demoBridge() {
    const mode = new URLSearchParams(location.search).get('demo') || 'free';
    const qr = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"><rect width="29" height="29" fill="#fff"/><path d="M1 1h7v7H1zM21 1h7v7h-7zM1 21h7v7H1z" fill="none" stroke="#000" stroke-width="1.6"/><path d="M3 3h3v3H3zM23 3h3v3h-3zM3 23h3v3H3zM11 2h2v2h-2zM14 5h2v3h-2zM10 10h3v2h-3zM15 11h4v2h-4zM20 14h3v3h-3zM11 15h2v4h-2zM16 17h3v2h-3zM22 20h3v2h-3zM13 22h4v2h-4zM19 24h2v3h-2zM24 24h3v3h-3z"/></svg>';
    const handlers = {};
    setTimeout(() => handlers.state && handlers.state({
      phase: ['ending', 'preparing'].includes(mode) ? mode : 'ready',
      connection: mode === 'offline' ? 'offline' : 'online',
      state: ['reserved', 'disabled', 'closed'].includes(mode) ? mode : 'free',
      closedMessage: 'Computers open at 09:00.',
      pc: { number: 47, name: 'PC 47' }, qrSvg: qr, lockMessage: 'Scan the QR code with your phone to get a computer.',
      disabledReason: 'Out of order – sorry!', reservationRemainingMs: 8 * 60_000 + 42_000,
    }), 50);
    return {
      on: (ch, cb) => { handlers[ch] = cb; },
      confirmCode: async (c) => (c === '123456' ? { ok: true } : { ok: false, error: 'That code is not right. Check the code on your phone.' }),
      staffUnlock: async () => ({ ok: false, error: 'Wrong password.' }),
    };
  }
})();
