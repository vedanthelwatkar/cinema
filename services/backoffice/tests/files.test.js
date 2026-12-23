'use strict';
// files.js: deletes only this tenant's files of a known entity, and only once nothing names them.
jest.mock('@cbp/db', () =>
  require('./fakeDb').createFakeDb({
    Brand: {},
    Company: {},
    Person: {},
    MovieMedia: {},
    CompanyDocument: {},
  }),
);
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configureFiles, dropUnreferencedAfterCommit } = require('../src/files');
const db = require('@cbp/db');

const HEX = 'd'.repeat(32);
let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cbp-files-'));
  configureFiles({ roots: { images: root, documents: path.join(root, '..', 'cbp-files-private') } });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const plant = (rel) => {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, 'x');
  return abs;
};

test("another tenant's path is never deleted; this tenant's unreferenced one is, with its variants", async () => {
  const theirs = plant(`20/brand/${HEX}-md.webp`);
  const mine = ['thumb', 'md', 'lg'].map((v) => plant(`10/brand/${HEX}-${v}.webp`));
  await dropUnreferencedAfterCommit({ tenantId: 10 }, [`20/brand/${HEX}-md.webp`, `10/brand/${HEX}-md.webp`]);
  expect(fs.existsSync(theirs)).toBe(true);
  expect(mine.map((f) => fs.existsSync(f))).toEqual([false, false, false]);
});

test('a path a row still names is kept', async () => {
  const rel = `10/brand/${HEX}-md.webp`;
  const abs = plant(rel);
  db.__models.Brand.rows.push({ Id: 1, TenantId: 10, LogoPath: rel });
  await dropUnreferencedAfterCommit({ tenantId: 10 }, [rel]);
  expect(fs.existsSync(abs)).toBe(true);
});
