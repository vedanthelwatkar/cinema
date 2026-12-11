'use strict';
// A6.5: docs/api-conventions.md → Errors lists every code a response can carry and every
// `details.reason` a service raises, and the OpenAPI ErrorBody enum matches the codes file.
const fs = require('node:fs');
const path = require('node:path');
const CODES = require('../src/errors/codes');
const openapi = require('../src/http/openapi');

const ROOT = path.join(__dirname, '..', '..', '..');
const doc = fs.readFileSync(path.join(ROOT, 'docs', 'api-conventions.md'), 'utf8');
const errors = doc.slice(doc.indexOf('## Errors'), doc.indexOf('## Pagination'));
const named = (name) => errors.includes(`\`${name}\``);

// Reasons that are not error answers (a refresh-family revoke reason, written to the DB only).
const NOT_ERROR_REASONS = new Set(['REUSE', 'LOGOUT']);

function sourceFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

test('every error code is in the table', () => {
  expect(Object.values(CODES).filter((c) => !named(c))).toEqual([]);
});

test('every reason a service raises is in the CONFLICT / SERVICE_BUSY tables', () => {
  const dirs = ['services', 'packages'].flatMap((top) =>
    fs
      .readdirSync(path.join(ROOT, top))
      .map((ws) => path.join(ROOT, top, ws, 'src'))
      .filter((d) => fs.existsSync(d)),
  );
  const reasons = new Set();
  for (const file of dirs.flatMap((d) => sourceFiles(d)))
    for (const [, r] of fs.readFileSync(file, 'utf8').matchAll(/reason: '([A-Z_]+)'/g)) reasons.add(r);
  expect(reasons.size).toBeGreaterThan(15);
  expect([...reasons].filter((r) => !NOT_ERROR_REASONS.has(r) && !named(r)).sort()).toEqual([]);
});

test('the OpenAPI ErrorBody enum is the codes file minus the log-only CLIENT_CLOSED', () => {
  const { enum: listed } = openapi.schemas.ErrorBody.properties.error.properties.code;
  expect([...listed, CODES.CLIENT_CLOSED].sort()).toEqual(Object.values(CODES).sort());
});
