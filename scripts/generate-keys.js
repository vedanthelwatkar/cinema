'use strict';
// Generates the RS256 key pairs for access tokens, one per audience (A2.3):
//   .keys/staff-private.pem (0600)    backoffice only (it mints staff tokens)
//   .keys/staff-public.pem            every service (verify staff tokens)
//   .keys/customer-private.pem (0600) booking only (it mints customer tokens)
//   .keys/customer-public.pem         booking (verify customer tokens)
// Writes only the pairs that don't exist yet; never overwrites a key.
const fs = require('node:fs');
const path = require('node:path');
const { generateKeyPairSync } = require('node:crypto');

const dir = path.resolve(__dirname, '..', '.keys');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
for (const aud of ['staff', 'customer']) {
  const privPath = path.join(dir, `${aud}-private.pem`);
  const pubPath = path.join(dir, `${aud}-public.pem`);
  if (fs.existsSync(privPath) || fs.existsSync(pubPath)) {
    console.log(`${aud}: keys already exist in ${dir}, left as they are`);
    continue;
  }
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  fs.writeFileSync(privPath, privateKey, { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(pubPath, publicKey, { mode: 0o644, flag: 'wx' });
  console.log(`${aud}: wrote ${privPath} and ${pubPath}`);
}
