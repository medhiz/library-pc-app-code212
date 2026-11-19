'use strict';
/**
 * Power and peripherals, mixed into Library.
 *
 * Turn on:  Wake-on-LAN. Each PC reports the MAC/IP/netmask of the network card it uses to reach the server.
 *           To wake a PC the server broadcasts the magic packet itself (works when it is in the same network)
 *           and asks up to 3 PCs that are on in the same subnet to broadcast it too (works from anywhere).
 * Shut down: like restart; any session or maintenance ends first.
 *
 * Peripherals: staff register the devices plugged into a PC as "the library's" while nobody is using it
 *           (keyboard, mouse, monitor, webcam, audio, printer, card/fingerprint reader). Only those are watched:
 *           the PC reports which of THEM are missing. Devices a patron brings (USB stick, own headphones, phone)
 *           are never sent to the server, stored or reported.
 */
const { MAC_RE, IP_RE, broadcastOf, subnetOf, sendMagic } = require('./wol');

const MIN = 60_000;
const DEVICE_KINDS = {
  Keyboard: 'Keyboard', Mouse: 'Mouse', Monitor: 'Monitor', Camera: 'Webcam', Image: 'Webcam',
  Media: 'Audio device', AudioEndpoint: 'Audio device', Printer: 'Printer', Biometric: 'Fingerprint reader', SmartCardReader: 'Card reader',
};
const parseJson = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

module.exports = function installPower(Library, AppError) {
  Object.assign(Library.prototype, {
    // ------------------------------------------------------------ network info (from the PC's hello)
    async setNetInfo(pcId, net) {
      if (!net || !MAC_RE.test(String(net.mac || '')) || /^(00[:-]){5}00$/.test(net.mac)) return;
      const ip = IP_RE.test(String(net.ip || '')) ? net.ip : null;
      const mask = IP_RE.test(String(net.netmask || '')) ? net.netmask : null;
      await this.db.run('UPDATE pcs SET mac = ?, ip = ?, netmask = ? WHERE id = ?', [String(net.mac).toLowerCase().replace(/-/g, ':'), ip, mask, pcId]);
    },

    // ------------------------------------------------------------ turn on / shut down
    wakePc(pcId, actor) {
      return this.locked(async () => {
        const pc = await this.mustPc(pcId);
        if (this.online.has(pcId)) return { result: 'already_on' };
        if (!pc.mac) throw new AppError('no_mac', `${pc.name} has not reported its network card yet. It must have been switched on once with client 1.2 or later.`);
        const bcast = pc.ip && pc.netmask ? broadcastOf(pc.ip, pc.netmask) : null;
        const subnet = pc.ip && pc.netmask ? subnetOf(pc.ip, pc.netmask) : null;
        // Helpers: PCs that are on in the same subnet broadcast the packet on the local network.
        const relays = [];
        if (subnet) {
          for (const p of await this.db.all('SELECT id, ip, netmask FROM pcs WHERE id <> ? AND ip IS NOT NULL', [pcId])) {
            if (relays.length >= 3) break;
            if (this.online.has(p.id) && subnetOf(p.ip, p.netmask) === subnet) relays.push(p.id);
          }
        }
        for (const r of relays) this.fire('command', r, { type: 'wake', mac: pc.mac, broadcast: bcast });
        let direct = 0;
        if (this.wolDirect !== false) direct = await sendMagic(pc.mac, [bcast, '255.255.255.255']).catch(() => 0);
        await this.db.run('UPDATE pcs SET wake_requested_at = ? WHERE id = ?', [this.now(), pcId]);
        await this.audit(actor, 'pc.wake', `${pcId} (${relays.length} helper PC${relays.length === 1 ? '' : 's'}${direct ? ', server broadcast' : ''})`);
        this.fire('changed');
        return { result: 'waking', relays: relays.length, direct: direct > 0 };
      });
    },

    shutdownPc(pcId, actor) {
      return this.locked(async () => {
        const pc = await this.mustPc(pcId);
        if (!this.online.has(pcId)) return { result: 'already_off' };
        const s = await this.openSessionForPc(pcId);
        if (s) await this.endSession(s.id, 'admin', actor);
        if (pc.maintenance_until) await this.endMaintenance(pcId, actor, { notifyPc: false });
        await this.audit(actor, 'pc.shutdown', pcId);
        this.fire('command', pcId, { type: 'shutdown', delaySeconds: 30 });
        return { result: 'shutting_down' };
      });
    },

    /** Unlock for a guest (a normal timed session) or for staff (maintenance mode). */
    unlockPc(pcId, { mode = 'guest', minutes = 60, label = '' } = {}, actor) {
      if (mode === 'staff') return this.startMaintenance(pcId, { minutes: Number(minutes) || 30, by: `dashboard (${actor})` }, actor);
      return this.staffStartSession(pcId, Number(minutes) || 60, label || 'Guest', actor);
    },

    // ------------------------------------------------------------ peripherals
    /** Ask the PC for its current devices; they become its registered (library-owned) peripherals. */
    requestDeviceScan(pcId, actor) {
      return this.locked(async () => {
        const pc = await this.mustPc(pcId);
        if (!this.online.has(pcId)) throw new AppError('pc_offline', `${pc.name} is offline.`);
        if (await this.openSessionForPc(pcId)) throw new AppError('busy', `Someone is using ${pc.name}. Register its devices when it is free, so a patron's own devices are not included.`);
        this.pendingScans = this.pendingScans || new Map();
        this.pendingScans.set(pcId, { actor, at: this.now() });
        this.fire('command', pcId, { type: 'devices_scan' });
        return { result: 'scanning' };
      });
    },

    /** Automatic first registration: a PC without registered devices that nobody is using. */
    async autoDeviceScan(pcId) {
      const pc = await this.getPc(pcId);
      if (!pc || pc.devices_baseline || await this.openSessionForPc(pcId)) return false;
      this.pendingScans = this.pendingScans || new Map();
      this.pendingScans.set(pcId, { actor: `${pcId} (first start)`, at: this.now() });
      this.fire('command', pcId, { type: 'devices_scan' });
      return true;
    },

    saveDeviceBaseline(pcId, devices) {
      return this.locked(async () => {
        const req = this.pendingScans && this.pendingScans.get(pcId);
        if (!req || this.now() - req.at > 2 * MIN) return false; // only answers to a request are accepted
        this.pendingScans.delete(pcId);
        if (await this.openSessionForPc(pcId)) return false;     // a patron sat down meanwhile: don't capture their devices
        const list = (Array.isArray(devices) ? devices : []).slice(0, 100)
          .filter((d) => d && DEVICE_KINDS[d.cls] && typeof d.key === 'string')
          .map((d) => ({ key: d.key.slice(0, 200), cls: String(d.cls), name: String(d.name || DEVICE_KINDS[d.cls]).slice(0, 120) }));
        await this.db.run('UPDATE pcs SET devices_baseline = ?, devices_baseline_at = ?, devices_missing = ?, devices_checked_at = ? WHERE id = ?',
          [JSON.stringify(list), this.now(), '[]', this.now(), pcId]);
        await this.audit(req.actor, 'devices.register', `${pcId}: ${list.length} device${list.length === 1 ? '' : 's'} (${[...new Set(list.map((d) => DEVICE_KINDS[d.cls]))].join(', ') || 'none'})`);
        this.fire('pc', pcId); // the PC gets the list to watch
        this.fire('changed');
        return true;
      });
    },

    clearDeviceBaseline(pcId, actor) {
      return this.locked(async () => {
        await this.mustPc(pcId);
        await this.db.run('UPDATE pcs SET devices_baseline = NULL, devices_baseline_at = NULL, devices_missing = NULL WHERE id = ?', [pcId]);
        await this.audit(actor, 'devices.clear', pcId);
        this.fire('pc', pcId);
        this.fire('changed');
      });
    },

    /** The PC reports which registered devices are missing (keys only; it never sends anything else). */
    deviceStatus(pcId, missingKeys) {
      return this.locked(async () => {
        const pc = await this.getPc(pcId);
        if (!pc || !pc.devices_baseline) return;
        const base = parseJson(pc.devices_baseline, []);
        // Multiset: two identical monitors are two entries; a key may be missing once or twice.
        const pool = base.map((d) => ({ ...d }));
        const missing = [];
        for (const k of (Array.isArray(missingKeys) ? missingKeys : []).slice(0, 100)) {
          const i = pool.findIndex((d) => d.key === k);
          if (i >= 0) missing.push(pool.splice(i, 1)[0]);
        }
        const before = parseJson(pc.devices_missing, []);
        const t = this.now();
        const fresh = []; // newly missing since the last report
        const now = missing.map((d) => {
          const b = before.find((x) => x.key === d.key && !x.used);
          if (b) b.used = true; else fresh.push(d);
          return { key: d.key, cls: d.cls, name: d.name, since: b ? b.since : t };
        });
        const back = before.filter((b) => !b.used); // plugged back in
        // Whose session was it? The one running now, or one that ended less than 3 minutes ago (a cable pulled while leaving).
        let s = fresh.length || back.length ? await this.openSessionForPc(pcId) : null;
        if (!s && (fresh.length || back.length)) s = await this.db.one('SELECT * FROM sessions WHERE pc_id = ? AND ended_at >= ? AND ended_at <= ? ORDER BY ended_at DESC, id DESC LIMIT 1', [pcId, t - 3 * 60_000, t]);
        const u = s && s.user_id ? await this.getUser(s.user_id) : null;
        const who = s ? (u ? (u.name || u.email) : (s.guest_label || 'guest')) : null;
        const during = who ? ` during ${who}'s session` : '';
        const record = (d, status) => this.db.run('INSERT INTO device_events(pc_id, session_id, user_id, kind, name, status, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [pcId, s ? s.id : null, s ? s.user_id : null, DEVICE_KINDS[d.cls] || d.cls, d.name, status, t]);
        await this.db.run('UPDATE pcs SET devices_missing = ?, devices_checked_at = ? WHERE id = ?', [JSON.stringify(now), t, pcId]);
        for (const d of fresh) {
          await record(d, 'removed');
          await this.audit(`${pcId} (pc)`, 'device.removed', `${pc.name}: ${DEVICE_KINDS[d.cls] || d.cls} "${d.name}" unplugged${during}`);
          this.fire('device-alert', { pcId, pcName: pc.name, zone: pc.location || '', kind: DEVICE_KINDS[d.cls] || d.cls, name: d.name, at: t, status: 'missing', who, userId: u ? u.id : null, sessionId: s ? s.id : null });
        }
        for (const d of back) {
          await record(d, 'returned');
          await this.audit(`${pcId} (pc)`, 'device.returned', `${pc.name}: ${DEVICE_KINDS[d.cls] || d.cls} "${d.name}" back${during}`);
          this.fire('device-alert', { pcId, pcName: pc.name, zone: pc.location || '', kind: DEVICE_KINDS[d.cls] || d.cls, name: d.name, at: t, status: 'returned' });
        }
        if (fresh.length || back.length) this.fire('changed');
      });
    },

    /** Per-PC summary for the dashboard. */
    devicesView(pc) {
      const base = parseJson(pc.devices_baseline, null);
      const missing = parseJson(pc.devices_missing, []);
      return {
        registered: base ? base.length : null,
        registeredAt: pc.devices_baseline_at || null,
        list: base ? base.map((d) => ({ kind: DEVICE_KINDS[d.cls] || d.cls, name: d.name })) : [],
        missing: missing.map((d) => ({ kind: DEVICE_KINDS[d.cls] || d.cls, name: d.name, since: d.since })),
        checkedAt: pc.devices_checked_at || null,
      };
    },

    /** Keys the PC must watch (sent with its state). */
    deviceWatchList(pc) {
      const base = parseJson(pc.devices_baseline, null);
      return base ? base.map((d) => d.key) : null;
    },

    powerView(pc) {
      const waking = pc.wake_requested_at && this.now() - pc.wake_requested_at < 4 * MIN && !this.online.has(pc.id);
      return { canWake: !!pc.mac, mac: pc.mac || null, ip: pc.ip || null, waking: !!waking };
    },
  });
};

module.exports.DEVICE_KINDS = DEVICE_KINDS;
