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

let exit;
let server;
beforeEach(() => {
  jest.clearAllMocks();
  server = new EventEmitter();
  startServer.mockReturnValue(server);
  exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
});
afterEach(() => exit.mockRestore());

const env = { NODE_ENV: 'production' };
const service = (over = {}) => ({ name: 'x', loadConfig: () => env, createApp: () => 'app', ...over });

test('config → pools → app → strict database check in production → listen; closes the pools last', async () => {
  const order = [];
  mockDb.closeDb.mockImplementation(async () => order.push('closeDb'));
  await bootService(
    service({
      beforeApp: () => order.push('beforeApp'),
      onShutdown: async (app) => order.push(`stop ${app}`),
    }),
  );
  expect(mockDb.initDb).toHaveBeenCalledWith(env, { logger: mockLogger });
  expect(mockDb.assertDatabase).toHaveBeenCalledWith({ strict: true });
  await startServer.mock.calls[0][0].onShutdown();
  expect(order).toEqual(['beforeApp', 'stop app', 'closeDb']);
  expect(exit).not.toHaveBeenCalled();
});

test('the jobs start once it listens; stopping waits for the one that runs, before the pools close (D127)', async () => {
  const order = [];
  let finish;
  const run = jest.fn(() => new Promise((r) => (finish = r)).then(() => order.push('job ended')));
  mockDb.closeDb.mockImplementation(async () => order.push('closeDb'));
  await bootService(service({ jobs: [{ name: 'tidy', intervalMs: 1000, run }] }));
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
  await bootService(
    service({
      loadConfig: () => {
        throw new Error('DB_HOST is required');
      },
    }),
  );
  expect(err).toHaveBeenCalledWith('DB_HOST is required');
  err.mockRestore();
  expect(exit).toHaveBeenCalledWith(1);
  expect(mockDb.initDb).not.toHaveBeenCalled();
});

test('a refused database check exits 1 without listening', async () => {
  mockDb.assertDatabase.mockRejectedValueOnce(new Error('collation'));
  await bootService(service());
  expect(exit).toHaveBeenCalledWith(1);
  expect(startServer).not.toHaveBeenCalled();
});
