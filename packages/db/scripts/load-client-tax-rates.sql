/*
  Copies the client's ticket tax rates (dbo.State_Tax_Master) from their database into this one (D104,
  docs/tax-engine.md → Loading the rates). Run by the DBA after the migrations, as a login that can read both
  databases on the same server:

    sqlcmd -S <server> -E -C -b -d <this database> -v Source="CinemaERP" -i load-client-tax-rates.sql

  Repeat-safe: rows already here with the same values are skipped and the source is only read. It stops, lists
  the rows and changes nothing when
    - a row here differs from the source (it never overwrites one),
    - a source amount has a type the procedure doesn't know (it would count as rupees),
    - a price, date or amount in the source is empty (the procedure's sums would come out empty),
    - two rows would tie, so the procedure could take either.
  Stopped or not, it ends by checking every rate in this database: run it again after changing one by hand.
*/
:on error exit
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;

IF OBJECT_ID(N'dbo.State_Tax_Master') IS NULL
  THROW 50001, N'dbo.State_Tax_Master is missing here: run the migrations first.', 1;
IF OBJECT_ID(N'[$(Source)].dbo.State_Tax_Master') IS NULL
  THROW 50001, N'The source database has no dbo.State_Tax_Master.', 1;
IF DB_ID(N'$(Source)') = DB_ID()
  THROW 50001, N'Source is this database: run the script in the platform database.', 1;

DECLARE @today DATE = CAST(GETDATE() AS DATE); -- as the procedure reads it
DECLARE @open DATETIME = '19990101', @forever DATETIME = '99991231'; -- 1999-01-01 = no end date
DECLARE @inSource INT, @added INT = 0, @stop NVARCHAR(2000) = N'';
DECLARE @different TABLE (ID INT NOT NULL PRIMARY KEY);

DROP TABLE IF EXISTS #source;
SELECT ID, State_Code COLLATE DATABASE_DEFAULT AS State_Code, State_Name COLLATE DATABASE_DEFAULT AS State_Name,
       Price_From, Price_To,
       CGST, CGST_TYPE COLLATE DATABASE_DEFAULT AS CGST_TYPE, SGST, SGST_TYPE COLLATE DATABASE_DEFAULT AS SGST_TYPE,
       SC_Nett, SC_TYPE COLLATE DATABASE_DEFAULT AS SC_TYPE,
       REBATE_ON_SGST, REBATE_TYPE COLLATE DATABASE_DEFAULT AS REBATE_TYPE,
       Marathi_SC_Nett, Marathi_SC_TYPE COLLATE DATABASE_DEFAULT AS Marathi_SC_TYPE,
       LBET_OT, LBET_OT_TYPE COLLATE DATABASE_DEFAULT AS LBET_OT_TYPE,
       LBET_EN, LBET_EN_TYPE COLLATE DATABASE_DEFAULT AS LBET_EN_TYPE,
       LBET_TM, LBET_TM_TYPE COLLATE DATABASE_DEFAULT AS LBET_TM_TYPE,
       TMC, TMC_TYPE COLLATE DATABASE_DEFAULT AS TMC_TYPE, CESS, CESS_TYPE COLLATE DATABASE_DEFAULT AS CESS_TYPE,
       Effective_DateFrom, Effective_DateTo
  INTO #source
  FROM [$(Source)].dbo.State_Tax_Master;
SET @inSource = @@ROWCOUNT;

-- An amount whose type is not P (percent) or F (rupees): the procedure would read it as rupees.
IF EXISTS (SELECT 1 FROM #source r CROSS APPLY (VALUES ('CGST', r.CGST, r.CGST_TYPE), ('SGST', r.SGST, r.SGST_TYPE), ('SC_Nett', r.SC_Nett, r.SC_TYPE),
                      ('REBATE_ON_SGST', r.REBATE_ON_SGST, r.REBATE_TYPE),
                      ('Marathi_SC_Nett', r.Marathi_SC_Nett, r.Marathi_SC_TYPE),
                      ('LBET_OT', r.LBET_OT, r.LBET_OT_TYPE), ('LBET_EN', r.LBET_EN, r.LBET_EN_TYPE),
                      ('LBET_TM', r.LBET_TM, r.LBET_TM_TYPE), ('TMC', r.TMC, r.TMC_TYPE), ('CESS', r.CESS, r.CESS_TYPE)
              ) v (Tax, Amount, TaxType)
 WHERE v.Amount <> 0 AND (v.TaxType IS NULL OR v.TaxType NOT IN ('P', 'F')))
BEGIN
  SELECT N'Unknown type in the source' AS Problem, r.ID, r.State_Code, v.Tax, v.Amount, v.TaxType
    FROM #source r CROSS APPLY (VALUES ('CGST', r.CGST, r.CGST_TYPE), ('SGST', r.SGST, r.SGST_TYPE), ('SC_Nett', r.SC_Nett, r.SC_TYPE),
                      ('REBATE_ON_SGST', r.REBATE_ON_SGST, r.REBATE_TYPE),
                      ('Marathi_SC_Nett', r.Marathi_SC_Nett, r.Marathi_SC_TYPE),
                      ('LBET_OT', r.LBET_OT, r.LBET_OT_TYPE), ('LBET_EN', r.LBET_EN, r.LBET_EN_TYPE),
                      ('LBET_TM', r.LBET_TM, r.LBET_TM_TYPE), ('TMC', r.TMC, r.TMC_TYPE), ('CESS', r.CESS, r.CESS_TYPE)
              ) v (Tax, Amount, TaxType)
 WHERE v.Amount <> 0 AND (v.TaxType IS NULL OR v.TaxType NOT IN ('P', 'F'))
   ORDER BY r.ID;
  SET @stop += N'The source has amounts whose type is not P or F. ';
END;

-- One empty amount makes the whole answer empty, and every ticket of that rate would be refused.
IF EXISTS (SELECT 1 FROM #source r
 WHERE r.Price_From IS NULL OR r.Price_To IS NULL OR r.Effective_DateFrom IS NULL OR r.Effective_DateTo IS NULL
    OR r.CGST IS NULL OR r.SGST IS NULL OR r.SC_Nett IS NULL OR r.REBATE_ON_SGST IS NULL OR (r.Marathi_SC_Nett IS NULL AND r.State_Code = '27')
    OR r.LBET_OT IS NULL OR r.LBET_EN IS NULL OR r.LBET_TM IS NULL OR r.TMC IS NULL OR r.CESS IS NULL)
BEGIN
  SELECT N'Empty value in the source' AS Problem, r.* FROM #source r
 WHERE r.Price_From IS NULL OR r.Price_To IS NULL OR r.Effective_DateFrom IS NULL OR r.Effective_DateTo IS NULL
    OR r.CGST IS NULL OR r.SGST IS NULL OR r.SC_Nett IS NULL OR r.REBATE_ON_SGST IS NULL OR (r.Marathi_SC_Nett IS NULL AND r.State_Code = '27')
    OR r.LBET_OT IS NULL OR r.LBET_EN IS NULL OR r.LBET_TM IS NULL OR r.TMC IS NULL OR r.CESS IS NULL
   ORDER BY r.ID;
  SET @stop += N'The source has rates with an empty price, date or amount. ';
END;

BEGIN TRANSACTION;

-- Rows with the same ID whose values differ (EXCEPT treats two NULLs as equal).
INSERT INTO @different (ID)
SELECT d.ID
  FROM (SELECT s.* FROM #source s
         WHERE EXISTS (SELECT 1 FROM dbo.State_Tax_Master t WITH (UPDLOCK, HOLDLOCK) WHERE t.ID = s.ID)
        EXCEPT SELECT * FROM dbo.State_Tax_Master) d;
IF EXISTS (SELECT 1 FROM @different)
BEGIN
  SELECT N'Differs from the source' AS Problem, t.ID, t.State_Code, t.State_Name, t.Price_From, t.Price_To
    FROM dbo.State_Tax_Master t JOIN @different d ON d.ID = t.ID ORDER BY t.ID;
  SET @stop += N'Rows here differ from the source. ';
END;

IF @stop = N''
BEGIN
  INSERT INTO dbo.State_Tax_Master
        (ID, State_Code, State_Name, Price_From, Price_To, CGST, CGST_TYPE, SGST, SGST_TYPE, SC_Nett, SC_TYPE,
         REBATE_ON_SGST, REBATE_TYPE, Marathi_SC_Nett, Marathi_SC_TYPE, LBET_OT, LBET_OT_TYPE, LBET_EN, LBET_EN_TYPE,
         LBET_TM, LBET_TM_TYPE, TMC, TMC_TYPE, CESS, CESS_TYPE, Effective_DateFrom, Effective_DateTo)
  SELECT ID, State_Code, State_Name, Price_From, Price_To, CGST, CGST_TYPE, SGST, SGST_TYPE, SC_Nett, SC_TYPE,
         REBATE_ON_SGST, REBATE_TYPE, Marathi_SC_Nett, Marathi_SC_TYPE, LBET_OT, LBET_OT_TYPE, LBET_EN, LBET_EN_TYPE,
         LBET_TM, LBET_TM_TYPE, TMC, TMC_TYPE, CESS, CESS_TYPE, Effective_DateFrom, Effective_DateTo
    FROM #source s
   WHERE NOT EXISTS (SELECT 1 FROM dbo.State_Tax_Master t WHERE t.ID = s.ID);
  SET @added = @@ROWCOUNT;
END;

-- The procedure takes the first row by Price_From, then Effective_DateFrom, both descending. Two rows of a
-- state equal in both, with a price and a day from today on that both cover, tie: it could take either.
IF EXISTS (SELECT 1 FROM dbo.State_Tax_Master
            WHERE Price_To >= Price_From
              AND (Effective_DateTo = @open OR (Effective_DateTo >= @today AND Effective_DateTo >= Effective_DateFrom))
            GROUP BY State_Code, Price_From, Effective_DateFrom HAVING COUNT(*) > 1)
BEGIN
  SELECT N'Tied rates' AS Problem, State_Code, Price_From, Effective_DateFrom, MIN(ID) AS FirstId, MAX(ID) AS LastId,
         COUNT(*) AS Rates
    FROM dbo.State_Tax_Master
   WHERE Price_To >= Price_From
     AND (Effective_DateTo = @open OR (Effective_DateTo >= @today AND Effective_DateTo >= Effective_DateFrom))
   GROUP BY State_Code, Price_From, Effective_DateFrom HAVING COUNT(*) > 1
   ORDER BY State_Code, Price_From, Effective_DateFrom;
  SET @stop += N'Two rates of a state start at the same price and date. ';
END;

IF @stop = N'' COMMIT TRANSACTION;
ELSE
BEGIN
  ROLLBACK TRANSACTION;
  SET @added = 0;
END;

PRINT CONCAT(N'Tax rates in the source: ', @inSource, N', added: ', @added);

-- Checks of every rate now in this database. They only warn.
SELECT N'Unknown type, read as rupees' AS Warning, r.ID, r.State_Code, v.Tax, v.Amount, v.TaxType
  FROM dbo.State_Tax_Master r CROSS APPLY (VALUES ('CGST', r.CGST, r.CGST_TYPE), ('SGST', r.SGST, r.SGST_TYPE), ('SC_Nett', r.SC_Nett, r.SC_TYPE),
                      ('REBATE_ON_SGST', r.REBATE_ON_SGST, r.REBATE_TYPE),
                      ('Marathi_SC_Nett', r.Marathi_SC_Nett, r.Marathi_SC_TYPE),
                      ('LBET_OT', r.LBET_OT, r.LBET_OT_TYPE), ('LBET_EN', r.LBET_EN, r.LBET_EN_TYPE),
                      ('LBET_TM', r.LBET_TM, r.LBET_TM_TYPE), ('TMC', r.TMC, r.TMC_TYPE), ('CESS', r.CESS, r.CESS_TYPE)
              ) v (Tax, Amount, TaxType)
 WHERE v.Amount <> 0 AND (v.TaxType IS NULL OR v.TaxType NOT IN ('P', 'F'))
 ORDER BY r.ID;

SELECT N'Empty value, tickets refused' AS Warning, r.*
  FROM dbo.State_Tax_Master r
 WHERE r.Price_From IS NULL OR r.Price_To IS NULL OR r.Effective_DateFrom IS NULL OR r.Effective_DateTo IS NULL
    OR r.CGST IS NULL OR r.SGST IS NULL OR r.SC_Nett IS NULL OR r.REBATE_ON_SGST IS NULL OR (r.Marathi_SC_Nett IS NULL AND r.State_Code = '27')
    OR r.LBET_OT IS NULL OR r.LBET_EN IS NULL OR r.LBET_TM IS NULL OR r.TMC IS NULL OR r.CESS IS NULL
 ORDER BY r.ID;

-- Overlapping rates: the higher Price_From wins, even when it is the older rate. Close the old row.
SELECT N'Overlapping rates' AS Warning, a.State_Code, a.ID AS UsedId, b.ID AS IgnoredId,
       a.Price_From AS UsedFrom, a.Price_To AS UsedTo, b.Price_From AS IgnoredFrom, b.Price_To AS IgnoredTo
  FROM dbo.State_Tax_Master a
  JOIN dbo.State_Tax_Master b ON b.State_Code = a.State_Code AND b.ID <> a.ID
       AND (a.Price_From > b.Price_From
            OR (a.Price_From = b.Price_From AND (a.Effective_DateFrom > b.Effective_DateFrom
                 OR (a.Effective_DateFrom = b.Effective_DateFrom AND a.ID < b.ID))))
 CROSS APPLY (SELECT CASE WHEN a.Effective_DateTo = @open THEN @forever ELSE a.Effective_DateTo END AS aEnd,
                     CASE WHEN b.Effective_DateTo = @open THEN @forever ELSE b.Effective_DateTo END AS bEnd) e
 WHERE a.Price_From <= b.Price_To AND a.Price_From <= a.Price_To
   AND e.aEnd >= @today AND e.bEnd >= @today
   AND a.Effective_DateFrom <= e.aEnd AND a.Effective_DateFrom <= e.bEnd
   AND b.Effective_DateFrom <= e.bEnd AND b.Effective_DateFrom <= e.aEnd
 ORDER BY a.State_Code, a.ID, b.ID;

-- States without a rate in force today (none at all, expired, or not started): tickets refused (Q50, Q51).
SELECT N'No tax rate for state' AS Warning, s.GSTStateCode, s.StateName
  FROM Master.State s
 WHERE s.IsActive = 1 AND s.GSTStateCode IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM dbo.State_Tax_Master t
                    WHERE t.State_Code = s.GSTStateCode COLLATE DATABASE_DEFAULT AND t.CGST IS NOT NULL
                      AND t.Price_To >= t.Price_From AND t.Effective_DateFrom <= @today
                      AND (t.Effective_DateTo = @open OR t.Effective_DateTo >= @today))
 ORDER BY s.GSTStateCode;

IF @stop <> N''
BEGIN
  SET @stop += N'Nothing was changed; the rows are listed above. Correct them, then re-run.';
  THROW 50001, @stop, 1;
END;
GO
