'use strict';
/**
 * Phone notifications via the standard Web Push protocol (Android Chrome/Firefox/Edge; iPhone when the
 * page is added to the Home Screen, iOS 16.4+). VAPID keys are generated once and kept in the database
 * unless set in the environment. Subscriptions are deleted as soon as the patron no longer waits for a PC.
 */
const webpush = require('web-push');

async function createPush({ db, library, config }) {
  let publicKey = process.env.VAPID_PUBLIC_KEY;
  let privateKey = process.env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) {
    const get = async (k) => (await db.one('SELECT value FROM secrets WHERE key = ?', [k]))?.value;
    publicKey = await get('vapid_public');
    privateKey = await get('vapid_private');
    if (!publicKey || !privateKey) {
      ({ publicKey, privateKey } = webpush.generateVAPIDKeys());
      for (const [k, v] of [['vapid_public', publicKey], ['vapid_private', privateKey]]) {
        await db.run('INSERT INTO secrets(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, v]);
      }
    }
  }
  const subject = process.env.VAPID_SUBJECT || (config.publicUrl.startsWith('https://') ? config.publicUrl : 'mailto:pc-admin@localhost');
  webpush.setVapidDetails(subject, publicKey, privateKey);

  const sent = []; // last notifications (tests / diagnostics), kept in memory only

  async function sendToUser(userId, payload) {
    sent.push({ userId, payload, at: Date.now() });
    if (sent.length > 100) sent.shift();
    const subs = await db.all('SELECT * FROM push_subscriptions WHERE user_id = ?', [userId]);
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          { TTL: 15 * 60, urgency: 'high', topic: (payload.tag || 'library').slice(0, 32) },
        );
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) await db.run('DELETE FROM push_subscriptions WHERE endpoint = ?', [s.endpoint]);
        else console.warn('[push] failed:', e.statusCode || e.message);
      }
    }));
  }

  library.on('notify', (userId, payload) => { sendToUser(userId, payload).catch(() => {}); });

  return {
    publicKey,
    sent,
    async subscribe(userId, sub) {
      if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || sub.endpoint.length > 2000 || !sub.keys?.p256dh || !sub.keys?.auth) {
        throw new Error('Invalid subscription');
      }
      await db.run(`INSERT INTO push_subscriptions(endpoint, user_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, created_at = EXCLUDED.created_at`,
      [sub.endpoint, userId, String(sub.keys.p256dh), String(sub.keys.auth), Date.now()]);
    },
    unsubscribe: (endpoint) => db.run('DELETE FROM push_subscriptions WHERE endpoint = ?', [String(endpoint || '')]),
    hasSubscription: async (userId) => !!(await db.one('SELECT 1 FROM push_subscriptions WHERE user_id = ?', [userId])),
  };
}

module.exports = { createPush };
