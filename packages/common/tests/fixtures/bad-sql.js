'use strict';
/* eslint-disable no-undef */
async function bad(sequelize, id, sql) {
  // each of the next five lines must be reported
  await sequelize.query(`SELECT * FROM dbo.Cinema WHERE Id = ${id}`);
  await sequelize.query('SELECT * FROM dbo.Cinema WHERE Id = ' + id);
  await sequelize.query(sql`SELECT * FROM dbo.Cinema WHERE Id = ${id}`);
  await query(`DELETE FROM dbo.Cinema WHERE Id = ${id}`);
  await query('DELETE FROM dbo.Cinema WHERE Id = ' + id);
}
module.exports = { bad };
