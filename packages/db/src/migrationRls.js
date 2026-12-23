'use strict';
// Beside migrationHelpers.js, which stays as it is (merged migrations depend on it).
const { qualified } = require('./migrationHelpers');

/**
 * T-SQL that takes `tables` out of sec.TenantPolicy, for use INSIDE a runBypassed body: the predicates
 * and the tables then go in one transaction, so no table is ever left without its RLS. Reads the
 * predicates from the catalog; does nothing for a table that has none. Names pass qualified().
 */
function dropPredicatesSql(tables) {
  const targets = tables.map((t) => `OBJECT_ID(N'${qualified(t).quoted}')`).join(', ');
  // tenancy-check: allow static migration SQL; every table name passes qualified() above, never request input
  return `DECLARE @predicates NVARCHAR(MAX) = (
    SELECT STRING_AGG(CAST(CONCAT(N'DROP ', sp.predicate_type_desc, N' PREDICATE ON ',
             QUOTENAME(OBJECT_SCHEMA_NAME(sp.target_object_id)), N'.', QUOTENAME(OBJECT_NAME(sp.target_object_id)),
             N' ' + sp.operation_desc) AS NVARCHAR(MAX)), N', ')
      FROM sys.security_predicates sp
     WHERE sp.object_id = OBJECT_ID(N'sec.TenantPolicy') AND sp.target_object_id IN (${targets}));
  IF @predicates IS NOT NULL
  BEGIN
    SET @predicates = N'ALTER SECURITY POLICY sec.TenantPolicy ' + @predicates + N';';
    EXEC sp_executesql @predicates;
  END;`;
}

module.exports = { dropPredicatesSql };
