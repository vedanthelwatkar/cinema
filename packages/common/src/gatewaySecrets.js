'use strict';
// The secret key of a company's payment gateway account (dbo.PaymentGatewayConfig, docs/payments.md → Credentials):
// sealed when the back office stores it, opened when the booking service talks to the gateway. Both use this one
// place, so what one seals the other can open.
const { createSecretBox } = require('./secretBox');

// What `credentials` needs of a row. Models leave secret columns out unless they are named, and a missing old key would
// go unnoticed until a message signed with it is refused.
const SECRET_COLUMNS = Object.freeze([
  'TenantId',
  'PublicId',
  'MerchantId',
  'SecretEncrypted',
  'SecretOldEncrypted',
]);

// The row by its public id: it is known before the row is stored. SQL Server gives a UUID back in capitals.
const placeOf = (account, column) => ({
  table: 'PaymentGatewayConfig',
  tenantId: account.TenantId,
  column,
  rowId: account.PublicId.toLowerCase(),
});

/** @param {object} env validated config (parts.credentials) */
function createGatewaySecrets(env) {
  const box = createSecretBox(env);
  const seal = (account, column, secret) => box.seal(secret, placeOf(account, column));
  const open = (account, column) => box.open(account[column], placeOf(account, column));

  return {
    /** The columns of a new account. */
    first: (account, secretKey) => ({ SecretEncrypted: seal(account, 'SecretEncrypted', secretKey) }),
    /** The columns after a change of key: the one used until now is kept, for messages still signed with it. */
    changed: (account, secretKey) => ({
      SecretEncrypted: seal(account, 'SecretEncrypted', secretKey),
      SecretOldEncrypted: seal(account, 'SecretOldEncrypted', open(account, 'SecretEncrypted')),
    }),
    /** What the gateway adapters take as `credentials`. */
    credentials: (account) => ({
      appId: account.MerchantId,
      secretKey: open(account, 'SecretEncrypted'),
      ...(account.SecretOldEncrypted ? { previousSecretKey: open(account, 'SecretOldEncrypted') } : {}),
    }),
  };
}

module.exports = { createGatewaySecrets, SECRET_COLUMNS };
