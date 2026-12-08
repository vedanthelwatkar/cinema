'use strict';
// Tax policies and show tax rules (docs/tax-engine.md). A TaxPolicy is one version for a scope
// (INDIA, or STATE + StateId): DRAFT while edited, PUBLISHED and immutable afterwards; at most one
// draft per scope (filtered unique index). LBET settings are columns on the policy (one per
// policy, so no 1:1 table). GST slabs, fixed components and LBET film-type rates are children
// saved with the draft. ShowTaxRule is per cinema, append-only. ShowTaxCharge (per show) comes
// with Show in Week 4. Every table joins sec.TenantPolicy here; children reference parents
// through composite (TenantId, Id) FKs.
const { createTable, createIndex, addTenantRls, dropTablesIfEmpty } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    const qi = queryInterface;

    await createTable(
      qi,
      'dbo.TaxPolicy',
      `CREATE TABLE dbo.TaxPolicy (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        Scope VARCHAR(10) NOT NULL,
        StateId INT NULL,
        Name NVARCHAR(150) NOT NULL,
        Version INT NOT NULL,
        Status VARCHAR(10) NOT NULL CONSTRAINT DF_TaxPolicy_Status DEFAULT 'DRAFT',
        EffectiveFromUtc DATETIME2(3) NOT NULL,
        EffectiveToUtc DATETIME2(3) NULL,
        DateBasis VARCHAR(4) NOT NULL CONSTRAINT DF_TaxPolicy_DateBasis DEFAULT 'SHOW',
        RoundingMode VARCHAR(10) NOT NULL CONSTRAINT DF_TaxPolicy_RoundingMode DEFAULT 'HALF_UP',
        LbetEnabled BIT NOT NULL CONSTRAINT DF_TaxPolicy_LbetEnabled DEFAULT 0,
        LbetRateMode VARCHAR(12) NULL,
        LbetFixedRateBp INT NULL,
        LbetMethod VARCHAR(10) NULL,
        LbetDeductCgst BIT NOT NULL CONSTRAINT DF_TaxPolicy_LbetDeductCgst DEFAULT 0,
        LbetDeductSgst BIT NOT NULL CONSTRAINT DF_TaxPolicy_LbetDeductSgst DEFAULT 0,
        LbetDeductServiceCharge BIT NOT NULL CONSTRAINT DF_TaxPolicy_LbetDeductServiceCharge DEFAULT 0,
        LbetDeductTmc BIT NOT NULL CONSTRAINT DF_TaxPolicy_LbetDeductTmc DEFAULT 0,
        LbetDeductCess BIT NOT NULL CONSTRAINT DF_TaxPolicy_LbetDeductCess DEFAULT 0,
        Description NVARCHAR(500) NULL,
        PublishedBy INT NULL,
        PublishedAtUtc DATETIME2(3) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TaxPolicy_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TaxPolicy_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_TaxPolicy PRIMARY KEY (Id),
        CONSTRAINT UQ_TaxPolicy_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_TaxPolicy_TenantId_Scope_StateId_Version UNIQUE (TenantId, Scope, StateId, Version),
        CONSTRAINT FK_TaxPolicy_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_TaxPolicy_State FOREIGN KEY (StateId) REFERENCES dbo.State (Id),
        CONSTRAINT CK_TaxPolicy_Scope CHECK (Scope IN ('INDIA', 'STATE')),
        CONSTRAINT CK_TaxPolicy_Status CHECK (Status IN ('DRAFT', 'PUBLISHED')),
        CONSTRAINT CK_TaxPolicy_DateBasis CHECK (DateBasis IN ('SHOW', 'SALE')),
        CONSTRAINT CK_TaxPolicy_RoundingMode CHECK (RoundingMode IN ('HALF_UP', 'HALF_EVEN', 'DOWN', 'UP')),
        CONSTRAINT CK_TaxPolicy_LbetRateMode CHECK (LbetRateMode IN ('FIXED', 'BY_FILM_TYPE')),
        CONSTRAINT CK_TaxPolicy_LbetMethod CHECK (LbetMethod IN ('INCLUSIVE', 'EXCLUSIVE')),
        CONSTRAINT CK_TaxPolicy_ScopeState CHECK ((Scope = 'INDIA' AND StateId IS NULL) OR (Scope = 'STATE' AND StateId IS NOT NULL)),
        CONSTRAINT CK_TaxPolicy_IndiaNoLbet CHECK (Scope = 'STATE' OR LbetEnabled = 0),
        CONSTRAINT CK_TaxPolicy_Version CHECK (Version >= 1),
        CONSTRAINT CK_TaxPolicy_Dates CHECK (EffectiveToUtc IS NULL OR EffectiveToUtc > EffectiveFromUtc),
        CONSTRAINT CK_TaxPolicy_LbetFixedRateBp CHECK (LbetFixedRateBp IS NULL OR LbetFixedRateBp BETWEEN 0 AND 10000),
        CONSTRAINT CK_TaxPolicy_Published CHECK (Status = 'DRAFT' OR PublishedAtUtc IS NOT NULL)
      );`,
    );
    await createIndex(
      qi,
      'dbo.TaxPolicy',
      'UX_TaxPolicy_TenantId_Scope_StateId_Draft',
      "CREATE UNIQUE INDEX UX_TaxPolicy_TenantId_Scope_StateId_Draft ON dbo.TaxPolicy (TenantId, Scope, StateId) WHERE Status = 'DRAFT';",
    );
    await createIndex(
      qi,
      'dbo.TaxPolicy',
      'IX_TaxPolicy_TenantId_Scope_StateId_Status_EffectiveFromUtc',
      'CREATE INDEX IX_TaxPolicy_TenantId_Scope_StateId_Status_EffectiveFromUtc ON dbo.TaxPolicy (TenantId, Scope, StateId, Status, EffectiveFromUtc) INCLUDE (EffectiveToUtc, DateBasis, Version);',
    );
    await addTenantRls(qi, 'dbo.TaxPolicy');

    await createTable(
      qi,
      'dbo.TaxPolicyGstSlab',
      `CREATE TABLE dbo.TaxPolicyGstSlab (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        TaxPolicyId INT NOT NULL,
        FromPaise BIGINT NOT NULL,
        ToPaise BIGINT NULL,
        CgstBp INT NOT NULL,
        SgstBp INT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TaxPolicyGstSlab_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_TaxPolicyGstSlab PRIMARY KEY (Id),
        CONSTRAINT UQ_TaxPolicyGstSlab_TenantId_TaxPolicyId_FromPaise UNIQUE (TenantId, TaxPolicyId, FromPaise),
        CONSTRAINT FK_TaxPolicyGstSlab_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_TaxPolicyGstSlab_TaxPolicy FOREIGN KEY (TenantId, TaxPolicyId) REFERENCES dbo.TaxPolicy (TenantId, Id),
        CONSTRAINT CK_TaxPolicyGstSlab_Range CHECK (FromPaise >= 0 AND (ToPaise IS NULL OR ToPaise >= FromPaise)),
        CONSTRAINT CK_TaxPolicyGstSlab_Rates CHECK (CgstBp BETWEEN 0 AND 10000 AND SgstBp BETWEEN 0 AND 10000)
      );`,
    );
    await addTenantRls(qi, 'dbo.TaxPolicyGstSlab');

    await createTable(
      qi,
      'dbo.TaxPolicyComponent',
      `CREATE TABLE dbo.TaxPolicyComponent (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        TaxPolicyId INT NOT NULL,
        ComponentType VARCHAR(20) NOT NULL,
        AmountPaise BIGINT NOT NULL,
        AmountBasis VARCHAR(5) NOT NULL,
        LanguageId INT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TaxPolicyComponent_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_TaxPolicyComponent PRIMARY KEY (Id),
        CONSTRAINT UQ_TaxPolicyComponent_TenantId_TaxPolicyId_Type_LanguageId UNIQUE (TenantId, TaxPolicyId, ComponentType, LanguageId),
        CONSTRAINT FK_TaxPolicyComponent_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_TaxPolicyComponent_TaxPolicy FOREIGN KEY (TenantId, TaxPolicyId) REFERENCES dbo.TaxPolicy (TenantId, Id),
        CONSTRAINT FK_TaxPolicyComponent_Language FOREIGN KEY (LanguageId) REFERENCES dbo.Language (Id),
        CONSTRAINT CK_TaxPolicyComponent_ComponentType CHECK (ComponentType IN ('SERVICE_CHARGE', 'TMC', 'CESS')),
        CONSTRAINT CK_TaxPolicyComponent_AmountBasis CHECK (AmountBasis IN ('NET', 'GROSS')),
        CONSTRAINT CK_TaxPolicyComponent_AmountPaise CHECK (AmountPaise BETWEEN 0 AND 10000000)
      );`,
    );
    await addTenantRls(qi, 'dbo.TaxPolicyComponent');

    await createTable(
      qi,
      'dbo.TaxPolicyLbetRate',
      `CREATE TABLE dbo.TaxPolicyLbetRate (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        TaxPolicyId INT NOT NULL,
        FilmType VARCHAR(10) NOT NULL,
        RateBp INT NOT NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_TaxPolicyLbetRate_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        CONSTRAINT PK_TaxPolicyLbetRate PRIMARY KEY (Id),
        CONSTRAINT UQ_TaxPolicyLbetRate_TenantId_TaxPolicyId_FilmType UNIQUE (TenantId, TaxPolicyId, FilmType),
        CONSTRAINT FK_TaxPolicyLbetRate_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_TaxPolicyLbetRate_TaxPolicy FOREIGN KEY (TenantId, TaxPolicyId) REFERENCES dbo.TaxPolicy (TenantId, Id),
        CONSTRAINT CK_TaxPolicyLbetRate_FilmType CHECK (FilmType IN ('REGIONAL', 'HOLLYWOOD', 'OTHERS')),
        CONSTRAINT CK_TaxPolicyLbetRate_RateBp CHECK (RateBp BETWEEN 0 AND 10000)
      );`,
    );
    await addTenantRls(qi, 'dbo.TaxPolicyLbetRate');

    await createTable(
      qi,
      'dbo.ShowTaxRule',
      `CREATE TABLE dbo.ShowTaxRule (
        Id INT IDENTITY(1,1) NOT NULL,
        TenantId INT NOT NULL,
        CinemaId INT NOT NULL,
        Version INT NOT NULL,
        AmountPaise BIGINT NOT NULL,
        EffectiveFromUtc DATETIME2(3) NOT NULL,
        EffectiveToUtc DATETIME2(3) NULL,
        Remarks NVARCHAR(300) NULL,
        CreatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ShowTaxRule_CreatedAtUtc DEFAULT SYSUTCDATETIME(),
        CreatedBy INT NULL,
        UpdatedAtUtc DATETIME2(3) NOT NULL CONSTRAINT DF_ShowTaxRule_UpdatedAtUtc DEFAULT SYSUTCDATETIME(),
        UpdatedBy INT NULL,
        RowVersion ROWVERSION NOT NULL,
        CONSTRAINT PK_ShowTaxRule PRIMARY KEY (Id),
        CONSTRAINT UQ_ShowTaxRule_TenantId_Id UNIQUE (TenantId, Id),
        CONSTRAINT UQ_ShowTaxRule_TenantId_CinemaId_Version UNIQUE (TenantId, CinemaId, Version),
        CONSTRAINT UQ_ShowTaxRule_TenantId_CinemaId_EffectiveFromUtc UNIQUE (TenantId, CinemaId, EffectiveFromUtc),
        CONSTRAINT FK_ShowTaxRule_Tenant FOREIGN KEY (TenantId) REFERENCES dbo.Tenant (Id),
        CONSTRAINT FK_ShowTaxRule_Cinema FOREIGN KEY (TenantId, CinemaId) REFERENCES dbo.Cinema (TenantId, Id),
        CONSTRAINT CK_ShowTaxRule_AmountPaise CHECK (AmountPaise BETWEEN 0 AND 100000000),
        CONSTRAINT CK_ShowTaxRule_Version CHECK (Version >= 1),
        CONSTRAINT CK_ShowTaxRule_Dates CHECK (EffectiveToUtc IS NULL OR EffectiveToUtc > EffectiveFromUtc)
      );`,
    );
    await addTenantRls(qi, 'dbo.ShowTaxRule');
  },

  async down(queryInterface) {
    await dropTablesIfEmpty(queryInterface, [
      'dbo.ShowTaxRule',
      'dbo.TaxPolicyLbetRate',
      'dbo.TaxPolicyComponent',
      'dbo.TaxPolicyGstSlab',
      'dbo.TaxPolicy',
    ]);
  },
};
