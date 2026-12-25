'use strict';
// The gateway answered, and refused or made no sense: a wrong key, a request it won't take, an answer we can't
// read. A bug or a wrong setting, so a request ends as 500. A gateway that is away or busy is ServiceBusyError.
class GatewayError extends Error {
  /** @param {string} message ours: never the gateway's text, which may repeat what we sent */
  constructor(message, { status = null, gatewayCode = null } = {}) {
    super(message);
    this.name = 'GatewayError';
    this.status = 500;
    this.gatewayStatus = status;
    this.gatewayCode = gatewayCode;
  }
}

module.exports = { GatewayError };
