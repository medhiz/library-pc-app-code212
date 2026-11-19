'use strict';
/**
 * Builds client/build/icon.ico (16–256 px) from the Library PC logo (server/public/assets/icon.svg).
 * Run with Electron, which renders the SVG:   npx electron installer/make-icon.js
 * The .ico is used for "Library PC.exe" and LibraryPCService.exe, so Task Manager shows the logo.
 */
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, nativeImage } = require('electron');

const SVG = path.join(__dirname, '..', '..', 'server', 'public', 'assets', 'icon.svg');
const OUT = path.join(__dirname, '..', 'build', 'icon.ico');
const SIZES = [16, 24, 32, 48, 64, 128, 256];

/** ICO file with PNG images inside (supported since Windows Vista). */
function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let offset = head.length;
  pngs.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e); head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8); head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p.data)]);
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const svg = fs.readFileSync(SVG, 'utf8');
  const w = new BrowserWindow({ width: 256, height: 256, show: false, transparent: true, frame: false, useContentSize: true, webPreferences: { offscreen: true } });
  const html = `<html><body style="margin:0;background:transparent">${svg.replace('<svg ', '<svg width="256" height="256" ')}</body></html>`;
  await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await new Promise((r) => setTimeout(r, 300));
  const big = await w.webContents.capturePage({ x: 0, y: 0, width: 256, height: 256 });
  const base = nativeImage.createFromBuffer(big.toPNG());
  const pngs = SIZES.map((size) => ({ size, data: (size === 256 ? base : base.resize({ width: size, height: size, quality: 'best' })).toPNG() }));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, ico(pngs));
  console.log(`wrote ${OUT} (${SIZES.join(', ')} px)`);
  app.quit();
});
