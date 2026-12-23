/*
  Copies the client's ticket tax rates (dbo.State_Tax_Master) from their database into this one (D104,
  docs/tax-engine.md → Loading the rates). Run by the DBA after the migrations, as a login that can read both
  databases on the same server:

    sqlcmd -S <server> -E -C -b -d <this database> -v Source="CinemaERP" -i load-client-tax-rates.sql

  Repeat-safe: rows already here with the same values are skipped. A row here that differs from the source is
  never overwritten: the script stops, changes nothing and lists the rows. The source is only read.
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

BEGIN TRANSACTION;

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

-- Rows with the same ID whose values differ (EXCEPT treats two NULLs as equal).
SELECT d.ID INTO #different
  FROM (SELECT s.* FROM #source s
         WHERE EXISTS (SELECT 1 FROM dbo.State_Tax_Master t WITH (UPDLOCK, HOLDLOCK) WHERE t.ID = s.ID)
        EXCEPT SELECT * FROM dbo.State_Tax_Master) d;
IF EXISTS (SELECT 1 FROM #different)
BEGIN
  SELECT t.ID, t.State_Code, t.State_Name, t.Price_From, t.Price_To
    FROM dbo.State_Tax_Master t JOIN #different d ON d.ID = t.ID ORDER BY t.ID;
  ROLLBACK TRANSACTION;
  THROW 50001, N'The rows above differ from the source. Nothing was changed; correct them by hand, then re-run.', 1;
END;

DECLARE @inSource INT = (SELECT COUNT(*) FROM #source), @added INT;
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

COMMIT TRANSACTION;

PRINT CONCAT(N'Tax rates in the source: ', @inSource, N', added: ', @added, N', already here: ', @inSource - @added);

-- States without a rate: their tickets are refused until a row exists (Q50, Q51).
SELECT N'No tax rate for state' AS Warning, s.GSTStateCode, s.StateName
  FROM Master.State s
 WHERE s.IsActive = 1 AND s.GSTStateCode IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM dbo.State_Tax_Master t WHERE t.State_Code = s.GSTStateCode COLLATE DATABASE_DEFAULT)
 ORDER BY s.GSTStateCode;
GO
