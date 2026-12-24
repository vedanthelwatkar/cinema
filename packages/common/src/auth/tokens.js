'use strict';
// RS256 access tokens (header kid; claims sub, typ, tid, ver, aud, iss, jti) and opaque refresh/reset tokens.
// `ver` is the user's TokenVersion when the token was minted; the principal reload refuses a
// token whose version is no longer current (A6).
const fs = require('node:fs');
const { randomBytes, randomUUID, createHash, createPublicKey, createPrivateKey } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { UnauthenticatedError } = require('../errors');
const { PRINCIPAL_TYPES } = require('../constants');

const ALG = 'RS256';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** 256-bit random token (hex) and its sha256 (what the DB stores). */
function newOpaqueToken() {
  const raw = randomBytes(32).toString('hex');
  return { raw, hash: sha256(raw) };
}

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/**
 * A2.3/A17: each audience (staff, customer) has its own key pair, so a key leaked from the
 * internet-facing booking service (customer) can't mint staff or platform-admin tokens. A
 * token names its key in `kid` (audience + SHA-256 thumbprint of the public key); verify looks
 * the kid up among that audience's public keys only (current + optional previous, for
 * rotation without logging everyone out).
 */
const MIN_RSA_BITS = 2048;

function kidOf(aud, publicKeyObject) {
  const der = publicKeyObject.export({ type: 'spki', format: 'der' });
  return `${aud}-${createHash('sha256').update(der).digest('base64url').slice(0, 16)}`;
}

function rsaPublicKey(pem, label) {
  let key;
  try {
    key = createPublicKey(pem);
  } catch {
    throw new Error(`${label} is not a public key`);
  }
  if (key.asymmetricKeyType !== 'rsa') throw new Error(`${label} is not an RSA key`);
  if (key.asymmetricKeyDetails.modulusLength < MIN_RSA_BITS)
    throw new Error(`${label} is shorter than ${MIN_RSA_BITS} bits`);
  return key;
}

/**
 * Validate one audience's keys (A17, at boot): RSA ≥ 2048 bits, and the private key (when
 * given) belongs to the current public key.
 * @param {string} aud
 * @param {{ privateKey?: string, publicKey: string, previousPublicKey?: string }} pems
 */
function audienceKeys(aud, { privateKey, publicKey, previousPublicKey }) {
  const current = rsaPublicKey(publicKey, `${aud} public key`);
  const verify = new Map([[kidOf(aud, current), current]]);
  if (previousPublicKey) {
    const prev = rsaPublicKey(previousPublicKey, `${aud} previous public key`);
    verify.set(kidOf(aud, prev), prev);
  }
  let signing = null;
  if (privateKey) {
    let priv;
    try {
      priv = createPrivateKey(privateKey);
    } catch {
      throw new Error(`${aud} private key is not a private key`);
    }
    const derived = createPublicKey(priv);
    if (kidOf(aud, derived) !== kidOf(aud, current))
      throw new Error(`${aud} private key does not match its public key`);
    signing = { key: priv, kid: kidOf(aud, current) };
  }
  return { verify, signing };
}

/** Read an audience's PEM files (paths from env; previous and private are optional). */
function readAudienceKeys({ privateKeyPath, publicKeyPath, previousPublicKeyPath }) {
  const read = (p) => (p ? fs.readFileSync(p, 'utf8') : undefined);
  return {
    privateKey: read(privateKeyPath),
    publicKey: read(publicKeyPath),
    previousPublicKey: read(previousPublicKeyPath),
  };
}

/**
 * @param {object} o
 * @param {Record<string, { privateKey?: string, publicKey: string, previousPublicKey?: string }>} o.audiences
 *   PEMs per audience; a private key only where the service mints that audience's tokens (D7)
 * @param {string} o.issuer
 * @param {number} o.accessTtlSeconds
 */
function createTokenService({ audiences, issuer, accessTtlSeconds }) {
  const keys = new Map(Object.entries(audiences).map(([aud, pems]) => [aud, audienceKeys(aud, pems)]));

  function signAccess({ userId, tenantId, typ, aud, tokenVersion }) {
    const signing = keys.get(aud) && keys.get(aud).signing;
    if (!signing) throw new Error(`This service cannot mint ${aud} tokens (no private key)`);
    if (!Number.isSafeInteger(tokenVersion) || tokenVersion < 0)
      throw new Error('signAccess needs a tokenVersion');
    const jti = randomUUID();
    const token = jwt.sign(
      { typ, tid: tenantId === undefined ? null : tenantId, ver: tokenVersion },
      signing.key,
      {
        algorithm: ALG,
        keyid: signing.kid,
        subject: String(userId),
        audience: aud,
        issuer,
        jwtid: jti,
        expiresIn: accessTtlSeconds,
      },
    );
    return { token, jti, expiresIn: accessTtlSeconds };
  }

  /** The claims of a token signed with one of `owner`'s keys for audience `aud`; throws on anything wrong. */
  function readClaims(token, owner, aud) {
    const header = (jwt.decode(token, { complete: true }) || {}).header || {};
    const set = keys.get(owner);
    const key = set && typeof header.kid === 'string' ? set.verify.get(header.kid) : undefined;
    if (!key) throw new Error('unknown kid'); // another audience's key, or none
    return jwt.verify(token, key, { algorithms: [ALG], audience: aud, issuer });
  }

  /** Verifies signature, alg, iss, aud, exp. Throws 401 on anything wrong. */
  function verifyAccess(token, aud) {
    try {
      const claims = readClaims(token, aud, aud);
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

  /**
   * A guest session's token (D113): the customer key pair, but an audience of its own, so it never passes as a
   * customer or staff token, nor one of those as a guest. It ends with its session; there is no version to revoke.
   */
  function signGuest({ sessionId, tenantId, expiresAt }) {
    const signing = keys.get(PRINCIPAL_TYPES.CUSTOMER)?.signing;
    if (!signing) throw new Error('This service cannot mint guest tokens (no customer private key)');
    return jwt.sign(
      { typ: PRINCIPAL_TYPES.GUEST, tid: tenantId, exp: Math.floor(expiresAt.getTime() / 1000) },
      signing.key,
      {
        algorithm: ALG,
        keyid: signing.kid,
        subject: sessionId,
        audience: PRINCIPAL_TYPES.GUEST,
        issuer,
        jwtid: randomUUID(),
      },
    );
  }

  /** @returns {{ sessionId: string, tenantId: number }} 401 on anything wrong */
  function verifyGuest(token) {
    try {
      const claims = readClaims(token, PRINCIPAL_TYPES.CUSTOMER, PRINCIPAL_TYPES.GUEST);
      if (claims.typ !== PRINCIPAL_TYPES.GUEST || !UUID.test(claims.sub)) throw new Error('bad claims');
      if (!Number.isSafeInteger(claims.tid) || claims.tid <= 0) throw new Error('bad tid');
      if (!Number.isSafeInteger(claims.exp)) throw new Error('bad times');
      return { sessionId: claims.sub, tenantId: claims.tid };
    } catch {
      throw new UnauthenticatedError();
    }
  }

  return { signAccess, verifyAccess, signGuest, verifyGuest };
}

module.exports = { createTokenService, readAudienceKeys, kidOf, newOpaqueToken, sha256 };
