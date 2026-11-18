'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../src/config');

function withConfig(cfg, secrets) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-cfg-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  if (secrets) fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify(secrets));
  return [`--config=${path.join(dir, 'config.json')}`];
}

test('plain http:// server URLs are refused outside devMode', () => {
  assert.throws(() => loadConfig(withConfig({ serverUrl: 'http://pc.example.org', pcNumber: 1 }, { deviceToken: 'lpc_x' }), '.'), /https:\/\//);
  assert.doesNotThrow(() => loadConfig(withConfig({ serverUrl: 'http://localhost:8080', pcNumber: 1, devMode: true }, { deviceToken: 'lpc_x' }), '.'));
});

test('the device token comes from secrets.json and is required for the service', () => {
  const c = loadConfig(withConfig({ serverUrl: 'https://pc.example.org', pcNumber: 47 }, { deviceToken: 'lpc_abc' }), '.');
  assert.equal(c.deviceToken, 'lpc_abc');
  assert.equal(c.pcId, 'PC-047');
  assert.throws(() => loadConfig(withConfig({ serverUrl: 'https://pc.example.org', pcNumber: 47 }), '.'), /deviceToken/);
  // The lock UI (runs as the patron) can't read secrets.json and doesn't need the token.
  const argv = [...withConfig({ serverUrl: 'https://pc.example.org', pcNumber: 47 }), '--from-service'];
  assert.doesNotThrow(() => loadConfig(argv, '.'));
});
