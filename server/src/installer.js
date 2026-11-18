'use strict';
/**
 * The PC installer offered on the public /install page: the newest LibraryPC-<x.y.z>.msi in the downloads folder.
 * Its SHA-256 is computed once per file version, so staff can check the download.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const NAME_RE = /^LibraryPC-(\d+)\.(\d+)\.(\d+)\.msi$/;
const cache = new Map(); // file path -> { mtimeMs, size, sha256 }

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/** Newest installer in dir, or null. */
async function latestInstaller(dir) {
  let names;
  try { names = await fs.promises.readdir(dir); } catch { return null; }
  const found = names.map((n) => { const m = n.match(NAME_RE); return m ? { name: n, v: m.slice(1).map(Number) } : null; }).filter(Boolean);
  if (!found.length) return null;
  found.sort((a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1] || b.v[2] - a.v[2]);
  const best = found[0];
  const file = path.join(dir, best.name);
  const st = await fs.promises.stat(file);
  let c = cache.get(file);
  if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
    c = { mtimeMs: st.mtimeMs, size: st.size, sha256: await hashFile(file) };
    cache.set(file, c);
  }
  return { file, name: best.name, version: best.v.join('.'), size: st.size, updatedAt: Math.round(st.mtimeMs), sha256: c.sha256 };
}

module.exports = { latestInstaller, NAME_RE };
