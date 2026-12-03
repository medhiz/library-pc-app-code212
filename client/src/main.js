'use strict';
/**
 * Library PC – lock UI (Electron main process).
 *
 * Normal install: started on the patron's desktop by the LibraryPC Windows service (with --from-service),
 * which restarts it at once if it is killed. All decisions (server connection, session time, log-off,
 * wipe, maintenance, elevation) are made by the service; this process only shows them:
 *  - full-screen lock screen on every monitor while no session is active, with Alt+Tab, Alt+F4 and the
 *    Windows key blocked by LibraryPCService.exe --keyblock,
 *  - small always-on-top timer during a session (with a "Rights" button opening the Verification Window),
 *  - Verification Window for student app installs & dev tools (opened from Timer or Explorer right-click),
 *  - hardened exam browser, warnings, and staff messages.
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { app, BrowserWindow, ipcMain, screen, powerSaveBlocker, shell, dialog, session } = require('electron');
const { loadConfig } = require('./config');
const { UiClient } = require('./service/ipc');
const { RemoteView } = require('./remote');

const UI = path.join(__dirname, 'ui');

function requestedFileFromArgv(argv) {
  const a = (argv || []).find((x) => String(x).startsWith('--request-file='));
  if (!a) return '';
  return String(a).slice('--request-file='.length).replace(/^"|"$/g, '').trim();
}

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

app.on('second-instance', (_event, argv) => {
  // Triggered when a student right-clicks an .exe/.msi -> "Install / Run with Staff Approval (code212)".
  // Never open the verification window while the lock screen is active.
  const fp = requestedFileFromArgv(argv);
  if (fp && !isLocked()) openVerifyWindow(fp);
});

let cfg;
try {
  cfg = loadConfig(process.argv, path.join(__dirname, '..'), { allowNoToken: true });
} catch (e) {
  cfg = null;
  app.whenReady().then(() => showFatal(e.message));
}

const log = {
  info: (...a) => console.log(new Date().toISOString(), ...a),
  warn: (...a) => console.warn(new Date().toISOString(), ...a),
};

const serviceMode = process.argv.includes('--from-service') || (cfg && cfg.mode === 'service');
let link;
let serviceExe = null;
let lockWins = [];
let timerWin = null;
let noticeWin = null;
let verifyWin = null;
let examWin = null;
let examMoveTimer = null;
let examUrlOpened = null;
let allowQuit = false;
let lastView = null;
let lastHelloCfg = { staffPassword: false, hasTotp: false, windowsAuth: false };
let keyblock = null;
let remote = null;
const helperExe = () => serviceExe || cfg.serviceExe || [path.join(process.resourcesPath || '', 'LibraryPCService.exe'), path.join(__dirname, '..', 'service', 'bin', 'LibraryPCService.exe')].find((p) => fs.existsSync(p));
let appTracker = null;

// ------------------------------------------------------------------ link to the agent
function createLink() {
  if (serviceMode) {
    const c = new UiClient({ port: cfg.uiPort || undefined });
    c.on('up', () => c.send({ type: 'hello', pid: process.pid }));
    c.on('down', () => applyView(serviceDownView()));
    c.start();
    return c;
  }
  const WebSocket = require('ws');
  const { PcClient } = require('./core');
  const { Cleaner } = require('./cleanup');
  const { Agent } = require('./service/agent');
  let agent;
  let client;
  if (cfg.needsSetup) {
    const { SetupClient, httpPoll } = require('./setup');
    const { postJson } = require('./service/bootstrap');
    client = new SetupClient({ log, poll: httpPoll({ base: cfg.serverUrl, stateFile: path.join(cfg.stateDir, 'setup.json'), hostname: require('os').hostname(), pcNumber: cfg.pcNumber || null, post: postJson, ca: cfg.ca }) });
    client.on('enrolled', (r) => {
      const sf = path.join(path.dirname(cfg.file), 'secrets.json');
      let sec = {}; try { sec = JSON.parse(fs.readFileSync(sf, 'utf8')); } catch { /* new */ }
      Object.assign(sec, { deviceToken: r.deviceToken, pcId: r.pcId, pcNumber: r.number, pcName: r.name });
      fs.writeFileSync(sf, JSON.stringify(sec, null, 2));
      log.info(`[setup] placed by staff as ${r.name} - restarting`);
      allowQuit = true; app.relaunch(); app.exit(0);
    });
  } else {
    client = new PcClient(cfg, { WebSocket, stateFile: path.join(cfg.stateDir, 'session.json'), version: app.getVersion(), helloExtra: () => agent.helloExtra() });
  }
  agent = new Agent({ cfg, client, cleaner: new Cleaner(cfg, log), serviceMode: false, log });
  const l = new EventEmitter();
  const conn = new EventEmitter();
  conn.send = (msg) => setImmediate(() => l.emit('message', msg));
  conn.close = () => {};
  l.request = async (type, payload = {}) => agent.handleUi({ type, ...payload });
  agent.attachUi(conn);
  conn.emit('message', { type: 'hello', pid: process.pid });
  agent.start();
  return l;
}

function serviceDownView() {
  return { phase: 'ready', connection: 'service', state: 'free', pc: { number: cfg.pcNumber }, session: null, maintenance: null };
}

function onAgentMessage(msg) {
  switch (msg.type) {
    case 'hello':
      serviceExe = msg.serviceExe || serviceExe;
      lastHelloCfg = { staffPassword: !!msg.staffPassword, hasTotp: !!msg.hasTotp, windowsAuth: !!msg.windowsAuth };
      if (lockWins[0] && !lockWins[0].isDestroyed()) lockWins[0].webContents.send('config', lastHelloCfg);
      if (verifyWin && !verifyWin.isDestroyed()) verifyWin.webContents.send('config', lastHelloCfg);
      break;
    case 'view': applyView(msg.view); break;
    case 'timer': if (timerWin && !timerWin.isDestroyed()) timerWin.webContents.send('timer', msg); break;
    case 'notice': showNotice(msg); break;
    case 'remote': if (remote && msg.msg) remote.handle(msg.msg); break;
    case 'elevation_decision':
      if (verifyWin && !verifyWin.isDestroyed()) verifyWin.webContents.send('elevation-decision', msg.decision);
      if (lockWins[0] && !lockWins[0].isDestroyed()) lockWins[0].webContents.send('elevation-decision', msg.decision);
      break;
    default:
  }
}

// ------------------------------------------------------------------ windows
function lockWindowOptions(display, primary) {
  const { x, y, width, height } = display.bounds;
  const dev = cfg.devMode;
  return {
    x, y, width, height,
    show: false, frame: false, kiosk: !dev && primary, fullscreen: true, alwaysOnTop: !dev,
    skipTaskbar: !dev, resizable: dev, minimizable: dev, closable: dev, movable: dev,
    backgroundColor: '#0f2233', title: 'Library PC',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: !!dev, autoplayPolicy: 'no-user-gesture-required' },
  };
}

function createLockWindows() {
  for (const w of lockWins) { w.removeAllListeners('close'); w.destroy(); }
  lockWins = [];
  const primary = screen.getPrimaryDisplay();
  const displays = cfg.devMode ? [primary] : screen.getAllDisplays();
  for (const d of displays) {
    const isPrimary = d.id === primary.id;
    const w = new BrowserWindow(lockWindowOptions(d, isPrimary));
    if (!cfg.devMode) w.setAlwaysOnTop(true, 'screen-saver');
    w.loadFile(path.join(UI, isPrimary ? 'lock.html' : 'blank.html'));
    w.on('close', (e) => { if (!allowQuit) e.preventDefault(); });
    hardenWebContents(w, true);
    w.webContents.on('did-finish-load', () => {
      sendLockState();
      if (isPrimary) w.webContents.send('config', lastHelloCfg);
      if (cfg.devMode && isPrimary) w.webContents.executeJavaScript(`(() => { const d = document.createElement('div'); d.textContent = 'Test mode - Ctrl+Shift+Q to quit, F11 for a window'; d.style.cssText = 'position:fixed;left:12px;bottom:10px;font:12px system-ui;color:#fff;opacity:.55;z-index:99999;pointer-events:none'; document.body.appendChild(d); })()`).catch(() => {});
    });
    lockWins.push(w);
  }
}

function hardenWebContents(w, isLock) {
  w.webContents.on('render-process-gone', (_e, d) => {
    log.warn(`[ui] page process gone (${d.reason}) - reloading`);
    setTimeout(() => { if (!w.isDestroyed()) w.webContents.reload(); }, 300);
  });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.on('before-input-event', (e, input) => {
    const k = String(input.key).toLowerCase();
    if (isLock && input.type === 'keyDown' && input.control && input.alt && input.shift && k === 'f12') {
      w.webContents.send('staff');
      e.preventDefault();
      return;
    }
    if (cfg.devMode) {
      if (input.type === 'keyDown' && input.control && input.shift && k === 'q') { e.preventDefault(); allowQuit = true; app.quit(); }
      else if (isLock && input.type === 'keyDown' && k === 'f11') { e.preventDefault(); w.setFullScreen(!w.isFullScreen()); }
      return;
    }
    if ((input.alt && k === 'f4') || (input.control && ['w', 'r', 'q', 'n', 't', 'p'].includes(k)) || (input.control && input.shift && ['i', 'j', 'c'].includes(k)) || ['f5', 'f11', 'f12'].includes(k)) e.preventDefault();
  });
}

const TIMER_SIZE = { normal: [415, 92], collapsed: [150, 48] };
function placeTimer(collapsed) {
  const wa = screen.getPrimaryDisplay().workArea;
  const [W, H] = collapsed ? TIMER_SIZE.collapsed : TIMER_SIZE.normal;
  timerWin.setBounds({ width: W, height: H, x: wa.x + wa.width - W - 16, y: wa.y + 16 });
}

function createTimerWindow() {
  timerWin = new BrowserWindow({
    width: TIMER_SIZE.normal[0], height: TIMER_SIZE.normal[1],
    show: false, frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false,
    fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false, focusable: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: !!cfg.devMode },
  });
  placeTimer(false);
  timerWin.setAlwaysOnTop(true, 'screen-saver');
  timerWin.setVisibleOnAllWorkspaces(true);
  timerWin.loadFile(path.join(UI, 'timer.html'));
  timerWin.on('close', (e) => { if (!allowQuit) e.preventDefault(); });
  hardenWebContents(timerWin, false);
}

function createNoticeWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  const W = 520; const H = 280;
  noticeWin = new BrowserWindow({
    width: W, height: H, x: Math.round(wa.x + (wa.width - W) / 2), y: Math.round(wa.y + (wa.height - H) / 3),
    show: false, frame: false, resizable: false, skipTaskbar: true, alwaysOnTop: true, minimizable: false, maximizable: false,
    fullscreenable: false, backgroundColor: '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: !!cfg.devMode },
  });
  noticeWin.setAlwaysOnTop(true, 'screen-saver');
  noticeWin.loadFile(path.join(UI, 'notice.html'));
  noticeWin.on('close', (e) => { if (!allowQuit) { e.preventDefault(); noticeWin.hide(); } });
  hardenWebContents(noticeWin, false);
}

function createVerifyWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  const W = 620; const H = 640;
  verifyWin = new BrowserWindow({
    width: W, height: H, x: Math.round(wa.x + (wa.width - W) / 2), y: Math.round(wa.y + Math.max(20, (wa.height - H) / 2)),
    show: false, frame: true, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    alwaysOnTop: true, autoHideMenuBar: true, backgroundColor: '#f6f5f1', title: 'Request Admin Approval – code212',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: !!cfg.devMode },
  });
  verifyWin.loadFile(path.join(UI, 'verify.html'));
  verifyWin.on('close', (e) => { if (!allowQuit) { e.preventDefault(); verifyWin.hide(); } });
  hardenWebContents(verifyWin, false);
  verifyWin.webContents.on('did-finish-load', () => {
    verifyWin.webContents.send('config', lastHelloCfg);
    if (lastView) verifyWin.webContents.send('state', lastView);
  });
}

function openVerifyWindow(prefillPath = '') {
  if (!verifyWin || verifyWin.isDestroyed()) createVerifyWindow();
  const show = () => {
    verifyWin.webContents.send('config', lastHelloCfg);
    if (lastView) verifyWin.webContents.send('state', lastView);
    if (prefillPath) verifyWin.webContents.send('prefill-file', prefillPath);
    verifyWin.show();
    verifyWin.focus();
  };
  if (verifyWin.webContents.isLoading()) verifyWin.webContents.once('did-finish-load', show);
  else show();
}

let noticeTimer = null;
function showNotice({ title, text, level = 'info', autoCloseMs = 0 }) {
  if (!noticeWin) return;
  const send = () => { noticeWin.webContents.send('notice', { title, text, level }); noticeWin.showInactive(); noticeWin.moveTop(); };
  if (noticeWin.webContents.isLoading()) noticeWin.webContents.once('did-finish-load', send); else send();
  clearTimeout(noticeTimer);
  if (autoCloseMs) noticeTimer = setTimeout(() => noticeWin && noticeWin.hide(), autoCloseMs);
}

function showFatal(message) {
  const w = new BrowserWindow({ width: 760, height: 360, backgroundColor: '#0f2233', webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false } });
  w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<body style="font:18px system-ui;color:#fff;background:#0f2233;padding:32px"><h2>Library PC cannot start</h2><p>${message.replace(/</g, '&lt;')}</p><p style="color:#9fb3c8">Please tell library staff.</p></body>`)}`);
}

// ------------------------------------------------------------------ lock / unlock
function isLocked() { return lockWins.length > 0 && lockWins[0].isVisible(); }

function lock() {
  if (timerWin) timerWin.hide();
  if (verifyWin && !verifyWin.isDestroyed()) verifyWin.hide();
  for (const w of lockWins) {
    if (!w.isVisible()) w.show();
    if (!w.isFullScreen() && !w.isDestroyed()) w.setFullScreen(true);
    if (!cfg.devMode) { w.setAlwaysOnTop(true, 'screen-saver'); w.setKiosk(w === lockWins[0]); }
  }
  if (lockWins[0]) lockWins[0].focus();
  setKeyblock(true);
}

function unlock() {
  setKeyblock(false);
  for (const w of lockWins) { if (!cfg.devMode) w.setKiosk(false); w.hide(); }
  if (noticeWin && lastView && lastView.maintenance) noticeWin.hide();
  if (timerWin) { timerWin.showInactive(); timerWin.moveTop(); }
}

function setKeyblock(on) {
  if (cfg.devMode || process.platform !== 'win32') return;
  const exe = helperExe();
  if (on && !keyblock && fs.existsSync(exe)) {
    keyblock = spawn(exe, ['--keyblock', '--parent', String(process.pid)], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    keyblock.on('exit', () => {
      keyblock = null;
      if (isLocked()) setTimeout(() => { if (isLocked()) setKeyblock(true); }, 500);
    });
  } else if (!on && keyblock) {
    const k = keyblock; keyblock = null;
    k.removeAllListeners('exit');
    k.kill();
  }
}

function sendLockState() {
  if (!lastView) return;
  if (lockWins[0] && !lockWins[0].isDestroyed()) lockWins[0].webContents.send('state', lastView);
  if (verifyWin && !verifyWin.isDestroyed()) verifyWin.webContents.send('state', lastView);
}

function updateAppTracking(view) {
  const on = !!(view.session && view.tracking);
  if (on && !appTracker) {
    const { AppTracker, listAppsFromHelper } = require('./activity');
    appTracker = new AppTracker({ log, listApps: () => listAppsFromHelper(helperExe()), report: (apps) => link.request('activity_apps', { apps }) });
    appTracker.start();
  } else if (!on && appTracker) {
    const t = appTracker; appTracker = null;
    t.stop().catch(() => {});
  }
}

// ------------------------------------------------------------------ online exam (hardened)
function examAllowed(exam) {
  const hosts = [];
  try { hosts.push(new URL(exam.url).hostname.toLowerCase()); } catch { /* bad url */ }
  for (const d of exam.allowed || []) hosts.push(String(d).toLowerCase());
  return (host) => { host = String(host || '').toLowerCase(); return hosts.some((h) => host === h || host.endsWith(`.${h}`)); };
}

function showExam(exam) {
  if (examWin && examWin._url === exam.url) { keepExamOnTop(); return; }
  closeExam();
  const d = screen.getPrimaryDisplay();
  const allowed = examAllowed(exam);
  const isHttp = (u) => u.protocol === 'https:' || u.protocol === 'http:';
  const examSess = session.fromPartition('exam');
  if (!examSess._lpcNoDl) {
    examSess._lpcNoDl = true;
    examSess.on('will-download', (e) => e.preventDefault());
  }
  examWin = new BrowserWindow({
    x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
    show: false, frame: false, kiosk: !cfg.devMode, fullscreen: true, alwaysOnTop: true,
    skipTaskbar: true, minimizable: false, closable: false, autoHideMenuBar: true,
    backgroundColor: '#0f2233', title: 'Exam',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: !!cfg.devMode, partition: 'exam', spellcheck: false },
  });
  examWin._url = exam.url;
  examWin.setAlwaysOnTop(true, 'screen-saver', 2);
  examWin.setVisibleOnAllWorkspaces(true);
  const checkNav = (e, url) => {
    try { const u = new URL(url); if (!isHttp(u) || !allowed(u.hostname)) e.preventDefault(); } catch { e.preventDefault(); }
  };
  examWin.webContents.on('will-navigate', checkNav);
  examWin.webContents.on('will-redirect', checkNav);
  examWin.webContents.setWindowOpenHandler(({ url }) => {
    try { const u = new URL(url); if (isHttp(u) && allowed(u.hostname)) examWin.webContents.loadURL(url); } catch { /* blocked */ }
    return { action: 'deny' };
  });
  examWin.webContents.on('before-input-event', (e, input) => {
    const k = String(input.key).toLowerCase();
    if (cfg.devMode && input.control && input.shift && k === 'q') { e.preventDefault(); allowQuit = true; app.quit(); return; }
    if ((input.control && ['r', 'n', 't', 'p', 'w', 'u', 's', 'o'].includes(k))
      || (input.control && input.shift && ['i', 'j', 'c'].includes(k))
      || ['f5', 'f11', 'f12'].includes(k)
      || (input.alt && k === 'f4')) e.preventDefault();
  });
  examWin.webContents.on('render-process-gone', () => { if (examWin && !examWin.isDestroyed()) examWin.webContents.reload(); });
  examWin.on('close', (e) => { if (!allowQuit) e.preventDefault(); });
  examWin.loadURL(exam.url);
  examWin.webContents.once('did-finish-load', () => { if (examWin) { examWin.show(); examWin.focus(); keepExamOnTop(); } });
  clearInterval(examMoveTimer);
  examMoveTimer = setInterval(keepExamOnTop, 1000);
}

function keepExamOnTop() {
  if (examWin && !examWin.isDestroyed()) { examWin.setAlwaysOnTop(true, 'screen-saver', 2); examWin.moveTop(); }
}

function closeExam() {
  clearInterval(examMoveTimer); examMoveTimer = null;
  if (examWin) { examWin.removeAllListeners('close'); examWin.destroy(); examWin = null; }
}

function applyView(view) {
  updateAppTracking(view);
  lastView = view;
  const exam = view.phase === 'ready' && view.exam && view.exam.phase === 'open' ? view.exam : null;
  const lockedExam = exam && exam.mode !== 'free';
  if (lockedExam) {
    lock();
    showExam(exam);
    if (timerWin) { timerWin.showInactive(); timerWin.moveTop(); }
    examUrlOpened = null;
    sendLockState();
    return;
  }
  closeExam();
  const freeExam = exam && exam.mode === 'free';
  const shouldUnlock = view.phase === 'ready' && (view.session || view.maintenance || freeExam);
  if (shouldUnlock) unlock(); else lock();
  if (freeExam && examUrlOpened !== exam.url) { examUrlOpened = exam.url; shell.openExternal(exam.url).catch(() => {}); }
  if (!exam) examUrlOpened = null;
  if (!view.session && !view.maintenance && !exam && noticeWin) noticeWin.hide();
  sendLockState();
}

setInterval(() => {
  if (!cfg || cfg.devMode || !isLocked()) return;
  if (examWin && !examWin.isDestroyed()) { keepExamOnTop(); return; }
  const w = lockWins[0];
  if (!w.isFocused()) { w.setAlwaysOnTop(true, 'screen-saver'); w.moveTop(); w.focus(); }
}, 1500);

// ------------------------------------------------------------------ IPC from the windows
ipcMain.handle('confirm-code', (_e, code) => link.request('confirm_code', { code: String(code) }));
ipcMain.handle('end-session', () => link.request('end'));
ipcMain.handle('extend-session', async () => {
  const r = await link.request('extend');
  showNotice(r.ok
    ? { title: `${r.minutes} minutes added`, text: 'Your session has been extended. Enjoy!', level: 'info', autoCloseMs: 8000 }
    : { title: 'Cannot extend', text: r.error || 'Your session cannot be extended right now.', level: 'warn', autoCloseMs: 15000 });
  return r;
});
ipcMain.handle('staff-unlock', (_e, password, minutes) => link.request('staff_unlock', { password: String(password || ''), minutes: Number(minutes) || 30 }));
ipcMain.handle('admin-switch', (_e, password) => link.request('admin_switch', { password: String(password || '') }));
ipcMain.handle('reset-setup', (_e, password) => link.request('reset_setup', { password: String(password || '') }));
ipcMain.handle('guest-start', (_e, name) => link.request('guest_start', { name: String(name || '') }));
ipcMain.handle('end-maintenance', () => link.request('end_maintenance'));
ipcMain.handle('dismiss-notice', () => { if (noticeWin) noticeWin.hide(); return true; });
ipcMain.handle('timer-size', (_e, collapsed) => { if (timerWin) placeTimer(!!collapsed); });

// V1 Verification & Elevation IPC
ipcMain.handle('open-verify', () => { openVerifyWindow(); return true; });
ipcMain.handle('close-verify', () => { if (verifyWin && !verifyWin.isDestroyed()) verifyWin.hide(); return true; });
ipcMain.handle('pick-installer', async () => {
  const res = await dialog.showOpenDialog(verifyWin && !verifyWin.isDestroyed() ? verifyWin : undefined, {
    title: 'Select installer or application',
    properties: ['openFile'],
    filters: [
      { name: 'Installers & Apps', extensions: ['exe', 'msi'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  return { canceled: res.canceled, filePath: (!res.canceled && res.filePaths && res.filePaths[0]) || '' };
});
ipcMain.handle('file-info', (_e, filePath) => link.request('file_info', { filePath: String(filePath || '') }));
ipcMain.handle('list-dev-apps', () => link.request('list_dev_apps'));
ipcMain.handle('launch-dev-app', (_e, filePath) => link.request('launch_dev_app', { filePath: String(filePath || '') }));
ipcMain.handle('request-elevation', (_e, payload) => link.request('request_elevation', payload || {}));
ipcMain.handle('verify-staff-code', (_e, payload) => link.request('verify_staff_code', payload || {}));
ipcMain.handle('verify-windows', (_e, payload) => link.request('verify_windows', payload || {}));

// ------------------------------------------------------------------ boot
app.on('window-all-closed', () => { if (allowQuit) app.quit(); });

app.whenReady().then(() => {
  if (!cfg) return;
  powerSaveBlocker.start('prevent-display-sleep');
  createLockWindows();
  createTimerWindow();
  createNoticeWindow();
  createVerifyWindow();
  lastView = serviceMode ? serviceDownView() : { phase: 'preparing', connection: 'connecting', state: 'free', pc: { number: cfg.pcNumber }, session: null, maintenance: null };
  lock();
  link = createLink();
  remote = new RemoteView({ link, cfg, uiDir: UI, preload: path.join(__dirname, 'preload.js'), serviceExe: helperExe, harden: (w) => hardenWebContents(w, false), log });
  link.on('message', onAgentMessage);
  if (link.on) link.on('down', () => remote.stop(null));

  screen.on('display-added', () => { createLockWindows(); applyView(lastView); });
  screen.on('display-removed', () => { createLockWindows(); applyView(lastView); });
  log.info(`[ui] started (${serviceMode ? 'service' : 'standalone'} mode)`);
});





