'use strict';
/** Network card used to reach the server (for Wake-on-LAN) and sending the magic packet for a neighbour PC. */
const os = require('os');
const dgram = require('dgram');

/** MAC/IP/netmask of the interface that owns localAddress (the local end of the server connection). */
function netInfoFor(localAddress) {
  const want = String(localAddress || '').replace(/^::ffff:/, '');
  let fallback = null;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || !a.mac || a.mac === '00:00:00:00:00:00') continue;
      const info = { mac: a.mac, ip: a.address, netmask: a.netmask };
      if (a.address === want) return info;
      if (!fallback) fallback = info;
    }
  }
  return fallback;
}

function magicPacket(mac) {
  const m = Buffer.from(String(mac).replace(/[:-]/g, ''), 'hex');
  if (m.length !== 6) throw new Error('invalid MAC');
  const buf = Buffer.alloc(102, 0xff);
  for (let i = 0; i < 16; i++) m.copy(buf, 6 + i * 6);
  return buf;
}

/** Broadcast the magic packet on the local network (ports 9 and 7). */
function sendWake(mac, broadcast) {
  return new Promise((resolve) => {
    let pkt;
    try { pkt = magicPacket(mac); } catch { return resolve(0); }
    const sock = dgram.createSocket('udp4');
    let sent = 0; let pending = 0;
    const done = () => { try { sock.close(); } catch { /* closed */ } resolve(sent); };
    sock.on('error', done);
    sock.bind(() => {
      try { sock.setBroadcast(true); } catch { /* ignore */ }
      for (const addr of [...new Set([broadcast, '255.255.255.255'].filter(Boolean))]) {
        for (const port of [9, 7]) { pending++; sock.send(pkt, port, addr, (e) => { if (!e) sent++; if (--pending === 0) done(); }); }
      }
      if (!pending) done();
    });
  });
}

module.exports = { netInfoFor, magicPacket, sendWake };
