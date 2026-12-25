'use strict';
// The one boot sequence of every service (D87): a bad config or a refused database check stops the
// boot; the pools close last on shutdown.
const mockDb = {
  initDb: jest.fn(),
  closeDb: jest.fn(async () => {}),
  assertDatabase: jest.fn(async () => {}),
};
jest.mock('@cbp/db', () => mockDb);
const mockLogger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };
jest.mock('../src/logger', () => ({ configureLogger: () => mockLogger }));
jest.mock('../src/http/startServer', () => ({ startServer: jest.fn() }));

const { EventEmitter } = require('node:events');
const { startServer } = require('../src/http/startServer');
const { bootService } = require('../src/http/bootService');

let proc;
let server;
beforeEach(() => {
  jest.clearAllMocks();
  server = Object.assign(new EventEmitter(), { shutdown: jest.fn() });
  startServer.mockReturnValue(server);
  proc = Object.assign(new EventEmitter(), { exit: jest.fn() });
});

const env = { NODE_ENV: 'production' };
const service = (over = {}) => ({ name: 'x', loadConfig: () => env, createApp: () => 'app', ...over });
const boot = (over) => bootService(service(over), proc);

test('config → pools → app → strict database check in production → listen; closes the pools last', async () => {
  const order = [];
  mockDb.closeDb.mockImplementation(async () => order.push('closeDb'));
  await boot({
    beforeApp: () => order.push('beforeApp'),
    onShutdown: async (app) => order.push(`stop ${app}`),
  });
  expect(mockDb.initDb).toHaveBeenCalledWith(env, { logger: mockLogger });
  expect(mockDb.assertDatabase).toHaveBeenCalledWith({ strict: true });
  await startServer.mock.calls[0][0].onShutdown();
  expect(order).toEqual(['beforeApp', 'stop app', 'closeDb']);
  expect(proc.exit).not.toHaveBeenCalled();
});

test('the jobs start once it listens; stopping waits for the one that runs, before the pools close (D127)', async () => {
  const order = [];
  let finish;
  const run = jest.fn(() => new Promise((r) => (finish = r)).then(() => order.push('job ended')));
  mockDb.closeDb.mockImplementation(async () => order.push('closeDb'));
  await boot({ jobs: () => [{ name: 'tidy', intervalMs: 1000, run }] });
  expect(run).not.toHaveBeenCalled(); // the port may be taken
  server.emit('listening');
  await new Promise(setImmediate);
  expect(run).toHaveBeenCalledTimes(1);
  const stopped = startServer.mock.calls[0][0].onShutdown();
  await new Promise(setImmediate);
  expect(order).toEqual([]);
  finish();
  await stopped;
  expect(order).toEqual(['job ended', 'closeDb']);
});

test('a bad config exits 1 with the list of problems and opens nothing', async () => {
  const err = jest.spyOn(console, 'error').mockImplementation(() => {});
  await boot({
    loadConfig: () => {
      throw new Error('DB_HOST is required');
    },
  });
  expect(err).toHaveBeenCalledWith('DB_HOST is required');
  err.mockRestore();
  expect(proc.exit).toHaveBeenCalledWith(1);
  expect(mockDb.initDb).not.toHaveBeenCalled();
});

test('a refused database check exits 1 without listening', async () => {
  mockDb.assertDatabase.mockRejectedValueOnce(new Error('collation'));
  await boot();
  expect(proc.exit).toHaveBeenCalledWith(1);
  expect(startServer).not.toHaveBeenCalled();
});

test.each(['uncaughtException', 'unhandledRejection'])(
  'F7: %s is logged and stops the service as a failure; before it listens it just exits 1',
  async (kind) => {
    const err = new Error('boom');
    let started;
    mockDb.assertDatabase.mockImplementationOnce(() => new Promise((r) => (started = r)));
    const booting = boot();
    proc.emit(kind, err);
    expect(mockLogger.error).toHaveBeenCalledWith('fatal error, stopping', { kind, err });
    expect(proc.exit).toHaveBeenCalledWith(1);
    proc.exit.mockClear();
    started();
    await booting;
    expect(startServer.mock.calls[0][0].proc).toBe(proc);
    proc.emit(kind, err);
    expect(server.shutdown).toHaveBeenCalledWith(kind, { failed: true });
    expect(proc.exit).not.toHaveBeenCalled(); // the shutdown does, once the pools are closed
  },
);
