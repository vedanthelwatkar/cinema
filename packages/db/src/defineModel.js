'use strict';
// Model conventions (docs/database.md): freezeTableName, CreatedAtUtc/UpdatedAtUtc timestamps,
// defaultScope excluding secret columns (PasswordHash, TokenHash, *Encrypted).
const SECRET = /^(PasswordHash|TokenHash)$|Encrypted$/;

function defineModel(sequelize, name, attributes, options = {}) {
  const secrets = Object.keys(attributes).filter((a) => SECRET.test(a));
  const timestamps = options.timestamps !== false;
  return sequelize.define(name, attributes, {
    tableName: name,
    freezeTableName: true,
    timestamps,
    createdAt: timestamps ? 'CreatedAtUtc' : false,
    updatedAt: timestamps && options.updatedAt !== false ? 'UpdatedAtUtc' : false,
    defaultScope: secrets.length ? { attributes: { exclude: secrets } } : {},
    ...options,
  });
}

module.exports = { defineModel, SECRET_COLUMN: SECRET };
