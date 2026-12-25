'use strict';
// A script that hashed a password (platform:create-admin) used to print its result and never exit.
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('a process waits for its running hash, then exits by itself', () => {
  const pool = path.join(__dirname, '..', 'src', 'auth', 'hashPool.js');
  const code = `const p = require(${JSON.stringify(pool)});
    p.hashOnPool('x', 4).then((h) => p.compareOnPool('x', h)).then((ok) => console.log('ok', ok));`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 20_000 });
  expect(r.stdout.trim()).toBe('ok true');
  expect(r.signal).toBeNull();
  expect(r.status).toBe(0);
}, 30_000);

describe('B18: a stopping or failing worker', () => {
  const { EventEmitter } = require('node:events');
  let pool;
  let made;
  beforeEach(() => {
    made = [];
    jest.resetModules();
    jest.doMock('node:worker_threads', () => ({
      Worker: class extends EventEmitter {
        constructor() {
          super();
          made.push(this);
        }
        ref() {}
        unref() {}
        postMessage(job) {
          this.job = job;
        }
        async terminate() {
          this.emit('exit', 1);
        }
      },
    }));
    pool = require('../src/auth/hashPool');
  });
  afterEach(() => jest.dontMock('node:worker_threads'));

  test('an error reported twice removes that worker only, never a healthy one', async () => {
    const first = pool.hashOnPool('a', 4);
    const second = pool.hashOnPool('b', 4);
    made[0].emit('error', new Error('boom'));
    made[0].emit('error', new Error('boom'));
    made[0].emit('exit', 1);
    await expect(first).rejects.toThrow('boom');
    expect(pool.poolStats()).toEqual({ workers: 1, queued: 0, busy: 1 });
    made[1].emit('message', { id: made[1].job.id, result: 'hash' });
    expect(await second).toBe('hash');
  });

  test('closing refuses the running and the waiting jobs instead of leaving them open', async () => {
    const jobs = ['a', 'b', 'c'].map((p) => pool.hashOnPool(p, 4)); // two threads: the third waits
    const settled = Promise.allSettled(jobs);
    await pool.closeHashPool();
    for (const r of await settled) expect(r.reason).toMatchObject({ status: 503, code: 'SERVICE_BUSY' });
    expect(pool.poolStats()).toEqual({ workers: 0, queued: 0, busy: 0 });
    // A late answer of a stopped worker doesn't put it back to work.
    made[0].emit('message', { id: made[0].job.id, result: 'late' });
    const next = pool.hashOnPool('d', 4);
    expect(made).toHaveLength(3);
    made[2].emit('message', { id: made[2].job.id, result: 'hash' });
    expect(await next).toBe('hash');
  });
});
