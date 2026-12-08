'use strict';
// Model conventions (docs/database.md): freezeTableName, CreatedAtUtc/UpdatedAtUtc timestamps,
// defaultScope excluding secret columns (PasswordHash, TokenHash, *Encrypted).
// PasswordHash, TokenHash, KeyHash, SecretHash, *Encrypted, *Secret*. (RequestHash is a digest, not a secret.)
const SECRET = /^(?!RequestHash$).*Hash$|Encrypted$|Secret/;

function defineModel(sequelize, name, attributes, options = {}) {
  const secrets = Object.keys(attributes).filter((a) => SECRET.test(a));
  const timestamps = options.timestamps !== false;
  const { defaultScope = {}, ...rest } = options;
  if (secrets.length && defaultScope.attributes)
    throw new Error(`defineModel ${name}: defaultScope.attributes would drop the secret-column exclusion`);
  return sequelize.define(name, attributes, {
    tableName: name,
    freezeTableName: true,
    timestamps,
    createdAt: timestamps ? 'CreatedAtUtc' : false,
    updatedAt: timestamps && options.updatedAt !== false ? 'UpdatedAtUtc' : false,
    ...rest,
    // Merged, never replaced: a model's own defaultScope keeps the secret exclusion (R14).
    defaultScope: secrets.length ? { ...defaultScope, attributes: { exclude: secrets } } : defaultScope,
  });
}

module.exports = { defineModel, SECRET_COLUMN: SECRET };
