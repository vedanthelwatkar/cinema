'use strict';
const { createHash, createHmac } = require('node:crypto');

/**
 * Headers for one partner API request.
 * path: exactly as sent, with the query string, e.g. /api/partner/v1/shows?cinemaId=1
 * body: the exact text sent ('' when there is no body)
 */
function signRequest({ keyId, secret, method, path, body = '', timestamp }) {
  const time = timestamp || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const text = [time, method.toUpperCase(), path, bodyHash].join('\n');
  return {
    'X-Api-Key': keyId,
    'X-Timestamp': time,
    'X-Signature': createHmac('sha256', secret).update(text).digest('hex'),
  };
}

module.exports = { signRequest };
