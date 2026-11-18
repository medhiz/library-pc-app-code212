'use strict';
// Usage: node tools/hash-password.js "<staff password>"   -> paste the output into config.json as "staffPasswordHash"
const { hashPassword } = require('../src/maintenance');

const pw = process.argv[2];
if (!pw || pw.length < 8) {
  console.error('Usage: node tools/hash-password.js "<staff password, at least 8 characters>"');
  process.exit(1);
}
console.log(hashPassword(pw));
