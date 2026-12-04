'use strict';
// Creates isolated test tenants through the app login under Bypass (as platform code would).
const { randomBytes } = require('node:crypto');
const { withSystemContext, getSequelize, QueryTypes } = require('@cbp/db');

const suffix = () => randomBytes(4).toString('hex');

async function createTenant(label) {
  const code = `t-${label}-${suffix()}`.toLowerCase();
  return withSystemContext('test:create-tenant', async () => {
    const [row] = await getSequelize().query(
      `INSERT INTO dbo.Tenant (Code, Name) OUTPUT INSERTED.Id AS id VALUES (:code, :name);`,
      { replacements: { code, name: `Test ${label}` }, type: QueryTypes.SELECT },
    );
    const id = row.id;
    await getSequelize().query(
      `INSERT INTO dbo.TenantSetting (TenantId, [Key], Value) VALUES (:id, 'HOLD_TTL_SECONDS', '480');
       INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name) VALUES (:id, :email, 'x', 'Test user');`,
      { replacements: { id, email: `${code}@example.test` }, type: QueryTypes.RAW },
    );
    return { id, code };
  });
}

module.exports = { createTenant, suffix };
