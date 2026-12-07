'use strict';
const { buildApp } = require('@cbp/common/http/buildApp');

/** Express app factory (no listen). Routes arrive with this service's roadmap week. */
function createApp(env) {
  return buildApp({ env, mount: () => {} });
}

module.exports = { createApp };
