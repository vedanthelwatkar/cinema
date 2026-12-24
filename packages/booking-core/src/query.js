'use strict';
const { getSequelize, QueryTypes, currentTransaction } = require('@cbp/db');

/**
 * Rows of one static statement (or batch) in the open transaction. `bind` only (F11): the statement text stays
 * the same for every call, so SQL Server keeps one plan and no value is ever part of the text.
 */
async function rows(sql, bind) {
  if (!currentTransaction()) throw new Error('booking-core queries run inside a transaction');
  return getSequelize().query(sql, { bind, type: QueryTypes.SELECT });
}

/** For batches that end with `SELECT … AS n`. */
const count = async (sql, bind) => Number((await rows(sql, bind))[0].n);

module.exports = { rows, count };
