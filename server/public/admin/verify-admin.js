/* Dashboard V1 Verification Module:
   - Live Install & Elevation Request popup + list
   - One-Time Staff Code generator
   - Staff WebAuthn Passkey registration & management
   - Master Offline Staff Authenticator (Superadmin-only QR + Rotate)
   - Pre-Approved Lab Dev Tools (XAMPP, VMware, …) CRUD */
(function () {
  'use strict';
  const L = () => window.LPC;
  const $ = (s, r = document) => r.querySelector(s);
  const dt = (t) => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–');

  let devApps = [];
  let trustedPubs = [];
  let cachedPresets = null;
  let currentPopup = null;
  let masterTotpHideTimer = null;

  function b64uToBytes(s) {
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }
  function bytesToB64u(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // ------------------------------------------------------------ Approvals tab
  async function show() {
    ensureMasterTotpPanel();
    fillOtpPcSelect();
    await Promise.all([loadElevations(), loadPasskeys()]);
    if ($('#otpPanel')) $('#otpPanel').hidden = !L().may('elevation');
  }

  function fillOtpPcSelect() {
    const sel = $('#otpPc');
    if (!sel) return;
    const snap = L().getSnap();
    const cur = sel.value;
    const opts = '<option value="">Any computer</option>'
      + ((snap && snap.pcs) || []).map((p) => `<option value="${L().esc(p.id)}">${L().esc(p.name)}${p.location ? ` (${L().esc(p.location)})` : ''}</option>`).join('');
    sel.innerHTML = opts;
    if (cur) sel.value = cur;
  }

  async function loadElevations() {
    const box = $('#elevList');
    if (!box) return;
    const status = $('#elevStatusFilter') ? $('#elevStatusFilter').value : 'pending';
    let rows = [];
    try { rows = await L().api('GET', `/api/admin/elevations?status=${encodeURIComponent(status)}`); } catch (e) { if (e.message !== 'auth') L().toast(e.message, true); return; }
    const esc = L().esc;
    const canApprove = L().may('elevation');
    box.innerHTML = rows.map((r) => {
      const who = r.user ? `${esc(r.user.name || r.user.email)} <span class="muted">(${esc(r.user.email)})</span>` : (r.kind === 'staff_unlock' ? 'Lock screen Staff button' : 'Guest');
      const sig = r.fileName
        ? (r.trusted ? `<span class="tag free">✓ ${esc(r.publisher || 'Verified')}</span>` : '<span class="tag ending">⚠ Unsigned / untrusted</span>')
        : '';
      const actions = r.status === 'pending' && canApprove
        ? `<button class="btn small" data-ev-open="${esc(r.id)}">Review &amp; Decide…</button>`
        : `<span class="tag ${r.status === 'approved' ? 'free' : r.status === 'denied' ? 'disabled' : 'offline'}">${esc(r.status)}${r.decidedBy ? ` by ${esc(r.decidedBy)}${r.method ? ` (${esc(r.method)})` : ''}` : ''}</span>`;
      return `<div class="req">
        <div>
          <b>${esc(r.pcName)}</b>${r.zone ? ` <span class="muted">· ${esc(r.zone)}</span>` : ''} — ${who}
          <div class="meta">
            ${r.fileName ? `File: <b>${esc(r.fileName)}</b> ${sig}<br>` : ''}
            ${r.filePath ? `<code>${esc(r.filePath)}</code><br>` : ''}
            ${r.reason ? `Reason: <b>${esc(r.reason)}</b> · ` : ''}${dt(r.createdAt)}
          </div>
        </div>
        <div class="actions" style="margin:0">${actions}</div>
      </div>`;
    }).join('') || '<p class="muted small">No requests right now.</p>';
  }

  // ------------------------------------------------------------ Master Offline Authenticator (Superadmin only)
  function ensureMasterTotpPanel() {
    if ($('#masterTotpPanel') || !$('#tab-verify')) return;
    const div = document.createElement('div');
    div.id = 'masterTotpPanel';
    div.className = 'panel form su-only';
    div.innerHTML = `
      <h2>Master Offline Authenticator (All PCs)</h2>
      <p class="muted">Scan this QR code <b>once</b> into Google Authenticator, 2FAS, Bitwarden, or Yubico Authenticator on your phone or USB YubiKey. Its 30-second 6-digit code unlocks the Staff dialog and approves student Rights <b>100% offline on any PC</b>.</p>
      <div class="actions">
        <button type="button" class="btn" id="masterTotpShowBtn">🔐 Show Authenticator QR</button>
        <button type="button" class="btn danger" id="masterTotpRotateBtn">↻ Rotate Master Key</button>
      </div>
      <div id="masterTotpBox" style="margin-top:12px"></div>`;
    $('#tab-verify').appendChild(div);

    const renderMasterQr = (r) => {
      const esc = L().esc;
      $('#masterTotpBox').innerHTML = `
        <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;padding:14px;border:1px solid var(--line);border-radius:12px;background:var(--surface-2)">
          <img src="${esc(r.qrDataUrl)}" alt="Master Authenticator QR" style="width:180px;height:180px;background:#fff;padding:8px;border-radius:10px">
          <div style="flex:1;min-width:220px">
            <p style="margin:0 0 8px"><b>Scan in Google Authenticator / Yubico Authenticator</b><br><span class="muted small">Account: ${esc(r.issuer)}:${esc(r.label)} · 30 s · 6 digits</span></p>
            <div class="pwbox"><span class="muted small">Base32 Key</span><code id="masterTotpB32">${esc(r.base32)}</code><button type="button" class="btn secondary small" id="masterTotpCopy">Copy</button></div>
            <p class="small" style="color:var(--danger);margin:8px 0 0">⚠ Keep this secret private — anyone with this code can unlock any lab PC offline. Hidden automatically in 90 seconds; this view was logged.</p>
          </div>
        </div>`;
      $('#masterTotpCopy').onclick = () => navigator.clipboard.writeText($('#masterTotpB32').textContent).then(() => L().toast('Master key copied')).catch(() => {});
      clearTimeout(masterTotpHideTimer);
      masterTotpHideTimer = setTimeout(() => { if ($('#masterTotpBox')) $('#masterTotpBox').innerHTML = ''; }, 90_000);
    };

    $('#masterTotpShowBtn').onclick = () => L().act(async () => {
      renderMasterQr(await L().api('GET', '/api/admin/master-totp'));
    });
    $('#masterTotpRotateBtn').onclick = async () => {
      if (!await window.LPC_confirm('Rotate the Master Offline Authenticator key? Old phones and YubiKeys will stop working once PCs receive the new key.')) return;
      L().act(async () => {
        renderMasterQr(await L().api('POST', '/api/admin/master-totp/rotate'));
      }, 'Master key rotated and pushed to all online PCs');
    };
  }

  // ------------------------------------------------------------ Live Approval Popup
  function openApprovalDialog(ev) {
    if (!ev || !L().may('elevation')) return;
    currentPopup = ev;
    const esc = L().esc;
    const dlg = $('#elevDialog');
    const isStaff = ev.kind === 'staff_unlock';
    $('#elevDlgTitle').textContent = isStaff ? `Staff Unlock Request — ${ev.pcName}` : `Install / Rights Request — ${ev.pcName}`;
    const who = ev.user ? `${ev.user.name || ev.user.email} (${ev.user.email})` : (isStaff ? 'Lock screen Staff button' : 'Guest');
    const sig = ev.fileName
      ? (ev.trusted ? `<span class="tag free">✓ Verified: ${esc(ev.publisher)}</span>` : '<span class="tag ending">⚠ Unsigned / untrusted</span>')
      : '';
    const modeOpts = isStaff
      ? `<option value="maintenance">Maintenance mode (30 min, wipe on end)</option>
         <option value="install_mode">Install mode (60 min, keep apps, no wipe)</option>
         <option value="admin_switch">Switch to Windows Admin account</option>`
      : `${ev.filePath ? '<option value="run_file_temp">Run this file once (wipe after session)</option><option value="run_file_keep">Run this file once (keep permanently)</option>' : ''}
         <option value="temp_admin">Temporary elevated window (15 min — XAMPP / VMware)</option>`;

    $('#elevDlgBody').innerHTML = `
      <dl class="dl" style="margin:10px 0">
        <dt>Computer</dt><dd><b>${esc(ev.pcName)}</b>${ev.zone ? ` (${esc(ev.zone)})` : ''}</dd>
        <dt>Who</dt><dd>${esc(who)}</dd>
        ${ev.fileName ? `<dt>File</dt><dd><b>${esc(ev.fileName)}</b> ${sig}</dd>` : ''}
        ${ev.filePath ? `<dt>Path</dt><dd><code>${esc(ev.filePath)}</code></dd>` : ''}
        ${ev.fileSha256 ? `<dt>SHA-256</dt><dd class="small muted">${esc(ev.fileSha256)}</dd>` : ''}
        ${ev.reason ? `<dt>Reason</dt><dd><b>${esc(ev.reason)}</b></dd>` : ''}
      </dl>
      <label>Approval mode<select id="elevDlgMode">${modeOpts}</select></label>
      <label>Note (optional)<input id="elevDlgNote" maxlength="200" placeholder="Shown on the student's PC"></label>`;

    $('#elevDlgActions').innerHTML = `
      <button type="button" class="btn secondary" id="elevDlgClose">Close</button>
      <button type="button" class="btn danger" id="elevDlgDeny">Deny</button>
      <button type="button" class="btn" id="elevDlgApprove">Approve</button>`;

    const decide = async (decision) => {
      const v = $('#elevDlgMode').value;
      let mode = v;
      let keepApp = false;
      let minutes = 15;
      if (v === 'run_file_temp') { mode = 'run_file'; keepApp = false; }
      else if (v === 'run_file_keep') { mode = 'run_file'; keepApp = true; }
      else if (v === 'install_mode') { mode = 'maintenance'; keepApp = true; minutes = 60; }
      else if (v === 'maintenance') { minutes = 30; }
      const note = $('#elevDlgNote').value.trim();
      await L().act(async () => {
        await L().api('POST', `/api/admin/elevations/${encodeURIComponent(ev.id)}/decide`, { decision, mode, minutes, keepApp, note });
        dlg.close();
        currentPopup = null;
        if (!$('#tab-verify').hidden) loadElevations();
      }, decision === 'approved' ? `Approved on ${ev.pcName}` : `Denied on ${ev.pcName}`);
    };
    $('#elevDlgClose').onclick = () => { dlg.close(); currentPopup = null; };
    $('#elevDlgDeny').onclick = () => decide('denied');
    $('#elevDlgApprove').onclick = () => decide('approved');
    if (!dlg.open) dlg.showModal();
  }

  function onElevationRequest(ev) {
    if (!$('#tab-verify').hidden) loadElevations();
    openApprovalDialog(ev);
  }

  function onElevationUpdated(ev) {
    if (currentPopup && currentPopup.id === ev.id && ev.status !== 'pending') {
      $('#elevDialog').close();
      currentPopup = null;
      L().toast(`${ev.pcName}: request ${ev.status} by ${ev.decidedBy || 'staff'}`);
    }
    if (!$('#tab-verify').hidden) loadElevations();
  }

  // ------------------------------------------------------------ One-Time Staff Code
  if ($('#otpForm')) {
    $('#otpForm').onsubmit = (e) => {
      e.preventDefault();
      L().act(async () => {
        const r = await L().api('POST', '/api/admin/otp', {
          pcId: $('#otpPc').value || null,
          purpose: $('#otpPurpose').value,
          minutes: Number($('#otpMins').value) || 3,
        });
        const exp = new Date(r.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        $('#otpResult').innerHTML = `<div class="pwbox"><span class="muted small">One-Time Code</span><code id="otpCodeVal">${L().esc(r.code)}</code><button type="button" class="btn secondary small" id="otpCopyBtn">Copy</button><span class="muted small">Expires at ${exp} · single use</span></div>`;
        $('#otpCopyBtn').onclick = () => navigator.clipboard.writeText($('#otpCodeVal').textContent).then(() => L().toast('Code copied')).catch(() => {});
      });
    };
  }

  // ------------------------------------------------------------ Staff Passkeys (WebAuthn)
  async function loadPasskeys() {
    const box = $('#pkList');
    if (!box) return;
    let keys = [];
    try { keys = await L().api('GET', '/api/admin/passkeys'); } catch { return; }
    const esc = L().esc;
    box.innerHTML = keys.length
      ? `<ul class="devlist">${keys.map((k) => `<li class="ok"><span>🔐</span><b>${esc(k.label)}</b><span class="muted">added ${dt(k.createdAt)}${k.lastUsedAt ? ` · last used ${dt(k.lastUsedAt)}` : ''}</span><button type="button" class="btn danger small" data-pk-del="${esc(k.id)}">Remove</button></li>`).join('')}</ul>`
      : '<p class="muted small">No passkeys registered for your account yet.</p>';
  }

  if ($('#pkAddForm')) {
    $('#pkAddForm').onsubmit = async (e) => {
      e.preventDefault();
      if (!window.PublicKeyCredential || !navigator.credentials) {
        return L().toast('Passkeys require HTTPS and a modern browser.', true);
      }
      const label = $('#pkLabel').value.trim() || 'Passkey';
      await L().act(async () => {
        const opts = await L().api('POST', '/api/admin/passkeys/register/options');
        const cred = await navigator.credentials.create({
          publicKey: {
            ...opts,
            challenge: b64uToBytes(opts.challenge),
            user: { ...opts.user, id: b64uToBytes(opts.user.id) },
            excludeCredentials: (opts.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBytes(c.id) })),
          },
        });
        await L().api('POST', '/api/admin/passkeys/register/verify', {
          label,
          response: {
            clientDataJSON: bytesToB64u(cred.response.clientDataJSON),
            attestationObject: bytesToB64u(cred.response.attestationObject),
          },
        });
        $('#pkLabel').value = '';
        await loadPasskeys();
      }, 'Passkey registered ✓');
    };
  }

  if ($('#pkList')) {
    $('#pkList').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-pk-del]');
      if (!b) return;
      if (!await window.LPC_confirm('Remove this passkey from your account?')) return;
      L().act(async () => { await L().api('DELETE', `/api/admin/passkeys/${encodeURIComponent(b.dataset.pkDel)}`); await loadPasskeys(); }, 'Passkey removed');
    });
  }

  // ------------------------------------------------------------ Pre-Approved Dev Apps & Trusted Publishers (Settings tab)
  async function loadDevApps() {
    const tbody = $('#devAppsTable tbody');
    if (tbody) {
      try { devApps = await L().api('GET', '/api/admin/dev-apps'); } catch { /* keep */ }
      renderDevApps();
    }
    const pubBody = $('#pubTable tbody');
    if (pubBody) {
      try { trustedPubs = await L().api('GET', '/api/admin/trusted-publishers'); } catch { /* keep */ }
      renderPubs();
    }
  }

  async function fetchPresets() {
    if (!cachedPresets) cachedPresets = await L().api('GET', '/api/admin/dev-apps/presets');
    return cachedPresets;
  }

  function renderDevApps() {
    const tbody = $('#devAppsTable tbody');
    if (!tbody) return;
    const esc = L().esc;
    tbody.innerHTML = devApps.map((a, idx) => `<tr>
      <td><b>${esc(a.name)}</b></td>
      <td><code>${esc(a.path)}</code></td>
      <td class="muted small">${a.sha256 ? esc(a.sha256.slice(0, 16)) + '…' : 'any'}</td>
      <td><button type="button" class="btn danger small" data-da-del="${idx}">Remove</button></td>
    </tr>`).join('') || '<tr><td colspan="4" class="muted">No pre-approved dev tools yet. Add one below or click Load Lab Dev Tool Presets.</td></tr>';
  }

  function renderPubs() {
    const tbody = $('#pubTable tbody');
    if (!tbody) return;
    const esc = L().esc;
    tbody.innerHTML = trustedPubs.map((p, idx) => `<tr>
      <td><b>${esc(p.name)}</b></td>
      <td><code>${esc(p.cn)}</code></td>
      <td><button type="button" class="btn danger small" data-pub-del="${idx}">Remove</button></td>
    </tr>`).join('') || '<tr><td colspan="3" class="muted">No trusted publishers yet. Click Load Lab Publisher Presets to allow official lab installers.</td></tr>';
  }

  if ($('#devAppAddForm')) {
    $('#devAppAddForm').onsubmit = (e) => {
      e.preventDefault();
      const name = $('#daName').value.trim();
      const exePath = $('#daPath').value.trim();
      const sha256 = $('#daSha').value.trim();
      if (!/^[A-Za-z]:\\/.test(exePath)) return L().toast('Enter a full Windows path starting with a drive letter (e.g. C:\\xampp\\xampp-control.exe).', true);
      L().act(async () => {
        devApps = await L().api('PUT', '/api/admin/dev-apps', { apps: [...devApps, { name, path: exePath, sha256 }] });
        $('#daName').value = ''; $('#daPath').value = ''; $('#daSha').value = '';
        renderDevApps();
      }, 'Pre-approved app added');
    };
  }
  if ($('#devAppPresetsBtn')) {
    $('#devAppPresetsBtn').onclick = () => {
      L().act(async () => {
        const p = await fetchPresets();
        const existing = new Set(devApps.map((a) => String(a.path || '').toLowerCase()));
        const merged = [...devApps, ...(p.devApps || []).filter((a) => !existing.has(a.path.toLowerCase()))];
        devApps = await L().api('PUT', '/api/admin/dev-apps', { apps: merged });
        renderDevApps();
      }, 'University lab dev tool presets loaded');
    };
  }
  if ($('#devAppsTable')) {
    $('#devAppsTable').addEventListener('click', (e) => {
      const b = e.target.closest('[data-da-del]');
      if (!b) return;
      const idx = Number(b.dataset.daDel);
      L().act(async () => {
        const next = devApps.filter((_a, i) => i !== idx);
        devApps = await L().api('PUT', '/api/admin/dev-apps', { apps: next });
        renderDevApps();
      }, 'Removed');
    });
  }
  if ($('#pubAddForm')) {
    $('#pubAddForm').onsubmit = (e) => {
      e.preventDefault();
      const name = $('#pubName').value.trim();
      const cn = $('#pubCn').value.trim();
      if (!name || !cn) return;
      L().act(async () => {
        trustedPubs = await L().api('PUT', '/api/admin/trusted-publishers', { publishers: [...trustedPubs, { name, cn }] });
        $('#pubName').value = ''; $('#pubCn').value = '';
        renderPubs();
      }, 'Trusted publisher added');
    };
  }
  if ($('#pubPresetsBtn')) {
    $('#pubPresetsBtn').onclick = () => {
      L().act(async () => {
        const p = await fetchPresets();
        const existing = new Set(trustedPubs.map((x) => String(x.cn || '').toLowerCase()));
        const merged = [...trustedPubs, ...(p.publishers || []).filter((x) => !existing.has(x.cn.toLowerCase()))];
        trustedPubs = await L().api('PUT', '/api/admin/trusted-publishers', { publishers: merged });
        renderPubs();
      }, 'University lab publisher presets loaded');
    };
  }
  if ($('#pubTable')) {
    $('#pubTable').addEventListener('click', (e) => {
      const b = e.target.closest('[data-pub-del]');
      if (!b) return;
      const idx = Number(b.dataset.pubDel);
      L().act(async () => {
        const next = trustedPubs.filter((_p, i) => i !== idx);
        trustedPubs = await L().api('PUT', '/api/admin/trusted-publishers', { publishers: next });
        renderPubs();
      }, 'Removed');
    });
  }

  if ($('#elevStatusFilter')) $('#elevStatusFilter').onchange = loadElevations;
  if ($('#elevRefreshBtn')) $('#elevRefreshBtn').onclick = loadElevations;
  if ($('#elevList')) {
    $('#elevList').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-ev-open]');
      if (!b) return;
      try { openApprovalDialog(await L().api('GET', `/api/admin/elevations/${encodeURIComponent(b.dataset.evOpen)}`)); } catch (err) { L().toast(err.message, true); }
    });
  }

  window.VerifyAdmin = { show, loadDevApps, onElevationRequest, onElevationUpdated };
})();
