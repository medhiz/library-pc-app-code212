'use strict';
/**
 * Peripherals: list the watched kinds of devices and compare them with the library's registered ones.
 *
 * A device's key is its kind + hardware id without the per-port instance part, e.g.
 *   Keyboard|HID\VID_046D&PID_C31C&MI_00     Monitor|DISPLAY\DELA0F4
 * so the same keyboard moved to another USB port is still "the same". Two identical monitors are two
 * entries with the same key (compared as a multiset).
 * Only the registered keys ever leave the PC after registration: the PC reports which of THEM are missing.
 */
const { execFile } = require('child_process');

const KINDS = new Set(['Keyboard', 'Mouse', 'Monitor', 'Camera', 'Image', 'Media', 'Printer', 'Biometric', 'SmartCardReader']);

function keyOf(d) {
  const parts = String(d.id || '').toUpperCase().split('\\');
  const hw = parts.length >= 2 ? `${parts[0]}\\${parts[1]}` : parts[0];
  return `${d.cls}|${hw}`;
}

/** Raw list from "LibraryPCService.exe --devices" -> watched devices with keys. */
function normalize(raw) {
  const out = [];
  for (const d of Array.isArray(raw) ? raw : []) {
    if (!d || typeof d.cls !== 'string') continue;
    const cls = d.cls.charAt(0).toUpperCase() + d.cls.slice(1).toLowerCase() === 'Media' ? 'Media' : d.cls;
    if (!KINDS.has(cls)) continue;
    const id = String(d.id || '');
    // Built-in sound chips are "Media" too; only USB audio (headsets, speakers) can be unplugged.
    if (cls === 'Media' && !/^USB\\/i.test(id)) continue;
    out.push({ key: keyOf({ cls, id }), cls, name: String(d.name || cls).slice(0, 120) });
  }
  return out;
}

/** Registered keys that are not present now (multiset difference). */
function missing(registeredKeys, present) {
  const pool = new Map();
  for (const d of present) pool.set(d.key, (pool.get(d.key) || 0) + 1);
  const out = [];
  for (const k of registeredKeys || []) {
    const n = pool.get(k) || 0;
    if (n > 0) pool.set(k, n - 1); else out.push(k);
  }
  return out;
}

/** Ask the native helper for the current devices. Resolves to null when it can't be read (never "all missing"). */
function listDevices(exe, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    if (!exe || process.platform !== 'win32') return resolve(null);
    execFile(exe, ['--devices'], { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try { resolve(normalize(JSON.parse(String(stdout).trim() || '[]'))); } catch { resolve(null); }
    });
  });
}

/**
 * Calls onChange() the moment Windows reports a device plugged in or out ("LibraryPCService.exe --device-watch").
 * Restarts the helper if it stops. Returns stop().
 */
function watchDevices(exe, onChange, log = console, spawn = require('child_process').spawn) {
  if (!exe || process.platform !== 'win32') return () => {};
  let child = null; let stopped = false; let timer = null;
  const start = () => {
    if (stopped) return;
    child = spawn(exe, ['--device-watch'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    child.stdout.on('data', (x) => {
      buf += x;
      const lines = buf.split(/\r?\n/); buf = lines.pop();
      if (lines.some((l) => l.trim() === 'change')) onChange();
    });
    child.on('error', (e) => log.warn('[devices] watcher', e.message));
    child.on('exit', () => { child = null; if (!stopped) timer = setTimeout(start, 5000); });
  };
  start();
  return () => { stopped = true; clearTimeout(timer); if (child) { try { child.stdin.end(); } catch { /* gone */ } child.kill(); } };
}

module.exports = { keyOf, normalize, missing, listDevices, watchDevices };
