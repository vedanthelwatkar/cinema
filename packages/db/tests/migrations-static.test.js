'use strict';
// Static checks on migration files (the real run-twice test is an integration test).
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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

// A71: tolerant of [brackets], line breaks, extra spaces and keyword case, so a migration that
// writes `CONSTRAINT [CK_X]\n  CHECK ( [Col] IN (...))` is still found and compared.
const checkHead = (name) => `CONSTRAINT\\s+\\[?${name}\\]?\\s+CHECK\\s*\\(`;
const checkIn = (name) => new RegExp(`${checkHead(name)}\\s*\\[?\\w+\\]?\\s+IN\\s*\\(([^)]*)\\)`, 'i');

/** Values of `CHECK (Col IN ('A', 'B'))` named `name` in one SQL text, or null. */
function inListOf(name, sql) {
  const m = checkIn(name).exec(sql);
  return m ? m[1].split(',').map((x) => x.trim().replace(/^N?'|'$/g, '')) : null;
}

/** Source of the LAST migration that defines CHECK `name` (a later file may redefine it). */
function definer(name) {
  const re = new RegExp(checkHead(name), 'i');
  const f = files.filter((x) => re.test(fs.readFileSync(path.join(dir, x), 'utf8'))).at(-1);
  if (!f) throw new Error(`CHECK ${name} not found in any migration`);
  return fs.readFileSync(path.join(dir, f), 'utf8');
}

/** Values inside `CONSTRAINT <name> CHECK (Col IN ('A', 'B'))`, from its last definer. */
function checkValues(name) {
  const values = inListOf(name, definer(name));
  if (!values) throw new Error(`CHECK ${name} not found`);
  return values;
}

/** 'dbo.[User]' → a pattern for dbo.User. */
const tableRe = (name) => name.replace(/[[\]]/g, '').replace('.', '\\.');

/** Files not on master that sort at or before master's newest migration. */
function newerThanMaster(local, master) {
  const top = [...master].sort().at(-1) || '';
  const known = new Set(master);
  return local.filter((f) => !known.has(f) && f <= top);
}

test('A71: the CHECK parser reads bracketed, multi-line and N-prefixed IN lists', () => {
  expect(inListOf('CK_X', "CONSTRAINT CK_X CHECK (Status IN ('A', 'B'))")).toEqual(['A', 'B']);
  expect(inListOf('CK_X', "constraint [CK_X]\n    check ( [Status] in (N'A',\n 'B'))")).toEqual(['A', 'B']);
  expect(inListOf('CK_X', "CONSTRAINT CK_Y CHECK (Status IN ('A'))")).toBeNull();
});

describe('migrations: conventions', () => {
  test.each(files)('%s is named YYYYMMDDHHMM-kebab.js and exports up + down', (file) => {
    expect(file).toMatch(/^\d{12}-[a-z0-9]+(-[a-z0-9]+)*\.js$/);
    const m = require(path.join(dir, file));
    expect(typeof m.up).toBe('function');
    expect(typeof m.down).toBe('function');
  });

  test('timestamps are unique (files run in stamp order because they sort by it)', () => {
    const stamps = files.map((f) => f.slice(0, 12));
    expect(new Set(stamps).size).toBe(stamps.length);
  });

  // A4.2: a migration added on a branch must sort after every migration already on master.
  // Otherwise a fresh database runs it earlier than an upgraded one does, and the two schemas
  // can differ. Needs origin/master (npm run pipe and the CI unit job fetch it): CI fails without it.
  const onMaster = (() => {
    try {
      const out = execFileSync(
        'git',
        ['ls-tree', '--name-only', 'origin/master', 'packages/db/migrations/'],
        {
          cwd: path.resolve(__dirname, '..', '..', '..'),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      return out
        .split('\n')
        .filter((l) => l.endsWith('.js'))
        .map((l) => path.basename(l));
    } catch (err) {
      if (process.env.CI) throw err;
      return null;
    }
  })();
  (onMaster ? test : test.skip)('new migrations sort after every migration on origin/master', () => {
    expect(newerThanMaster(files, onMaster)).toEqual([]);
  });
  // A4.5: a migration added after the helper existed creates tenant tables with createTenantTable
  // (table + RLS in one transaction), never createTable followed by addTenantRls.
  (onMaster ? test : test.skip)('new migrations create tenant tables with createTenantTable', () => {
    for (const f of files.filter((x) => !onMaster.includes(x))) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const [, table, body] of sql.matchAll(/CREATE TABLE (\[?\w+\]?\.\[?\w+\]?) \(([\s\S]*?)\);/g))
        if (/\bTenantId INT\b/.test(body))
          expect({
            f,
            table,
            ok: new RegExp(`createTenantTable\\(\\s*qi,\\s*'${tableRe(table)}'`).test(sql),
          }).toEqual({
            f,
            table,
            ok: true,
          });
    }
  });
  test('the stamp-order check flags a new file that sorts before master', () => {
    const master = ['202612091110-a.js', '202612091000-b.js'];
    expect(newerThanMaster([...master, '202612091200-ok.js'], master)).toEqual([]);
    expect(newerThanMaster([...master, '202612081500-late.js'], master)).toEqual(['202612081500-late.js']);
  });

  test('every CREATE TABLE with TenantId is added to the RLS policy in the same file', () => {
    for (const f of files) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      const tables = [...sql.matchAll(/CREATE TABLE (\[?\w+\]?\.\[?\w+\]?) \(([\s\S]*?)\);/g)];
      for (const [, table, body] of tables) {
        if (/\bTenantId INT\b/.test(body))
          expect(sql).toMatch(
            new RegExp(`(addTenantRls\\(qi, |createTenantTable\\(\\s*qi,\\s*)'${tableRe(table)}'`),
          );
      }
    }
    expect(source('tenancy')).toMatch(/addTenantRls\(qi, 'dbo\.Tenant', 'Id'\)/);
  });

  test('times are DATETIME2(3) only', () => {
    // D104: the client's rate table keeps the two date columns their own procedure reads.
    const client = /^ +Effective_Date(?:From|To) DATETIME NULL,$/gm;
    for (const f of files) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      const sql = f.endsWith('-client-tax-procedure.js') ? text.replace(client, '') : text;
      expect(sql).not.toMatch(/\bDATETIME\b(?!2)|DATETIMEOFFSET|SMALLDATETIME/);
      for (const m of sql.matchAll(/DATETIME2(\(\d\))?/g)) expect(m[1]).toBe('(3)');
    }
  });

  // D51: a migration that impersonated another principal could run as a bypass-capable user
  // from code nobody reviews as security code; migrations run as cbp_migrator and nothing else.
  test('no migration impersonates another principal (EXECUTE AS)', () => {
    for (const f of files) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      expect([f, /\bEXEC(?:UTE)?\s+AS\b|\bSETUSER\b/i.test(sql)]).toEqual([f, false]);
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
    expect(checkValues('CK_RolePermission_Module').sort()).toEqual(Object.values(MODULES).sort());
  });
  test('Tenant.Status', () => {
    expect(checkValues('CK_Tenant_Status').sort()).toEqual(Object.values(TENANT_STATUS).sort());
  });
  test('User.Status', () => {
    expect(checkValues('CK_User_Status').sort()).toEqual(Object.values(USER_STATUS).sort());
  });
  test('IdempotencyKey.Status', () => {
    expect(checkValues('CK_IdempotencyKey_Status').sort()).toEqual(Object.values(IDEMPOTENCY_STATUS).sort());
  });
  test('EmailOutbox.Status', () => {
    expect(checkValues('CK_EmailOutbox_Status').sort()).toEqual(Object.values(EMAIL_OUTBOX_STATUS).sort());
  });
  test('State.StateType', () => {
    const { STATE_TYPES } = require('@cbp/common/constants');
    expect(checkValues('CK_State_StateType').sort()).toEqual(Object.values(STATE_TYPES).sort());
  });
  test('Country.TimeFormat', () => {
    expect(checkValues('CK_Country_TimeFormat').sort()).toEqual(Object.values(TIME_FORMATS).sort());
  });
  test('FilmTerritory.FilmTerritoryType', () => {
    const { FILM_TERRITORY_TYPES } = require('@cbp/common/constants');
    expect(checkValues('CK_FilmTerritory_FilmTerritoryType').sort()).toEqual(
      Object.values(FILM_TERRITORY_TYPES).sort(),
    );
  });
  test.each([['CK_SalesChannel_ChannelType']])('%s = CHANNEL_TYPES', (name) => {
    expect(checkValues(name).sort()).toEqual(Object.values(CHANNEL_TYPES).sort());
  });
  test.each([
    ['CK_Company_CompanyType', COMPANY_TYPES],
    ['CK_CompanyGst_RegistrationType', GST_REGISTRATION_TYPES],
    ['CK_CompanyDocument_DocumentType', COMPANY_DOCUMENT_TYPES],
  ])('%s mirrors constants', (name, values) => {
    expect(checkValues(name).sort()).toEqual(Object.values(values).sort());
  });
  test.each([
    ['CK_Screen_ScreenType', 'SCREEN_TYPES'],
    ['CK_ScreenLayout_Status', 'LAYOUT_STATUS'],
    ['CK_Seat_SeatType', 'SEAT_TYPES'],
    ['CK_SeatBlock_Reason', 'SEAT_BLOCK_REASONS'],
    ['CK_SeatStatusHistory_OldStatus', 'SEAT_STATUS'],
    ['CK_SeatStatusHistory_NewStatus', 'SEAT_STATUS'],
    ['CK_Show_Status', 'SHOW_STATUS'],
    ['CK_ShowSeat_Status', 'SEAT_SALE_STATUS'],
    ['CK_PriceHistory_Source', 'PRICE_SOURCE'],
    ['CK_Partner_PartnerType', 'PARTNER_TYPES'],
    ['CK_SeatHold_Side', 'SALE_SIDES'],
    ['CK_SeatHold_Status', 'HOLD_STATUS'],
    ['CK_Booking_Side', 'SALE_SIDES'],
    ['CK_Booking_Status', 'BOOKING_STATUS'],
    ['CK_BookingSeat_Status', 'BOOKING_STATUS'],
    ['CK_PaymentGatewayConfig_Provider', 'GATEWAY_PROVIDERS'],
    ['CK_PaymentGatewayConfig_Environment', 'GATEWAY_ENVIRONMENTS'],
    ['CK_Payment_Provider', 'PAYMENT_PROVIDERS'],
    ['CK_Payment_Status', 'PAYMENT_STATUS'],
    ['CK_Payment_Outcome', 'PAYMENT_OUTCOMES'],
    ['CK_Payment_OutcomeReason', 'REFUND_REASONS'],
    ['CK_Refund_Status', 'REFUND_STATUS'],
    ['CK_Voucher_CodeType', 'VOUCHER_CODE_TYPES'],
    ['CK_Voucher_DiscountType', 'VOUCHER_DISCOUNT_TYPES'],
  ])('%s mirrors %s', (name, key) => {
    const values = require('@cbp/common/constants')[key];
    expect(checkValues(name).sort()).toEqual(Object.values(values).sort());
  });
  test.each([
    ['CK_Movie_FilmType', 'FILM_TYPES'],
    ['CK_MovieCredit_CreditType', 'CREDIT_TYPES'],
    ['CK_MovieMedia_MediaType', 'MOVIE_MEDIA_TYPES'],
  ])('%s mirrors %s', (name, key) => {
    const values = require('@cbp/common/constants')[key];
    expect(checkValues(name).sort()).toEqual(Object.values(values).sort());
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
    expect(checkValues(name).sort()).toEqual(Object.values(values).sort());
  });
  test('money ROUNDING modes are the tax rounding modes', () => {
    const { TAX_ROUNDING } = require('@cbp/common/constants');
    expect(Object.keys(require('@cbp/common/money').ROUNDING).sort()).toEqual(
      Object.values(TAX_ROUNDING).sort(),
    );
  });
  test('UnitOfMeasure.Dimension', () => {
    expect(checkValues('CK_UnitOfMeasure_Dimension').sort()).toEqual(Object.values(UOM_DIMENSIONS).sort());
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
