





(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const lpc = window.lpc;
  let selectedPath = '';
  let selectedInfo = null;
  let activeReqId = null;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const svgToDataUri = (svg) => `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;

  function setStatus(msg, kind = '') {
    const b = $('statusBox');
    b.hidden = !msg;
    b.className = `status${kind ? ` ${kind}` : ''}`;
    b.textContent = msg || '';
  }

  function renderDevApps(apps) {
    const list = Array.isArray(apps) ? apps : [];
    $('devCard').hidden = !list.length;
    $('devList').innerHTML = list.map((a) => `<button type="button" class="devbtn" data-path="${esc(a.path)}" title="${esc(a.path)}">▶ ${esc(a.name)}</button>`).join('');
  }

  async function refreshDevApps() {
    if (!lpc.listDevApps) return;
    const r = await lpc.listDevApps().catch(() => null);
    if (r && r.ok) renderDevApps(r.apps);
  }

  $('devList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-path]');
    if (!b) return;
    setStatus(`Launching ${b.textContent.replace(/^▶\s*/, '')}…`);
    const r = await lpc.launchDevApp(b.dataset.path);
    if (r && r.ok) setStatus(`Launched ${r.name || 'app'}.`, 'done');
    else setStatus((r && r.error) || 'Could not launch app.', 'err');
  });

  // ------------------------------------------------------------ File selection & inspection
  $('browseBtn').onclick = async () => {
    const pick = await lpc.pickInstaller();
    if (!pick || pick.canceled || !pick.filePath) return;
    selectedPath = pick.filePath;
    $('filePath').value = selectedPath;
    $('clearFileBtn').hidden = false;
    $('fileInfoBox').hidden = false;
    $('fileInfoBox').textContent = 'Checking file signature and SHA-256…';
    const info = await lpc.fileInfo(selectedPath);
    if (!info || !info.ok) {
      selectedInfo = null;
      $('fileInfoBox').innerHTML = `<span class="warn">${esc((info && info.error) || 'Could not inspect file.')}</span>`;
      return;
    }
    selectedInfo = info;
    const mb = (info.size / 1048576).toFixed(1);
    const sig = info.trusted
      ? `<span class="ok">✓ Verified publisher: ${esc(info.publisher)}</span>`
      : (info.signed ? `<span class="warn">⚠ Untrusted signature: ${esc(info.publisher)}</span>` : '<span class="warn">⚠ Unsigned file</span>');
    $('fileInfoBox').innerHTML = `<b>${esc(info.name)}</b> (${mb} MB)<br>${sig}<br><span class="muted">SHA-256: ${esc(info.sha256)}</span>`;
  };

  $('clearFileBtn').onclick = () => {
    selectedPath = '';
    selectedInfo = null;
    $('filePath').value = '';
    $('clearFileBtn').hidden = true;
    $('fileInfoBox').hidden = true;
  };

  // ------------------------------------------------------------ Tabs
  function setTab(tab) {
    document.querySelectorAll('#vtabs button').forEach((b) => b.classList.toggle('on', b.dataset.vtab === tab));
    $('vtab-remote').hidden = tab !== 'remote';
    $('vtab-code').hidden = tab !== 'code';
    $('vtab-win').hidden = tab !== 'win';
    setStatus('');
  }
  $('vtabs').onclick = (e) => { const b = e.target.closest('[data-vtab]'); if (b) setTab(b.dataset.vtab); };

  // ------------------------------------------------------------ Method 1: Dashboard / Passkey QR
  $('sendReqBtn').onclick = async () => {
    const reason = $('reason').value.trim();
    if (!selectedPath && !reason) {
      setStatus('Choose a file or describe what you need (e.g. XAMPP, VMware).', 'err');
      return;
    }
    $('sendReqBtn').disabled = true;
    setStatus('Sending approval request to library staff…');
    const r = await lpc.requestElevation({ kind: selectedPath ? 'install' : 'dev_app', filePath: selectedPath, reason });
    $('sendReqBtn').disabled = false;
    if (!r || !r.ok) {
      setStatus((r && r.error) || 'Could not reach server. Ask staff to use the Code/TOTP or Windows/AD tab.', 'err');
      return;
    }
    if (r.preApproved) {
      setStatus(`✓ ${r.appName} is pre-approved and has been launched!`, 'done');
      return;
    }
    activeReqId = r.id;
    $('qrWrap').hidden = false;
    const img = document.createElement('img');
    img.alt = 'Staff Passkey QR';
    img.src = svgToDataUri(r.qrSvg);
    $('qrBox').innerHTML = '';
    $('qrBox').appendChild(img);
    setStatus('Request sent! Waiting for staff approval in the dashboard or via Passkey scan…');
  };

  // ------------------------------------------------------------ Method 2: One-Time Code / Offline TOTP
  $('vtab-code').onsubmit = async (e) => {
    e.preventDefault();
    const code = $('vCode').value.trim();
    if (!code) { setStatus('Enter the 6-digit staff code or TOTP.', 'err'); return; }
    setStatus('Verifying code…');
    const r = await lpc.verifyStaffCode({
      code,
      purpose: 'elevation',
      action: selectedPath ? 'run_file' : 'temp_admin',
      filePath: selectedPath,
      fileSha256: selectedInfo ? selectedInfo.sha256 : '',
      keepApp: $('vCodeKeep').checked,
    });
    $('vCode').value = '';
    if (r && r.ok) setStatus(`✓ Approved (${r.method || 'code'} by ${r.by || 'staff'}).`, 'done');
    else setStatus((r && r.error) || 'Invalid code.', 'err');
  };

  // ------------------------------------------------------------ Method 3: Windows Admin / AD / LAPS
  $('vtab-win').onsubmit = async (e) => {
    e.preventDefault();
    const username = $('vWinUser').value.trim();
    const password = $('vWinPw').value;
    if (!username || !password) { setStatus('Enter Windows username and password.', 'err'); return; }
    setStatus('Verifying Windows / AD / LAPS credentials…');
    const r = await lpc.verifyWindows({
      username,
      password,
      action: selectedPath ? 'run_file' : 'temp_admin',
      filePath: selectedPath,
      fileSha256: selectedInfo ? selectedInfo.sha256 : '',
      keepApp: $('vWinKeep').checked,
    });
    $('vWinPw').value = '';
    if (r && r.ok) setStatus(`✓ Verified as ${r.by || username}. Approved!`, 'done');
    else setStatus((r && r.error) || 'Windows verification failed.', 'err');
  };

  // ------------------------------------------------------------ Live updates from agent
  lpc.on('state', (v) => {
    if (v && Array.isArray(v.approvedDevApps)) renderDevApps(v.approvedDevApps);
  });
  lpc.on('elevation-decision', (d) => {
    if (!d || (activeReqId && d.id !== activeReqId)) return;
    $('qrWrap').hidden = true;
    if (d.decision === 'approved') setStatus(`✓ Approved by ${d.by || 'staff'} (${d.method || 'dashboard'}).`, 'done');
    else setStatus(`Request denied by ${d.by || 'staff'}${d.note ? `: ${d.note}` : ''}`, 'err');
  });

  $('closeBtn').onclick = () => lpc.closeVerify();
  refreshDevApps();
})();
