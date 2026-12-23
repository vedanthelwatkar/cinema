'use strict';
// D104: the client's ticket tax, as they built it: the rate table dbo.State_Tax_Master and the procedure
// dbo.Calculate_Movie_Tax that reads it. Names, types and the procedure's text are the client's, unchanged
// (only the primary key gets a name). The rates are not here: the DBA loads and changes them
// (packages/db/scripts/load-client-tax-rates.sql). Until then the procedure refuses every ticket.
//
// Both are created only when missing, so a procedure the client has since replaced is never overwritten.
// Shared by every company: no TenantId, no RLS. The services may run it: EXECUTE on dbo (create-logins.sql).
const {
  tableExists,
  objectExists,
  createTable,
  dropTablesIfEmpty,
  run,
  scalar,
} = require('../src/migrationHelpers');

const TABLE = 'dbo.State_Tax_Master';
const PROCEDURE = 'dbo.Calculate_Movie_Tax';

const TABLE_SQL = `CREATE TABLE dbo.State_Tax_Master (
        ID INT NOT NULL,
        State_Code VARCHAR(2) NOT NULL,
        State_Name VARCHAR(100) NOT NULL,
        Price_From DECIMAL(18,2) NULL,
        Price_To DECIMAL(18,2) NULL,
        CGST DECIMAL(18,2) NULL,
        CGST_TYPE CHAR(1) NULL,
        SGST DECIMAL(18,2) NULL,
        SGST_TYPE CHAR(1) NULL,
        SC_Nett DECIMAL(18,2) NULL,
        SC_TYPE CHAR(1) NULL,
        REBATE_ON_SGST DECIMAL(18,2) NULL,
        REBATE_TYPE CHAR(1) NULL,
        Marathi_SC_Nett DECIMAL(18,2) NULL,
        Marathi_SC_TYPE CHAR(1) NULL,
        LBET_OT DECIMAL(18,2) NULL,
        LBET_OT_TYPE CHAR(1) NULL,
        LBET_EN DECIMAL(18,2) NULL,
        LBET_EN_TYPE CHAR(1) NULL,
        LBET_TM DECIMAL(18,2) NULL,
        LBET_TM_TYPE CHAR(1) NULL,
        TMC DECIMAL(18,2) NULL,
        TMC_TYPE CHAR(1) NULL,
        CESS DECIMAL(18,2) NULL,
        CESS_TYPE CHAR(1) NULL,
        Effective_DateFrom DATETIME NULL,
        Effective_DateTo DATETIME NULL,
        CONSTRAINT PK_State_Tax_Master PRIMARY KEY (ID)
      );`;

const PROCEDURE_SQL = `CREATE   PROCEDURE [dbo].[Calculate_Movie_Tax]
(
    @StateCode         VARCHAR(2),
    @MovieLanguage     VARCHAR(10),
    @GrossAmount       DECIMAL(18,2),
    @RebateApplicable  CHAR(1) = 'N'
)
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE
        @CGST DECIMAL(18,4),
        @CGST_TYPE CHAR(1),

        @SGST DECIMAL(18,4),
        @SGST_TYPE CHAR(1),

        @SC_Nett DECIMAL(18,4),
        @SC_TYPE CHAR(1),

        @Marathi_SC_Nett DECIMAL(18,4),
        @Marathi_SC_TYPE CHAR(1),

        @REBATE_ON_SGST DECIMAL(18,4),
        @REBATE_TYPE CHAR(1),

        @LBET DECIMAL(18,4),
        @LBET_TYPE CHAR(1),

        @TMC DECIMAL(18,4),
        @TMC_TYPE CHAR(1),

        @CESS DECIMAL(18,4),
        @CESS_TYPE CHAR(1),

        @TaxableBase DECIMAL(18,6),
        @NetAmount DECIMAL(18,6),

        @CGSTAmount DECIMAL(18,6),
        @SGSTAmount DECIMAL(18,6),
        @SCAmount DECIMAL(18,6),
        @LBETAmount DECIMAL(18,6),
        @TMCAmount DECIMAL(18,6),
        @CESSAmount DECIMAL(18,6),
        @RebateAmount DECIMAL(18,6),

        @ReceivableAmount DECIMAL(18,2),

        @FixedTaxes DECIMAL(18,6),
        @PercentageTaxes DECIMAL(18,6);

    ------------------------------------------------
    -- 1. VALIDATE INPUTS
    ------------------------------------------------

    SET @MovieLanguage =
        UPPER(LTRIM(RTRIM(@MovieLanguage)));

    SET @RebateApplicable =
        UPPER(LTRIM(RTRIM(@RebateApplicable)));

    IF @GrossAmount IS NULL OR @GrossAmount <= 0
        THROW 50001, 'Gross Amount must be greater than zero.', 1;

    IF @RebateApplicable NOT IN ('Y','N')
        THROW 50002, 'Rebate Applicable must be Y or N.', 1;

    IF @MovieLanguage NOT IN ('OT','EN','TM','MR','MARATHI')
        THROW 50003, 'Invalid Movie Language.', 1;

    ------------------------------------------------
    -- 2. GET TAX CONFIGURATION
    ------------------------------------------------

    SELECT TOP 1

        @CGST = CGST,
        @CGST_TYPE = CGST_TYPE,

        @SGST = SGST,
        @SGST_TYPE = SGST_TYPE,

        @SC_Nett = SC_Nett,
        @SC_TYPE = SC_TYPE,

        @Marathi_SC_Nett = Marathi_SC_Nett,
        @Marathi_SC_TYPE = Marathi_SC_TYPE,

        @REBATE_ON_SGST = REBATE_ON_SGST,
        @REBATE_TYPE = REBATE_TYPE,

        @TMC = TMC,
        @TMC_TYPE = TMC_TYPE,

        @CESS = CESS,
        @CESS_TYPE = CESS_TYPE,

        @LBET =
            CASE
                WHEN @MovieLanguage = 'OT' THEN LBET_OT
                WHEN @MovieLanguage = 'EN' THEN LBET_EN
                WHEN @MovieLanguage = 'TM' THEN LBET_TM
                ELSE 0
            END,

        @LBET_TYPE =
            CASE
                WHEN @MovieLanguage = 'OT' THEN LBET_OT_TYPE
                WHEN @MovieLanguage = 'EN' THEN LBET_EN_TYPE
                WHEN @MovieLanguage = 'TM' THEN LBET_TM_TYPE
                ELSE 'F'
            END

    FROM [dbo].[State_Tax_Master]

    WHERE State_Code = @StateCode
      AND @GrossAmount >= Price_From
      AND @GrossAmount <= Price_To

      AND Effective_DateFrom <= CAST(GETDATE() AS DATE)

      AND
      (
          Effective_DateTo = '19990101'
          OR Effective_DateTo >= CAST(GETDATE() AS DATE)
      )

    ORDER BY Price_From DESC, Effective_DateFrom DESC;

    IF @CGST IS NULL
        THROW 50004, 'No applicable tax configuration found.', 1;

    ------------------------------------------------
    -- 3. SELECT SC BASED ON MOVIE LANGUAGE
    ------------------------------------------------

    IF @StateCode = '27'
       AND @MovieLanguage IN ('MR', 'MARATHI')
    BEGIN
        -- Maharashtra Marathi surcharge

        SET @SC_Nett = @Marathi_SC_Nett;
        SET @SC_TYPE = @Marathi_SC_TYPE;
    END;

    ------------------------------------------------
    -- 4. CALCULATE FIXED TAXES
    --
    -- LBET is NOT included here.
    -- LBET is calculated on NetAmount.
    ------------------------------------------------

    SET @FixedTaxes =
          CASE WHEN @CGST_TYPE = 'F' THEN @CGST ELSE 0 END
        + CASE WHEN @SGST_TYPE = 'F' THEN @SGST ELSE 0 END
        + CASE WHEN @TMC_TYPE = 'F' THEN @TMC ELSE 0 END
        + CASE WHEN @CESS_TYPE = 'F' THEN @CESS ELSE 0 END;

    ------------------------------------------------
    -- 5. CALCULATE PERCENTAGE TAXES
    --
    -- LBET percentage is excluded.
    ------------------------------------------------

    SET @PercentageTaxes =
          CASE WHEN @CGST_TYPE = 'P' THEN @CGST ELSE 0 END
        + CASE WHEN @SGST_TYPE = 'P' THEN @SGST ELSE 0 END
        + CASE WHEN @TMC_TYPE = 'P' THEN @TMC ELSE 0 END
        + CASE WHEN @CESS_TYPE = 'P' THEN @CESS ELSE 0 END;

    IF (1 + (@PercentageTaxes / 100.0)) <= 0
        THROW 50005, 'Invalid percentage tax configuration.', 1;

    IF @GrossAmount < @FixedTaxes
        THROW 50006, 'Gross Amount is less than fixed taxes.', 1;

    ------------------------------------------------
    -- 6. CALCULATE TAXABLE BASE
    ------------------------------------------------

    SET @TaxableBase =
        (@GrossAmount - @FixedTaxes)
        / (1 + (@PercentageTaxes / 100.0));

    ------------------------------------------------
    -- 7. CALCULATE CGST
    ------------------------------------------------

    SET @CGSTAmount =
        CASE
            WHEN @CGST_TYPE = 'P'
            THEN @TaxableBase * @CGST / 100.0
            ELSE @CGST
        END;

    ------------------------------------------------
    -- 8. CALCULATE SGST
    ------------------------------------------------

    SET @SGSTAmount =
        CASE
            WHEN @SGST_TYPE = 'P'
            THEN @TaxableBase * @SGST / 100.0
            ELSE @SGST
        END;

    ------------------------------------------------
    -- 9. CALCULATE SC
    ------------------------------------------------

    SET @SCAmount =
        CASE
            WHEN @SC_TYPE = 'P'
            THEN @TaxableBase * @SC_Nett / 100.0
            ELSE @SC_Nett
        END;

    ------------------------------------------------
    -- 10. CALCULATE NET AMOUNT
    --
    -- NetAmount = (TaxableBase - SC)
    --             / (1 + LBET percentage)
    ------------------------------------------------

    IF @LBET_TYPE = 'P'
    BEGIN
        IF (1 + (@LBET / 100.0)) <= 0
            THROW 50007, 'Invalid LBET percentage.', 1;

        SET @NetAmount =
            (@TaxableBase - @SCAmount)
            / (1 + (@LBET / 100.0));
    END
    ELSE
    BEGIN
        SET @NetAmount =
            @TaxableBase - @SCAmount - @LBET;
    END;

    IF @NetAmount < 0
        THROW 50008, 'Calculated Net Amount cannot be negative.', 1;

    ------------------------------------------------
    -- 11. CALCULATE LBET ON NET AMOUNT
    ------------------------------------------------

    SET @LBETAmount =
        CASE
            WHEN @LBET_TYPE = 'P'
            THEN @NetAmount * @LBET / 100.0
            ELSE @LBET
        END;

    ------------------------------------------------
    -- 12. CALCULATE TMC
    ------------------------------------------------

    SET @TMCAmount =
        CASE
            WHEN @TMC_TYPE = 'P'
            THEN @TaxableBase * @TMC / 100.0
            ELSE @TMC
        END;

    ------------------------------------------------
    -- 13. CALCULATE CESS
    ------------------------------------------------

    SET @CESSAmount =
        CASE
            WHEN @CESS_TYPE = 'P'
            THEN @TaxableBase * @CESS / 100.0
            ELSE @CESS
        END;

    ------------------------------------------------
    -- 14. CALCULATE REBATE SEPARATELY
    ------------------------------------------------

    SET @RebateAmount =
        CASE
            WHEN @RebateApplicable = 'Y' THEN
                CASE
                    WHEN @REBATE_TYPE = 'P'
                    THEN ABS(
                        @TaxableBase * @REBATE_ON_SGST / 100.0
                    )
                    ELSE ABS(@REBATE_ON_SGST)
                END
            ELSE 0
        END;

    ------------------------------------------------
    -- 15. CALCULATE RECEIVABLE AMOUNT (NEW)
    --
    -- RebateApplicable = N : GrossAmount
    -- RebateApplicable = Y : GrossAmount - RebateAmount
    ------------------------------------------------

    SET @ReceivableAmount =
        CASE
            WHEN @RebateApplicable = 'Y'
            THEN @GrossAmount -
                 CAST(@RebateAmount AS DECIMAL(18,2))
            ELSE @GrossAmount
        END;

    ------------------------------------------------
    -- 16. FINAL RESULT
    ------------------------------------------------

    SELECT

        @StateCode AS StateCode,

        @MovieLanguage AS MovieLanguage,

        @GrossAmount AS GrossAmount,

        CAST(@TaxableBase AS DECIMAL(18,2))
            AS TaxableBase,

        CAST(@CGSTAmount AS DECIMAL(18,2))
            AS CGST,

        CAST(@SGSTAmount AS DECIMAL(18,2))
            AS SGST,

        CAST(@SCAmount AS DECIMAL(18,2))
            AS SC_Nett,

        CAST(@LBETAmount AS DECIMAL(18,2))
            AS LBET,

        CAST(@TMCAmount AS DECIMAL(18,2))
            AS TMC,

        CAST(@CESSAmount AS DECIMAL(18,2))
            AS CESS,

        @RebateApplicable AS RebateApplicable,

        CAST(@RebateAmount AS DECIMAL(18,2))
            AS RebateAmount,

        CAST(@NetAmount AS DECIMAL(18,2))
            AS NetAmount,

        CAST(
            @GrossAmount - @NetAmount
            AS DECIMAL(18,2)
        ) AS TotalTax,

        @ReceivableAmount AS ReceivableAmount;

END;`;

/** Line endings and spacing don't count: the client's own copy differs from ours in those only. */
const sameText = (a, b) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

module.exports = {
  async up(queryInterface) {
    await createTable(queryInterface, TABLE, TABLE_SQL);
    if (!(await objectExists(queryInterface, PROCEDURE))) await run(queryInterface, PROCEDURE_SQL);
  },

  async down(queryInterface) {
    const hasProcedure = await objectExists(queryInterface, PROCEDURE);
    if (hasProcedure) {
      const text = await scalar(queryInterface, 'SELECT OBJECT_DEFINITION(OBJECT_ID(:name)) AS d', {
        name: PROCEDURE,
      });
      if (!text || !sameText(text, PROCEDURE_SQL))
        throw new Error(`Refusing to drop ${PROCEDURE}: it is not the version this migration created.`);
    }
    // The table first: it refuses while it holds rates, and then the procedure stays too.
    if (await tableExists(queryInterface, TABLE)) await dropTablesIfEmpty(queryInterface, [TABLE]);
    if (hasProcedure) await run(queryInterface, 'DROP PROCEDURE dbo.Calculate_Movie_Tax;');
  },
};
