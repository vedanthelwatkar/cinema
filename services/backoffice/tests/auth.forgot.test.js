'use strict';
// A55 + A5.2: forgot-password work after the 202 is tracked, capped and drained on shutdown, and
// it runs without the request's signal (the client has its answer and may already be gone).
jest.mock('@cbp/db/system', () => ({
  findUserForPasswordReset: jest.fn(),
  createPasswordReset: jest.fn(async () => true),
}));
jest.mock('@cbp/common/logger', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
const system = require('@cbp/db/system');
const { logger } = require('@cbp/common/logger');
const { withRequestSignal, checkRequestSignal } = require('@cbp/db');
const { createAuthService, MAX_PENDING_RESETS } = require('../src/services/auth.service');
const { makeEnv } = require('./helpers');

const user = { Id: 7, TenantId: 10, Email: 'a@a.test', Name: 'A', Status: 'ACTIVE', TenantStatus: 'ACTIVE' };
const meta = { ip: '10.0.0.1', requestId: 'r1' };

test('at most MAX_PENDING_RESETS at once; same answer when dropped; drain waits for them', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  system.findUserForPasswordReset.mockImplementation(async () => {
    await gate;
    return user;
  });
  const svc = createAuthService({ tokens: {}, env: makeEnv() });
  for (let i = 0; i < MAX_PENDING_RESETS + 3; i += 1) {
    expect(await svc.forgotPassword({ email: 'a@a.test' }, meta)).toEqual({
      message: 'If the account exists, a reset link has been sent.',
    });
  }
  expect(svc.pendingResets()).toBe(MAX_PENDING_RESETS);
  expect(logger.warn).toHaveBeenCalledTimes(3);
  let drained = false;
  const d = svc.drain().then(() => (drained = true));
  await new Promise((r) => setImmediate(r));
  expect(drained).toBe(false); // still waiting on the queued work
  release();
  await d;
  expect(svc.pendingResets()).toBe(0);
  expect(system.createPasswordReset).toHaveBeenCalledTimes(MAX_PENDING_RESETS);
});

test('the queued work runs without the request signal (a closed client must not cancel it)', async () => {
  system.findUserForPasswordReset.mockResolvedValue(user);
  system.createPasswordReset.mockImplementation(async () => {
    checkRequestSignal(); // what a transaction does first
    return true;
  });
  const svc = createAuthService({ tokens: {}, env: makeEnv() });
  const gone = {
    check() {
      throw new Error('client gone');
    },
  };
  await withRequestSignal(gone, () => svc.forgotPassword({ email: 'a@a.test' }, meta));
  await svc.drain();
  expect(system.createPasswordReset).toHaveBeenCalledTimes(1);
  expect(logger.error).not.toHaveBeenCalled();
});
