'use strict';
// Buying without an account (D113, docs/booking-engine.md → Who is buying): a session is only a way to own a hold,
// a payment and a booking. Nothing about the person is stored in it.
const { createHmac, hkdfSync, randomBytes } = require('node:crypto');
const { withTransaction, getModels } = require('@cbp/db');

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The visitor's address is needed only to compare it with others (the limit on held seats per address), so a keyed
 * hash is stored, a different one per company. Without a configured key (development) it changes at every start.
 */
function createAddressHash(encryptionKey) {
  const secret = encryptionKey ? Buffer.from(encryptionKey, 'hex') : randomBytes(32);
  const key = Buffer.from(hkdfSync('sha256', secret, '', 'guest-session-address', 32));
  return (tenantId, address) => createHmac('sha256', key).update(`${tenantId}\n${address}`).digest('hex');
}

/** @param {{ tokens: { signGuest: Function }, encryptionKey?: string }} deps */
function createGuestSessions({ tokens, encryptionKey }) {
  const hashAddress = createAddressHash(encryptionKey);
  return {
    async start(ctx, address) {
      const session = await withTransaction(ctx, () =>
        getModels().GuestSession.create({
          TenantId: ctx.tenantId,
          IpHash: hashAddress(ctx.tenantId, address),
          ExpiresAtUtc: new Date(Date.now() + SESSION_TTL_MS),
        }),
      );
      const token = tokens.signGuest({
        sessionId: session.PublicId,
        tenantId: ctx.tenantId,
        expiresAt: session.ExpiresAtUtc,
      });
      return { token, expiresAtUtc: session.ExpiresAtUtc.toISOString() };
    },
  };
}

module.exports = { createGuestSessions, createAddressHash };
