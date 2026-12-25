'use strict';
// R9: every service starts through startServer: request/header/keep-alive timeouts set, and
// SIGTERM/SIGINT close the server and the DB pool before exiting (in-flight requests finish).
const { EventEmitter } = require('node:events');
const http = require('node:http');
const express = require('express');
const { startServer } = require('../src/http/startServer');

const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };

// A70: no sleeps. `arrived` resolves when the handler runs, `exited` with the exit code.
function setup(handler, graceMs = 2000) {
  const app = express();
  let arrive;
  const arrived = new Promise((r) => (arrive = r));
  app.get('/slow', (req, res) => {
    arrive();
    handler(req, res);
  });
  const proc = new EventEmitter();
  let exit;
  const exited = new Promise((r) => (exit = r));
  proc.exit = jest.fn((code) => exit(code));
  const onShutdown = jest.fn(async () => {});
  const server = startServer({
    app,
    env: { PORT: 0, HTTP_REQUEST_TIMEOUT_MS: 30000 },
    logger,
    onShutdown,
    proc,
    graceMs,
  });
  return { server, proc, onShutdown, arrived, exited };
}

const listening = (server) => new Promise((r) => (server.listening ? r() : server.once('listening', r)));

test('timeouts: request from env, headers at most the request timeout, keep-alive above a proxy’s 60 s', async () => {
  const { server, proc } = setup((req, res) => res.end());
  await listening(server);
  expect(server.requestTimeout).toBe(30000);
  expect(server.headersTimeout).toBeLessThanOrEqual(30000);
  expect(server.keepAliveTimeout).toBe(65000);
  expect(server.headersTimeout).toBeGreaterThan(0);
  proc.emit('SIGTERM');
  await new Promise((r) => server.once('close', r));
});

test('D105: HOST decides the address it listens on', async () => {
  const start = async (env) => {
    const proc = new EventEmitter();
    const exited = new Promise((r) => (proc.exit = r));
    const server = startServer({
      app: express(),
      env: { PORT: 0, HTTP_REQUEST_TIMEOUT_MS: 30000, ...env },
      logger,
      proc,
    });
    await listening(server);
    const { address } = server.address();
    proc.emit('SIGTERM');
    await exited;
    return address;
  };
  expect(await start({ HOST: '127.0.0.1' })).toBe('127.0.0.1');
  expect(await start({})).not.toBe('127.0.0.1');
});

test('SIGTERM lets the in-flight request finish, then closes the DB and exits 0', async () => {
  let release;
  const { server, proc, onShutdown, arrived, exited } = setup((req, res) => {
    release = () => res.end('done');
  });
  await listening(server);
  const { port } = server.address();
  const body = new Promise((resolve) => {
    http.get({ port, path: '/slow', agent: false }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(b));
    });
  });
  await arrived;
  proc.emit('SIGTERM');
  proc.emit('SIGINT'); // a second signal doesn't start a second shutdown
  expect(proc.exit).not.toHaveBeenCalled();
  release();
  expect(await body).toBe('done');
  expect(await exited).toBe(0);
  expect(onShutdown).toHaveBeenCalledTimes(1);
  expect(proc.exit).toHaveBeenCalledTimes(1);
});

test('D87: a keep-alive socket that was busy at SIGTERM is closed once its answer is out', async () => {
  let release;
  const { server, proc, arrived, exited } = setup((req, res) => {
    release = () => res.end('done');
  }, 10000);
  await listening(server);
  const { port } = server.address();
  const agent = new http.Agent({ keepAlive: true });
  const answered = new Promise((resolve) => {
    http.get({ port, path: '/slow', agent }, (res) => res.resume().on('end', resolve));
  });
  await arrived;
  proc.emit('SIGTERM');
  release();
  await answered;
  expect(await exited).toBe(0); // long before the grace period or the 65 s keep-alive
  agent.destroy();
});

test('D87: a port that is already in use is logged and exits 1', async () => {
  const taken = http.createServer().listen(0);
  await new Promise((r) => taken.once('listening', r));
  const proc = new EventEmitter();
  const exited = new Promise((r) => (proc.exit = r));
  const { port } = taken.address();
  startServer({ app: express(), env: { PORT: port, HTTP_REQUEST_TIMEOUT_MS: 30000 }, logger, proc });
  expect(await exited).toBe(1);
  expect(logger.error).toHaveBeenCalledWith('could not listen', {
    port,
    err: expect.objectContaining({ code: 'EADDRINUSE' }),
  });
  await new Promise((r) => taken.close(r));
});

test('A71: a request still open after graceMs forces exit 1 without waiting for it', async () => {
  let res;
  const { server, proc, onShutdown, arrived, exited } = setup((req, r) => (res = r), 100);
  await listening(server);
  const { port } = server.address();
  const req = http.get({ port, path: '/slow', agent: false });
  req.on('error', () => {});
  await arrived;
  proc.emit('SIGTERM');
  expect(await exited).toBe(1);
  expect(onShutdown).not.toHaveBeenCalled();
  expect(logger.error).toHaveBeenCalledWith('shutdown grace period over; exiting with requests still open', {
    graceMs: 100,
  });
  res.end();
  req.destroy();
  await new Promise((r) => (server.listening ? server.once('close', r) : r()));
});

test('F7: a failed shutdown closes the DB like a normal one and exits 1, also when one is already running', async () => {
  const one = setup((req, res) => res.end());
  await listening(one.server);
  one.server.shutdown('uncaughtException', { failed: true });
  expect(one.proc.exitCode).toBe(1);
  expect(await one.exited).toBe(1);
  expect(one.onShutdown).toHaveBeenCalledTimes(1);

  const two = setup((req, res) => res.end());
  await listening(two.server);
  two.proc.emit('SIGTERM');
  two.server.shutdown('unhandledRejection', { failed: true });
  expect(await two.exited).toBe(1);
  expect(two.onShutdown).toHaveBeenCalledTimes(1);
});
