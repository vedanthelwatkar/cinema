'use strict';
// DATETIME2(3) in UTC. Sequelize's mssql DATE is DATETIMEOFFSET and binds dates as strings
// with an offset; we store DATETIME2 (docs/database.md) and bind plain UTC strings instead.
const { DataTypes } = require('sequelize');
const { utcText } = require('./utcText');

const MssqlDate = DataTypes.mssql.DATE;

class DATETIME2 extends MssqlDate {
  toSql() {
    return 'DATETIME2(3)';
  }
  _stringify(date) {
    return utcText(date);
  }
}
DATETIME2.prototype.key = DATETIME2.key = 'DATETIME2';
DATETIME2.types = { mssql: [] };

module.exports = { DATETIME2: (...args) => new DATETIME2(...args), DATETIME2Class: DATETIME2 };
