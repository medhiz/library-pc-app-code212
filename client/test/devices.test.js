'use strict';
// Peripheral change watcher with a fake helper process – nothing is started on this machine.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { watchDevices } = require('../src/devices');

function fakeSpawn() {
  const children = [];
  const spawn = (exe, args) => {
    const c = new EventEmitter();
    c.args = args;
    c.stdout = new EventEmitter();
    c.stdin = { end() { c.stdinClosed = true; } };
    c.kill = () => { c.killed = true; };
    children.push(c);
    return c;
  };
  return { spawn, children };
}

test('a device plugged in or out is reported at once; the watcher restarts if it stops; stop() ends it', { skip: process.platform !== 'win32' }, async () => {
  const { spawn, children } = fakeSpawn();
  let changes = 0;
  const stop = watchDevices('C:\\fake\\LibraryPCService.exe', () => { changes++; }, { warn() {} }, spawn);
  assert.deepEqual(children[0].args, ['--device-watch']);
  children[0].stdout.emit('data', 'ready\r\n');
  assert.equal(changes, 0);
  children[0].stdout.emit('data', 'cha');           // split across chunks
  children[0].stdout.emit('data', 'nge\r\n');
  assert.equal(changes, 1);
  children[0].emit('exit', 1);                      // helper stopped: started again after a pause
  await new Promise((r) => setTimeout(r, 5100));
  assert.equal(children.length, 2);
  stop();
  assert.ok(children[1].killed && children[1].stdinClosed);
});
