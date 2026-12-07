'use strict';
// LOCK hints reach the generated T-SQL (no connection needed: the MSSQL query generator only).
const { Sequelize, DataTypes } = require('sequelize');
const { LOCK } = require('../src/locks');

const sequelize = new Sequelize({ dialect: 'mssql', logging: false });
const Area = sequelize.define(
  'Area',
  { Id: { type: DataTypes.INTEGER, primaryKey: true } },
  { tableName: 'Area', timestamps: false },
);
const sql = (opts) =>
  sequelize
    .getQueryInterface()
    .queryGenerator.selectQuery('Area', { attributes: ['Id'], where: { Id: 1 }, ...opts }, Area);

test.each([
  ['HOLD', 'WITH (HOLDLOCK)'],
  ['COMMITTED', 'WITH (READCOMMITTEDLOCK)'],
  ['UPDATE', 'WITH (UPDLOCK)'],
])('LOCK.%s emits %s on the table', (name, hint) => {
  expect(sql(LOCK[name])).toMatch(
    new RegExp(`FROM \\[Area\\] AS \\[Area\\] ${hint.replace(/[()]/g, '\\$&')}`),
  );
});

test('no hint without the option', () => {
  expect(sql({})).not.toMatch(/WITH \(/);
});

test('LOCK is frozen', () => {
  expect(Object.isFrozen(LOCK) && Object.isFrozen(LOCK.HOLD)).toBe(true);
});
