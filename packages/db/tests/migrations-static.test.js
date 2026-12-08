'use strict';
// Static checks on migration files (the real run-twice test is an integration test).
const fs = require('node:fs');
const path = require('node:path');
const {
  MODULES,
  TENANT_STATUS,
  USER_STATUS,
  IDEMPOTENCY_STATUS,
  EMAIL_OUTBOX_STATUS,
  UOM_DIMENSIONS,
  TIME_FORMATS,
  CHANNEL_TYPES,
  COMPANY_TYPES,
  GST_REGISTRATION_TYPES,
  COMPANY_DOCUMENT_TYPES,
} = require('@cbp/common/constants');

const dir = path.resolve(__dirname, '..', 'migrations');
const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.js'))
  .sort();
const source = (needle) =>
  fs.readFileSync(
    path.join(
      dir,
      files.find((f) => f.includes(needle)),
    ),
    'utf8',
  );

/** Values inside `CONSTRAINT <name> CHECK (Col IN ('A', 'B'))` */
function checkValues(sql, name) {
  const m = new RegExp(`CONSTRAINT ${name} CHECK \\(\\w+ IN \\(([^)]*)\\)`).exec(sql);
  if (!m) throw new Error(`CHECK ${name} not found`);
  return m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
}

describe('migrations: conventions', () => {
  test.each(files)('%s is named YYYYMMDDHHMM-kebab.js and exports up + down', (file) => {
    expect(file).toMatch(/^\d{12}-[a-z0-9]+(-[a-z0-9]+)*\.js$/);
    const m = require(path.join(dir, file));
    expect(typeof m.up).toBe('function');
    expect(typeof m.down).toBe('function');
  });

  test('timestamps are unique and ordered', () => {
    const stamps = files.map((f) => f.slice(0, 12));
    expect(new Set(stamps).size).toBe(stamps.length);
  });

  test('every CREATE TABLE with TenantId is added to the RLS policy in the same file', () => {
    for (const f of files) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      const tables = [...sql.matchAll(/CREATE TABLE dbo\.\[?(\w+)\]? \(([\s\S]*?)\);`/g)];
      for (const [, table, body] of tables) {
        if (/\bTenantId INT\b/.test(body))
          expect(sql).toMatch(new RegExp(`addTenantRls\\(qi, 'dbo\\.${table}'`));
      }
    }
    expect(source('tenancy')).toMatch(/addTenantRls\(qi, 'dbo\.Tenant', 'Id'\)/);
  });

  test('times are DATETIME2(3) only', () => {
    for (const f of files) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(sql).not.toMatch(/\bDATETIME\b(?!2)|DATETIMEOFFSET|SMALLDATETIME/);
      for (const m of sql.matchAll(/DATETIME2(\(\d\))?/g)) expect(m[1]).toBe('(3)');
    }
  });

  test('every constraint is explicitly named', () => {
    for (const f of files) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      // inline DEFAULT/CHECK/UNIQUE/PRIMARY KEY/FOREIGN KEY must be preceded by CONSTRAINT <name>
      const unnamed = sql.match(
        /(?<!CONSTRAINT \w+ )\b(DEFAULT|CHECK|UNIQUE|PRIMARY KEY|FOREIGN KEY)\b(?! (INDEX|PREDICATE))/g,
      );
      expect(unnamed).toBeNull();
    }
  });
});

describe('constants mirror CHECK constraints', () => {
  test('RolePermission.Module = MODULES', () => {
    expect(checkValues(source('access'), 'CK_RolePermission_Module').sort()).toEqual(
      Object.values(MODULES).sort(),
    );
  });
  test('Tenant.Status', () => {
    expect(checkValues(source('tenancy'), 'CK_Tenant_Status').sort()).toEqual(
      Object.values(TENANT_STATUS).sort(),
    );
  });
  test('User.Status', () => {
    expect(checkValues(source('access'), 'CK_User_Status').sort()).toEqual(Object.values(USER_STATUS).sort());
  });
  test('IdempotencyKey.Status', () => {
    expect(checkValues(source('idempotency'), 'CK_IdempotencyKey_Status').sort()).toEqual(
      Object.values(IDEMPOTENCY_STATUS).sort(),
    );
  });
  test('EmailOutbox.Status', () => {
    expect(checkValues(source('idempotency'), 'CK_EmailOutbox_Status').sort()).toEqual(
      Object.values(EMAIL_OUTBOX_STATUS).sort(),
    );
  });
  test('Country.TimeFormat', () => {
    expect(checkValues(source('global-masters'), 'CK_Country_TimeFormat').sort()).toEqual(
      Object.values(TIME_FORMATS).sort(),
    );
  });
  test.each([['CK_PaymentMode_ModeType'], ['CK_SalesChannel_ChannelType']])('%s = CHANNEL_TYPES', (name) => {
    expect(checkValues(source('tenant-masters'), name).sort()).toEqual(Object.values(CHANNEL_TYPES).sort());
  });
  test.each([
    ['CK_Company_CompanyType', COMPANY_TYPES],
    ['CK_CompanyGst_RegistrationType', GST_REGISTRATION_TYPES],
    ['CK_CompanyDocument_DocumentType', COMPANY_DOCUMENT_TYPES],
  ])('%s mirrors constants', (name, values) => {
    expect(checkValues(source('company-brand'), name).sort()).toEqual(Object.values(values).sort());
  });
  test.each([
    ['CK_Screen_ScreenType', 'SCREEN_TYPES'],
    ['CK_ScreenLayout_Status', 'LAYOUT_STATUS'],
    ['CK_Seat_SeatType', 'SEAT_TYPES'],
    ['CK_SeatBlock_Reason', 'SEAT_BLOCK_REASONS'],
    ['CK_SeatStatusHistory_OldStatus', 'SEAT_STATUS'],
    ['CK_SeatStatusHistory_NewStatus', 'SEAT_STATUS'],
  ])('%s mirrors %s', (name, key) => {
    const values = require('@cbp/common/constants')[key];
    expect(checkValues(source('screens-layouts'), name).sort()).toEqual(Object.values(values).sort());
  });
  test.each([
    ['CK_Movie_FilmType', 'FILM_TYPES'],
    ['CK_MovieCredit_CreditType', 'CREDIT_TYPES'],
    ['CK_MovieMedia_MediaType', 'MOVIE_MEDIA_TYPES'],
  ])('%s mirrors %s', (name, key) => {
    const values = require('@cbp/common/constants')[key];
    expect(checkValues(source('movies'), name).sort()).toEqual(Object.values(values).sort());
  });
  test.each([
    ['CK_TaxPolicy_Scope', 'TAX_SCOPES'],
    ['CK_TaxPolicy_Status', 'TAX_POLICY_STATUS'],
    ['CK_TaxPolicy_DateBasis', 'TAX_DATE_BASIS'],
    ['CK_TaxPolicy_RoundingMode', 'TAX_ROUNDING'],
    ['CK_TaxPolicy_LbetRateMode', 'LBET_RATE_MODES'],
    ['CK_TaxPolicy_LbetMethod', 'LBET_METHODS'],
    ['CK_TaxPolicyComponent_ComponentType', 'TAX_COMPONENT_TYPES'],
    ['CK_TaxPolicyComponent_AmountBasis', 'TAX_AMOUNT_BASIS'],
    ['CK_TaxPolicyLbetRate_FilmType', 'FILM_TYPES'],
  ])('%s mirrors %s', (name, key) => {
    const values = require('@cbp/common/constants')[key];
    expect(checkValues(source('tax-policies'), name).sort()).toEqual(Object.values(values).sort());
  });
  test('money ROUNDING modes are the tax rounding modes', () => {
    const { TAX_ROUNDING } = require('@cbp/common/constants');
    expect(Object.keys(require('@cbp/common/money').ROUNDING).sort()).toEqual(
      Object.values(TAX_ROUNDING).sort(),
    );
  });
  test('UnitOfMeasure.Dimension', () => {
    expect(checkValues(source('global-masters'), 'CK_UnitOfMeasure_Dimension').sort()).toEqual(
      Object.values(UOM_DIMENSIONS).sort(),
    );
  });
});

test('RefreshToken.RevokedReason mirrors REFRESH_REVOKED_REASONS', () => {
  const { REFRESH_REVOKED_REASONS } = require('@cbp/common/constants');
  const sql = fs.readFileSync(
    path.join(
      dir,
      files.find((f) => f.includes('access')),
    ),
    'utf8',
  );
  const m =
    /CK_RefreshToken_RevokedReason CHECK \(RevokedReason IS NULL OR RevokedReason IN \(([^)]*)\)/.exec(sql);
  const values = m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
  expect(values.sort()).toEqual(Object.values(REFRESH_REVOKED_REASONS).sort());
});
