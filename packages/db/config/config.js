'use strict';
// sequelize-cli configuration. Migrations/seeders run with the DDL login (cbp_migrator),
// never the app login, and never at service boot.
const path = require('node:path');
const { loadEnv, loadDotEnv, parts } = require('@cbp/common/env');
const Joi = require('joi');

loadDotEnv(path.resolve(__dirname, '..', '.env'));

const migration = {
  DB_MIGRATION_USER: Joi.string().required(),
  DB_MIGRATION_PASSWORD: Joi.string().required(),
};
const { DB_USER, DB_PASSWORD, DB_SYSTEM_USER, DB_SYSTEM_PASSWORD, ...dbParts } = parts.db; // eslint-disable-line no-unused-vars
// NODE_ENV only picks the config block below: a migration run needn't set it (the services must).
const env = loadEnv([
  { NODE_ENV: parts.base.NODE_ENV.optional().default('development') },
  dbParts,
  migration,
]);

const config = {
  dialect: 'mssql',
  host: env.DB_HOST,
  port: env.DB_PORT,
  database: env.DB_NAME,
  username: env.DB_MIGRATION_USER,
  password: env.DB_MIGRATION_PASSWORD,
  logging: false,
  // A4.23 / R31: one migration runs at a time; a small pool, and a statement timeout long enough
  // for index builds on populated tables but never unbounded.
  pool: { max: 2, min: 0, acquire: 60000, idle: 10000 },
  dialectOptions: {
    options: {
      encrypt: env.DB_ENCRYPT,
      trustServerCertificate: env.DB_TRUST_SERVER_CERTIFICATE,
      useUTC: true,
      requestTimeout: 10 * 60 * 1000,
    },
  },
  migrationStorageTableName: 'SequelizeMeta',
};

module.exports = { development: config, test: config, production: config };
