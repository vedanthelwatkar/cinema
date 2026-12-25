'use strict';
// D128: the command-line way back in for a platform admin, against real SQL Server.
const { randomUUID } = require('node:crypto');
const { initDb, closeDb, withSystemContext, getSequelize, QueryTypes } = require('@cbp/db');
const { testEnv } = require('../../../scripts/integration/migrator');
const { ACTIONS, managePlatformAdmin } = require('../src/services/platformAdminAccess');

const sql = (text, bind = {}) =>
  withSystemContext('test:platform-admin', () =>
    getSequelize().query(text, { bind, type: QueryTypes.SELECT }),
  );
const emails = [`${randomUUID()}@example.test`, `${randomUUID()}@example.test`];
const user = async (email) =>
  (
    await sql('SELECT Id, Status, PasswordHash, TokenVersion FROM dbo.[User] WHERE Email = $email', { email })
  )[0];

beforeAll(async () => {
  initDb(testEnv());
  for (const email of emails)
    await sql(
      `INSERT INTO dbo.[User] (TenantId, Email, Name, PasswordHash, Status, IsPlatformAdmin)
       OUTPUT INSERTED.Id VALUES (NULL, $email, N'Test Admin', 'old', 'ACTIVE', 1)`,
      { email },
    );
});
afterAll(async () => {
  for (const email of emails)
    await sql("UPDATE dbo.[User] SET Status = 'INACTIVE' OUTPUT INSERTED.Id WHERE Email = $email", { email });
  await closeDb();
});

test('a new password ends the sessions and makes a deactivated account usable again', async () => {
  const [email] = emails;
  const before = await user(email);
  await managePlatformAdmin({ email, action: ACTIONS.deactivate, hash: null });
  expect(await user(email)).toMatchObject({ Status: 'INACTIVE', TokenVersion: before.TokenVersion + 1 });
  await managePlatformAdmin({ email, action: ACTIONS.password, hash: 'new-hash' });
  expect(await user(email)).toMatchObject({
    Status: 'ACTIVE',
    PasswordHash: 'new-hash',
    TokenVersion: before.TokenVersion + 2,
  });
  const audits = await sql(
    "SELECT Action FROM dbo.AuditLog WHERE Entity = 'User' AND EntityId = $id AND Action LIKE 'PLATFORM_ADMIN%' ORDER BY Id",
    { id: String(before.Id) },
  );
  expect(audits.map((a) => a.Action)).toEqual(['PLATFORM_ADMIN_DEACTIVATED', 'PLATFORM_ADMIN_PASSWORD_SET']);
});

test('two admins deactivated at the same moment: one of them stays', async () => {
  // Only these two are active meanwhile, whatever other tests left behind.
  const [{ others }] = await sql(
    `DECLARE @o TABLE (Id INT);
     UPDATE dbo.[User] SET Status = 'INACTIVE' OUTPUT INSERTED.Id INTO @o
      WHERE TenantId IS NULL AND IsPlatformAdmin = 1 AND Status = 'ACTIVE' AND Email NOT IN ($a, $b);
     SELECT (SELECT Id FROM @o FOR JSON PATH) AS others`,
    { a: emails[0], b: emails[1] },
  );
  try {
    const results = await Promise.allSettled(
      emails.map((email) => managePlatformAdmin({ email, action: ACTIONS.deactivate, hash: null })),
    );
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const states = await Promise.all(emails.map(user));
    expect(states.map((u) => u.Status).sort()).toEqual(['ACTIVE', 'INACTIVE']);
  } finally {
    await sql(
      "UPDATE dbo.[User] SET Status = 'ACTIVE' OUTPUT INSERTED.Id WHERE Id IN (SELECT Id FROM OPENJSON($others) WITH (Id INT))",
      { others: others ?? '[]' },
    );
  }
});

test('an unknown email is refused', async () => {
  await expect(
    managePlatformAdmin({ email: 'nobody@example.test', action: ACTIONS.password, hash: 'x' }),
  ).rejects.toThrow('no platform admin');
});
