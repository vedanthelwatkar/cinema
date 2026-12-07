'use strict';
// Generates the RS256 key pair used to sign/verify access tokens.
// Writes ./.keys/jwt-private.pem (0600) and ./.keys/jwt-public.pem. Refuses to overwrite.
const fs = require('node:fs');
const path = require('node:path');
const { generateKeyPairSync } = require('node:crypto');

const dir = path.resolve(__dirname, '..', '.keys');
const privPath = path.join(dir, 'jwt-private.pem');
const pubPath = path.join(dir, 'jwt-public.pem');

if (fs.existsSync(privPath) || fs.existsSync(pubPath)) {
  console.error(`Keys already exist in ${dir}. Delete them first if you really want new ones.`);
  process.exit(1);
}
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
fs.writeFileSync(privPath, privateKey, { mode: 0o600, flag: 'wx' });
fs.writeFileSync(pubPath, publicKey, { mode: 0o644, flag: 'wx' });
console.log(`Wrote ${privPath} and ${pubPath}`);
