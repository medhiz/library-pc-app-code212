'use strict';
/**
 * Live screen view and remote control, on the patron's desktop (Electron main process of the lock UI).
 *
 *  - Asks the patron first when the server says so (Settings → remoteView = ask, during a session):
 *    "Library staff (name) would like to see your screen" – Allow / Don't allow, refused after 30 s.
 *  - While staff are watching, a red bar at the top of the screen says so, with a Stop button.
 *  - Frames: the primary screen as JPEG, about 4 per second, only when something changed (and a keep-alive
 *    every 3 s). The next frame is captured only after the agent has passed the last one on.
 *  - Control: mouse and keyboard events are replayed by "LibraryPCService.exe --input" (SendInput) as the patron.
 * Nothing is recorded or saved on the PC.
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { BrowserWindow, desktopCapturer, screen, ipcMain } = require('electron');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_W = 1280; const MAX_H = 800;
const ASK_TIMEOUT_MS = 30_000;

class RemoteView {
  constructor({ link, cfg, uiDir, preload, serviceExe, harden, log = console }) {
    Object.assign(this, { link, cfg, uiDir, preload, serviceExe, harden, log });
    this.cur = null;        // { id, by, control }
    this.banner = null;
    this.consent = null;    // { win, resolve, timer }
    this.input = null;      // child process
    this.pressed = { keys: new Set(), buttons: new Set() };
    ipcMain.handle('remote-consent', (_e, allow) => { this.answer(!!allow); return true; });
    ipcMain.handle('remote-stop', () => { this.stopByPatron(); return true; });
  }

  // ------------------------------------------------------------------ messages from the agent
  async handle(m) {
    switch (m.type) {
      case 'remote_start': {
        this.stop(null);
        const cur = { id: m.id, by: String(m.by || 'staff').slice(0, 60), control: false, silent: !!m.silent };
        this.cur = cur;
        if (m.ask) {
          const ok = await this.ask('view', cur.by);
          if (this.cur !== cur) return;
          if (!ok) { this.cur = null; this.status(cur.id, 'denied', false, 'The person at the PC did not allow it.'); return; }
        }
        // Silent mode (Settings → Privacy): no red bar, the person at the PC is not told.
        if (!cur.silent) this.showBanner();
        this.status(cur.id, 'live', false);
        this.captureLoop(cur);
        return;
      }
      case 'remote_control': {
        const cur = this.cur;
        if (!cur || cur.id !== m.id) return;
        if (!m.on) { this.setControl(false); this.status(cur.id, 'live', false); return; }
        if (m.ask) {
          const ok = await this.ask('control', cur.by);
          if (this.cur !== cur) return;
          if (!ok) { this.status(cur.id, 'live', cur.control, 'The person at the PC did not allow control.'); return; }
        }
        this.setControl(true);
        this.status(cur.id, 'live', true);
        return;
      }
      case 'remote_input':
        if (this.cur && this.cur.id === m.id && this.cur.control) this.inject(m.ev);
        return;
      case 'remote_stop':
        if (this.cur && this.cur.id === m.id) this.stop(null);
        return;
      default:
    }
  }

  status(id, status, control, reason = '') {
    this.link.request('remote_status', { viewId: id, status, control, reason }, 5000).catch(() => {});
  }

  stop(reasonForServer) {
    const cur = this.cur;
    this.cur = null;
    this.closeConsent(false);
    this.setControl(false);
    if (this.banner) { this.banner.removeAllListeners('close'); this.banner.destroy(); this.banner = null; }
    if (cur && reasonForServer) this.status(cur.id, 'ended', false, reasonForServer);
  }

  stopByPatron() {
    if (!this.cur) return;
    this.log.info('[remote] stopped with the Stop button on the PC');
    this.stop('Stopped at the PC (Stop button on the red bar).');
  }

  // ------------------------------------------------------------------ patron consent
  ask(kind, by) {
    this.closeConsent(false);
    return new Promise((resolve) => {
      const wa = screen.getPrimaryDisplay().workArea;
      const W = 560; const H = 300;
      const win = new BrowserWindow({
        width: W, height: H, x: Math.round(wa.x + (wa.width - W) / 2), y: Math.round(wa.y + (wa.height - H) / 3),
        frame: false, resizable: false, skipTaskbar: true, alwaysOnTop: true, minimizable: false, maximizable: false,
        fullscreenable: false, show: false, backgroundColor: '#ffffff',
        webPreferences: { preload: this.preload, contextIsolation: true, sandbox: true, devTools: !!this.cfg.devMode },
      });
      win.setAlwaysOnTop(true, 'screen-saver');
      win.loadFile(path.join(this.uiDir, 'consent.html'));
      win.on('close', (e) => { e.preventDefault(); });
      if (this.harden) this.harden(win);
      win.webContents.once('did-finish-load', () => {
        win.webContents.send('consent', { kind, by, seconds: ASK_TIMEOUT_MS / 1000 });
        win.show(); win.moveTop(); win.focus();
      });
      const timer = setTimeout(() => this.answer(false), ASK_TIMEOUT_MS);
      this.consent = { win, resolve, timer };
    });
  }

  answer(allow) { this.closeConsent(allow); }

  closeConsent(result) {
    const c = this.consent;
    if (!c) return;
    this.consent = null;
    clearTimeout(c.timer);
    c.win.removeAllListeners('close');
    c.win.destroy();
    c.resolve(result);
  }

  // ------------------------------------------------------------------ red bar
  showBanner() {
    if (this.banner) { this.updateBanner(); return; }
    const wa = screen.getPrimaryDisplay().workArea;
    const W = 640; const H = 46;
    this.banner = new BrowserWindow({
      width: W, height: H, x: Math.round(wa.x + (wa.width - W) / 2), y: wa.y,
      frame: false, resizable: false, skipTaskbar: true, alwaysOnTop: true, focusable: true, minimizable: false, maximizable: false,
      fullscreenable: false, transparent: true, hasShadow: false, show: false,
      webPreferences: { preload: this.preload, contextIsolation: true, sandbox: true, devTools: !!this.cfg.devMode },
    });
    this.banner.setAlwaysOnTop(true, 'screen-saver', 2); // above the lock screen too
    this.banner.setVisibleOnAllWorkspaces(true);
    this.banner.loadFile(path.join(this.uiDir, 'remote-bar.html'));
    this.banner.on('close', (e) => e.preventDefault());
    if (this.harden) this.harden(this.banner);
    this.banner.webContents.once('did-finish-load', () => { this.updateBanner(); this.banner.showInactive(); this.banner.moveTop(); });
    // Keep it on top of the lock screen, which re-asserts itself every 1.5 s.
    clearInterval(this.bannerTimer);
    this.bannerTimer = setInterval(() => { if (this.banner) { this.banner.setAlwaysOnTop(true, 'screen-saver', 2); this.banner.moveTop(); } else clearInterval(this.bannerTimer); }, 1000);
  }

  updateBanner() {
    if (!this.banner || !this.cur) return;
    this.banner.webContents.send('remote-bar', { by: this.cur.by, control: this.cur.control });
  }

  // ------------------------------------------------------------------ frames
  async captureLoop(cur) {
    let last = null; let lastSent = 0;
    while (this.cur === cur) {
      const t0 = Date.now();
      let slow = false;
      try {
        const d = screen.getPrimaryDisplay();
        const k = Math.min(1, MAX_W / d.size.width, MAX_H / d.size.height);
        const size = { width: Math.round(d.size.width * k), height: Math.round(d.size.height * k) };
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
        const src = sources.find((s) => String(s.display_id) === String(d.id)) || sources[0];
        if (src && this.cur === cur) {
          let jpg = src.thumbnail.toJPEG(60);
          if (jpg.length > 170_000) jpg = src.thumbnail.toJPEG(35);
          if (jpg.length <= 180_000 && (!last || !jpg.equals(last) || t0 - lastSent > 3000)) {
            const sz = src.thumbnail.getSize();
            const r = await this.link.request('remote_frame', { viewId: cur.id, w: sz.width, h: sz.height, data: jpg.toString('base64') }, 10_000);
            if (r && r.stop) { if (this.cur === cur) this.stop(null); break; }
            slow = !!(r && r.slow);
            last = jpg; lastSent = t0;
          }
        }
      } catch (e) {
        this.log.warn('[remote] capture failed', e.message);
        slow = true;
      }
      await sleep(Math.max(30, (slow ? 1000 : 250) - (Date.now() - t0)));
    }
  }

  // ------------------------------------------------------------------ control
  setControl(on) {
    if (this.cur) this.cur.control = on;
    if (on && !this.input) {
      const exe = this.serviceExe();
      if (this.cfg.devMode || process.platform !== 'win32' || !exe || !fs.existsSync(exe)) {
        this.log.warn('[remote] input helper not available (dev mode or LibraryPCService.exe missing) - view only');
      } else {
        this.input = spawn(exe, ['--input', '--parent', String(process.pid)], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
        this.input.on('exit', () => { this.input = null; });
        this.input.stdin.on('error', () => {});
      }
    }
    if (!on && this.input) {
      // Never leave a key or button pressed on the patron's PC.
      for (const vk of this.pressed.keys) this.write(`K ${vk} 0`);
      for (const b of this.pressed.buttons) this.write(`U ${b}`);
      this.pressed.keys.clear(); this.pressed.buttons.clear();
      const c = this.input; this.input = null;
      setTimeout(() => { try { c.stdin.end(); c.kill(); } catch { /* gone */ } }, 200);
    }
    this.updateBanner();
  }

  write(line) { if (this.input && this.input.stdin.writable) this.input.stdin.write(`${line}\n`); }

  inject(ev) {
    if (!ev || !this.input) return;
    const n = (v) => Number(v).toFixed(5);
    switch (ev.t) {
      case 'move': this.write(`M ${n(ev.x)} ${n(ev.y)}`); break;
      case 'down': this.pressed.buttons.add(ev.b); this.write(`D ${ev.b | 0}`); break;
      case 'up': this.pressed.buttons.delete(ev.b); this.write(`U ${ev.b | 0}`); break;
      case 'wheel': this.write(`W ${Math.round(ev.dy)}`); break;
      case 'key':
        if (ev.down) this.pressed.keys.add(ev.vk); else this.pressed.keys.delete(ev.vk);
        this.write(`K ${ev.vk | 0} ${ev.down ? 1 : 0}`);
        break;
      case 'text': {
        const cps = [...String(ev.s)].map((c) => c.codePointAt(0).toString(16));
        if (cps.length) this.write(`T ${cps.join(' ')}`);
        break;
      }
      default:
    }
  }
}

module.exports = { RemoteView };
