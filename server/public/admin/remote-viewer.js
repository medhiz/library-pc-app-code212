/* Live screen view and remote control of one PC (opened from the PC panel: "Live screen & control"). */
(function () {
  'use strict';
  const L = () => window.LPC;
  const $ = (id) => document.getElementById(id);
  let pc = null; let status = 'closed'; let control = false; let frames = 0; let fpsTimer = null; let silent = false;
  const pressed = new Set();

  // Browser key codes -> Windows virtual-key codes (printable characters are sent as text instead).
  const VK = {
    Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17, AltLeft: 18, AltRight: 18,
    Pause: 19, CapsLock: 20, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
    PrintScreen: 44, Insert: 45, Delete: 46, MetaLeft: 91, MetaRight: 92, ContextMenu: 93, NumLock: 144, ScrollLock: 145,
  };
  for (let i = 1; i <= 12; i++) VK[`F${i}`] = 111 + i;
  for (let i = 0; i <= 9; i++) { VK[`Digit${i}`] = 48 + i; VK[`Numpad${i}`] = 96 + i; }
  for (let c = 65; c <= 90; c++) VK[`Key${String.fromCharCode(c)}`] = c;

  const send = (msg) => L().wsSend({ ...msg, pcId: pc && pc.id });

  function open(p) {
    if (pc && pc.id !== p.id) close();
    pc = p; status = 'connecting'; control = false; frames = 0; silent = false;
    $('rv').hidden = false;
    $('rvTitle').textContent = `Live screen – ${p.name}`;
    $('rvImg').hidden = true; $('rvImg').removeAttribute('src');
    show('Connecting…', 'Connecting to the PC…');
    if (!send({ type: 'remote_start' })) show('Offline', 'Not connected to the server. Try again in a moment.');
    clearInterval(fpsTimer);
    fpsTimer = setInterval(() => { $('rvFps').textContent = status === 'live' ? `${frames} frame${frames === 1 ? '' : 's'}/s` : ''; frames = 0; }, 1000);
    $('rvBody').focus();
  }

  function close() {
    if (!pc) return;
    releaseAll();
    send({ type: 'remote_stop' });
    pc = null; status = 'closed'; control = false;
    clearInterval(fpsTimer);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    $('rv').hidden = true;
  }

  function show(pill, msg) {
    $('rvPill').textContent = pill;
    $('rvPill').className = `rv-pill ${status}${control ? ' control' : ''}`;
    $('rvMsg').textContent = msg || '';
    $('rvMsg').hidden = !msg;
    $('rvControl').disabled = status !== 'live';
    $('rvControl').textContent = control ? '👁 View only' : '🖱 Take control';
    $('rvBody').classList.toggle('control', control);
  }

  function onMessage(m) {
    if (!pc || (m.pcId && m.pcId !== pc.id)) return;
    if (m.silent && !silent) { silent = true; $('rvTitle').textContent = `Live screen – ${pc.name} · silent (the patron is not told)`; }
    if (m.type === 'remote_frame') {
      frames++;
      const img = $('rvImg');
      img.src = `data:image/jpeg;base64,${m.data}`;
      if (img.hidden) { img.hidden = false; if (status === 'live') show(pillText(), ''); }
      return;
    }
    switch (m.status) {
      case 'asking': status = 'asking'; show('Waiting for the patron…', 'The person at the PC is being asked to allow you to see the screen (30 seconds).'); break;
      case 'connecting': status = 'connecting'; show('Connecting…', 'Connecting to the PC…'); break;
      case 'live':
        status = 'live';
        if (!m.control && control) releaseAll();
        control = !!m.control;
        show(pillText(), $('rvImg').hidden ? 'Waiting for the first picture…' : '');
        if (m.pending) L().toast(m.pending);
        if (m.reason) L().toast(m.reason, true);
        break;
      case 'denied': status = 'denied'; control = false; show('Not allowed', m.reason || 'The person at the PC did not allow it.'); $('rvImg').hidden = true; break;
      case 'refused': status = 'refused'; control = false; show('Not available', m.reason || 'Not available.'); break;
      case 'unavailable': status = 'unavailable'; control = false; show('Not available', m.reason || 'Not available.'); break;
      case 'ended': status = 'ended'; control = false; show('Disconnected', m.reason || 'The view ended.'); break;
      default:
    }
  }
  const pillText = () => (control ? '● Live – you are in control' : '● Live – view only');

  // ------------------------------------------------------------------ control
  $('rvControl').onclick = () => {
    if (status !== 'live') return;
    if (control) { releaseAll(); send({ type: 'remote_control', on: false }); } else send({ type: 'remote_control', on: true });
    $('rvBody').focus();
  };

  const input = (ev) => { if (control && status === 'live') send({ type: 'remote_input', ev }); };
  function pos(e) {
    const r = $('rvImg').getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  }
  let lastMove = 0; let moveTimer = null; let pendingMove = null;
  $('rvImg').addEventListener('mousemove', (e) => {
    if (!control) return;
    pendingMove = pos(e);
    const now = Date.now();
    if (now - lastMove >= 33) { lastMove = now; input({ t: 'move', ...pendingMove }); pendingMove = null; } else if (!moveTimer) {
      moveTimer = setTimeout(() => { moveTimer = null; if (pendingMove) { lastMove = Date.now(); input({ t: 'move', ...pendingMove }); pendingMove = null; } }, 33);
    }
  });
  const BTN = { 0: 0, 1: 1, 2: 2 };
  $('rvImg').addEventListener('mousedown', (e) => { if (!control) return; e.preventDefault(); $('rvBody').focus(); input({ t: 'move', ...pos(e) }); input({ t: 'down', b: BTN[e.button] ?? 0 }); pressed.add(`b${BTN[e.button] ?? 0}`); });
  $('rvImg').addEventListener('mouseup', (e) => { if (!control) return; e.preventDefault(); input({ t: 'up', b: BTN[e.button] ?? 0 }); pressed.delete(`b${BTN[e.button] ?? 0}`); });
  $('rvImg').addEventListener('contextmenu', (e) => { if (control) e.preventDefault(); });
  $('rvImg').addEventListener('wheel', (e) => { if (!control) return; e.preventDefault(); input({ t: 'wheel', dy: e.deltaY > 0 ? -120 : 120 }); }, { passive: false });

  $('rvBody').addEventListener('keydown', (e) => {
    if (!control) { if (e.key === 'Escape' && !document.fullscreenElement) close(); return; }
    e.preventDefault(); e.stopPropagation();
    const printable = e.key.length === 1 && (!(e.ctrlKey || e.altKey || e.metaKey) || e.getModifierState('AltGraph'));
    if (printable) { input({ t: 'text', s: e.key }); return; }
    const vk = VK[e.code];
    if (!vk) return;
    pressed.add(vk);
    input({ t: 'key', vk, down: true });
  });
  $('rvBody').addEventListener('keyup', (e) => {
    if (!control) return;
    e.preventDefault(); e.stopPropagation();
    const vk = VK[e.code];
    if (!vk || !pressed.has(vk)) return;
    pressed.delete(vk);
    input({ t: 'key', vk, down: false });
  });
  $('rvBody').addEventListener('blur', releaseAll);

  function releaseAll() {
    for (const k of pressed) {
      if (typeof k === 'string') input({ t: 'up', b: Number(k.slice(1)) });
      else input({ t: 'key', vk: k, down: false });
    }
    pressed.clear();
  }

  $('rvClose').onclick = close;
  $('rvFull').onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else $('rv').requestFullscreen().catch(() => L().toast('Full screen is not available here', true));
    $('rvBody').focus();
  };
  window.addEventListener('beforeunload', () => { if (pc) send({ type: 'remote_stop' }); });

  window.RemoteViewer = { open, close, onMessage };
})();
