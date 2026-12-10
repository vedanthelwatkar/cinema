'use strict';
// One place builds emailed password links (invite and reset): a fresh opaque token, the admin
// app URL that carries it, and the outbox payload sealed with AES-256-GCM (A10, D53).
const { newOpaqueToken } = require('@cbp/common/auth/tokens');
const { seal } = require('@cbp/common/secretBox');

const RESET_TTL_MINUTES = 30;
const INVITE_TTL_MINUTES = 24 * 60;

/**
 * @param {object} env validated config (ADMIN_APP_URL, CREDENTIALS_ENCRYPTION_KEY)
 * @param {{ name: string, templateKey: 'USER_INVITE' | 'PASSWORD_RESET' }} o
 * @returns {{ tokenHash: string, ttlMinutes: number, payloadJson: string, url: string }}
 */
function buildResetLink(env, { name, templateKey }) {
  const invite = templateKey === 'USER_INVITE';
  const ttlMinutes = invite ? INVITE_TTL_MINUTES : RESET_TTL_MINUTES;
  const token = newOpaqueToken();
  const url = `${env.ADMIN_APP_URL.replace(/\/$/, '')}/${invite ? 'set-password' : 'reset-password'}?token=${token.raw}`;
  const payloadJson = seal(
    JSON.stringify({ name, resetUrl: url, expiresInMinutes: ttlMinutes }),
    env.CREDENTIALS_ENCRYPTION_KEY,
  );
  return { tokenHash: token.hash, ttlMinutes, payloadJson, url };
}

module.exports = { buildResetLink, RESET_TTL_MINUTES, INVITE_TTL_MINUTES };
