'use strict';
const { Sequelize } = require('sequelize');
const { namespace } = require('./cls');
const { installUtcQuery } = require('./utcText');

// Every query inside a transaction callback picks up the transaction from CLS.
Sequelize.useCLS(namespace);

/**
 * @param {object} cfg validated env (DB_* keys from @cbp/common/env parts.db)
 * @param {{ user?: string, password?: string }} [override] e.g. the migration login
 */
function createSequelize(cfg, override = {}) {
  const sequelize = new Sequelize(
    cfg.DB_NAME,
    override.user || cfg.DB_USER,
    override.password || cfg.DB_PASSWORD,
    {
      dialect: 'mssql',
      host: cfg.DB_HOST,
      port: cfg.DB_PORT,
      timezone: '+00:00', // model dates are written in this zone; DATETIME2 drops the offset
      logging: false,
      pool: {
        max: cfg.DB_POOL_MAX,
        min: cfg.DB_POOL_MIN,
        acquire: cfg.DB_POOL_ACQUIRE_MS,
        idle: cfg.DB_POOL_IDLE_MS,
      },
      dialectOptions: {
        options: {
          encrypt: cfg.DB_ENCRYPT,
          trustServerCertificate: cfg.DB_TRUST_SERVER_CERTIFICATE,
          useUTC: true,
          enableArithAbort: true,
          requestTimeout: cfg.DB_REQUEST_TIMEOUT_MS || 30000,
          // A48: a login that can't complete fails fast instead of holding a pool slot.
          connectTimeout: cfg.DB_CONNECT_TIMEOUT_MS || 10000,
        },
      },
      define: { freezeTableName: true },
    },
  );
  // F1: no raw Date reaches `replacements` or `bind` (utcText.js).
  return installUtcQuery(sequelize);
}

module.exports = { createSequelize };
