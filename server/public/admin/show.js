/* Dashboard "Show" tab: push an image / audio / video to every idle PC at once, synchronized —
   same on all, split across the room (video wall), or a different file per PC. */
(function () {
  'use strict';
  const L = () => window.LPC;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  let media = [];
  let state = { active: false };

  const ICON = { image: '🖼️', audio: '🎵', video: '🎬' };
  const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

  async function show() {
    if (!L().may('shows')) return;
    try {
      const r = await L().api('GET', '/api/admin/show');
      media = r.media || []; state = r.state || { active: false };
    } catch (e) { if (e.message !== 'auth') L().toast(e.message, true); return; }
    renderStatus(); renderMedia(); fillPicker(); onMode();
  }

  // ------------------------------------------------------------ running show banner
  function renderStatus() {
    const box = $('#showStatus');
    box.hidden = !state.active;
    if (!state.active) return;
    const modeText = { same: 'Same on every computer', wall: `Video wall${state.wall ? ` (${state.wall.rows}×${state.wall.cols})` : ''}`, manual: 'A different file per computer' }[state.mode] || state.mode;
    const name = state.mediaId ? (media.find((m) => m.id === state.mediaId) || {}).name : '';
    $('#showStatusText').textContent = `${modeText}${name ? ` · ${name}` : ''}${state.muted ? ' · muted' : ''}${state.loop ? ' · looping' : ''} · started by ${state.by || 'staff'}.`;
  }

  // ------------------------------------------------------------ media library
  function renderMedia() {
    const grid = $('#showMediaGrid');
    $('#showMediaEmpty').hidden = media.length > 0;
    grid.innerHTML = media.map((m) => `<div class="showcard" data-id="${m.id}">
      <div class="thumb" ${m.kind === 'image' ? `style="background-image:url('${m.url}')"` : ''}>${m.kind === 'image' ? '' : ICON[m.kind] || '📄'}</div>
      <div class="meta"><b title="${L().esc(m.name)}">${L().esc(m.name)}</b><span>${m.kind} · ${kb(m.bytes)}</span></div>
      <button type="button" class="btn secondary small del" data-del="${m.id}">Delete</button>
    </div>`).join('');
  }

  function fillPicker() {
    const sel = $('#showPick');
    const cur = sel.value;
    const usable = media.filter((m) => ($('#showMode').value !== 'wall' ? true : m.kind !== 'audio'));
    sel.innerHTML = usable.map((m) => `<option value="${m.id}">${L().esc(m.name)} (${m.kind})</option>`).join('')
      || '<option value="">— no media yet —</option>';
    if (cur && usable.some((m) => m.id === cur)) sel.value = cur;
  }

  function fillManual() {
    const snap = L().getSnap();
    const pcs = (snap ? snap.pcs : []).slice().sort((a, b) => (a.number || 0) - (b.number || 0));
    const opts = `<option value="">— black —</option>` + media.map((m) => `<option value="${m.id}">${L().esc(m.name)} (${m.kind})</option>`).join('');
    $('#showManualTable tbody').innerHTML = pcs.map((p) => `<tr><td>${L().esc(p.name || `PC ${p.number}`)}${p.zone ? ` <span class="muted small">${L().esc(p.zone)}</span>` : ''}</td>
      <td><select data-pc="${L().esc(p.id)}">${opts}</select></td></tr>`).join('')
      || '<tr><td colspan="2" class="muted">No computers yet.</td></tr>';
  }

  function onMode() {
    const mode = $('#showMode').value;
    $('#showManual').hidden = mode !== 'manual';
    $('#showPickWrap').hidden = mode === 'manual';
    $('#showWallHint').hidden = mode !== 'wall';
    if (mode === 'manual') fillManual(); else fillPicker();
  }

  // ------------------------------------------------------------ upload
  function readBase64(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = () => reject(new Error('Could not read the file.'));
      fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
      fr.readAsDataURL(file);
    });
  }
  function kindOf(mime) { return mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : ''; }

  async function upload(files) {
    let done = 0;
    for (const f of files) {
      const kind = kindOf(f.type || '');
      if (!kind) { L().toast(`${f.name}: not an image, audio or video.`, true); continue; }
      $('#showUpStatus').textContent = `Uploading ${f.name}…`;
      try {
        const data = await readBase64(f);
        const m = await L().api('POST', '/api/admin/show/media', { kind, mime: f.type, name: f.name, data });
        media.unshift(m); done += 1;
      } catch (e) { if (e.message !== 'auth') L().toast(`${f.name}: ${e.message}`, true); }
    }
    $('#showUpStatus').textContent = done ? `Added ${done} file${done > 1 ? 's' : ''}.` : '';
    renderMedia(); onMode();
  }

  // ------------------------------------------------------------ start / stop
  async function start() {
    const mode = $('#showMode').value;
    const body = { mode, loop: $('#showLoop').checked, muted: $('#showMuted').checked, countdownMs: Math.max(0, Number($('#showCountdown').value) || 0) * 1000 };
    if (mode === 'manual') {
      const mapping = {};
      $$('#showManualTable select').forEach((s) => { if (s.value) mapping[s.dataset.pc] = s.value; });
      if (!Object.keys(mapping).length) return L().toast('Give at least one computer a file to play.', true);
      body.mapping = mapping;
    } else {
      body.mediaId = $('#showPick').value;
      if (!body.mediaId) return L().toast('Choose a file to show.', true);
    }
    try {
      state = await L().api('POST', '/api/admin/show/start', body);
      renderStatus();
      L().toast('Show started on all idle computers.');
    } catch (e) { if (e.message !== 'auth') L().toast(e.message, true); }
  }

  async function stop() {
    try { state = await L().api('POST', '/api/admin/show/stop'); renderStatus(); L().toast('Show stopped.'); }
    catch (e) { if (e.message !== 'auth') L().toast(e.message, true); }
  }

  // ------------------------------------------------------------ wiring
  document.addEventListener('DOMContentLoaded', () => {
    $('#showMode').addEventListener('change', onMode);
    $('#showStart').addEventListener('click', start);
    $('#showStop').addEventListener('click', stop);
    $('#showUpload').addEventListener('change', (e) => { upload([...e.target.files]); e.target.value = ''; });
    $('#showMediaGrid').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-del]');
      if (!b) return;
      if (!(await L().ask('Delete this media?', 'Delete'))) return;
      try { await L().api('DELETE', `/api/admin/show/media/${b.dataset.del}`); media = media.filter((m) => m.id !== b.dataset.del); renderMedia(); onMode(); }
      catch (err) { if (err.message !== 'auth') L().toast(err.message, true); }
    });
  });

  window.Show = { show };
})();
