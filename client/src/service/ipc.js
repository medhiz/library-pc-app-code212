'use strict';
/**
 * Local link between the SYSTEM agent and the lock UI: newline-delimited JSON over 127.0.0.1.
 * Requests carry an "id"; the answer is { type: 'reply', id, result }.
 *
 * Nothing sent by the UI can unlock the PC on its own: codes are checked by the server,
 * the staff password by the agent (rate-limited), and the agent only treats a connection as
 * "the UI" after checking that its process is the installed Library PC executable.
 */
const net = require('net');
const { EventEmitter } = require('events');

const DEFAULT_PORT = 47800;

function lineReader(socket, onMessage) {
  let buf = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buf += chunk;
    if (buf.length > 256 * 1024) { socket.destroy(); return; }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { onMessage(JSON.parse(line)); } catch { /* ignore garbage */ }
    }
  });
}

const write = (socket, msg) => { if (socket && !socket.destroyed) socket.write(`${JSON.stringify(msg)}\n`); };

/** Agent side. Emits 'connection' (conn) – conn: EventEmitter with send(msg), close(), and 'message'/'close'. */
function createUiServer({ port = DEFAULT_PORT, host = '127.0.0.1' } = {}) {
  const ee = new EventEmitter();
  const server = net.createServer((socket) => {
    const conn = new EventEmitter();
    conn.localPort = socket.localPort;
    conn.remotePort = socket.remotePort;
    conn.send = (msg) => write(socket, msg);
    conn.close = () => socket.destroy();
    lineReader(socket, (msg) => conn.emit('message', msg));
    socket.on('close', () => conn.emit('close'));
    socket.on('error', () => {});
    ee.emit('connection', conn);
  });
  server.on('error', (e) => ee.emit('error', e));
  ee.listen = () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve(server.address().port)); });
  ee.close = () => server.close();
  return ee;
}

/** UI side: reconnecting client with request/response. Emits 'up', 'down', 'message'. */
class UiClient extends EventEmitter {
  constructor({ port = DEFAULT_PORT, host = '127.0.0.1' } = {}) {
    super();
    Object.assign(this, { port, host, socket: null, nextId: 1, pending: new Map(), stopped: false });
  }

  start() { this.connect(); }

  connect() {
    if (this.stopped) return;
    const s = net.connect(this.port, this.host);
    s.on('connect', () => { this.socket = s; this.emit('up'); });
    lineReader(s, (msg) => {
      if (msg.type === 'reply' && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id); this.pending.delete(msg.id); clearTimeout(p.timer); p.resolve(msg.result);
      } else this.emit('message', msg);
    });
    s.on('error', () => {});
    s.on('close', () => {
      const wasUp = this.socket === s;
      this.socket = null;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.resolve({ ok: false, error: 'Lost connection to the Library PC service.' }); }
      this.pending.clear();
      if (wasUp) this.emit('down');
      setTimeout(() => this.connect(), 1000);
    });
  }

  send(msg) { write(this.socket, msg); }

  request(type, payload = {}, timeoutMs = 15_000) {
    return new Promise((resolve) => {
      if (!this.socket) return resolve({ ok: false, error: 'The Library PC service is not running. Please tell staff.' });
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ ok: false, error: 'No answer from the Library PC service.' }); }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      write(this.socket, { type, id, ...payload });
    });
  }

  stop() { this.stopped = true; if (this.socket) this.socket.destroy(); }
}

module.exports = { createUiServer, UiClient, DEFAULT_PORT };
