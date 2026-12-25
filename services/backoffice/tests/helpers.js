'use strict';
// Shared test wiring: throwaway RS256 keys, a token service, fake principals (no DB).
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { generateKeyPairSync } = require('node:crypto');
const { loadEnv, parts } = require('@cbp/common/env');
const { createTokenService } = require('@cbp/common/auth/tokens');
const { UnauthenticatedError } = require('@cbp/common/errors');
const { MODULES } = require('@cbp/common/constants');
const { createApp } = require('../src/app');

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const tokens = createTokenService({
  audiences: { staff: { privateKey, publicKey } },
  issuer: 'cbp',
  accessTtlSeconds: 900,
});

const ADMIN_ORIGIN = 'http://admin.test';
/** What the admin app sends on the cookie-only routes (A7). */
const SAME_ORIGIN = { Origin: ADMIN_ORIGIN, 'Content-Type': 'application/json' };

// A70: every upload root made in a test file is removed after that file.
const uploadRoots = [];
if (typeof afterAll === 'function')
  afterAll(() => {
    for (const dir of uploadRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

function makeEnv(extra = {}) {
  const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cbp-uploads-'));
  uploadRoots.push(uploadRoot);
  return loadEnv(
    [
      parts.base,
      parts.db,
      parts.jwtVerify,
      parts.staffSigning,
      parts.sessions,
      parts.upload,
      parts.privateUpload,
      parts.credentials,
      parts.gateway,
      parts.clientProcedures,
    ],
    {
      NODE_ENV: 'test',
      PORT: '1',
      CORS_ALLOWED_ORIGINS: ADMIN_ORIGIN,
      DB_HOST: 'unused',
      DB_NAME: 'unused',
      DB_USER: 'unused',
      DB_PASSWORD: 'unused',
      JWT_STAFF_PUBLIC_KEY_PATH: '/unused',
      JWT_STAFF_PRIVATE_KEY_PATH: '/unused',
      BCRYPT_COST: '4',
      UPLOAD_ROOT: path.join(uploadRoot, 'public'),
      UPLOAD_PRIVATE_ROOT: path.join(uploadRoot, 'private'),
      MAX_UPLOAD_MB: '1',
      CREDENTIALS_ENCRYPTION_KEY: 'ab'.repeat(32),
      ...extra,
    },
  );
}

const all = ['create', 'delete', 'edit', 'read'];
const principals = {
  1: {
    userId: 1,
    tenantId: 10,
    email: 'admin@a.test',
    name: 'Admin A',
    isPlatformAdmin: false,
    roles: ['tenant_admin'],
    permissions: Object.fromEntries(Object.values(MODULES).map((m) => [m, all])),
    cinemaIds: null,
  },
  2: {
    userId: 2,
    tenantId: 10,
    email: 'box@a.test',
    name: 'Box A',
    isPlatformAdmin: false,
    roles: ['box_office'],
    permissions: { Bookings: ['create', 'edit', 'read'], Dashboard: ['read'] },
    cinemaIds: [],
  },
  3: {
    userId: 3,
    tenantId: null,
    email: 'root@platform.test',
    name: 'Platform',
    isPlatformAdmin: true,
    roles: ['platform_admin'],
    permissions: {},
    cinemaIds: null,
  },
  4: {
    userId: 4,
    tenantId: 20,
    email: 'admin@b.test',
    name: 'Admin B',
    isPlatformAdmin: false,
    roles: ['tenant_admin'],
    permissions: Object.fromEntries(Object.values(MODULES).map((m) => [m, all])),
    cinemaIds: null,
  },
  // Cinema manager restricted by UserCinema; tests set cinemaIds per case.
  5: {
    userId: 5,
    tenantId: 10,
    email: 'manager@a.test',
    name: 'Manager A',
    isPlatformAdmin: false,
    roles: ['cinema_manager'],
    permissions: { Cinemas: ['create', 'edit', 'read'], Masters: ['read'], Dashboard: ['read'] },
    cinemaIds: [],
  },
  // Cinema-restricted staff administrator (custom role): manages users, roles and screens of
  // cinema 100 only.
  6: {
    userId: 6,
    tenantId: 10,
    email: 'site-admin@a.test',
    name: 'Site Admin A',
    isPlatformAdmin: false,
    roles: ['site_admin'],
    permissions: {
      Users: ['create', 'edit', 'read'],
      Roles: ['create', 'delete', 'edit', 'read'],
      Cinemas: ['read'],
      Screens: ['create', 'delete', 'edit', 'read'],
      Bookings: ['create', 'edit', 'read'],
      Dashboard: ['read'],
    },
    cinemaIds: [100],
  },
  // Tenant-wide staff administrator (holds accountant, so not cinema-restricted) without
  // Settings or Cinemas:edit: for "not beyond your own permissions" checks on tenant-wide writes.
  11: {
    userId: 11,
    tenantId: 10,
    email: 'hr@a.test',
    name: 'HR A',
    isPlatformAdmin: false,
    roles: ['accountant', 'site_admin'],
    permissions: {
      Users: ['create', 'edit', 'read'],
      Roles: ['create', 'delete', 'edit', 'read'],
      Cinemas: ['read'],
      Screens: ['create', 'delete', 'edit', 'read'],
      Bookings: ['create', 'edit', 'read'],
      Dashboard: ['read'],
    },
    cinemaIds: null,
  },
};
// A70: shared principals are frozen; a test changes one only through overridePrincipal /
// withPrincipal, which loadPrincipal applies by userId and which are always undone.
const deepFreeze = (o) => {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
};
deepFreeze(principals);
const overrides = new Map();

/** Change what loadPrincipal returns for p until the returned restore() runs. */
function overridePrincipal(p, changes) {
  const previous = overrides.get(p.userId);
  overrides.set(p.userId, { ...previous, ...changes });
  return () => (previous ? overrides.set(p.userId, previous) : overrides.delete(p.userId));
}

/** Run fn with p changed, then undo the change even if fn throws. */
async function withPrincipal(p, changes, fn) {
  const restore = overridePrincipal(p, changes);
  try {
    return await fn();
  } finally {
    restore();
  }
}

const ADMIN_A = principals[1];
const BOX_A = principals[2];
const PLATFORM = principals[3];
const ADMIN_B = principals[4];
const MGR_A = principals[5];
const SITE_A = principals[6];
const HR_A = principals[11];

async function loadPrincipal(claims) {
  const p = principals[claims.userId];
  if (!p || p.tenantId !== claims.tenantId) throw new UnauthenticatedError();
  const changes = overrides.get(p.userId);
  return changes ? { ...p, ...changes } : p;
}

const bearer = (p) =>
  `Bearer ${tokens.signAccess({ userId: p.userId, tenantId: p.tenantId, typ: 'staff', aud: 'staff', tokenVersion: 0 }).token}`;

/** A69: assert the status of a refused request and return its error body ({ code, details }). */
function refused(res, status) {
  expect({ status: res.status, body: res.body }).toMatchObject({ status, body: { error: {} } });
  return res.body.error;
}

const generous = { limit: 100000 };
/** Where a stored path is on disk: PDFs in the private folder, images in the public one (N8). */
const diskPath = (env, rel) =>
  path.join(rel.endsWith('.pdf') ? env.UPLOAD_PRIVATE_ROOT : env.UPLOAD_ROOT, ...rel.split('/'));

/** Write a placeholder file at a stored path (records must name real files). */
function plantUpload(env, rel, data = 'stored') {
  const abs = diskPath(env, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
  return rel;
}

function makeApp(env = makeEnv(), limits = {}, deps = {}) {
  return createApp(env, {
    ...deps,
    tokens,
    loadPrincipal,
    limits: {
      global: generous,
      login: generous,
      refresh: generous,
      logout: generous,
      upload: generous,
      changePassword: generous,
      userWrites: generous,
      userProbes: generous,
      ...limits,
    },
  });
}

module.exports = {
  SAME_ORIGIN,
  plantUpload,
  diskPath,
  tokens,
  makeEnv,
  makeApp,
  bearer,
  refused,
  overridePrincipal,
  withPrincipal,
  ADMIN_A,
  BOX_A,
  MGR_A,
  SITE_A,
  HR_A,
  PLATFORM,
  ADMIN_B,
  privateKey,
  publicKey,
};
