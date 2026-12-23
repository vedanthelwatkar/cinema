'use strict';
// Every time column is DATETIME2(3) in UTC (docs/database.md). The model type is Sequelize's own
// DATE: it writes '2026-12-25 10:00:00.000 +00:00', and what keeps that UTC is `timezone: '+00:00'`
// in sequelize.js (tests/dates.test.js), because DATETIME2 drops the offset. A subclass can't change
// the text: Sequelize replaces it with its own DATE when a model is defined (N12).
const { DataTypes } = require('sequelize');

const DATETIME2 = () => DataTypes.DATE(3);

module.exports = { DATETIME2 };
