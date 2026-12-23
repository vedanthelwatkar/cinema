'use strict';
const system = require('@cbp/db/system');
const { logger } = require('@cbp/common/logger');

/** The attempt that locks an account is logged (as an error when it repeats) and audited (A2.2). */
async function reportLock({ repeated }, { userId, tenantId, ip, requestId }) {
  // An account lock is either a real user forgetting or an attack from many addresses.
  const log = repeated ? logger.error : logger.warn;
  log.call(logger, repeated ? 'account locked again within 24 h' : 'account locked', {
    userId,
    tenantId,
    requestId,
  });
  await system.recordAuthAudit({
    tenantId,
    userId,
    action: 'ACCOUNT_LOCKED',
    details: { repeated },
    ip,
    requestId,
  });
}

module.exports = { reportLock };
