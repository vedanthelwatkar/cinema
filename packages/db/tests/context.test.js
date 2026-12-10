'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { withTransaction, withSystemContext, afterCommit, activeScope } = require('../src/context');
const { namespace } = require('../src/cls');

describe('context guards (no database)', () => {
  test('withTransaction requires a positive integer tenant id', async () => {
    await expect(withTransaction({}, async () => 1)).rejects.toThrow(/ctx.tenantId/);
    await expect(withTransaction({ tenantId: '1' }, async () => 1)).rejects.toThrow(/ctx.tenantId/);
    await expect(withTransaction({ tenantId: 0 }, async () => 1)).rejects.toThrow(/ctx.tenantId/);
  });

  test('withSystemContext requires a reason', async () => {
    await expect(withSystemContext('', async () => 1)).rejects.toThrow(/reason/);
  });

  test('CLS adapter isolates concurrent async contexts', async () => {
    const seen = await Promise.all(
      [1, 2, 3].map((n) =>
        namespace.run(async () => {
          namespace.set('v', n);
          await new Promise((r) => setTimeout(r, 5 * (4 - n)));
          return namespace.get('v');
        }),
      ),
    );
    expect(seen).toEqual([1, 2, 3]);
    expect(namespace.get('v')).toBeUndefined();
  });
});

describe('D16: session context is set in exactly one file', () => {
  const NEEDLE = ['sp_set', 'session_context'].join('_');
  const packagesDir = path.resolve(__dirname, '..', '..');

  function walk(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'tests', 'dist', 'generated'].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (/\.(js|sql|ts|tsx)$/.test(e.name)) out.push(p);
    }
    return out;
  }

  test('only context.js (requests) and the migration Bypass helper call it', () => {
    const hits = walk(packagesDir).filter((f) => fs.readFileSync(f, 'utf8').toLowerCase().includes(NEEDLE));
    expect(hits.map((f) => path.relative(packagesDir, f)).sort()).toEqual([
      path.join('db', 'src', 'context.js'),
      path.join('db', 'src', 'migrationHelpers.js'),
    ]);
  });

  test('no root script calls it (A1.4)', () => {
    const scripts = path.resolve(packagesDir, '..', 'scripts');
    const hits = walk(scripts).filter((f) => fs.readFileSync(f, 'utf8').toLowerCase().includes(NEEDLE));
    expect(hits).toEqual([]);
  });

  test('no frontend contains it', () => {
    const apps = path.resolve(packagesDir, '..', 'apps');
    const hits = walk(apps).filter((f) => fs.readFileSync(f, 'utf8').toLowerCase().includes(NEEDLE));
    expect(hits).toEqual([]);
  });

  test('no service calls it either', () => {
    const services = path.resolve(packagesDir, '..', 'services');
    const hits = walk(services).filter((f) => fs.readFileSync(f, 'utf8').toLowerCase().includes(NEEDLE));
    expect(hits).toEqual([]);
  });
});

describe('clearing the context after fn (R1)', () => {
  const state = require('../src/state');
  let calls;
  let failClear;
  let closed;
  const logger = { info() {}, error: jest.fn(), warn() {} };

  beforeEach(() => {
    calls = 0;
    closed = 0;
    logger.error.mockClear();
    const t = { connection: { close: () => (closed += 1) }, finished: undefined };
    state.set(
      {
        // like Sequelize with CLS: the transaction is on the namespace while cb runs
        transaction: (cb) =>
          namespace.run(() => {
            namespace.set('transaction', t);
            return cb(t);
          }),
        // 1st call sets the context, the 2nd clears it.
        query: async () => {
          calls += 1;
          if (calls === 2 && failClear) throw new Error('clear failed (connection dead)');
        },
      },
      logger,
    );
  });
  afterAll(() => state.set(null, null));

  test('fn fails and clearing fails → the caller sees fn’s error (e.g. deadlock 1205), connection closed', async () => {
    failClear = true;
    const deadlock = Object.assign(new Error('deadlock victim'), { number: 1205 });
    await expect(
      withTransaction({ tenantId: 1 }, async () => {
        throw deadlock;
      }),
    ).rejects.toBe(deadlock);
    expect(closed).toBe(1);
    expect(logger.error).toHaveBeenCalled();
  });

  test('fn succeeds and clearing fails → the clear error (nothing commits with a context left)', async () => {
    failClear = true;
    await expect(withTransaction({ tenantId: 1 }, async () => 'ok')).rejects.toThrow(/clear failed/);
    expect(closed).toBe(1);
  });

  test('review: after-commit hooks run outside the request signal (a client gone at commit time still gets its cleanup)', async () => {
    failClear = false;
    const { withRequestSignal, checkRequestSignal } = require('../src/requestSignal');
    let gone = false;
    let ran = false;
    const signal = {
      check() {
        if (gone) throw new Error('client closed');
      },
    };
    await withRequestSignal(signal, () =>
      withTransaction({ tenantId: 1 }, async () => {
        await afterCommit(() => {
          checkRequestSignal();
          ran = true;
        });
        gone = true;
      }),
    );
    expect(ran).toBe(true);
  });

  test('A56: a routine bypass (host → tenant) logs at debug; others at info', async () => {
    failClear = false;
    logger.info = jest.fn();
    logger.debug = jest.fn();
    await withSystemContext('tenant:resolve-host', async () => 1, { level: 'debug' });
    expect(logger.debug).toHaveBeenCalledWith('rls bypass', { reason: 'tenant:resolve-host' });
    expect(logger.info).not.toHaveBeenCalled();
    await withSystemContext('job:purge', async () => 1);
    expect(logger.info).toHaveBeenCalledWith('rls bypass', { reason: 'job:purge' });
  });

  test('both succeed → fn’s result', async () => {
    failClear = false;
    await expect(withTransaction({ tenantId: 1 }, async () => 'ok')).resolves.toBe('ok');
    expect(closed).toBe(0);
  });

  test('afterCommit: runs after the outermost commit, outside its context; never after a rollback', async () => {
    failClear = false;
    const ran = [];
    await withTransaction({ tenantId: 1 }, async () => {
      await withTransaction({ tenantId: 1 }, async () => {
        await afterCommit(() => ran.push(['inner', Boolean(activeScope())]));
      });
      ran.push(['body done']);
    });
    expect(ran).toEqual([['body done'], ['inner', false]]);
    const lost = [];
    await expect(
      withTransaction({ tenantId: 1 }, async () => {
        await afterCommit(() => lost.push(1));
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(lost).toEqual([]);
    const now = [];
    await afterCommit(() => now.push(1));
    expect(now).toEqual([1]);
    logger.warn = jest.fn();
    await withTransaction({ tenantId: 1 }, async () => afterCommit(() => Promise.reject(new Error('gone'))));
    expect(logger.warn).toHaveBeenCalled();
  });
});
