'use strict';
// Guest sessions from start to use, and what the engine is asked for them, without a database.
const { randomUUID } = require('node:crypto');
const request = require('supertest');

const mockDb = { sessions: [], channel: { Id: 77 }, channelReads: 0 };
jest.mock('@cbp/db', () => ({
  ...jest.requireActual('@cbp/db'),
  withTransaction: jest.fn((ctx, fn) => fn()),
  getModels: () => ({
    SalesChannel: {
      findOne: async () => {
        mockDb.channelReads += 1;
        return mockDb.channel;
      },
    },
    GuestSession: {
      create: async (row) => {
        const session = { ...row, Id: mockDb.sessions.length + 1, PublicId: mockDb.nextId };
        mockDb.sessions.push(session);
        return session;
      },
    },
  }),
  getSequelize: () => ({
    query: async (sql, { bind }) =>
      mockDb.sessions.filter((s) => s.PublicId === bind.sessionId && s.TenantId === bind.tenantId),
  }),
}));

const { createBookingService } = require('../src/services/booking.service');
const { createApp } = require('../src/app');
const openapi = require('../src/openapi');
const { env, tokens } = require('./helpers');

const HOSTS = { 'one.test': 1, 'two.test': 2 };
const engine = { getHold: jest.fn(async () => ({ id: 'x' })) };
const app = createApp(env, { tokens, booking: engine, resolveHost: async (host) => HOSTS[host] ?? null });
const start = (host) => request(app).post('/api/booking/sessions').set('Host', host);
const read = (host, token) =>
  request(app)
    .get(`/api/booking/holds/${randomUUID()}`)
    .set('Host', host)
    .set('Authorization', `Bearer ${token}`);

beforeEach(() => {
  mockDb.sessions = [];
  mockDb.nextId = randomUUID();
  engine.getHold.mockClear();
});

test('a started session owns what it asks for, on its own company’s address only', async () => {
  const res = await start('one.test');
  expect(res.status).toBe(201);
  expect(mockDb.sessions[0]).toMatchObject({ TenantId: 1, IpHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(res.body.expiresAtUtc).toBe(mockDb.sessions[0].ExpiresAtUtc.toISOString());
  expect((await read('one.test', res.body.token)).status).toBe(200);
  expect(engine.getHold.mock.calls[0][0]).toMatchObject({ tenantId: 1, guestSessionId: 1, cinemaIds: null });
  expect((await read('two.test', res.body.token)).status).toBe(401);
});

test('a token whose session is gone is 401', async () => {
  const { token } = (await start('one.test')).body;
  mockDb.sessions = [];
  expect((await read('one.test', token)).status).toBe(401);
});

test('hold, more time and release go to the engine as the website, inside the answer’s transaction', async () => {
  const booking = {
    hold: jest.fn(async (ctx, seller, input, answer) => answer(async () => 'held')),
    extend: jest.fn(async () => 'longer'),
    release: jest.fn(async () => 'released'),
  };
  const service = createBookingService({ booking });
  const ctx = { tenantId: 1, guestSessionId: 4, cinemaIds: null };
  const seller = { side: 'ONLINE', salesChannelId: 77, guestSessionId: 4, cinemaIds: null };
  const answer = jest.fn((fn) => fn());
  mockDb.channelReads = 0;
  expect(await service.hold(ctx, { showId: 5, seatIds: [1] }, answer)).toBe('held');
  expect(await service.extend(ctx, 'H', answer)).toBe('longer');
  expect(await service.release(ctx, 'H', answer)).toBe('released');
  expect(booking.hold).toHaveBeenCalledWith(ctx, seller, { showId: 5, seatIds: [1] }, answer);
  expect(booking.extend).toHaveBeenCalledWith(ctx, seller, 'H');
  expect(booking.release).toHaveBeenCalledWith(ctx, seller, 'H');
  expect(answer).toHaveBeenCalledTimes(3);
  expect(mockDb.channelReads).toBe(1); // looked up once per company
});

test('a company without its website channel is a fault, not a refusal', async () => {
  mockDb.channel = null;
  const service = createBookingService({ booking: engine });
  await expect(service.getHold({ tenantId: 3, cinemaIds: null }, 'H')).rejects.toThrow(
    /no WEB sales channel/,
  );
  mockDb.channel = { Id: 77 };
});

test('the spec has every route, and writes on holds need an Idempotency-Key', () => {
  const { paths, schemas } = openapi();
  expect(Object.keys(paths)).toHaveLength(11);
  expect(paths['/api/booking/holds/{holdId}/extend'].post.parameters.map((p) => p.name)).toContain(
    'Idempotency-Key',
  );
  expect(paths['/api/booking/holds'].post.parameters[0].name).toBe('Idempotency-Key');
  expect(paths['/api/booking/holds/{holdId}'].delete.parameters.map((p) => p.name)).toContain(
    'Idempotency-Key',
  );
  for (const write of ['put', 'delete'])
    expect(paths['/api/booking/holds/{holdId}/voucher'][write].parameters.map((p) => p.name)).toContain(
      'Idempotency-Key',
    );
  expect(schemas.Hold.required).toContain('expiresAtUtc');
});
