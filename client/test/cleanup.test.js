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

// ---------------------------------------------------------------- apps, their data and settings (fake profile in a temp folder)
const fs = require('fs');

test('patron programs and their data in AppData are deleted; Windows folders and Library PC stay', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-profile-'));
  const mk = (rel, file = 'x.txt') => { const d = path.join(home, rel); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, file), 'x'); };
  mk('AppData\\Roaming\\Telegram Desktop'); mk('AppData\\Roaming\\Zoom'); mk('AppData\\Roaming\\Microsoft\\Windows'); mk('AppData\\Roaming\\Library PC');
  mk('AppData\\Local\\Programs\\Telegram'); mk('AppData\\Local\\Discord'); mk('AppData\\Local\\Microsoft\\Windows'); mk('AppData\\Local\\Packages\\Some.App');
  mk('AppData\\LocalLow\\SomeGame'); mk('Desktop', 'notes.txt');
  mk('AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs', 'Telegram.lnk'); mk('AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Accessibility');
  mk('AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup', 'Telegram.lnk');
  const c = new Cleaner({ patronAccount: 'x', wipe: { enabled: true } }, quiet, { home });
  await c.wipeFiles();
  const has = (rel) => fs.existsSync(path.join(home, rel));
  for (const gone of ['AppData\\Roaming\\Telegram Desktop', 'AppData\\Roaming\\Zoom', 'AppData\\Local\\Programs', 'AppData\\Local\\Discord', 'AppData\\LocalLow\\SomeGame', 'Desktop\notes.txt',
    'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Telegram.lnk', 'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\Telegram.lnk']) assert.ok(!has(gone), `should be gone: ${gone}`);
  for (const kept of ['AppData\\Roaming\\Microsoft\\Windows', 'AppData\\Roaming\\Library PC', 'AppData\\Local\\Microsoft\\Windows', 'AppData\\Local\\Packages\\Some.App',
    'AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Accessibility']) assert.ok(has(kept), `should stay: ${kept}`);
  fs.rmSync(home, { recursive: true, force: true });
});

test('Store apps the patron installed are removed (service mode); apps the PC had before (baseline) stay', async () => {
  const calls = [];
  const run = async (file, args, timeout, env) => {
    calls.push({ file, args, env });
    if (args.at(-1).includes("'app ' + $_.Name")) return { ok: true, stdout: 'app Microsoft.MSPaint\r\napp AppUp.IntelGraphicsExperience\r\n' };
    return { ok: true, stdout: 'removed 5319275A.WhatsAppDesktop\r\nremoved FACEBOOK.FACEBOOK\r\nfailed Some.Locked\r\n' };
  };
  const appBaselineFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lpc-apps-')), 'apps-baseline.json');
  const c = new Cleaner({ patronAccount: 'Patron', wipe: { enabled: true, keepApps: ['Library.App'] } }, quiet, { serviceMode: true, home: 'C:\\Users\\Patron', sid: 'S-1-5-21-1-2-3-1001', run, appBaselineFile });
  // First time: only records what the PC has, removes nothing.
  assert.deepEqual(await c.removeStoreApps(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(appBaselineFile, 'utf8')).apps, ['AppUp.IntelGraphicsExperience', 'Microsoft.MSPaint']);
  assert.equal(calls.length, 1);
  // Then: removes the rest, keeping the baseline and keepApps.
  assert.deepEqual(await c.removeStoreApps(), ['5319275A.WhatsAppDesktop', 'FACEBOOK.FACEBOOK']);
  assert.equal(calls[1].env.LPC_SID, 'S-1-5-21-1-2-3-1001');
  assert.deepEqual(calls[1].env.LPC_KEEP.split('|'), ['AppUp.IntelGraphicsExperience', 'Microsoft.MSPaint', 'Library.App']);
  const ps = calls[1].args.at(-1);
  assert.match(ps, /Get-AppxProvisionedPackage/); assert.match(ps, /-not \$_.IsFramework/); assert.match(ps, /\$keep -notcontains/);
  // Not in standalone mode (the patron can't see which apps are installed for everyone).
  assert.deepEqual(await new Cleaner({ patronAccount: 'x', wipe: { enabled: true } }, quiet, { run }).removeStoreApps(), []);
});

test("patron registry: startup entries, uninstall entries and other programs' settings go; Microsoft, Policies and Classes stay", async () => {
  const root = 'HKU\\S-1-5-21-1-2-3-1001';
  const calls = [];
  const run = async (file, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'query' && args[1] === `${root}\\Software`) return { ok: true, stdout: ['', `HKEY_USERS\\S-1-5-21-1-2-3-1001\\Software\\Microsoft`, `HKEY_USERS\\S-1-5-21-1-2-3-1001\\Software\\Google`, `HKEY_USERS\\S-1-5-21-1-2-3-1001\\Software\\Policies`, `HKEY_USERS\\S-1-5-21-1-2-3-1001\\Software\\Classes`, `HKEY_USERS\\S-1-5-21-1-2-3-1001\\Software\\Telegram Desktop`, ''].join('\r\n') };
    return { ok: true, stdout: '' };
  };
  const c = new Cleaner({ patronAccount: 'Patron', wipe: { enabled: true } }, quiet, { serviceMode: true, home: 'C:\\Users\\Patron', sid: 'S-1-5-21-1-2-3-1001', run });
  assert.equal(await c.wipeRegistry(), 2);
  assert.ok(calls.includes(`delete ${root}\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /va /f`));
  assert.ok(calls.includes(`delete ${root}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall /f`));
  assert.ok(calls.includes(`delete ${root}\\Software\\Google /f`));
  assert.ok(calls.includes(`delete ${root}\\Software\\Telegram Desktop /f`));
  assert.ok(!calls.some((x) => /Software\\(Microsoft|Policies|Classes) \/f$/.test(x)), 'Windows keys stay');
  // Patron not signed in (registry not loaded): nothing is touched now.
  const none = new Cleaner({ patronAccount: 'Patron', wipe: { enabled: true } }, quiet, { serviceMode: true, home: 'C:\\Users\\Patron', sid: 'S-1-5-21-1-2-3-1001', run: async (f, a) => ({ ok: a[0] !== 'query', stdout: '' }) });
  assert.equal(await none.wipeRegistry(), 0);
});
