'use strict';
// R9: every service starts through startServer: request/header/keep-alive timeouts set, and
// SIGTERM/SIGINT close the server and the DB pool before exiting (in-flight requests finish).
const { EventEmitter } = require('node:events');
const http = require('node:http');
const express = require('express');
const { startServer } = require('../src/http/startServer');

const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn() };

function setup(handler) {
  const app = express();
  app.get('/slow', handler);
  const proc = new EventEmitter();
  proc.exit = jest.fn();
  const onShutdown = jest.fn(async () => {});
  const server = startServer({
    app,
    env: { PORT: 0, HTTP_REQUEST_TIMEOUT_MS: 30000 },
    logger,
    onShutdown,
    proc,
    graceMs: 2000,
  });
  return { server, proc, onShutdown };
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

test('SIGTERM lets the in-flight request finish, then closes the DB and exits 0', async () => {
  let release;
  const { server, proc, onShutdown } = setup((req, res) => {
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
  await new Promise((r) => setTimeout(r, 50));
  proc.emit('SIGTERM');
  proc.emit('SIGINT'); // a second signal doesn't start a second shutdown
  expect(proc.exit).not.toHaveBeenCalled();
  release();
  expect(await body).toBe('done');
  await new Promise((r) => setTimeout(r, 50));
  expect(onShutdown).toHaveBeenCalledTimes(1);
  expect(proc.exit).toHaveBeenCalledWith(0);
});
