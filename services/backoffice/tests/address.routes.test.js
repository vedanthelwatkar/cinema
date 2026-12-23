'use strict';
// GET /api/admin/address/pincodes/:pin without a database: who may call it, what is validated and what
// reaches the query. The SQL itself: address.int.test.js.
const mockQuery = jest.fn();
jest.mock('@cbp/db', () => ({
  ...require('./fakeDb').createFakeDb({ Cinema: {} }),
  getSequelize: () => ({ query: mockQuery }),
}));

const request = require('supertest');
const { makeApp, bearer, BOX_A } = require('./helpers');

const app = makeApp();
const get = (path) =>
  request(app).get(`/api/admin/address/pincodes/${path}`).set('Authorization', bearer(BOX_A));

beforeEach(() => mockQuery.mockReset());

test('any signed-in staff user; 401 without a token', async () => {
  mockQuery.mockResolvedValueOnce([{ total: 51 }]).mockResolvedValueOnce([{ id: 1, name: 'Andheri' }]);
  const res = await get('400053?page=3&pageSize=25');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [{ id: 1, name: 'Andheri' }], page: 3, pageSize: 25, total: 51 });
  expect(mockQuery).toHaveBeenCalledTimes(2);
  expect(mockQuery.mock.calls[1][1].replacements).toEqual({ pin: '400053', offset: 50, limit: 25 });
  expect((await request(app).get('/api/admin/address/pincodes/400053')).status).toBe(401);
});

test.each(['000001', '40005', '4000531', '40005a', '400053?pageSize=101', '400053?page=0'])(
  '%s is 400 and never reaches the database',
  async (path) => {
    expect((await get(path)).status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  },
);
