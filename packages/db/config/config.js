'use strict';
// sequelize-cli configuration. Migrations/seeders run with the DDL login (cbp_migrator),
// never the app login, and never at service boot.
const fs = require('node:fs');
const path = require('node:path');
const { loadEnv, parts } = require('@cbp/common/env');
const Joi = require('joi');

const envFile = path.resolve(__dirname, '..', '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const migration = {
  DB_MIGRATION_USER: Joi.string().required(),
  DB_MIGRATION_PASSWORD: Joi.string().required(),
};
const { DB_USER, DB_PASSWORD, DB_SYSTEM_USER, DB_SYSTEM_PASSWORD, ...dbParts } = parts.db; // eslint-disable-line no-unused-vars
const env = loadEnv([{ NODE_ENV: parts.base.NODE_ENV }, dbParts, migration]);

const config = {
  dialect: 'mssql',
  host: env.DB_HOST,
  port: env.DB_PORT,
  database: env.DB_NAME,
  username: env.DB_MIGRATION_USER,
  password: env.DB_MIGRATION_PASSWORD,
  logging: false,
  dialectOptions: {
    options: {
      encrypt: env.DB_ENCRYPT,
      trustServerCertificate: env.DB_TRUST_SERVER_CERTIFICATE,
      useUTC: true,
    },
  },
  migrationStorageTableName: 'SequelizeMeta',
};

module.exports = { development: config, test: config, production: config };
