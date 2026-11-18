'use strict';
// Only exercises the safety guards and path computation – never deletes anything.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { Cleaner } = require('../src/cleanup');

const quiet = { info() {}, warn() {} };

test('refuses to wipe when the current user is not the patron account', () => {
  const c = new Cleaner({ patronAccount: 'Definitely-Not-This-User', wipe: { enabled: true } }, quiet);
  assert.ok(c.refusal());
});

test('refuses in devMode or with wipe disabled, even as the patron', () => {
  const me = os.userInfo().username;
  assert.match(new Cleaner({ patronAccount: me, devMode: true, wipe: { enabled: true } }, quiet).refusal(), /devMode|Windows/);
  assert.match(new Cleaner({ patronAccount: me, wipe: { enabled: false } }, quiet).refusal(), /wipe|Windows/);
});

test('endOfSession does nothing destructive when refused', async () => {
  const c = new Cleaner({ patronAccount: 'Nobody-Here', wipe: { enabled: true } }, quiet);
  let touched = false;
  c.wipeFiles = async () => { touched = true; };
  c.logOff = async () => { touched = true; };
  assert.equal(await c.endOfSession(null), 'done');
  assert.equal(touched, false);
});

test('service mode: refuses unless SYSTEM, a known profile, and a non-admin patron', () => {
  const base = { patronAccount: 'Patron', wipe: { enabled: true } };
  // These tests don't run as LocalSystem, so service mode must refuse.
  assert.ok(new Cleaner(base, quiet, { serviceMode: true, home: 'C:\\Users\\Patron', sid: 'S-1-5-21-1-2-3-1001' }).refusal());
  assert.ok(new Cleaner(base, quiet, { serviceMode: true, home: 'C:\\Users\\Patron', sid: 'S-1-5-21-1-2-3-1001', patronIsAdmin: true }).refusal());
  const c = new Cleaner(base, quiet, { serviceMode: true, home: 'C:\\Users\\Patron', sid: 'S-1-5-21-1-2-3-1001' });
  const t = c.targets();
  assert.ok(t.includes(path.resolve('C:\\Users\\Patron\\AppData\\Local\\Temp')));
  assert.ok(t.some((p) => /\$Recycle\.Bin\\S-1-5-21-1-2-3-1001$/.test(p)), 'patron recycle bin');
  assert.ok(t.every((p) => p.startsWith('C:\\Users\\Patron\\') || p.includes('$Recycle.Bin')));
});

test('targets never escape the user profile', () => {
  const home = os.homedir();
  const c = new Cleaner({ patronAccount: 'x', wipe: { enabled: true, extraPaths: ['C:\\Windows', home, path.join(home, '..'), path.join(home, 'Downloads', '..', '..', 'Public')] } }, quiet);
  const t = c.targets();
  assert.ok(t.length > 5);
  for (const p of t) {
    const rel = path.relative(home, p);
    assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), `outside profile: ${p}`);
  }
  assert.ok(t.some((p) => p.endsWith('Downloads')));
});
