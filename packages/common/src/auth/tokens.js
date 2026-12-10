'use strict';
// RS256 access tokens (claims sub, typ, tid, ver, aud, iss, jti) and opaque refresh/reset tokens.
// `ver` is the user's TokenVersion when the token was minted; the principal reload refuses a
// token whose version is no longer current (A6).
const fs = require('node:fs');
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { UnauthenticatedError } = require('../errors');

const ALG = 'RS256';

/** 256-bit random token (hex) and its sha256 (what the DB stores). */
function newOpaqueToken() {
  const raw = randomBytes(32).toString('hex');
  return { raw, hash: sha256(raw) };
}

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/**
 * @param {object} o
 * @param {string} [o.privateKeyPath] only services that mint tokens (D7)
 * @param {string} o.publicKeyPath
 * @param {string} o.issuer
 * @param {number} o.accessTtlSeconds
 */
function createTokenService({
  privateKeyPath,
  publicKeyPath,
  privateKey,
  publicKey,
  issuer,
  accessTtlSeconds,
}) {
  const priv = privateKey || (privateKeyPath ? fs.readFileSync(privateKeyPath, 'utf8') : null);
  const pub = publicKey || fs.readFileSync(publicKeyPath, 'utf8');

  function signAccess({ userId, tenantId, typ, aud, tokenVersion }) {
    if (!priv) throw new Error('This service cannot mint tokens (no private key)');
    if (!Number.isSafeInteger(tokenVersion) || tokenVersion < 0)
      throw new Error('signAccess needs a tokenVersion');
    const jti = randomUUID();
    const token = jwt.sign({ typ, tid: tenantId === undefined ? null : tenantId, ver: tokenVersion }, priv, {
      algorithm: ALG,
      subject: String(userId),
      audience: aud,
      issuer,
      jwtid: jti,
      expiresIn: accessTtlSeconds,
    });
    return { token, jti, expiresIn: accessTtlSeconds };
  }

  /** Verifies signature, alg, iss, aud, exp. Throws 401 on anything wrong. */
  function verifyAccess(token, aud) {
    try {
      const claims = jwt.verify(token, pub, { algorithms: [ALG], audience: aud, issuer });
      const userId = Number(claims.sub);
      if (!Number.isSafeInteger(userId) || userId <= 0 || claims.typ !== aud) throw new Error('bad claims');
      if (claims.tid !== null && (!Number.isSafeInteger(claims.tid) || claims.tid <= 0))
        throw new Error('bad tid');
      // A17: whole-second integers, as jsonwebtoken writes them; a token without a version
      // (minted before A6) is refused, and the client refreshes once.
      if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp))
        throw new Error('bad times');
      if (!Number.isSafeInteger(claims.ver) || claims.ver < 0) throw new Error('bad ver');
      return {
        userId,
        tenantId: claims.tid,
        typ: claims.typ,
        jti: claims.jti,
        tokenVersion: claims.ver,
        iat: claims.iat,
        exp: claims.exp,
      };
    } catch {
      throw new UnauthenticatedError();
    }
  }

  return { signAccess, verifyAccess };
}

module.exports = { createTokenService, newOpaqueToken, sha256 };
