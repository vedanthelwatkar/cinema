'use strict';
// N12: what keeps the models' dates in UTC is the instance's `timezone`. DATETIME2 drops the offset
// of the text, so any other setting would store local times. Also run in the Asia/Kolkata pass.
const { createSequelize } = require('../src/sequelize');
const { DATETIME2 } = require('../src/types');

const AT = new Date('2026-12-25T10:00:00.000Z');
const cfg = { DB_NAME: 'd', DB_USER: 'u', DB_PASSWORD: 'p', DB_HOST: 'localhost', DB_PORT: 1433 };

test('a model writes and compares dates in UTC, whatever the server zone', async () => {
  const s = createSequelize(cfg);
  const M = s.define('X', { At: { type: DATETIME2() } }, { timestamps: false });
  const q = s.getQueryInterface().queryGenerator;
  expect(q.insertQuery('X', { At: AT }, M.rawAttributes).bind).toEqual(['2026-12-25 10:00:00.000 +00:00']);
  expect(q.selectQuery('X', { where: { At: AT } }, M)).toContain("N'2026-12-25 10:00:00.000 +00:00'");
  await s.close();
});
