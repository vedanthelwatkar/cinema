/*
  Loads the client's address data (D103) from their database into ours: the full city list, districts,
  PIN codes, postal areas, villages and the mappings between them (about 1.6 million rows).

  Run once per environment by the DBA, after db:migrate and db:seed, with a Windows login that is
  db_owner of our database (or db_datareader, db_datawriter and db_ddladmin: IDENTITY_INSERT needs
  ALTER on the tables) and db_datareader of the client's. Both databases must be on the same SQL Server
  instance (restore the client's backup beside ours first).

    sqlcmd -S <server> -E -b -d <our database> -v Source="CinemaERP" -i load-client-masters.sql

  - Reads the source only; never changes it. Nothing in our database is replaced or deleted.
  - Keeps the client's ids. Rows whose id we already have are skipped, so a run that stopped
    half-way is finished by running it again. Finish it from the same backup: a newer one may have
    changed rows that are already here. A skipped row is not updated.
  - Refuses, before writing anything, when our countries or states have other ids than the client's
    (a database seeded before D100), when we hold a different row under one of the client's ids, or when
    a city added here has the LGD code or city code of one of theirs.
  - Their times are India time; ours are UTC. Their user ids mean nothing here: CreatedBy is 0.
  - The large tables go in batches of 50,000 ids, each its own transaction, to keep the log small.
*/
:on error exit
SET NOCOUNT ON;
SET XACT_ABORT ON;
-- The filtered unique indexes need both; sqlcmd turns the second off.
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

-- 1. Checks. Nothing is written until all of them pass.
IF OBJECT_ID(N'Master.VillagePostalCodeMapping', N'U') IS NULL
  THROW 50010, N'The address tables are missing: run db:migrate first.', 1;
IF EXISTS (SELECT 1 FROM [$(Source)].Master.PostalCode p
             JOIN [$(Source)].Master.Country s ON s.CountryId = p.CountryId
            WHERE NOT EXISTS (SELECT 1 FROM Master.Country t WHERE t.CountryId = s.CountryId
                                 AND t.ISOAlpha2Code = s.ISOAlpha2Code COLLATE DATABASE_DEFAULT))
  THROW 50011, N'Master.Country has other ids than the source: this database was seeded before D100. Nothing was loaded.', 1;
IF EXISTS (SELECT 1 FROM [$(Source)].Master.State s
            WHERE NOT EXISTS (SELECT 1 FROM Master.State t WHERE t.StateId = s.StateId AND t.CountryId = s.CountryId
                                 -- by the government's code; by ours only where one side has none
                                 AND (t.LGDStateCode = s.LGDStateCode
                                      OR ((t.LGDStateCode IS NULL OR s.LGDStateCode IS NULL)
                                          AND t.StateCode = s.StateCode COLLATE DATABASE_DEFAULT))))
  THROW 50012, N'Master.State has other ids than the source: this database was seeded before D100. Nothing was loaded.', 1;
IF EXISTS (SELECT 1 FROM [$(Source)].Master.City s JOIN Master.City t ON t.CityId = s.CityId
            WHERE EXISTS (SELECT s.StateId, s.LGDLocalBodyCode EXCEPT SELECT t.StateId, t.LGDLocalBodyCode))
  THROW 50013, N'Master.City holds different rows under the client''s ids. Nothing was loaded.', 1;
-- A city added here that is really one of theirs: the insert would fail on a unique index.
DECLARE @clash NVARCHAR(400) = (
  SELECT TOP (1) CONCAT(N'City ', c.OurId, N' here has the LGD code or city code of city ', c.TheirId,
                        N' in the source. Clear that code on our city, then run this again. Nothing was loaded.')
    FROM (SELECT t.CityId AS OurId, s.CityId AS TheirId
            FROM [$(Source)].Master.City s
            JOIN Master.City t ON t.LGDLocalBodyCode = s.LGDLocalBodyCode AND t.CityId <> s.CityId
          UNION ALL
          SELECT t.CityId, s.CityId
            FROM [$(Source)].Master.City s
            JOIN Master.City t ON t.StateId = s.StateId AND t.CityCode = s.CityCode COLLATE DATABASE_DEFAULT
                              AND t.CityId <> s.CityId) c
   WHERE NOT EXISTS (SELECT 1 FROM Master.City have WHERE have.CityId = c.TheirId)
   ORDER BY c.OurId);
IF @clash IS NOT NULL
  THROW 50014, @clash, 1;
-- Only a warning: the client's own list repeats some names within a state.
DECLARE @twins NVARCHAR(MAX) = (
  SELECT STRING_AGG(CAST(CONCAT(t.CityId, N' ', t.CityName) AS NVARCHAR(MAX)), N', ')
    FROM Master.City t
   WHERE NOT EXISTS (SELECT 1 FROM [$(Source)].Master.City o WHERE o.CityId = t.CityId)
     AND EXISTS (SELECT 1 FROM [$(Source)].Master.City s
                  WHERE s.StateId = t.StateId AND s.CityName = t.CityName COLLATE DATABASE_DEFAULT));
IF @twins IS NOT NULL
  PRINT CONCAT(N'Warning: these cities added here share a name and state with one of the client''s: ', @twins);
IF EXISTS (SELECT 1 FROM [$(Source)].Master.District s JOIN Master.District t ON t.DistrictId = s.DistrictId
            WHERE EXISTS (SELECT s.StateId, s.DistrictName COLLATE DATABASE_DEFAULT EXCEPT SELECT t.StateId, t.DistrictName))
  THROW 50013, N'Master.District holds different rows under the client''s ids. Nothing was loaded.', 1;
IF EXISTS (SELECT 1 FROM [$(Source)].Master.CityDistrictMapping s JOIN Master.CityDistrictMapping t ON t.CityDistrictMappingId = s.CityDistrictMappingId
            WHERE EXISTS (SELECT s.CityId, s.DistrictId EXCEPT SELECT t.CityId, t.DistrictId))
  THROW 50013, N'Master.CityDistrictMapping holds different rows under the client''s ids. Nothing was loaded.', 1;
IF EXISTS (SELECT 1 FROM [$(Source)].Master.PostalCode s JOIN Master.PostalCode t ON t.PostalCodeId = s.PostalCodeId
            WHERE EXISTS (SELECT s.CountryId, s.PINCode COLLATE DATABASE_DEFAULT EXCEPT SELECT t.CountryId, t.PINCode))
  THROW 50013, N'Master.PostalCode holds different rows under the client''s ids. Nothing was loaded.', 1;
IF EXISTS (SELECT 1 FROM [$(Source)].Master.PostalArea s JOIN Master.PostalArea t ON t.PostalAreaId = s.PostalAreaId
            WHERE EXISTS (SELECT s.PostalCodeId, s.AreaNameKey COLLATE DATABASE_DEFAULT EXCEPT SELECT t.PostalCodeId, t.AreaNameKey))
  THROW 50013, N'Master.PostalArea holds different rows under the client''s ids. Nothing was loaded.', 1;
IF EXISTS (SELECT 1 FROM [$(Source)].Master.Village s JOIN Master.Village t ON t.VillageId = s.VillageId
            WHERE EXISTS (SELECT s.DistrictId, s.LGDVillageCode EXCEPT SELECT t.DistrictId, t.LGDVillageCode))
  THROW 50013, N'Master.Village holds different rows under the client''s ids. Nothing was loaded.', 1;
IF EXISTS (SELECT 1 FROM [$(Source)].Master.PostalAreaMapping s JOIN Master.PostalAreaMapping t ON t.PostalAreaMappingId = s.PostalAreaMappingId
            WHERE EXISTS (SELECT s.PostalAreaId, s.DistrictId, s.CityId, s.VillageId EXCEPT SELECT t.PostalAreaId, t.DistrictId, t.CityId, t.VillageId))
  THROW 50013, N'Master.PostalAreaMapping holds different rows under the client''s ids. Nothing was loaded.', 1;
IF EXISTS (SELECT 1 FROM [$(Source)].Master.VillagePostalCodeMapping s JOIN Master.VillagePostalCodeMapping t ON t.VillagePostalCodeMappingId = s.VillagePostalCodeMappingId
            WHERE EXISTS (SELECT s.VillageId, s.PostalCodeId EXCEPT SELECT t.VillageId, t.PostalCodeId))
  THROW 50013, N'Master.VillagePostalCodeMapping holds different rows under the client''s ids. Nothing was loaded.', 1;
GO

-- 2. Load, parents first.
SET IDENTITY_INSERT Master.City ON;
INSERT INTO Master.City
  (CityId, StateId, CityName, CityCode, LGDLocalBodyCode, LGDLocalBodyTypeCode, Census2011Code,
   IsActive, CreatedBy, CreatedAt)
SELECT s.CityId, s.StateId, s.CityName, s.CityCode, s.LGDLocalBodyCode, s.LGDLocalBodyTypeCode,
       s.Census2011Code, s.IsActive, 0, DATEADD(MINUTE, -330, s.CreatedAt)
  FROM [$(Source)].Master.City s
 WHERE NOT EXISTS (SELECT 1 FROM Master.City t WHERE t.CityId = s.CityId);
SET IDENTITY_INSERT Master.City OFF;
GO
SET IDENTITY_INSERT Master.District ON;
INSERT INTO Master.District
  (DistrictId, StateId, DistrictName, LGDDistrictCode, IsActive, CreatedBy, CreatedAt)
SELECT s.DistrictId, s.StateId, s.DistrictName, s.LGDDistrictCode, s.IsActive, 0,
       DATEADD(MINUTE, -330, s.CreatedAt)
  FROM [$(Source)].Master.District s
 WHERE NOT EXISTS (SELECT 1 FROM Master.District t WHERE t.DistrictId = s.DistrictId);
SET IDENTITY_INSERT Master.District OFF;
GO
SET IDENTITY_INSERT Master.CityDistrictMapping ON;
INSERT INTO Master.CityDistrictMapping
  (CityDistrictMappingId, CityId, DistrictId, StateId, MappingSource, SourceReference, IsActive,
   CreatedBy, CreatedAt)
SELECT s.CityDistrictMappingId, s.CityId, s.DistrictId, s.StateId, s.MappingSource, s.SourceReference,
       s.IsActive, 0, DATEADD(MINUTE, -330, s.CreatedAt)
  FROM [$(Source)].Master.CityDistrictMapping s
 WHERE NOT EXISTS (SELECT 1 FROM Master.CityDistrictMapping t WHERE t.CityDistrictMappingId = s.CityDistrictMappingId);
SET IDENTITY_INSERT Master.CityDistrictMapping OFF;
GO
SET IDENTITY_INSERT Master.PostalCode ON;
INSERT INTO Master.PostalCode
  (PostalCodeId, CountryId, PINCode, SourceCoverageStatus, VerificationStatus, IsActive, CreatedBy,
   CreatedAt)
SELECT s.PostalCodeId, s.CountryId, s.PINCode, s.SourceCoverageStatus, s.VerificationStatus, s.IsActive,
       0, DATEADD(MINUTE, -330, s.CreatedAt)
  FROM [$(Source)].Master.PostalCode s
 WHERE NOT EXISTS (SELECT 1 FROM Master.PostalCode t WHERE t.PostalCodeId = s.PostalCodeId);
SET IDENTITY_INSERT Master.PostalCode OFF;
GO
SET IDENTITY_INSERT Master.PostalArea ON;
DECLARE @from INT = 0, @last INT = (SELECT MAX(PostalAreaId) FROM [$(Source)].Master.PostalArea);
WHILE @from < @last
BEGIN
  INSERT INTO Master.PostalArea
    (PostalAreaId, PostalCodeId, AreaName, AreaNameKey, SourceStateName, SourceDistrictName,
     SourceRecordCount, VerificationStatus, IsActive, CreatedBy, CreatedAt)
  SELECT s.PostalAreaId, s.PostalCodeId, s.AreaName, s.AreaNameKey, s.SourceStateName,
         s.SourceDistrictName, s.SourceRecordCount, s.VerificationStatus, s.IsActive, 0,
         DATEADD(MINUTE, -330, s.CreatedAt)
    FROM [$(Source)].Master.PostalArea s
   WHERE s.PostalAreaId > @from AND s.PostalAreaId <= @from + 50000
     AND NOT EXISTS (SELECT 1 FROM Master.PostalArea t WHERE t.PostalAreaId = s.PostalAreaId);
  SET @from += 50000;
END
SET IDENTITY_INSERT Master.PostalArea OFF;
GO
SET IDENTITY_INSERT Master.Village ON;
DECLARE @from INT = 0, @last INT = (SELECT MAX(VillageId) FROM [$(Source)].Master.Village);
WHILE @from < @last
BEGIN
  INSERT INTO Master.Village
    (VillageId, DistrictId, LGDVillageCode, VillageName, LGDSubDistrictCode, SubDistrictName,
     VillageCategory, VillageStatus, IsActive, CreatedBy, CreatedAt)
  SELECT s.VillageId, s.DistrictId, s.LGDVillageCode, s.VillageName, s.LGDSubDistrictCode,
         s.SubDistrictName, s.VillageCategory, s.VillageStatus, s.IsActive, 0,
         DATEADD(MINUTE, -330, s.CreatedAt)
    FROM [$(Source)].Master.Village s
   WHERE s.VillageId > @from AND s.VillageId <= @from + 50000
     AND NOT EXISTS (SELECT 1 FROM Master.Village t WHERE t.VillageId = s.VillageId);
  SET @from += 50000;
END
SET IDENTITY_INSERT Master.Village OFF;
GO
SET IDENTITY_INSERT Master.PostalAreaMapping ON;
DECLARE @from INT = 0, @last INT = (SELECT MAX(PostalAreaMappingId) FROM [$(Source)].Master.PostalAreaMapping);
WHILE @from < @last
BEGIN
  INSERT INTO Master.PostalAreaMapping
    (PostalAreaMappingId, PostalAreaId, DistrictId, CityId, VillageId, MappingSource,
     VerificationStatus, IsActive, CreatedBy, CreatedAt)
  SELECT s.PostalAreaMappingId, s.PostalAreaId, s.DistrictId, s.CityId, s.VillageId, s.MappingSource,
         s.VerificationStatus, s.IsActive, 0, DATEADD(MINUTE, -330, s.CreatedAt)
    FROM [$(Source)].Master.PostalAreaMapping s
   WHERE s.PostalAreaMappingId > @from AND s.PostalAreaMappingId <= @from + 50000
     AND NOT EXISTS (SELECT 1 FROM Master.PostalAreaMapping t WHERE t.PostalAreaMappingId = s.PostalAreaMappingId);
  SET @from += 50000;
END
SET IDENTITY_INSERT Master.PostalAreaMapping OFF;
GO
SET IDENTITY_INSERT Master.VillagePostalCodeMapping ON;
DECLARE @from INT = 0, @last INT = (SELECT MAX(VillagePostalCodeMappingId) FROM [$(Source)].Master.VillagePostalCodeMapping);
WHILE @from < @last
BEGIN
  INSERT INTO Master.VillagePostalCodeMapping
    (VillagePostalCodeMappingId, VillageId, PostalCodeId, MappingSource, VerificationStatus,
     SourceSnapshotDate, IsActive, CreatedBy, CreatedAt)
  SELECT s.VillagePostalCodeMappingId, s.VillageId, s.PostalCodeId, s.MappingSource, s.VerificationStatus,
         s.SourceSnapshotDate, s.IsActive, 0, DATEADD(MINUTE, -330, s.CreatedAt)
    FROM [$(Source)].Master.VillagePostalCodeMapping s
   WHERE s.VillagePostalCodeMappingId > @from AND s.VillagePostalCodeMappingId <= @from + 50000
     AND NOT EXISTS (SELECT 1 FROM Master.VillagePostalCodeMapping t WHERE t.VillagePostalCodeMappingId = s.VillagePostalCodeMappingId);
  SET @from += 50000;
END
SET IDENTITY_INSERT Master.VillagePostalCodeMapping OFF;
GO

-- 3. Row counts: "loaded" must equal "source".
SELECT CAST('City' AS VARCHAR(30)) AS [table], (SELECT COUNT(*) FROM [$(Source)].Master.City) AS [source],
       (SELECT COUNT(*) FROM Master.City t JOIN [$(Source)].Master.City s ON s.CityId = t.CityId) AS [loaded]
UNION ALL
SELECT 'District', (SELECT COUNT(*) FROM [$(Source)].Master.District),
       (SELECT COUNT(*) FROM Master.District t JOIN [$(Source)].Master.District s ON s.DistrictId = t.DistrictId)
UNION ALL
SELECT 'CityDistrictMapping', (SELECT COUNT(*) FROM [$(Source)].Master.CityDistrictMapping),
       (SELECT COUNT(*) FROM Master.CityDistrictMapping t JOIN [$(Source)].Master.CityDistrictMapping s ON s.CityDistrictMappingId = t.CityDistrictMappingId)
UNION ALL
SELECT 'PostalCode', (SELECT COUNT(*) FROM [$(Source)].Master.PostalCode),
       (SELECT COUNT(*) FROM Master.PostalCode t JOIN [$(Source)].Master.PostalCode s ON s.PostalCodeId = t.PostalCodeId)
UNION ALL
SELECT 'PostalArea', (SELECT COUNT(*) FROM [$(Source)].Master.PostalArea),
       (SELECT COUNT(*) FROM Master.PostalArea t JOIN [$(Source)].Master.PostalArea s ON s.PostalAreaId = t.PostalAreaId)
UNION ALL
SELECT 'Village', (SELECT COUNT(*) FROM [$(Source)].Master.Village),
       (SELECT COUNT(*) FROM Master.Village t JOIN [$(Source)].Master.Village s ON s.VillageId = t.VillageId)
UNION ALL
SELECT 'PostalAreaMapping', (SELECT COUNT(*) FROM [$(Source)].Master.PostalAreaMapping),
       (SELECT COUNT(*) FROM Master.PostalAreaMapping t JOIN [$(Source)].Master.PostalAreaMapping s ON s.PostalAreaMappingId = t.PostalAreaMappingId)
UNION ALL
SELECT 'VillagePostalCodeMapping', (SELECT COUNT(*) FROM [$(Source)].Master.VillagePostalCodeMapping),
       (SELECT COUNT(*) FROM Master.VillagePostalCodeMapping t JOIN [$(Source)].Master.VillagePostalCodeMapping s ON s.VillagePostalCodeMappingId = t.VillagePostalCodeMappingId);
GO
