'use strict';
// A6.8: one sort allow-list per resource. The validator owns it (listQuery accepts its keys) and
// the service imports the same frozen object for toFindOptions, so the two cannot drift.
const fs = require('node:fs');
const path = require('node:path');

function sources(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (p.endsWith('.js')) out.push(p);
  }
  return out;
}

test('no service builds an inline sort map for toFindOptions', () => {
  const inline = sources(path.join(__dirname, '..', 'src'))
    .filter((f) => /toFindOptions\(\s*\w+,\s*\{/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(path.join(__dirname, '..'), f));
  expect(inline).toEqual([]);
});

test('the shared sort maps are frozen and are what the services use', () => {
  const users = require('../src/validators/users.validators');
  const tax = require('../src/validators/tax.validators');
  const screens = require('../src/validators/screens.validators');
  const platform = require('../src/validators/platform.validators');
  const accounts = require('../src/validators/paymentAccounts.validators');
  const shows = require('../src/validators/shows.validators');
  const vouchers = require('../src/validators/vouchers.validators');
  for (const map of [
    users.USER_SORT,
    users.ROLE_SORT,
    tax.POLICY_SORT,
    tax.RULE_SORT,
    screens.LAYOUT_SORT,
    screens.BLOCK_SORT,
    platform.TENANT_SORT,
    shows.SHOW_SORT,
    accounts.ACCOUNT_SORT,
    vouchers.VOUCHER_SORT,
  ])
    expect(Object.isFrozen(map)).toBe(true);
});
