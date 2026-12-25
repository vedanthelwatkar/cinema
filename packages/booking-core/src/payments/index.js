'use strict';
// The payment gateways (docs/payments.md → Adapter contract). Nothing outside this folder knows a gateway's own
// names, and a payment always uses the account that took it: `tenantConfig` comes with every call.
const { createCashfree } = require('./cashfree');
const { GatewayError } = require('./gatewayError');
const { GATEWAY_PROVIDERS: PROVIDERS } = require('@cbp/common/constants');

/** @param {{ OUTBOUND_TIMEOUT_MS: number }} env @param {{ fetch?: typeof fetch }} [deps] fetch: only tests give one */
function createGateways(env, deps = {}) {
  const adapters = { [PROVIDERS.CASHFREE]: createCashfree({ timeoutMs: env.OUTBOUND_TIMEOUT_MS, ...deps }) };
  return {
    /** The adapter of a stored provider name. */
    of(provider) {
      if (!Object.hasOwn(adapters, provider)) throw new Error(`Unknown payment provider ${provider}`);
      return adapters[provider];
    },
  };
}

module.exports = { createGateways, GatewayError, PROVIDERS };
