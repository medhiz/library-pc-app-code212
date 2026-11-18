'use strict';
/** Wake-on-LAN: the "magic packet" is 6 × 0xFF followed by the MAC address 16 times, sent by UDP broadcast. */
const dgram = require('dgram');

const MAC_RE = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;
const IP_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function magicPacket(mac) {
  if (!MAC_RE.test(String(mac))) throw new Error('invalid MAC address');
  const m = Buffer.from(String(mac).replace(/[:-]/g, ''), 'hex');
  const buf = Buffer.alloc(102, 0xff);
  for (let i = 0; i < 16; i++) m.copy(buf, 6 + i * 6);
  return buf;
}

const ipToInt = (ip) => ip.split('.').reduce((a, b) => ((a << 8) | Number(b)) >>> 0, 0);
const intToIp = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

/** Directed broadcast address of a subnet, e.g. 10.0.4.23/255.255.255.0 -> 10.0.4.255. */
function broadcastOf(ip, netmask) {
  if (!IP_RE.test(String(ip)) || !IP_RE.test(String(netmask))) return null;
  return intToIp((ipToInt(ip) | (~ipToInt(netmask) >>> 0)) >>> 0);
}
function subnetOf(ip, netmask) {
  if (!IP_RE.test(String(ip)) || !IP_RE.test(String(netmask))) return null;
  return `${intToIp((ipToInt(ip) & ipToInt(netmask)) >>> 0)}/${netmask}`;
}

/** Send the packet to each address on UDP ports 9 and 7. Resolves with the number of packets sent. */
function sendMagic(mac, addresses) {
  const pkt = magicPacket(mac);
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let sent = 0; let pending = 0;
    const done = () => { try { sock.close(); } catch { /* closed */ } resolve(sent); };
    sock.on('error', done);
    sock.bind(() => {
      try { sock.setBroadcast(true); } catch { /* not allowed */ }
      const targets = [...new Set(addresses.filter(Boolean))];
      for (const addr of targets) {
        for (const port of [9, 7]) {
          pending++;
          sock.send(pkt, port, addr, (err) => { if (!err) sent++; if (--pending === 0) done(); });
        }
      }
      if (!pending) done();
    });
  });
}

module.exports = { magicPacket, broadcastOf, subnetOf, sendMagic, MAC_RE, IP_RE };
