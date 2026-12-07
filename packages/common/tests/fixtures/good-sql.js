'use strict';
async function good(sequelize, id, QueryTypes) {
  await sequelize.query('SELECT Id FROM dbo.Cinema WHERE TenantId = :tenantId AND Id = :id', {
    replacements: { tenantId: 1, id },
    type: QueryTypes.SELECT,
  });
  await sequelize.query(
    `SELECT Id
    FROM dbo.Cinema WHERE Id = $1`,
    { bind: [id] },
  );
}
module.exports = { good };
