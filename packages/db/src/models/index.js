'use strict';
// Sequelize models. Attribute names = PascalCase column names; services map to camelCase JSON.
// Global masters (Country, State, …) have no TenantId and no tenant guard; tenant masters carry
// the standard master columns (IsActive, audit columns, RowVersion) and the guard.
const { DataTypes } = require('sequelize');
const { defineModel } = require('../defineModel');
const { applyTenantGuard } = require('../tenantGuard');
const { DATETIME2 } = require('../types');

const {
  INTEGER,
  BIGINT,
  STRING,
  BOOLEAN,
  TEXT,
  UUID,
  UUIDV4,
  SMALLINT,
  TINYINT,
  DATEONLY,
  BLOB,
  DECIMAL,
  TIME,
} = DataTypes;

const audited = {
  CreatedBy: { type: INTEGER, allowNull: true },
  UpdatedBy: { type: INTEGER, allowNull: true },
};
const timestamps = {
  CreatedAtUtc: { type: DATETIME2(), allowNull: false },
  UpdatedAtUtc: { type: DATETIME2(), allowNull: false },
};

// Master columns: RowVersion is read-only (never in a create/update `fields` list).
const master = {
  IsActive: { type: BOOLEAN, allowNull: false, defaultValue: true },
  RowVersion: { type: BLOB },
  ...timestamps,
  ...audited,
};

// D100: tables that carry the client's names (schema Master, CurrencyCode, CreatedAt ...). The
// attribute names stay ours, so services read `Code` and `Name` as for every other master.
const id = (field) => ({ Id: { type: INTEGER, primaryKey: true, autoIncrement: true, field } });
const clientMaster = {
  IsActive: { type: BOOLEAN, allowNull: false, defaultValue: true },
  RowVersion: { type: BLOB },
  CreatedAtUtc: { type: DATETIME2(), allowNull: false, field: 'CreatedAt' },
  UpdatedAtUtc: { type: DATETIME2(), field: 'UpdatedAt' },
  CreatedBy: { type: INTEGER },
  UpdatedBy: { type: INTEGER },
};
const MASTER = { schema: 'Master' };

/** The price and tax of one seat, the same on SeatHoldSeat and BookingSeat (docs/tax-engine.md → Snapshot). */
const seatAmounts = () => ({
  PricePaise: { type: BIGINT, allowNull: false },
  CgstPaise: { type: BIGINT, allowNull: false },
  SgstPaise: { type: BIGINT, allowNull: false },
  ServiceChargePaise: { type: BIGINT, allowNull: false },
  TmcPaise: { type: BIGINT, allowNull: false },
  CessPaise: { type: BIGINT, allowNull: false },
  LbetPaise: { type: BIGINT, allowNull: false },
  NetPaise: { type: BIGINT, allowNull: false },
  RoundingPaise: { type: SMALLINT, allowNull: false },
  TaxableBasePaise: { type: BIGINT, allowNull: false },
  RebatePaise: { type: BIGINT, allowNull: false },
  PayablePaise: { type: BIGINT, allowNull: false },
  GstStateCode: { type: STRING(2), allowNull: false },
  LanguageCode: { type: STRING(10), allowNull: false },
  RebateApplicable: { type: BOOLEAN, allowNull: false },
  TaxProvider: { type: STRING(20), allowNull: false },
  TaxedAtUtc: { type: DATETIME2(), allowNull: false },
});

function defineModels(sequelize) {
  // ---- global masters (no TenantId, no RLS) ----------------------------------------------------
  const Currency = defineModel(
    sequelize,
    'Currency',
    {
      ...id('CurrencyId'),
      Code: { type: STRING(3), allowNull: false, field: 'CurrencyCode' },
      Name: { type: STRING(100), allowNull: false, field: 'CurrencyName' },
      Symbol: { type: STRING(10), allowNull: false, field: 'CurrencySymbol' },
      MinorUnits: { type: TINYINT, allowNull: false, field: 'DecimalPlaces' },
      ...clientMaster,
    },
    MASTER,
  );
  const TimeZone = defineModel(
    sequelize,
    'TimeZone',
    {
      ...id('TimeZoneId'),
      IanaName: { type: STRING(100), allowNull: false, field: 'TimeZoneCode' },
      DisplayName: { type: STRING(150), allowNull: false, field: 'TimeZoneName' },
      Abbreviation: { type: STRING(10), allowNull: false, field: 'TimeZoneAbbreviation' },
      UtcOffsetMinutes: { type: SMALLINT, allowNull: false, field: 'UTCOffsetMinutes' },
      WindowsZoneId: { type: STRING(100), allowNull: false, field: 'WindowsTimeZoneId' },
      ...clientMaster,
    },
    MASTER,
  );
  const Language = defineModel(sequelize, 'Language', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    Code: { type: STRING(10), allowNull: false },
    Name: { type: STRING(60), allowNull: false },
    NativeName: { type: STRING(60) },
    ...master,
  });
  const effective = {
    Remarks: { type: STRING(500) },
    EffectiveFrom: { type: DATEONLY },
    EffectiveTo: { type: DATEONLY },
  };
  const Country = defineModel(
    sequelize,
    'Country',
    {
      ...id('CountryId'),
      Name: { type: STRING(100), allowNull: false, field: 'CountryName' },
      Iso2: { type: STRING(2), allowNull: false, field: 'ISOAlpha2Code' },
      Iso3: { type: STRING(3), allowNull: false, field: 'ISOAlpha3Code' },
      PhoneCode: { type: STRING(10), allowNull: false },
      Nationality: { type: STRING(60) },
      CurrencyId: { type: INTEGER, allowNull: false },
      TimeZoneId: { type: INTEGER, allowNull: false },
      LanguageId: { type: INTEGER },
      DateFormat: { type: STRING(20), allowNull: false },
      TimeFormat: { type: STRING(10), allowNull: false },
      ...effective,
      ...clientMaster,
    },
    MASTER,
  );
  const State = defineModel(
    sequelize,
    'State',
    {
      ...id('StateId'),
      CountryId: { type: INTEGER, allowNull: false },
      Name: { type: STRING(100), allowNull: false, field: 'StateName' },
      Code: { type: STRING(10), allowNull: false, field: 'StateCode' },
      LgdStateCode: { type: INTEGER, field: 'LGDStateCode' },
      GstStateCode: { type: STRING(2), field: 'GSTStateCode' },
      StateType: { type: STRING(30), allowNull: false },
      TimeZoneId: { type: INTEGER },
      CurrencyId: { type: INTEGER },
      LanguageId: { type: INTEGER },
      GstApplicable: { type: BOOLEAN, allowNull: false },
      AllowNewCityCreation: { type: BOOLEAN, allowNull: false },
      ...effective,
      ...clientMaster,
    },
    MASTER,
  );
  const City = defineModel(
    sequelize,
    'City',
    {
      ...id('CityId'),
      StateId: { type: INTEGER, allowNull: false },
      Name: { type: STRING(150), allowNull: false, field: 'CityName' },
      Code: { type: STRING(20), field: 'CityCode' },
      LgdLocalBodyCode: { type: INTEGER, field: 'LGDLocalBodyCode' },
      LgdLocalBodyTypeCode: { type: INTEGER, field: 'LGDLocalBodyTypeCode' },
      Census2011Code: { type: STRING(20) },
      Pincode: { type: STRING(10) },
      TimeZoneId: { type: INTEGER },
      IsMajorCity: { type: BOOLEAN, allowNull: false },
      AllowNewCinemaCreation: { type: BOOLEAN, allowNull: false },
      ...effective,
      ...clientMaster,
    },
    MASTER,
  );
  // The client's address tables (D103): filled by scripts/load-client-masters.sql, read by the PIN lookup.
  const District = defineModel(
    sequelize,
    'District',
    {
      ...id('DistrictId'),
      StateId: { type: INTEGER, allowNull: false },
      Name: { type: STRING(150), allowNull: false, field: 'DistrictName' },
      LgdDistrictCode: { type: INTEGER, field: 'LGDDistrictCode' },
      ...clientMaster,
    },
    MASTER,
  );
  const CityDistrictMapping = defineModel(
    sequelize,
    'CityDistrictMapping',
    {
      ...id('CityDistrictMappingId'),
      CityId: { type: INTEGER, allowNull: false },
      DistrictId: { type: INTEGER, allowNull: false },
      StateId: { type: INTEGER, allowNull: false },
      MappingSource: { type: STRING(30), allowNull: false },
      SourceReference: { type: STRING(500) },
      ...clientMaster,
    },
    MASTER,
  );
  // Unreviewed rows are inactive: IsActive defaults to off in the tables below that have a review status.
  const reviewed = (length) => ({
    VerificationStatus: { type: STRING(length), allowNull: false },
    ...clientMaster,
    IsActive: { type: BOOLEAN, allowNull: false, defaultValue: false },
  });
  const PostalCode = defineModel(
    sequelize,
    'PostalCode',
    {
      ...id('PostalCodeId'),
      CountryId: { type: INTEGER, allowNull: false },
      Pincode: { type: STRING(6), allowNull: false, field: 'PINCode' },
      SourceCoverageStatus: { type: STRING(25), allowNull: false },
      ...reviewed(20),
    },
    MASTER,
  );
  const PostalArea = defineModel(
    sequelize,
    'PostalArea',
    {
      ...id('PostalAreaId'),
      PostalCodeId: { type: INTEGER, allowNull: false },
      Name: { type: STRING(200), allowNull: false, field: 'AreaName' },
      NameKey: { type: STRING(200), allowNull: false, field: 'AreaNameKey' },
      SourceStateName: { type: STRING(100) },
      SourceDistrictName: { type: STRING(150) },
      SourceRecordCount: { type: INTEGER, allowNull: false },
      ...reviewed(30),
    },
    MASTER,
  );
  const Village = defineModel(
    sequelize,
    'Village',
    {
      ...id('VillageId'),
      DistrictId: { type: INTEGER, allowNull: false },
      LgdVillageCode: { type: INTEGER, allowNull: false, field: 'LGDVillageCode' },
      Name: { type: STRING(200), allowNull: false, field: 'VillageName' },
      LgdSubDistrictCode: { type: INTEGER, allowNull: false, field: 'LGDSubDistrictCode' },
      SubDistrictName: { type: STRING(150), allowNull: false },
      VillageCategory: { type: STRING(30), allowNull: false },
      VillageStatus: { type: STRING(50), allowNull: false },
      ...clientMaster,
    },
    MASTER,
  );
  const PostalAreaMapping = defineModel(
    sequelize,
    'PostalAreaMapping',
    {
      ...id('PostalAreaMappingId'),
      PostalAreaId: { type: INTEGER, allowNull: false },
      DistrictId: { type: INTEGER, allowNull: false },
      CityId: { type: INTEGER },
      VillageId: { type: INTEGER },
      MappingSource: { type: STRING(30), allowNull: false },
      ...reviewed(30),
    },
    MASTER,
  );
  const VillagePostalCodeMapping = defineModel(
    sequelize,
    'VillagePostalCodeMapping',
    {
      ...id('VillagePostalCodeMappingId'),
      VillageId: { type: INTEGER, allowNull: false },
      PostalCodeId: { type: INTEGER, allowNull: false },
      MappingSource: { type: STRING(30), allowNull: false },
      SourceSnapshotDate: { type: DATEONLY, allowNull: false },
      ...reviewed(30),
    },
    MASTER,
  );
  const sortable = { SortOrder: { type: SMALLINT, allowNull: false, defaultValue: 0 } };
  const Genre = defineModel(sequelize, 'Genre', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    Name: { type: STRING(50), allowNull: false },
    ...sortable,
    ...master,
  });
  const CensorRating = defineModel(sequelize, 'CensorRating', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    CountryId: { type: INTEGER, allowNull: false },
    Code: { type: STRING(10), allowNull: false },
    Name: { type: STRING(60), allowNull: false },
    MinAge: { type: TINYINT },
    Description: { type: STRING(300) },
    ...sortable,
    ...master,
  });
  const MovieFormat = defineModel(sequelize, 'MovieFormat', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    Code: { type: STRING(10), allowNull: false },
    Name: { type: STRING(50), allowNull: false },
    Is3D: { type: BOOLEAN, allowNull: false, defaultValue: false },
    ...sortable,
    ...master,
  });
  const SoundFormat = defineModel(sequelize, 'SoundFormat', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    Code: { type: STRING(20), allowNull: false },
    Name: { type: STRING(50), allowNull: false },
    ...sortable,
    ...master,
  });
  const simpleGlobal = (name, nameLength, extra = {}) =>
    defineModel(sequelize, name, {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      Code: { type: STRING(20), allowNull: false },
      Name: { type: STRING(nameLength), allowNull: false },
      ...extra,
      ...sortable,
      ...master,
    });
  const ProjectionType = simpleGlobal('ProjectionType', 50);
  const FilmIndustry = simpleGlobal('FilmIndustry', 50);
  const Bank = simpleGlobal('Bank', 100, { IfscPrefix: { type: STRING(4) } });
  const PaymentGateway = simpleGlobal('PaymentGateway', 50);
  const UnitOfMeasure = defineModel(sequelize, 'UnitOfMeasure', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    Code: { type: STRING(10), allowNull: false },
    Name: { type: STRING(50), allowNull: false },
    Dimension: { type: STRING(10), allowNull: false },
    ToBaseFactor: { type: INTEGER, allowNull: false },
    IsBase: { type: BOOLEAN, allowNull: false, defaultValue: false },
    ...master,
  });

  // Lists shared by every company, with the client's names (D101).
  const sharedList = (name, attrs, nameLength = 100, codeLength = 20) =>
    defineModel(
      sequelize,
      name,
      {
        ...id(`${name}Id`),
        Name: { type: STRING(nameLength), allowNull: false, field: `${name}Name` },
        Code: { type: STRING(codeLength), allowNull: false, field: `${name}Code` },
        ...attrs,
        Description: { type: STRING(500) },
        ...clientMaster,
      },
      MASTER,
    );
  const yesNo = { type: BOOLEAN, allowNull: false, defaultValue: false };
  const CinemaTier = sharedList('CinemaTier', {});
  const CinemaGrade = sharedList(
    'CinemaGrade',
    { DisplayOrder: { type: SMALLINT, allowNull: false } },
    50,
    10,
  );
  const CinemaTerritory = sharedList('CinemaTerritory', {});
  const FilmTerritory = sharedList('FilmTerritory', {
    FilmTerritoryType: { type: STRING(20), allowNull: false },
  });
  const PaymentMode = sharedList('PaymentMode', {
    AllowOnline: { ...yesNo },
    AllowOffline: { ...yesNo },
    RequiresReferenceNumber: { ...yesNo },
    RequiresGateway: { ...yesNo },
  });

  // D102. ModuleCode is what SalesChannel.AllowedModules lists.
  const Module = defineModel(
    sequelize,
    'Module',
    {
      ...id('ModuleId'),
      Name: { type: STRING(100), allowNull: false, field: 'ModuleName' },
      Code: { type: STRING(30), allowNull: false, field: 'ModuleCode' },
      Description: { type: STRING(500) },
      DisplayOrder: { type: SMALLINT, allowNull: false },
      IsSalesModule: { ...yesNo },
      ...clientMaster,
    },
    { schema: 'System' },
  );
  const CinemaBusinessHours = defineModel(
    sequelize,
    'CinemaBusinessHours',
    {
      ...id('CinemaBusinessHoursId'),
      Name: { type: STRING(100), allowNull: false, field: 'BusinessHoursName' },
      Code: { type: STRING(20), allowNull: false, field: 'BusinessHoursCode' },
      BusinessDayStartTime: { type: TIME, allowNull: false },
      DefaultIntervalMinutes: { type: SMALLINT, allowNull: false, defaultValue: 15 },
      Description: { type: STRING(500) },
      ...clientMaster,
    },
    MASTER,
  );

  // ---- tenant masters (generic master pattern) -------------------------------------------------
  const tenantMaster = (name, attrs) => {
    const m = defineModel(sequelize, name, {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      Name: { type: STRING(100), allowNull: false },
      Code: { type: STRING(20), allowNull: false },
      ...attrs,
      Description: { type: STRING(300) },
      ...master,
    });
    applyTenantGuard(m);
    return m;
  };
  const Area = tenantMaster('Area', { CityId: { type: INTEGER }, Pincode: { type: STRING(6) } });
  const Territory = tenantMaster('Territory', { StateId: { type: INTEGER } });
  /** A company's own list with the client's names (D102). */
  const clientTenantMaster = (name, attrs, nameLength, codeLength) => {
    const m = defineModel(
      sequelize,
      name,
      {
        ...id(`${name}Id`),
        TenantId: { type: INTEGER, allowNull: false },
        Name: { type: STRING(nameLength), allowNull: false, field: `${name}Name` },
        Code: { type: STRING(codeLength), allowNull: false, field: `${name}Code` },
        ...attrs,
        Description: { type: STRING(500) },
        ...clientMaster,
      },
      MASTER,
    );
    applyTenantGuard(m);
    return m;
  };
  const CinemaType = clientTenantMaster('CinemaType', {}, 100, 20);
  const SeatCategory = tenantMaster('SeatCategory', {
    Name: { type: STRING(50), allowNull: false },
    SortOrder: { type: SMALLINT, allowNull: false, defaultValue: 0 },
    ColorHex: { type: STRING(7), allowNull: false },
    ShowOnline: { type: BOOLEAN, allowNull: false, defaultValue: true },
    // Never in list/detail attributes: served only by the icon endpoint (D80).
    IconImage: { type: BLOB },
    IconSha256: { type: STRING(64) },
  });
  // The client's API credential columns exist in the table only: the partner API will use them.
  const SalesChannel = clientTenantMaster(
    'SalesChannel',
    {
      SalesChannelCategoryId: { type: INTEGER, allowNull: false },
      ChannelType: { type: STRING(20), allowNull: false },
      IsSystem: { type: BOOLEAN, allowNull: false, defaultValue: false },
      AllowedModules: { type: TEXT, allowNull: false },
    },
    150,
    30,
  );
  const FilmTerritoryState = defineModel(
    sequelize,
    'FilmTerritoryState',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      FilmTerritoryId: { type: INTEGER, allowNull: false },
      StateId: { type: INTEGER, allowNull: false },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
      CreatedBy: { type: INTEGER },
    },
    { updatedAt: false },
  );
  applyTenantGuard(FilmTerritoryState);

  const Tenant = defineModel(sequelize, 'Tenant', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    Code: { type: STRING(30), allowNull: false },
    Name: { type: STRING(150), allowNull: false },
    Status: { type: STRING(20), allowNull: false },
    LogoPath: { type: STRING(300) },
    PrimaryColor: { type: STRING(7) },
    SecondaryColor: { type: STRING(7) },
    DefaultTimeZone: { type: STRING(64), allowNull: false },
    SupportEmail: { type: STRING(254) },
    RowVersion: { type: BLOB },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(Tenant, 'Id');

  const TenantDomain = defineModel(sequelize, 'TenantDomain', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Host: { type: STRING(253), allowNull: false },
    IsPrimary: { type: BOOLEAN, allowNull: false, defaultValue: false },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(TenantDomain);

  const TenantSetting = defineModel(sequelize, 'TenantSetting', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Key: { type: STRING(50), allowNull: false },
    Value: { type: STRING(500), allowNull: false },
    RowVersion: { type: BLOB },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(TenantSetting);

  const User = defineModel(sequelize, 'User', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: true },
    Email: { type: STRING(254), allowNull: false },
    PasswordHash: { type: STRING(100), allowNull: false },
    Name: { type: STRING(150), allowNull: false },
    Mobile: { type: STRING(20) },
    Status: { type: STRING(20), allowNull: false },
    IsPlatformAdmin: { type: BOOLEAN, allowNull: false, defaultValue: false },
    FailedLoginCount: { type: INTEGER, allowNull: false, defaultValue: 0 },
    FailedWindowStartUtc: { type: DATETIME2() },
    LockedUntilUtc: { type: DATETIME2() },
    LastLoginAtUtc: { type: DATETIME2() },
    PasswordChangedAtUtc: { type: DATETIME2() },
    // Bumped to revoke every access token already issued (A6); never set from a request.
    TokenVersion: { type: INTEGER, allowNull: false, defaultValue: 0 },
    // Bumped by every edit in Users (not by logins, which also write this row): the API's rowVersion.
    EditVersion: { type: BIGINT, allowNull: false, defaultValue: 0 },
    RowVersion: { type: BLOB },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(User);

  const Role = defineModel(sequelize, 'Role', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Name: { type: STRING(50), allowNull: false },
    IsSystem: { type: BOOLEAN, allowNull: false, defaultValue: false },
    RowVersion: { type: BLOB },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(Role);

  const RolePermission = defineModel(sequelize, 'RolePermission', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    RoleId: { type: INTEGER, allowNull: false },
    Module: { type: STRING(30), allowNull: false },
    CanRead: { type: BOOLEAN, allowNull: false, defaultValue: false },
    CanCreate: { type: BOOLEAN, allowNull: false, defaultValue: false },
    CanEdit: { type: BOOLEAN, allowNull: false, defaultValue: false },
    CanDelete: { type: BOOLEAN, allowNull: false, defaultValue: false },
    ...timestamps,
    ...audited,
  });
  applyTenantGuard(RolePermission);

  const UserRole = defineModel(
    sequelize,
    'UserRole',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      UserId: { type: INTEGER, allowNull: false },
      RoleId: { type: INTEGER, allowNull: false },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
      CreatedBy: { type: INTEGER },
    },
    { updatedAt: false },
  );
  applyTenantGuard(UserRole);

  const RefreshToken = defineModel(
    sequelize,
    'RefreshToken',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: true },
      UserId: { type: INTEGER, allowNull: false },
      TokenHash: { type: STRING(64), allowNull: false },
      FamilyId: { type: UUID, allowNull: false },
      ExpiresAtUtc: { type: DATETIME2(), allowNull: false },
      FamilyExpiresAtUtc: { type: DATETIME2() },
      RevokedAtUtc: { type: DATETIME2() },
      RevokedReason: { type: STRING(20) },
      ReplacedById: { type: BIGINT },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
    },
    { updatedAt: false },
  );
  applyTenantGuard(RefreshToken);

  const PasswordResetToken = defineModel(
    sequelize,
    'PasswordResetToken',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: true },
      UserId: { type: INTEGER, allowNull: false },
      TokenHash: { type: STRING(64), allowNull: false },
      ExpiresAtUtc: { type: DATETIME2(), allowNull: false },
      UsedAtUtc: { type: DATETIME2() },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
    },
    { updatedAt: false },
  );
  applyTenantGuard(PasswordResetToken);

  const AuditLog = defineModel(
    sequelize,
    'AuditLog',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: true },
      UserId: { type: INTEGER },
      Action: { type: STRING(50), allowNull: false },
      Entity: { type: STRING(50), allowNull: false },
      EntityId: { type: STRING(64) },
      BeforeJson: { type: TEXT },
      AfterJson: { type: TEXT },
      Ip: { type: STRING(45) },
      RequestId: { type: STRING(64) },
      AtUtc: { type: DATETIME2(), allowNull: false },
    },
    { timestamps: false },
  );
  applyTenantGuard(AuditLog);

  const IdempotencyKey = defineModel(
    sequelize,
    'IdempotencyKey',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      PrincipalKey: { type: STRING(40), allowNull: false },
      Scope: { type: STRING(150), allowNull: false },
      Key: { type: STRING(64), allowNull: false },
      RequestHash: { type: STRING(64), allowNull: false },
      Status: { type: STRING(20), allowNull: false },
      ResponseCode: { type: SMALLINT },
      ResponseBody: { type: TEXT },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
      ExpiresAtUtc: { type: DATETIME2(), allowNull: false },
    },
    { updatedAt: false },
  );
  applyTenantGuard(IdempotencyKey);

  const EmailOutbox = defineModel(sequelize, 'EmailOutbox', {
    Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: true },
    To: { type: STRING(254), allowNull: false },
    TemplateKey: { type: STRING(50), allowNull: false },
    PayloadJson: { type: TEXT, allowNull: false },
    Status: { type: STRING(20), allowNull: false },
    Attempts: { type: INTEGER, allowNull: false, defaultValue: 0 },
    NextAttemptAtUtc: { type: DATETIME2(), allowNull: false },
    LastError: { type: STRING(1000) },
    SentAtUtc: { type: DATETIME2() },
    // Booking emails (D143): what it is about, and when it is too late to send it.
    BookingId: { type: BIGINT },
    RefundId: { type: BIGINT },
    NotAfterUtc: { type: DATETIME2() },
    ...timestamps,
  });
  applyTenantGuard(EmailOutbox);

  // ---- company & brand ------------------------------------------------------------------------
  const tenantTable = (name, attrs, options) => {
    const m = defineModel(sequelize, name, attrs, options);
    applyTenantGuard(m);
    return m;
  };
  const Company = tenantTable('Company', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Name: { type: STRING(150), allowNull: false },
    ShortName: { type: STRING(50), allowNull: false },
    CompanyType: { type: STRING(20), allowNull: false },
    Pan: { type: STRING(10), allowNull: false },
    Cin: { type: STRING(21) },
    Tan: { type: STRING(10) },
    FssaiNumber: { type: STRING(14) },
    IncorporatedOn: { type: DATEONLY },
    LogoPath: { type: STRING(200) },
    CurrencyId: { type: INTEGER },
    TimeZoneId: { type: INTEGER },
    RegAddressLine1: { type: STRING(200) },
    RegAddressLine2: { type: STRING(200) },
    RegStateId: { type: INTEGER },
    RegCityId: { type: INTEGER },
    RegPincode: { type: STRING(6) },
    CommSameAsRegistered: { type: BOOLEAN, allowNull: false, defaultValue: true },
    CommAddressLine1: { type: STRING(200) },
    CommAddressLine2: { type: STRING(200) },
    CommStateId: { type: INTEGER },
    CommCityId: { type: INTEGER },
    CommPincode: { type: STRING(6) },
    BusinessGroup: { type: STRING(150) },
    IndustryType: { type: STRING(100) },
    YearEstablished: { type: SMALLINT },
    EmployeeCount: { type: INTEGER },
    Website: { type: STRING(300) },
    PrimaryActivity: { type: STRING(200) },
    Remarks: { type: STRING(500) },
    ...master,
  });
  const child = {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    CompanyId: { type: INTEGER, allowNull: false },
  };
  const CompanyGst = tenantTable('CompanyGst', {
    ...child,
    StateId: { type: INTEGER, allowNull: false },
    Gstin: { type: STRING(15), allowNull: false },
    RegistrationType: { type: STRING(20), allowNull: false },
    RegisteredOn: { type: DATEONLY },
    IsActive: { type: BOOLEAN, allowNull: false, defaultValue: true },
    IsMain: { type: BOOLEAN, allowNull: false, defaultValue: false },
    ...timestamps,
    ...audited,
  });
  const CompanyContact = tenantTable('CompanyContact', {
    ...child,
    Name: { type: STRING(150), allowNull: false },
    Designation: { type: STRING(100) },
    Email: { type: STRING(254) },
    Phone: { type: STRING(20) },
    Mobile: { type: STRING(20) },
    IsPrimary: { type: BOOLEAN, allowNull: false, defaultValue: false },
    ...timestamps,
    ...audited,
  });
  const CompanyDocument = tenantTable('CompanyDocument', {
    ...child,
    DocumentType: { type: STRING(30), allowNull: false },
    FilePath: { type: STRING(200), allowNull: false },
    FileName: { type: STRING(150), allowNull: false },
    ExpiresOn: { type: DATEONLY },
    IsActive: { type: BOOLEAN, allowNull: false, defaultValue: true },
    ...timestamps,
    ...audited,
  });
  const Brand = tenantTable('Brand', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    CompanyId: { type: INTEGER, allowNull: false },
    Name: { type: STRING(100), allowNull: false },
    ShortName: { type: STRING(50) },
    Code: { type: STRING(20), allowNull: false },
    LogoPath: { type: STRING(200) },
    PrimaryColor: { type: STRING(7) },
    SecondaryColor: { type: STRING(7) },
    TextColor: { type: STRING(7) },
    TagLine: { type: STRING(150) },
    Website: { type: STRING(300) },
    SupportEmail: { type: STRING(254) },
    SupportPhone: { type: STRING(20) },
    Remarks: { type: STRING(500) },
    ...master,
  });

  const Cinema = tenantTable('Cinema', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    CompanyId: { type: INTEGER, allowNull: false },
    BrandId: { type: INTEGER },
    Code: { type: STRING(20), allowNull: false },
    ErpCode: { type: STRING(50) },
    Name: { type: STRING(150), allowNull: false },
    DisplayName: { type: STRING(150) },
    CinemaTypeId: { type: INTEGER },
    CinemaTierId: { type: INTEGER },
    CinemaRatingId: { type: INTEGER },
    AreaId: { type: INTEGER },
    RegionId: { type: INTEGER },
    TerritoryId: { type: INTEGER },
    StateId: { type: INTEGER, allowNull: false },
    CityId: { type: INTEGER, allowNull: false },
    AddressLine1: { type: STRING(250), allowNull: false },
    AddressLine2: { type: STRING(250) },
    Landmark: { type: STRING(150) },
    Pincode: { type: STRING(6) },
    Latitude: { type: DECIMAL(10, 7) },
    Longitude: { type: DECIMAL(10, 7) },
    TimeZoneId: { type: INTEGER, allowNull: false },
    CurrencyId: { type: INTEGER },
    // The shared row the cinema picked (D102), and its hour, which is what the code reads.
    CinemaBusinessHoursId: { type: INTEGER },
    BusinessDayStartHour: { type: TINYINT, allowNull: false, defaultValue: 6 },
    ShowBrokenSeatsOnline: { type: BOOLEAN, allowNull: false, defaultValue: false },
    DefaultTrailerMinutes: { type: SMALLINT, allowNull: false, defaultValue: 0 },
    DefaultBookingClosesMinutes: { type: SMALLINT, allowNull: false, defaultValue: -10 },
    GstinOverride: { type: STRING(15) },
    FssaiNumber: { type: STRING(14) },
    FssaiExpiresOn: { type: DATEONLY },
    Phone: { type: STRING(20) },
    AlternatePhone: { type: STRING(20) },
    Email: { type: STRING(254) },
    Website: { type: STRING(300) },
    Remarks: { type: STRING(500) },
    ...master,
  });
  const CinemaOperatingHours = tenantTable('CinemaOperatingHours', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    CinemaId: { type: INTEGER, allowNull: false },
    DayOfWeek: { type: TINYINT, allowNull: false },
    IsClosed: { type: BOOLEAN, allowNull: false, defaultValue: false },
    OpensAt: { type: TIME },
    ClosesAt: { type: TIME },
    ...timestamps,
    ...audited,
  });
  const UserCinema = tenantTable(
    'UserCinema',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      UserId: { type: INTEGER, allowNull: false },
      CinemaId: { type: INTEGER, allowNull: false },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
      CreatedBy: { type: INTEGER },
    },
    { updatedAt: false },
  );

  const Screen = tenantTable('Screen', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    CinemaId: { type: INTEGER, allowNull: false },
    Code: { type: STRING(20), allowNull: false },
    Name: { type: STRING(100), allowNull: false },
    ScreenType: { type: STRING(20), allowNull: false },
    ProjectionTypeId: { type: INTEGER },
    Description: { type: STRING(500) },
    WidthMeters: { type: DECIMAL(5, 2) },
    HeightMeters: { type: DECIMAL(5, 2) },
    CleaningMinutes: { type: SMALLINT, allowNull: false, defaultValue: 15 },
    Capacity: { type: SMALLINT, allowNull: false, defaultValue: 0 },
    ...master,
  });
  const ScreenFormat = tenantTable(
    'ScreenFormat',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      ScreenId: { type: INTEGER, allowNull: false },
      MovieFormatId: { type: INTEGER, allowNull: false },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
      CreatedBy: { type: INTEGER },
    },
    { updatedAt: false },
  );
  const ScreenLayout = tenantTable('ScreenLayout', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    ScreenId: { type: INTEGER, allowNull: false },
    Version: { type: INTEGER, allowNull: false },
    Status: { type: STRING(20), allowNull: false },
    IsCurrent: { type: BOOLEAN, allowNull: false, defaultValue: false },
    GridRows: { type: SMALLINT, allowNull: false },
    GridCols: { type: SMALLINT, allowNull: false },
    SeatCount: { type: SMALLINT, allowNull: false },
    PublishedAtUtc: { type: DATETIME2() },
    PublishedBy: { type: INTEGER },
    EffectiveFromDate: { type: DATEONLY },
    EffectiveToDate: { type: DATEONLY },
    RowVersion: { type: BLOB },
    ...timestamps,
    ...audited,
  });
  const Seat = tenantTable(
    'Seat',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      ScreenId: { type: INTEGER, allowNull: false },
      ScreenLayoutId: { type: INTEGER, allowNull: false },
      RowLabel: { type: STRING(3), allowNull: false },
      SeatNumber: { type: SMALLINT, allowNull: false },
      Label: { type: STRING(10), allowNull: false },
      GridX: { type: SMALLINT, allowNull: false },
      GridY: { type: SMALLINT, allowNull: false },
      SeatCategoryId: { type: INTEGER, allowNull: false },
      SeatType: { type: STRING(20), allowNull: false, defaultValue: 'NORMAL' },
      CoupleGroup: { type: SMALLINT },
      IsActive: { type: BOOLEAN, allowNull: false, defaultValue: true },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
    },
    { updatedAt: false },
  );
  const SeatBlock = tenantTable(
    'SeatBlock',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      ScreenId: { type: INTEGER, allowNull: false },
      SeatId: { type: BIGINT, allowNull: false },
      Reason: { type: STRING(20), allowNull: false },
      FromUtc: { type: DATETIME2(), allowNull: false },
      ToUtc: { type: DATETIME2() },
      Note: { type: STRING(300) },
      ReleasedAtUtc: { type: DATETIME2() },
      ReleasedBy: { type: INTEGER },
      CarriedFromId: { type: BIGINT },
      RowVersion: { type: BLOB },
      CreatedAtUtc: { type: DATETIME2(), allowNull: false },
      CreatedBy: { type: INTEGER },
    },
    { updatedAt: false },
  );
  const SeatStatusHistory = tenantTable(
    'SeatStatusHistory',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      ScreenId: { type: INTEGER, allowNull: false },
      SeatId: { type: BIGINT, allowNull: false },
      SeatBlockId: { type: BIGINT },
      OldStatus: { type: STRING(20), allowNull: false },
      NewStatus: { type: STRING(20), allowNull: false },
      Reason: { type: STRING(20) },
      Note: { type: STRING(300) },
      ByUserId: { type: INTEGER },
      AtUtc: { type: DATETIME2(), allowNull: false },
    },
    { timestamps: false },
  );
  const OnlineSeatRule = tenantTable('OnlineSeatRule', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    ScreenId: { type: INTEGER, allowNull: false },
    SeatCategoryId: { type: INTEGER, allowNull: false },
    SalesChannelId: { type: INTEGER, allowNull: false },
    ReleaseMinutesBeforeShow: { type: SMALLINT },
    MaxOnlinePercent: { type: TINYINT },
    ...timestamps,
    ...audited,
  });

  // ---- shows (migration 202612301000-shows, D90–D94) ------------------------------------------
  const Show = tenantTable('Show', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    CinemaId: { type: INTEGER, allowNull: false },
    ScreenId: { type: INTEGER, allowNull: false },
    MovieId: { type: INTEGER, allowNull: false },
    LanguageId: { type: INTEGER, allowNull: false },
    MovieFormatId: { type: INTEGER, allowNull: false },
    SoundFormatId: { type: INTEGER },
    CensorRatingId: { type: INTEGER, allowNull: false },
    ScreenLayoutId: { type: INTEGER },
    BusinessDate: { type: DATEONLY, allowNull: false },
    StartsAtUtc: { type: DATETIME2(), allowNull: false },
    EndsAtUtc: { type: DATETIME2(), allowNull: false },
    DurationMinutes: { type: SMALLINT, allowNull: false },
    IntervalMinutes: { type: SMALLINT, allowNull: false },
    EndCreditMinutes: { type: SMALLINT },
    TrailerMinutes: { type: SMALLINT, allowNull: false, defaultValue: 0 },
    CleaningMinutes: { type: SMALLINT, allowNull: false },
    BookingOpensAtUtc: { type: DATETIME2() },
    // From the start of the show; negative = before it (D126).
    BookingClosesMinutes: { type: SMALLINT, allowNull: false, defaultValue: -10 },
    Status: { type: STRING(12), allowNull: false, defaultValue: 'DRAFT' },
    IsSpecialShow: { type: BOOLEAN, allowNull: false, defaultValue: false },
    IsPaidPreview: { type: BOOLEAN, allowNull: false, defaultValue: false },
    OpenedAtUtc: { type: DATETIME2() },
    HouseSeatsReleasedAtUtc: { type: DATETIME2() },
    SeatsPurgedAtUtc: { type: DATETIME2() },
    CancelledAtUtc: { type: DATETIME2() },
    Remarks: { type: STRING(300) },
    RowVersion: { type: BLOB },
    ...timestamps,
    ...audited,
  });
  const ShowPrice = tenantTable('ShowPrice', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    ShowId: { type: INTEGER, allowNull: false },
    SeatCategoryId: { type: INTEGER, allowNull: false },
    PricePaise: { type: BIGINT },
    Price3dPaise: { type: BIGINT },
    RowVersion: { type: BLOB },
    ...timestamps,
    ...audited,
  });
  const PriceHistory = tenantTable(
    'PriceHistory',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      ShowId: { type: INTEGER, allowNull: false },
      SeatCategoryId: { type: INTEGER, allowNull: false },
      OldPricePaise: { type: BIGINT },
      NewPricePaise: { type: BIGINT },
      OldPrice3dPaise: { type: BIGINT },
      NewPrice3dPaise: { type: BIGINT },
      Source: { type: STRING(10), allowNull: false },
      ChangedByUserId: { type: INTEGER },
      ChangedAtUtc: { type: DATETIME2(), allowNull: false },
    },
    { timestamps: false },
  );
  const ShowSalesChannel = tenantTable('ShowSalesChannel', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    ShowId: { type: INTEGER, allowNull: false },
    SalesChannelId: { type: INTEGER, allowNull: false },
    IsOpen: { type: BOOLEAN, allowNull: false },
    ...timestamps,
    ...audited,
  });
  // One row per seat of an opened show: the only source of seat availability. Status, HoldId and
  // BookingId are the sale state, the rest the block state; no statement changes both (D90).
  const ShowSeat = tenantTable(
    'ShowSeat',
    {
      ShowId: { type: INTEGER, primaryKey: true },
      SeatId: { type: BIGINT, primaryKey: true },
      TenantId: { type: INTEGER, allowNull: false },
      SeatCategoryId: { type: INTEGER, allowNull: false },
      Status: { type: STRING(12), allowNull: false },
      HoldId: { type: BIGINT },
      HoldExpiresAtUtc: { type: DATETIME2() },
      BookingId: { type: BIGINT },
      BlockedOnline: { type: BOOLEAN, allowNull: false },
      BlockedPos: { type: BOOLEAN, allowNull: false },
      SeatBlockId: { type: BIGINT },
      BlockReason: { type: STRING(20) },
      UpdatedAtUtc: { type: DATETIME2(), allowNull: false },
    },
    { timestamps: false },
  );
  const ShowOnlineQuota = tenantTable(
    'ShowOnlineQuota',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      ShowId: { type: INTEGER, allowNull: false },
      SalesChannelId: { type: INTEGER, allowNull: false },
      SeatCategoryId: { type: INTEGER, allowNull: false },
      OpensAtUtc: { type: DATETIME2() },
      LimitSeats: { type: INTEGER },
      UsedSeats: { type: INTEGER, allowNull: false, defaultValue: 0 },
    },
    { timestamps: false },
  );

  // ---- holds and bookings (migration 202612301040-booking-tables, D113–D118) -------------------
  const GuestSession = tenantTable(
    'GuestSession',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      PublicId: { type: UUID, allowNull: false, defaultValue: UUIDV4 },
      IpHash: { type: STRING(64), allowNull: false },
      ExpiresAtUtc: { type: DATETIME2(), allowNull: false },
      IsKept: { type: BOOLEAN, allowNull: false, defaultValue: false },
      CreatedAtUtc: timestamps.CreatedAtUtc,
    },
    { updatedAt: false },
  );
  const Partner = tenantTable('Partner', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Name: { type: STRING(150), allowNull: false },
    PartnerType: { type: STRING(10), allowNull: false },
    SalesChannelId: { type: INTEGER, allowNull: false },
    AllCinemas: { type: BOOLEAN, allowNull: false, defaultValue: false },
    MaxHoldExtensions: { type: TINYINT, allowNull: false, defaultValue: 1 },
    ...master,
  });
  const PartnerCinema = tenantTable(
    'PartnerCinema',
    {
      TenantId: { type: INTEGER, primaryKey: true },
      PartnerId: { type: INTEGER, primaryKey: true },
      CinemaId: { type: INTEGER, primaryKey: true },
      CreatedAtUtc: timestamps.CreatedAtUtc,
      CreatedBy: audited.CreatedBy,
    },
    { updatedAt: false },
  );
  const SeatHold = tenantTable(
    'SeatHold',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      PublicId: { type: UUID, allowNull: false, defaultValue: UUIDV4 },
      ShowId: { type: INTEGER, allowNull: false },
      SalesChannelId: { type: INTEGER, allowNull: false },
      Side: { type: STRING(6), allowNull: false },
      PartnerId: { type: INTEGER },
      GuestSessionId: { type: INTEGER },
      Status: { type: STRING(10), allowNull: false, defaultValue: 'ACTIVE' },
      ExpiresAtUtc: { type: DATETIME2(), allowNull: false },
      PaymentStartedAtUtc: { type: DATETIME2() },
      ExtensionCount: { type: TINYINT, allowNull: false, defaultValue: 0 },
      SeatCount: { type: SMALLINT, allowNull: false },
      TotalPaise: { type: BIGINT, allowNull: false },
      VoucherId: { type: INTEGER },
      VoucherCodeId: { type: INTEGER },
      DiscountPaise: { type: BIGINT, allowNull: false, defaultValue: 0 },
      CustomerName: { type: STRING(150) },
      CustomerMobile: { type: STRING(20) },
      CustomerEmail: { type: STRING(254) },
      CreatedAtUtc: timestamps.CreatedAtUtc,
      EndedAtUtc: { type: DATETIME2() },
    },
    { updatedAt: false },
  );
  // SeatId is no foreign key to Seat here and on BookingSeat: see the migration.
  const SeatHoldSeat = tenantTable(
    'SeatHoldSeat',
    {
      HoldId: { type: BIGINT, primaryKey: true },
      SeatId: { type: BIGINT, primaryKey: true },
      TenantId: { type: INTEGER, allowNull: false },
      SeatLabel: { type: STRING(10), allowNull: false },
      SeatCategoryId: { type: INTEGER, allowNull: false },
      ...seatAmounts(),
    },
    { timestamps: false },
  );
  // The online places a hold took: given back once, by whoever ends the hold (D97).
  const SeatHoldQuota = tenantTable(
    'SeatHoldQuota',
    {
      HoldId: { type: BIGINT, primaryKey: true },
      SeatCategoryId: { type: INTEGER, primaryKey: true },
      TenantId: { type: INTEGER, allowNull: false },
      SalesChannelId: { type: INTEGER, allowNull: false },
      Seats: { type: SMALLINT, allowNull: false },
    },
    { timestamps: false },
  );
  const Booking = tenantTable(
    'Booking',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      PublicId: { type: UUID, allowNull: false, defaultValue: UUIDV4 },
      BookingCode: { type: STRING(10), allowNull: false },
      ShowId: { type: INTEGER, allowNull: false },
      HoldId: { type: BIGINT, allowNull: false },
      SalesChannelId: { type: INTEGER, allowNull: false },
      Side: { type: STRING(6), allowNull: false },
      PartnerId: { type: INTEGER },
      GuestSessionId: { type: INTEGER },
      PartnerRef: { type: STRING(64) },
      CustomerName: { type: STRING(150) },
      CustomerMobile: { type: STRING(20) },
      CustomerEmail: { type: STRING(254) },
      Status: { type: STRING(10), allowNull: false, defaultValue: 'CONFIRMED' },
      SeatCount: { type: SMALLINT, allowNull: false },
      TotalPaise: { type: BIGINT, allowNull: false },
      DiscountPaise: { type: BIGINT, allowNull: false, defaultValue: 0 },
      SellerLegalName: { type: STRING(150) },
      SellerGstin: { type: STRING(15) },
      ConfirmedAtUtc: { type: DATETIME2(), allowNull: false },
      CheckedInAtUtc: { type: DATETIME2() },
      CancelledAtUtc: { type: DATETIME2() },
      CancelReason: { type: STRING(300) },
      CancelledBy: { type: STRING(40) },
      EmailDueAtUtc: { type: DATETIME2() },
    },
    { timestamps: false },
  );
  const BookingSeat = tenantTable(
    'BookingSeat',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      BookingId: { type: BIGINT, allowNull: false },
      ShowId: { type: INTEGER, allowNull: false },
      SeatId: { type: BIGINT, allowNull: false },
      SeatLabel: { type: STRING(10), allowNull: false },
      SeatCategoryId: { type: INTEGER, allowNull: false },
      ...seatAmounts(),
      Status: { type: STRING(10), allowNull: false, defaultValue: 'CONFIRMED' },
    },
    { timestamps: false },
  );

  // ---- payments (migration 202612301100-payments, D116, D132) ---------------------------------
  // The two secrets are sealed (secretBox) and never leave the API.
  const PaymentGatewayConfig = tenantTable('PaymentGatewayConfig', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    PublicId: { type: UUID, allowNull: false, defaultValue: UUIDV4 },
    CompanyId: { type: INTEGER },
    Provider: { type: STRING(20), allowNull: false },
    Environment: { type: STRING(10), allowNull: false },
    MerchantId: { type: STRING(100), allowNull: false },
    SecretEncrypted: { type: STRING(1000), allowNull: false },
    SecretOldEncrypted: { type: STRING(1000) },
    ...master,
  });
  const Payment = tenantTable('Payment', {
    Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    PublicId: { type: UUID, allowNull: false, defaultValue: UUIDV4 },
    HoldId: { type: BIGINT, allowNull: false },
    BookingId: { type: BIGINT },
    Provider: { type: STRING(20), allowNull: false },
    PaymentGatewayConfigId: { type: INTEGER },
    GatewayOrderId: { type: STRING(100) },
    GatewayPaymentId: { type: STRING(100) },
    DuplicateOfId: { type: BIGINT },
    PaymentModeId: { type: INTEGER },
    Reference: { type: STRING(64) },
    Status: { type: STRING(10), allowNull: false, defaultValue: 'CREATED' },
    Outcome: { type: STRING(10) },
    OutcomeReason: { type: STRING(20) },
    Currency: { type: STRING(3), allowNull: false },
    AmountPaise: { type: BIGINT, allowNull: false },
    DiscountPaise: { type: BIGINT, allowNull: false, defaultValue: 0 },
    CapturedPaise: { type: BIGINT },
    CapturedCurrency: { type: STRING(3) },
    CaptureSeenAtUtc: { type: DATETIME2() },
    Method: { type: STRING(30) },
    OrderRequestedAtUtc: { type: DATETIME2() },
    OrderExpiresAtUtc: { type: DATETIME2() },
    NextCheckAtUtc: { type: DATETIME2() },
    LastCheckedAtUtc: { type: DATETIME2() },
    FailedTries: { type: INTEGER, allowNull: false, defaultValue: 0 },
    LastError: { type: STRING(300) },
    ...timestamps,
  });
  const PaymentWebhookEvent = tenantTable(
    'PaymentWebhookEvent',
    {
      Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      PaymentGatewayConfigId: { type: INTEGER, allowNull: false },
      Provider: { type: STRING(20), allowNull: false },
      EventId: { type: STRING(100), allowNull: false },
      EventType: { type: STRING(60), allowNull: false },
      GatewayOrderId: { type: STRING(100) },
      Receipt: { type: STRING(100) },
      ReceivedAtUtc: { type: DATETIME2(), allowNull: false },
      ProcessedAtUtc: { type: DATETIME2() },
      NextTryAtUtc: { type: DATETIME2() },
    },
    { timestamps: false },
  );
  const Refund = tenantTable('Refund', {
    Id: { type: BIGINT, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    PublicId: { type: UUID, allowNull: false, defaultValue: UUIDV4 },
    PaymentId: { type: BIGINT, allowNull: false },
    // Always REFUND_DUE: part of the foreign key, so a payment with a ticket can't get a refund.
    PaymentOutcome: { type: STRING(10), allowNull: false, defaultValue: 'REFUND_DUE' },
    AmountPaise: { type: BIGINT, allowNull: false },
    Status: { type: STRING(15), allowNull: false, defaultValue: 'PENDING' },
    Attempt: { type: SMALLINT, allowNull: false, defaultValue: 1 },
    GatewayRefundId: { type: STRING(100) },
    NextAttemptAtUtc: { type: DATETIME2() },
    FailedTries: { type: INTEGER, allowNull: false, defaultValue: 0 },
    LastError: { type: STRING(300) },
    CompletedAtUtc: { type: DATETIME2() },
    SettledOutsideRef: { type: STRING(100) },
    SettledOutsideBy: { type: INTEGER },
    EmailDueAtUtc: { type: DATETIME2() },
    ...timestamps,
  });

  // ---- vouchers (migration 202612301200-vouchers, D142) ----------------------------------------
  const Voucher = tenantTable('Voucher', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Name: { type: STRING(150), allowNull: false },
    CodeType: { type: STRING(10), allowNull: false },
    DiscountType: { type: STRING(10), allowNull: false },
    ValuePaise: { type: BIGINT },
    PercentBps: { type: INTEGER },
    MaxDiscountPaise: { type: BIGINT },
    MinOrderPaise: { type: BIGINT },
    ValidFromUtc: { type: DATETIME2(), allowNull: false },
    ValidToUtc: { type: DATETIME2(), allowNull: false },
    UsesPerCode: { type: INTEGER },
    PerCustomerLimit: { type: INTEGER },
    ...master,
  });
  const VoucherCode = tenantTable(
    'VoucherCode',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      VoucherId: { type: INTEGER, allowNull: false },
      Code: { type: STRING(30), allowNull: false },
      CreatedAtUtc: timestamps.CreatedAtUtc,
      CreatedBy: audited.CreatedBy,
    },
    { updatedAt: false },
  );
  // Exactly one of the three is set.
  const VoucherScope = tenantTable(
    'VoucherScope',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      VoucherId: { type: INTEGER, allowNull: false },
      CinemaId: { type: INTEGER },
      MovieId: { type: INTEGER },
      SeatCategoryId: { type: INTEGER },
    },
    { timestamps: false },
  );

  // ---- cinema seat rules (migration 202612221100-seat-channel-house-rules, D83) --------------
  const SeatChannelRule = tenantTable('SeatChannelRule', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    CinemaId: { type: INTEGER, allowNull: false },
    ScreenId: { type: INTEGER },
    SeatCategoryId: { type: INTEGER },
    SeatLabel: { type: STRING(10) },
    BlockFor: { type: STRING(20), allowNull: false },
    Note: { type: STRING(300) },
    ...timestamps,
    ...audited,
  });
  const HouseSeatReleaseRule = tenantTable('HouseSeatReleaseRule', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    CinemaId: { type: INTEGER, allowNull: false },
    ScreenId: { type: INTEGER },
    ReleaseMinutesBeforeShow: { type: SMALLINT, allowNull: false },
    DaysOfWeek: { type: TINYINT, allowNull: false },
    FromDate: { type: DATEONLY },
    ToDate: { type: DATEONLY },
    Note: { type: STRING(300) },
    ...timestamps,
    ...audited,
  });

  // ---- movies (migration 202612081000-movies) --------------------------------------------------
  const Distributor = tenantTable('Distributor', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Code: { type: STRING(20), allowNull: false },
    Name: { type: STRING(150), allowNull: false },
    Gstin: { type: STRING(15) },
    ContactName: { type: STRING(100) },
    ContactEmail: { type: STRING(254) },
    ContactPhone: { type: STRING(15) },
    AddressLine: { type: STRING(300) },
    StateId: { type: INTEGER },
    Remarks: { type: STRING(500) },
    ...master,
  });
  const Person = tenantTable('Person', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Code: { type: STRING(20), allowNull: false },
    Name: { type: STRING(150), allowNull: false },
    PhotoPath: { type: STRING(200) },
    Bio: { type: STRING(1000) },
    ...master,
  });
  const Movie = tenantTable('Movie', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Code: { type: STRING(20), allowNull: false },
    Title: { type: STRING(200), allowNull: false },
    OriginalTitle: { type: STRING(200) },
    TagLine: { type: STRING(200) },
    Synopsis: { type: STRING(1000) },
    DurationMinutes: { type: SMALLINT, allowNull: false },
    IntervalMinutes: { type: SMALLINT, allowNull: false, defaultValue: 15 },
    EndCreditMinutes: { type: SMALLINT },
    CensorRatingId: { type: INTEGER, allowNull: false },
    ReleaseDate: { type: DATEONLY, allowNull: false },
    FilmType: { type: STRING(20), allowNull: false },
    FilmIndustryId: { type: INTEGER },
    DisplayOrder: { type: INTEGER, allowNull: false, defaultValue: 0 },
    TrailerUrl: { type: STRING(500) },
    ...master,
  });
  const movieLink = (name, column) =>
    tenantTable(
      name,
      {
        Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
        TenantId: { type: INTEGER, allowNull: false },
        MovieId: { type: INTEGER, allowNull: false },
        [column]: { type: INTEGER, allowNull: false },
        SortOrder: { type: SMALLINT, allowNull: false, defaultValue: 0 },
        CreatedAtUtc: { type: DATETIME2(), allowNull: false },
        CreatedBy: { type: INTEGER },
      },
      { updatedAt: false },
    );
  const MovieLanguage = movieLink('MovieLanguage', 'LanguageId');
  const MovieGenre = movieLink('MovieGenre', 'GenreId');
  const MovieVideoFormat = movieLink('MovieVideoFormat', 'MovieFormatId');
  const MovieSoundFormat = movieLink('MovieSoundFormat', 'SoundFormatId');
  const linkOnly = { CreatedAtUtc: { type: DATETIME2(), allowNull: false }, CreatedBy: { type: INTEGER } };
  const MovieCredit = tenantTable(
    'MovieCredit',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      MovieId: { type: INTEGER, allowNull: false },
      PersonId: { type: INTEGER, allowNull: false },
      CreditType: { type: STRING(20), allowNull: false },
      CharacterName: { type: STRING(100) },
      SortOrder: { type: SMALLINT, allowNull: false, defaultValue: 0 },
      ...linkOnly,
    },
    { updatedAt: false },
  );
  const MovieDistributor = tenantTable(
    'MovieDistributor',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      MovieId: { type: INTEGER, allowNull: false },
      DistributorId: { type: INTEGER, allowNull: false },
      FilmTerritoryId: { type: INTEGER, allowNull: false },
      FromDate: { type: DATEONLY, allowNull: false },
      ToDate: { type: DATEONLY },
      AgreementPath: { type: STRING(200) },
      ...linkOnly,
    },
    { updatedAt: false },
  );
  const MovieShareTerm = tenantTable(
    'MovieShareTerm',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      MovieDistributorId: { type: INTEGER, allowNull: false },
      WeekNo: { type: TINYINT, allowNull: false },
      ShareBp: { type: SMALLINT, allowNull: false },
      ...linkOnly,
    },
    { updatedAt: false },
  );
  const MovieMedia = tenantTable(
    'MovieMedia',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      MovieId: { type: INTEGER, allowNull: false },
      MediaType: { type: STRING(10), allowNull: false },
      FilePath: { type: STRING(200), allowNull: false },
      SortOrder: { type: SMALLINT, allowNull: false, defaultValue: 0 },
      ...linkOnly,
    },
    { updatedAt: false },
  );
  const MovieCertificate = tenantTable('MovieCertificate', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    MovieId: { type: INTEGER, allowNull: false },
    CertificateNumber: { type: STRING(50), allowNull: false },
    IssuedOn: { type: DATEONLY },
    FilePath: { type: STRING(200), allowNull: false },
    FileName: { type: STRING(150), allowNull: false },
    ...timestamps,
    ...audited,
  });
  const MovieRebate = tenantTable(
    'MovieRebate',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      MovieId: { type: INTEGER, allowNull: false },
      StateId: { type: INTEGER, allowNull: false },
      BenefitType: { type: STRING(20), allowNull: false },
      RebateBp: { type: SMALLINT },
      FromDate: { type: DATEONLY, allowNull: false },
      ToDate: { type: DATEONLY },
      NotificationRef: { type: STRING(100) },
      Remarks: { type: STRING(300) },
      ...linkOnly,
    },
    { updatedAt: false },
  );
  const MovieSalesChannel = tenantTable(
    'MovieSalesChannel',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      MovieId: { type: INTEGER, allowNull: false },
      SalesChannelId: { type: INTEGER, allowNull: false },
      IsAllowed: { type: BOOLEAN, allowNull: false },
      ...linkOnly,
    },
    { updatedAt: false },
  );
  const MovieCinemaSetting = tenantTable(
    'MovieCinemaSetting',
    {
      Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
      TenantId: { type: INTEGER, allowNull: false },
      MovieId: { type: INTEGER, allowNull: false },
      CinemaId: { type: INTEGER, allowNull: false },
      IntervalMinutes: { type: SMALLINT, allowNull: false },
      ...linkOnly,
    },
    { updatedAt: false },
  );

  // Tax (migration 202612091000-tax-policies). BIGINT paise arrive from tedious as strings: the
  // tax service converts them with Number() (amounts stay far below 2^53).
  const TaxPolicy = tenantTable('TaxPolicy', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    Scope: { type: STRING(10), allowNull: false },
    StateId: { type: INTEGER },
    Name: { type: STRING(150), allowNull: false },
    Version: { type: INTEGER, allowNull: false },
    Status: { type: STRING(10), allowNull: false, defaultValue: 'DRAFT' },
    EffectiveFromUtc: { type: DATETIME2(), allowNull: false },
    EffectiveToUtc: { type: DATETIME2() },
    DateBasis: { type: STRING(4), allowNull: false, defaultValue: 'SHOW' },
    RoundingMode: { type: STRING(10), allowNull: false, defaultValue: 'HALF_UP' },
    LbetEnabled: { type: BOOLEAN, allowNull: false, defaultValue: false },
    LbetRateMode: { type: STRING(12) },
    LbetFixedRateBp: { type: INTEGER },
    LbetMethod: { type: STRING(10) },
    LbetDeductCgst: { type: BOOLEAN, allowNull: false, defaultValue: false },
    LbetDeductSgst: { type: BOOLEAN, allowNull: false, defaultValue: false },
    LbetDeductServiceCharge: { type: BOOLEAN, allowNull: false, defaultValue: false },
    LbetDeductTmc: { type: BOOLEAN, allowNull: false, defaultValue: false },
    LbetDeductCess: { type: BOOLEAN, allowNull: false, defaultValue: false },
    Description: { type: STRING(500) },
    PublishedBy: { type: INTEGER },
    PublishedAtUtc: { type: DATETIME2() },
    RowVersion: { type: BLOB },
    ...timestamps,
    ...audited,
  });
  const policyChild = (name, cols) =>
    tenantTable(
      name,
      {
        Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
        TenantId: { type: INTEGER, allowNull: false },
        TaxPolicyId: { type: INTEGER, allowNull: false },
        ...cols,
        ...linkOnly,
      },
      { updatedAt: false },
    );
  const TaxPolicyGstSlab = policyChild('TaxPolicyGstSlab', {
    FromPaise: { type: BIGINT, allowNull: false },
    ToPaise: { type: BIGINT },
    CgstBp: { type: INTEGER, allowNull: false },
    SgstBp: { type: INTEGER, allowNull: false },
  });
  const TaxPolicyComponent = policyChild('TaxPolicyComponent', {
    ComponentType: { type: STRING(20), allowNull: false },
    AmountPaise: { type: BIGINT, allowNull: false },
    AmountBasis: { type: STRING(5), allowNull: false },
    LanguageId: { type: INTEGER },
  });
  const TaxPolicyLbetRate = policyChild('TaxPolicyLbetRate', {
    FilmType: { type: STRING(20), allowNull: false },
    RateBp: { type: INTEGER, allowNull: false },
  });
  const ShowTaxRule = tenantTable('ShowTaxRule', {
    Id: { type: INTEGER, primaryKey: true, autoIncrement: true },
    TenantId: { type: INTEGER, allowNull: false },
    CinemaId: { type: INTEGER, allowNull: false },
    Version: { type: INTEGER, allowNull: false },
    AmountPaise: { type: BIGINT, allowNull: false },
    EffectiveFromUtc: { type: DATETIME2(), allowNull: false },
    EffectiveToUtc: { type: DATETIME2() },
    Remarks: { type: STRING(300) },
    RowVersion: { type: BLOB },
    ...timestamps,
    ...audited,
  });

  // Associations used by includes.
  Tenant.hasMany(TenantDomain, { foreignKey: 'TenantId', as: 'domains' });
  User.hasMany(UserRole, { foreignKey: 'UserId', as: 'userRoles' });
  User.hasMany(UserCinema, { foreignKey: 'UserId', as: 'userCinemas' });
  UserRole.belongsTo(Role, { foreignKey: 'RoleId', as: 'role' });
  Role.hasMany(RolePermission, { foreignKey: 'RoleId', as: 'permissions' });

  return {
    Currency,
    TimeZone,
    Language,
    Country,
    State,
    City,
    District,
    CityDistrictMapping,
    PostalCode,
    PostalArea,
    Village,
    PostalAreaMapping,
    VillagePostalCodeMapping,
    Genre,
    CensorRating,
    MovieFormat,
    SoundFormat,
    ProjectionType,
    FilmIndustry,
    Bank,
    PaymentGateway,
    UnitOfMeasure,
    Area,
    CinemaTerritory,
    Territory,
    FilmTerritory,
    FilmTerritoryState,
    CinemaType,
    CinemaBusinessHours,
    Module,
    CinemaTier,
    CinemaGrade,
    PaymentMode,
    SeatCategory,
    SalesChannel,
    Company,
    CompanyGst,
    CompanyContact,
    CompanyDocument,
    Brand,
    Cinema,
    CinemaOperatingHours,
    UserCinema,
    Screen,
    ScreenFormat,
    ScreenLayout,
    Seat,
    SeatBlock,
    SeatStatusHistory,
    OnlineSeatRule,
    SeatChannelRule,
    HouseSeatReleaseRule,
    Distributor,
    Person,
    Movie,
    MovieLanguage,
    MovieGenre,
    MovieVideoFormat,
    MovieSoundFormat,
    MovieCredit,
    MovieDistributor,
    MovieShareTerm,
    MovieMedia,
    MovieCertificate,
    MovieRebate,
    MovieSalesChannel,
    MovieCinemaSetting,
    TaxPolicy,
    TaxPolicyGstSlab,
    TaxPolicyComponent,
    TaxPolicyLbetRate,
    ShowTaxRule,
    Show,
    ShowPrice,
    PriceHistory,
    ShowSalesChannel,
    ShowSeat,
    ShowOnlineQuota,
    GuestSession,
    Partner,
    PartnerCinema,
    SeatHold,
    SeatHoldSeat,
    SeatHoldQuota,
    Booking,
    BookingSeat,
    PaymentGatewayConfig,
    Payment,
    PaymentWebhookEvent,
    Refund,
    Voucher,
    VoucherCode,
    VoucherScope,
    Tenant,
    TenantDomain,
    TenantSetting,
    User,
    Role,
    RolePermission,
    UserRole,
    RefreshToken,
    PasswordResetToken,
    AuditLog,
    IdempotencyKey,
    EmailOutbox,
  };
}

module.exports = { defineModels };
