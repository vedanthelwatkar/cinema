'use strict';
// DATETIME2(3) in UTC. Sequelize's mssql DATE is DATETIMEOFFSET and binds dates as strings
// with an offset; we store DATETIME2 (docs/database.md) and bind plain UTC strings instead.
const { DataTypes } = require('sequelize');

const MssqlDate = DataTypes.mssql.DATE;

class DATETIME2 extends MssqlDate {
  toSql() {
    return 'DATETIME2(3)';
  }
  _stringify(date) {
    const d = date instanceof Date ? date : new Date(date);
    // ISO 8601 with 'T' (A4.23): unambiguous under every DATEFORMAT/language setting.
    return d.toISOString().replace('Z', '');
  }
}
DATETIME2.prototype.key = DATETIME2.key = 'DATETIME2';
DATETIME2.types = { mssql: [] };

module.exports = { DATETIME2: (...args) => new DATETIME2(...args), DATETIME2Class: DATETIME2 };
