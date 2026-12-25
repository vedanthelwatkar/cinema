'use strict';
// Shared wiring for backoffice integration tests (real SQL Server, app login, RLS on): an app
// with the real principal loader, a platform admin, and N fresh tenants with logged-in admins.
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { initDb, withSystemContext, getSequelize, QueryTypes } = require('@cbp/db');
const { testEnv } = require('../../../scripts/integration/migrator');
const { suffix } = require('../../../scripts/integration/fixtures');
const { createApp } = require('../src/app');
const { tokens, makeEnv } = require('./helpers');

const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
const generous = { limit: 100000 };
const PASSWORD = 'tenant admin passphrase';

const sql = (text, replacements = {}) =>
  getSequelize().query(text, { replacements, type: QueryTypes.SELECT });

/** Stands in for the client's tax procedure where a test only needs prices to be taxable: no tax at all. */
const NO_TAX = {
  hasTax: true,
  hasRebate: false,
  taxBreakup: async (ctx, { sellingPricePaise }) => ({
    grossPaise: sellingPricePaise,
    taxableBasePaise: sellingPricePaise,
    parts: [{ code: 'NET', amountPaise: sellingPricePaise }],
    rebatePaise: 0,
    receivablePaise: sellingPricePaise,
  }),
};

/**
 * @param {object} [extraEnv] e.g. the client procedures' names
 * @param {object} [deps] app dependencies, e.g. { procedures: NO_TAX }
 */
async function setup(tenantCount = 2, extraEnv = {}, deps = {}) {
  initDb(testEnv(), { logger });
  const env = makeEnv(extraEnv);
  const app = createApp(env, {
    ...deps,
    tokens,
    limits: {
      global: generous,
      login: generous,
      refresh: generous,
      logout: generous,
      upload: generous,
      changePassword: generous,
      userWrites: generous,
      userProbes: generous,
    },
  });
  const rootEmail = `root-${suffix()}@example.test`;
  await withSystemContext('test:platform-admin', () =>
    sql(
      `INSERT INTO dbo.[User] (TenantId, Email, PasswordHash, Name, IsPlatformAdmin) OUTPUT INSERTED.Id AS id VALUES (NULL, :e, :h, 'Root', 1)`,
      { e: rootEmail, h: bcrypt.hashSync('platform admin passphrase', 4) },
    ),
  );
  const login = async (email, password) => {
    const res = await request(app).post('/api/admin/auth/login').send({ email, password });
    if (res.status !== 200) throw new Error(`login ${email}: ${res.status}`);
    return `Bearer ${res.body.accessToken}`;
  };
  const platform = await login(rootEmail, 'platform admin passphrase');
  const tenants = [];
  for (let i = 0; i < tenantCount; i += 1) {
    const code = `m-${suffix()}`;
    const email = `admin-${code}@example.test`;
    const res = await request(app)
      .post('/api/admin/platform/tenants')
      .set('Authorization', platform)
      .send({ code, name: `Cinema ${code}`, admin: { email, name: 'Tenant Admin', password: PASSWORD } });
    if (res.status !== 201) throw new Error(`tenant create: ${res.status} ${JSON.stringify(res.body)}`);
    tenants.push({ id: res.body.id, code, adminId: res.body.admin.id, auth: await login(email, PASSWORD) });
  }
  return { app, env, platform, tenants, login, sql };
}

/**
 * A film that can be shown on the screens (one language, one format they all support), and the body of a
 * draft show of it ten days from now. A paid preview, so the release date doesn't matter.
 * @param {number[]} screenIds the first is the show's screen
 */
async function showableFilm(app, auth, screenIds, code) {
  const call = async (method, path, body) => {
    const res = await request(app)[method](`/api/admin${path}`).set('Authorization', auth).send(body);
    if (res.status > 299) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const [ref] = await sql(
    `SELECT (SELECT MIN(Id) FROM dbo.Language WHERE IsActive = 1) AS languageId,
            (SELECT MIN(Id) FROM dbo.Genre WHERE IsActive = 1) AS genreId,
            (SELECT MIN(Id) FROM dbo.MovieFormat WHERE IsActive = 1) AS movieFormatId,
            (SELECT MIN(Id) FROM dbo.CensorRating WHERE IsActive = 1) AS censorRatingId`,
  );
  const film = await call('post', '/movies', {
    code,
    title: `Film ${code}`,
    durationMinutes: 120,
    intervalMinutes: 15,
    censorRatingId: ref.censorRatingId,
    releaseDate: '2027-01-01',
    filmType: 'OTHERS',
  });
  await call('put', `/movies/${film.id}/classification`, {
    rowVersion: film.rowVersion,
    languageIds: [ref.languageId],
    genreIds: [ref.genreId],
    movieFormatIds: [ref.movieFormatId],
    soundFormatIds: [],
  });
  for (const id of screenIds) {
    const { rowVersion } = await call('get', `/screens/${id}`);
    await call('put', `/screens/${id}/formats`, { rowVersion, movieFormatIds: [ref.movieFormatId] });
  }
  return {
    screenId: screenIds[0],
    movieId: film.id,
    languageId: ref.languageId,
    movieFormatId: ref.movieFormatId,
    businessDate: new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10),
    time: '10:00',
    isPaidPreview: true,
  };
}

module.exports = { NO_TAX, setup, sql, showableFilm, logger, PASSWORD };
