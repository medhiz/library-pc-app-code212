'use strict';
const config = require('./config');
const { createApp } = require('./app');

(async () => {
  const { server, library, db, close } = await createApp(config);
  server.listen(config.port, () => {
    console.log(`Library PC server listening on :${config.port} (${config.tlsCertFile ? 'HTTPS' : 'HTTP'})`);
    console.log(`  Database   : ${db.kind}`);
    console.log(`  Public URL : ${config.publicUrl}`);
    console.log(`  Admin      : ${config.publicUrl}/admin/`);
    console.log(`  Entrance QR: ${config.publicUrl}/kiosk  (printable poster at /admin/poster.html)`);
    if (config.requireTls) console.log('  HTTPS/WSS required for every request and PC connection.');
    if (config.devLogin) console.log('  DEV_LOGIN is ON – Google sign-in is replaced by a test form.');
    library.tick().catch((e) => console.error('[tick]', e));
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => { console.log('Shutting down…'); await close(); process.exit(0); });
  }
})().catch((e) => { console.error(e.message || e); process.exit(1); });
