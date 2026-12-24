'use strict';
// `npm run dev:setup`: gets a fresh clone ready to run on a developer's machine (docs/local-setup.md).
//   - writes the .env of packages/db and of every service from its .env.example, with the database
//     passwords taken from an env file (.env.integration, or --from <file>)
//   - makes the token keys and the upload folders
// Never overwrites a file that exists, and never prints a password. The database itself is made by hand once.
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { parseArgs, parseEnv } = require('node:util');

const root = path.resolve(__dirname, '..');
const TARGETS = [
  'packages/db',
  ...['booking', 'backoffice', 'inventory', 'reporting', 'partner'].map((s) => `services/${s}`),
];
const APP_LOGIN = 'cbp_app'; // the fixed login name of create-logins.sql, not a secret
const NEEDED = ['DB_PASSWORD', 'DB_MIGRATION_PASSWORD'];

/** The value as Node's .env parser reads it back unchanged. */
function quote(value) {
  if (/^[\w./:@+=-]*$/.test(value)) return value;
  const q = ["'", '"', '`'].find((c) => !value.includes(c) && !(c === '"' && value.includes('\\n')));
  if (!q) throw new Error('A password holds all three kinds of quotes: write that .env by hand.');
  return q + value + q;
}

/** One .env from its example: the known keys get this machine's values, every other line stays. */
function fillEnv(example, source, { devDir, encryptionKey }) {
  const values = {
    DB_PASSWORD: source.DB_PASSWORD,
    DB_MIGRATION_PASSWORD: source.DB_MIGRATION_PASSWORD,
    DB_SYSTEM_PASSWORD: source.DB_SYSTEM_PASSWORD,
    // A local SQL Server has a self-signed certificate.
    DB_TRUST_SERVER_CERTIFICATE: 'true',
    CREDENTIALS_ENCRYPTION_KEY: encryptionKey,
    UPLOAD_ROOT: `${devDir}/uploads`,
    UPLOAD_PRIVATE_ROOT: `${devDir}/private`,
  };
  if (/^DB_USER=cbp_reporting\s*$/m.test(example)) {
    // Without its own password the reporting service signs in as the app login (development only).
    if (source.DB_REPORTING_PASSWORD) values.DB_PASSWORD = source.DB_REPORTING_PASSWORD;
    else values.DB_USER = APP_LOGIN;
  }
  return example
    .split(/\r?\n/)
    .filter((l) => source.DB_SYSTEM_PASSWORD || !/^DB_SYSTEM_(USER|PASSWORD)=/.test(l))
    .map((l) => {
      const key = /^([A-Z_]+)=/.exec(l)?.[1];
      return key && values[key] !== undefined ? `${key}=${quote(values[key])}` : l;
    })
    .join('\n');
}

function main() {
  const { values: args } = parseArgs({ options: { from: { type: 'string', default: '.env.integration' } } });
  const from = path.resolve(root, args.from);
  if (!fs.existsSync(from))
    throw new Error(`${args.from} not found: copy .env.integration.example and fill it in.`);
  const source = parseEnv(fs.readFileSync(from, 'utf8'));
  const missing = NEEDED.filter((k) => !source[k]);
  if (missing.length) throw new Error(`${args.from} has no ${missing.join(', ')}.`);

  const devDir = path.join(root, '.dev').replaceAll('\\', '/');
  for (const d of ['uploads', 'private']) fs.mkdirSync(path.join(devDir, d), { recursive: true });
  const options = { devDir, encryptionKey: randomBytes(32).toString('hex') };
  for (const dir of TARGETS) {
    const file = path.join(root, dir, '.env');
    if (fs.existsSync(file)) {
      console.log(`${dir}/.env exists, left as it is`);
      continue;
    }
    const example = fs.readFileSync(path.join(root, dir, '.env.example'), 'utf8');
    fs.writeFileSync(file, fillEnv(example, source, options), { mode: 0o600, flag: 'wx' });
    console.log(`${dir}/.env written`);
  }
  require('./generate-keys');
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { fillEnv };
