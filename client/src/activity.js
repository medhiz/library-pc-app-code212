'use strict';
/**
 * Apps and website names of a session – only when the library turned it on (server sends tracking: true;
 * the lock screen says so). Names only:
 *   apps:  "Microsoft Word" + seconds in front   (LibraryPCService.exe --apps, run by the lock UI as the patron)
 *   sites: "wikipedia.org" + visits              (read from the browsers' history at the end of the session,
 *                                                 after log-off and before the wipe, by the SYSTEM agent)
 * Never window titles, full addresses, page titles, files or typing.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// Windows parts that always have a window – not "apps the patron used".
const IGNORE = new Set(['library pc.exe', 'electron.exe', 'librarypcservice.exe', 'textinputhost.exe', 'shellexperiencehost.exe', 'searchhost.exe',
  'searchapp.exe', 'startmenuexperiencehost.exe', 'lockapp.exe', 'systemsettings.exe', 'applicationframehost.exe', 'widgets.exe', 'shellhost.exe']);

/** Counts which program is in front, and reports totals every flushMs. */
class AppTracker {
  constructor({ listApps, report, intervalMs = 15_000, flushMs = 60_000, log = console }) {
    Object.assign(this, { listApps, report, intervalMs, flushMs, log });
    this.totals = new Map(); this.timer = null; this.flushTimer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.sample().catch(() => {}), this.intervalMs);
    this.flushTimer = setInterval(() => this.flush(), this.flushMs);
    this.sample().catch(() => {});
  }

  async stop() {
    clearInterval(this.timer); clearInterval(this.flushTimer); this.timer = null;
    await this.flush();
  }

  async sample() {
    const apps = await this.listApps();
    if (!Array.isArray(apps)) return;
    for (const a of apps) {
      const exe = String(a.exe || '').toLowerCase();
      if (!exe || IGNORE.has(exe)) continue;
      if (exe === 'explorer.exe' && !a.front) continue; // the desktop/taskbar is always there; count File Explorer only when used
      const name = exe === 'explorer.exe' ? 'File Explorer' : String(a.name || exe).replace(/\.(Root|exe)$/i, '').slice(0, 80); // 'WhatsApp.Root' -> 'WhatsApp'
      this.totals.set(name, (this.totals.get(name) || 0) + (a.front ? Math.round(this.intervalMs / 1000) : 0));
    }
  }

  async flush() {
    if (!this.totals.size) return;
    const apps = [...this.totals].map(([name, seconds]) => ({ name, seconds }));
    this.totals.clear();
    try { await this.report(apps); } catch (e) { this.log.warn('[activity] report failed', e.message); }
  }
}

function listAppsFromHelper(exe) {
  return new Promise((resolve) => {
    if (!exe || process.platform !== 'win32') return resolve(null);
    execFile(exe, ['--apps'], { windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 }, (err, out) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(String(out).trim() || '[]')); } catch { resolve(null); }
    });
  });
}

// ---------------------------------------------------------------------- website names
const SLD = new Set(['co', 'com', 'org', 'net', 'gov', 'gouv', 'ac', 'edu', 'ne', 'or', 'go', 'nic']);
/** "fr.m.wikipedia.org" -> "wikipedia.org", "www.bbc.co.uk" -> "bbc.co.uk". IPs and local names are dropped. */
function siteName(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h || !h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':') || h.endsWith('.local') || h === 'localhost') return null;
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  const tld = parts[parts.length - 1]; const sld = parts[parts.length - 2];
  return (tld.length === 2 && SLD.has(sld) ? parts.slice(-3) : parts.slice(-2)).join('.');
}

function addVisit(map, url, ms) {
  let host;
  try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) return; host = u.hostname; } catch { return; }
  const d = siteName(host);
  if (!d) return;
  const e = map.get(d) || { domain: d, visits: 0, first: ms, last: ms };
  e.visits++; e.first = Math.min(e.first, ms); e.last = Math.max(e.last, ms);
  map.set(d, e);
}

function historyFiles(home) {
  const out = [];
  const chromium = [['AppData', 'Local', 'Google', 'Chrome', 'User Data'], ['AppData', 'Local', 'Microsoft', 'Edge', 'User Data'], ['AppData', 'Local', 'BraveSoftware', 'Brave-Browser', 'User Data']];
  for (const parts of chromium) {
    const base = path.join(home, ...parts);
    let dirs = [];
    try { dirs = fs.readdirSync(base).filter((d) => d === 'Default' || /^Profile \d+$/.test(d)); } catch { continue; }
    for (const d of dirs) { const f = path.join(base, d, 'History'); if (fs.existsSync(f)) out.push({ kind: 'chromium', file: f }); }
  }
  const ff = path.join(home, 'AppData', 'Roaming', 'Mozilla', 'Firefox', 'Profiles');
  try { for (const d of fs.readdirSync(ff)) { const f = path.join(ff, d, 'places.sqlite'); if (fs.existsSync(f)) out.push({ kind: 'firefox', file: f }); } } catch { /* no Firefox */ }
  return out;
}

/** Website names visited between from and to (ms) in the patron profile at home. */
async function readBrowserSites({ home, from, to, SQL = null, log = console }) {
  const files = historyFiles(home);
  if (!files.length) return [];
  const sql = SQL || await require('sql.js')();
  const map = new Map();
  const CHROME_EPOCH_MS = 11644473600000; // 1601-01-01 -> 1970-01-01
  for (const { kind, file } of files) {
    let db;
    try {
      db = new sql.Database(fs.readFileSync(file));
      if (kind === 'chromium') {
        const lo = (from + CHROME_EPOCH_MS) * 1000; const hi = (to + CHROME_EPOCH_MS) * 1000;
        const r = db.exec('SELECT u.url, v.visit_time FROM visits v JOIN urls u ON u.id = v.url WHERE v.visit_time BETWEEN ? AND ?', [lo, hi]);
        for (const [url, t] of (r[0] ? r[0].values : [])) addVisit(map, url, Math.round(Number(t) / 1000 - CHROME_EPOCH_MS));
      } else {
        const r = db.exec('SELECT p.url, v.visit_date FROM moz_historyvisits v JOIN moz_places p ON p.id = v.place_id WHERE v.visit_date BETWEEN ? AND ?', [from * 1000, to * 1000]);
        for (const [url, t] of (r[0] ? r[0].values : [])) addVisit(map, url, Math.round(Number(t) / 1000));
      }
    } catch (e) {
      log.warn(`[activity] could not read ${path.basename(path.dirname(file))} history: ${e.message}`);
    } finally { if (db) db.close(); }
  }
  return [...map.values()].sort((a, b) => b.visits - a.visits).slice(0, 300);
}

module.exports = { AppTracker, listAppsFromHelper, readBrowserSites, siteName, historyFiles };
