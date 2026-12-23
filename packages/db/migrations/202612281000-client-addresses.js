'use strict';
// D103: the client's address tables (districts, PIN codes, postal areas, villages and the mappings
// between them), with their names, shapes, checks and indexes. Created empty: the DBA loads the rows
// once from the client's database with scripts/load-client-masters.sql (about 1.6 million, too many
// for a seeder or for git). Shared lists: no TenantId, no RLS. Times are UTC, as everywhere here.
const { createIndex, createTable, dropTablesIfEmpty } = require('../src/migrationHelpers');

const BIN = 'COLLATE Latin1_General_100_BIN2';

// Parent first.
const TABLES = {
  District: `CREATE TABLE Master.District (
        DistrictId INT IDENTITY(1000000,1) NOT NULL,
        StateId INT NOT NULL,
        DistrictName NVARCHAR(150) NOT NULL,
        LGDDistrictCode INT NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_District_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_District_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_District_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_District PRIMARY KEY (DistrictId),
        CONSTRAINT UQ_District_DistrictId_StateId UNIQUE (DistrictId, StateId),
        CONSTRAINT UQ_District_StateId_DistrictName UNIQUE (StateId, DistrictName),
        CONSTRAINT FK_District_State FOREIGN KEY (StateId) REFERENCES Master.State (StateId),
        CONSTRAINT CK_District_DistrictName CHECK (LEN(LTRIM(RTRIM(DistrictName))) > 0),
        CONSTRAINT CK_District_LGDDistrictCode CHECK (LGDDistrictCode IS NULL OR LGDDistrictCode > 0)
      );`,
  CityDistrictMapping: `CREATE TABLE Master.CityDistrictMapping (
        CityDistrictMappingId INT IDENTITY(1000000,1) NOT NULL,
        CityId INT NOT NULL,
        DistrictId INT NOT NULL,
        StateId INT NOT NULL,
        MappingSource VARCHAR(30) NOT NULL,
        SourceReference NVARCHAR(500) NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_CityDistrictMapping_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_CityDistrictMapping_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_CityDistrictMapping_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_CityDistrictMapping PRIMARY KEY (CityDistrictMappingId),
        CONSTRAINT UQ_CityDistrictMapping_CityId_DistrictId UNIQUE (CityId, DistrictId),
        CONSTRAINT FK_CityDistrictMapping_City FOREIGN KEY (CityId, StateId) REFERENCES Master.City (CityId, StateId),
        CONSTRAINT FK_CityDistrictMapping_District FOREIGN KEY (DistrictId, StateId) REFERENCES Master.District (DistrictId, StateId),
        CONSTRAINT CK_CityDistrictMapping_MappingSource CHECK (MappingSource IN ('MANUAL', 'GOVT_LOCATION_REFERENCE', 'LGD_COVERAGE')),
        CONSTRAINT CK_CityDistrictMapping_SourceReference CHECK (MappingSource = 'MANUAL' OR (SourceReference IS NOT NULL AND LEN(LTRIM(RTRIM(SourceReference))) > 0))
      );`,
  PostalCode: `CREATE TABLE Master.PostalCode (
        PostalCodeId INT IDENTITY(1000000,1) NOT NULL,
        CountryId INT NOT NULL,
        PINCode CHAR(6) NOT NULL,
        SourceCoverageStatus VARCHAR(25) NOT NULL,
        VerificationStatus VARCHAR(20) NOT NULL CONSTRAINT DF_PostalCode_VerificationStatus DEFAULT 'PENDING_REVIEW',
        IsActive BIT NOT NULL CONSTRAINT DF_PostalCode_IsActive DEFAULT 0,
        CreatedBy INT NOT NULL CONSTRAINT DF_PostalCode_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_PostalCode_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_PostalCode PRIMARY KEY (PostalCodeId),
        CONSTRAINT UQ_PostalCode_CountryId_PINCode UNIQUE (CountryId, PINCode),
        CONSTRAINT FK_PostalCode_Country FOREIGN KEY (CountryId) REFERENCES Master.Country (CountryId),
        CONSTRAINT CK_PostalCode_PINCode CHECK (PINCode ${BIN} LIKE '[1-9][0-9][0-9][0-9][0-9][0-9]'),
        CONSTRAINT CK_PostalCode_SourceCoverageStatus CHECK (SourceCoverageStatus IN ('OFFICIAL_DIRECT', 'LGD_ONLY_REVIEW', 'POSTAL_ARCHIVE_ONLY', 'BOTH_SOURCES')),
        CONSTRAINT CK_PostalCode_VerificationStatus CHECK (VerificationStatus IN ('REJECTED', 'VERIFIED', 'CROSS_CHECKED', 'PENDING_REVIEW') AND (VerificationStatus <> 'CROSS_CHECKED' OR SourceCoverageStatus = 'BOTH_SOURCES')),
        CONSTRAINT CK_PostalCode_IsActive CHECK (IsActive = 0 OR VerificationStatus IN ('VERIFIED', 'CROSS_CHECKED'))
      );`,
  PostalArea: `CREATE TABLE Master.PostalArea (
        PostalAreaId INT IDENTITY(1000000,1) NOT NULL,
        PostalCodeId INT NOT NULL,
        AreaName NVARCHAR(200) NOT NULL,
        AreaNameKey NVARCHAR(200) NOT NULL,
        SourceStateName NVARCHAR(100) NULL,
        SourceDistrictName NVARCHAR(150) NULL,
        SourceRecordCount INT NOT NULL,
        VerificationStatus VARCHAR(30) NOT NULL CONSTRAINT DF_PostalArea_VerificationStatus DEFAULT 'PENDING_MAPPING',
        IsActive BIT NOT NULL CONSTRAINT DF_PostalArea_IsActive DEFAULT 0,
        CreatedBy INT NOT NULL CONSTRAINT DF_PostalArea_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_PostalArea_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_PostalArea PRIMARY KEY (PostalAreaId),
        CONSTRAINT UQ_PostalArea_Source UNIQUE (PostalCodeId, AreaNameKey, SourceStateName, SourceDistrictName),
        CONSTRAINT FK_PostalArea_PostalCode FOREIGN KEY (PostalCodeId) REFERENCES Master.PostalCode (PostalCodeId),
        CONSTRAINT CK_PostalArea_AreaName CHECK (LEN(LTRIM(RTRIM(AreaName))) > 0),
        CONSTRAINT CK_PostalArea_AreaNameKey CHECK (LEN(AreaNameKey) > 0 AND AreaNameKey ${BIN} NOT LIKE N'%[^a-z0-9]%'),
        CONSTRAINT CK_PostalArea_SourceStateName CHECK (SourceStateName IS NULL OR (LEN(LTRIM(RTRIM(SourceStateName))) > 0 AND SourceStateName <> N'NA')),
        CONSTRAINT CK_PostalArea_SourceDistrictName CHECK (SourceDistrictName IS NULL OR (LEN(LTRIM(RTRIM(SourceDistrictName))) > 0 AND SourceDistrictName <> N'NA')),
        CONSTRAINT CK_PostalArea_SourceRecordCount CHECK (SourceRecordCount > 0),
        CONSTRAINT CK_PostalArea_VerificationStatus CHECK (VerificationStatus IN ('REJECTED', 'VERIFIED', 'PIN_PENDING_REVIEW', 'PENDING_MAPPING')),
        CONSTRAINT CK_PostalArea_IsActive CHECK (IsActive = 0 OR VerificationStatus = 'VERIFIED')
      );`,
  Village: `CREATE TABLE Master.Village (
        VillageId INT IDENTITY(1000000,1) NOT NULL,
        DistrictId INT NOT NULL,
        LGDVillageCode INT NOT NULL,
        VillageName NVARCHAR(200) NOT NULL,
        LGDSubDistrictCode INT NOT NULL,
        SubDistrictName NVARCHAR(150) NOT NULL,
        VillageCategory VARCHAR(30) NOT NULL,
        VillageStatus NVARCHAR(50) NOT NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_Village_IsActive DEFAULT 1,
        CreatedBy INT NOT NULL CONSTRAINT DF_Village_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_Village_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_Village PRIMARY KEY (VillageId),
        CONSTRAINT UQ_Village_LGDVillageCode UNIQUE (LGDVillageCode),
        CONSTRAINT UQ_Village_VillageId_DistrictId UNIQUE (VillageId, DistrictId),
        CONSTRAINT FK_Village_District FOREIGN KEY (DistrictId) REFERENCES Master.District (DistrictId),
        CONSTRAINT CK_Village_LGDVillageCode CHECK (LGDVillageCode > 0),
        CONSTRAINT CK_Village_LGDSubDistrictCode CHECK (LGDSubDistrictCode > 0),
        CONSTRAINT CK_Village_VillageName CHECK (LEN(LTRIM(RTRIM(VillageName))) > 0),
        CONSTRAINT CK_Village_SubDistrictName CHECK (LEN(LTRIM(RTRIM(SubDistrictName))) > 0),
        CONSTRAINT CK_Village_VillageCategory CHECK (VillageCategory IN ('Unmapped', 'Both', 'Urban', 'Rural')),
        CONSTRAINT CK_Village_VillageStatus CHECK (VillageStatus IN (N'Forest', N'Un-Inhabitant', N'Inhabitant'))
      );`,
  // One active place per postal area (UQ_..._Active): the PIN lookup returns one row per area.
  PostalAreaMapping: `CREATE TABLE Master.PostalAreaMapping (
        PostalAreaMappingId INT IDENTITY(1000000,1) NOT NULL,
        PostalAreaId INT NOT NULL,
        DistrictId INT NOT NULL,
        CityId INT NULL,
        VillageId INT NULL,
        MappingSource VARCHAR(30) NOT NULL,
        VerificationStatus VARCHAR(30) NOT NULL CONSTRAINT DF_PostalAreaMapping_VerificationStatus DEFAULT 'PENDING_REVIEW',
        IsActive BIT NOT NULL CONSTRAINT DF_PostalAreaMapping_IsActive DEFAULT 0,
        CreatedBy INT NOT NULL CONSTRAINT DF_PostalAreaMapping_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_PostalAreaMapping_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_PostalAreaMapping PRIMARY KEY (PostalAreaMappingId),
        CONSTRAINT UQ_PostalAreaMapping_Place UNIQUE (PostalAreaId, DistrictId, CityId, VillageId),
        CONSTRAINT FK_PostalAreaMapping_PostalArea FOREIGN KEY (PostalAreaId) REFERENCES Master.PostalArea (PostalAreaId),
        CONSTRAINT FK_PostalAreaMapping_District FOREIGN KEY (DistrictId) REFERENCES Master.District (DistrictId),
        CONSTRAINT FK_PostalAreaMapping_CityDistrict FOREIGN KEY (CityId, DistrictId) REFERENCES Master.CityDistrictMapping (CityId, DistrictId),
        CONSTRAINT FK_PostalAreaMapping_Village FOREIGN KEY (VillageId, DistrictId) REFERENCES Master.Village (VillageId, DistrictId),
        CONSTRAINT CK_PostalAreaMapping_Place CHECK (CityId IS NOT NULL OR VillageId IS NOT NULL),
        CONSTRAINT CK_PostalAreaMapping_MappingSource CHECK (LEN(LTRIM(RTRIM(MappingSource))) > 0),
        CONSTRAINT CK_PostalAreaMapping_VerificationStatus CHECK (VerificationStatus IN ('REJECTED', 'VERIFIED', 'PENDING_REVIEW', 'CROSS_CHECKED')),
        CONSTRAINT CK_PostalAreaMapping_IsActive CHECK (IsActive = 0 OR VerificationStatus IN ('VERIFIED', 'CROSS_CHECKED'))
      );`,
  VillagePostalCodeMapping: `CREATE TABLE Master.VillagePostalCodeMapping (
        VillagePostalCodeMappingId INT IDENTITY(1000000,1) NOT NULL,
        VillageId INT NOT NULL,
        PostalCodeId INT NOT NULL,
        MappingSource VARCHAR(30) NOT NULL,
        VerificationStatus VARCHAR(30) NOT NULL,
        SourceSnapshotDate DATE NOT NULL,
        IsActive BIT NOT NULL CONSTRAINT DF_VillagePostalCodeMapping_IsActive DEFAULT 0,
        CreatedBy INT NOT NULL CONSTRAINT DF_VillagePostalCodeMapping_CreatedBy DEFAULT 0,
        CreatedAt DATETIME2(3) NOT NULL CONSTRAINT DF_VillagePostalCodeMapping_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        UpdatedAt DATETIME2(3) NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_VillagePostalCodeMapping PRIMARY KEY (VillagePostalCodeMappingId),
        CONSTRAINT UQ_VillagePostalCodeMapping_VillageId_PostalCodeId UNIQUE (VillageId, PostalCodeId),
        CONSTRAINT FK_VillagePostalCodeMapping_Village FOREIGN KEY (VillageId) REFERENCES Master.Village (VillageId),
        CONSTRAINT FK_VillagePostalCodeMapping_PostalCode FOREIGN KEY (PostalCodeId) REFERENCES Master.PostalCode (PostalCodeId),
        CONSTRAINT CK_VillagePostalCodeMapping_MappingSource CHECK (LEN(LTRIM(RTRIM(MappingSource))) > 0),
        CONSTRAINT CK_VillagePostalCodeMapping_VerificationStatus CHECK (VerificationStatus IN ('REJECTED', 'VERIFIED', 'PIN_LGD_ONLY_REVIEW', 'DISTRICT_UNKNOWN', 'DISTRICT_NOT_CORROBORATED', 'DISTRICT_ALIAS_REVIEW', 'DISTRICT_CORROBORATED')),
        CONSTRAINT CK_VillagePostalCodeMapping_IsActive CHECK (IsActive = 0 OR VerificationStatus IN ('VERIFIED', 'DISTRICT_CORROBORATED'))
      );`,
};

// Apart from the tables, each with its own guard: a run that stopped half-way finishes on the next one.
const INDEXES = [
  [
    'Master.District',
    'UQ_District_LGDDistrictCode_Set',
    'CREATE UNIQUE INDEX UQ_District_LGDDistrictCode_Set ON Master.District (LGDDistrictCode) WHERE LGDDistrictCode IS NOT NULL;',
  ],
  [
    'Master.CityDistrictMapping',
    'IX_CityDistrictMapping_DistrictId_CityId',
    'CREATE INDEX IX_CityDistrictMapping_DistrictId_CityId ON Master.CityDistrictMapping (DistrictId, CityId);',
  ],
  [
    'Master.PostalArea',
    'IX_PostalArea_PostalCodeId_IsActive_AreaName',
    'CREATE INDEX IX_PostalArea_PostalCodeId_IsActive_AreaName ON Master.PostalArea (PostalCodeId, IsActive, AreaName);',
  ],
  [
    'Master.Village',
    'IX_Village_DistrictId_VillageName',
    'CREATE INDEX IX_Village_DistrictId_VillageName ON Master.Village (DistrictId, VillageName);',
  ],
  [
    'Master.PostalAreaMapping',
    'UQ_PostalAreaMapping_PostalAreaId_Active',
    'CREATE UNIQUE INDEX UQ_PostalAreaMapping_PostalAreaId_Active ON Master.PostalAreaMapping (PostalAreaId) WHERE IsActive = 1;',
  ],
  [
    'Master.PostalAreaMapping',
    'IX_PostalAreaMapping_DistrictId_IsActive',
    'CREATE INDEX IX_PostalAreaMapping_DistrictId_IsActive ON Master.PostalAreaMapping (DistrictId, IsActive, PostalAreaId);',
  ],
  [
    'Master.VillagePostalCodeMapping',
    'IX_VillagePostalCodeMapping_PostalCodeId_VillageId',
    'CREATE INDEX IX_VillagePostalCodeMapping_PostalCodeId_VillageId ON Master.VillagePostalCodeMapping (PostalCodeId, VillageId);',
  ],
];

module.exports = {
  async up(queryInterface) {
    for (const [name, ddl] of Object.entries(TABLES))
      await createTable(queryInterface, `Master.${name}`, ddl);
    for (const [table, name, ddl] of INDEXES) await createIndex(queryInterface, table, name, ddl);
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(
      queryInterface,
      Object.keys(TABLES)
        .reverse()
        .map((name) => `Master.${name}`),
    );
  },
};
