'use strict';
const { buildApp } = require('@cbp/common/http/buildApp');
const { partnerGuide } = require('./docs/guide');

/** Express app factory (no listen). Routes arrive with this service's roadmap week. */
function createApp(env) {
  return buildApp({
    env,
    docs: { service: 'partner', base: '/api/partner', intro: partnerGuide() },
    mount: () => {},
  });
}

module.exports = { createApp };
