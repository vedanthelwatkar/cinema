'use strict';
const express = require('express');
const request = require('supertest');
const Joi = require('joi');
const { validate, pinQuery } = require('../src/validate');
const { errorHandler } = require('../src/errorHandler');

function app(schemas) {
  const a = express();
  a.use(express.json());
  a.use(pinQuery());
  a.post('/items/:id', validate(schemas), (req, res) =>
    res.json({ params: req.params, query: req.query, body: req.body }),
  );
  a.use(errorHandler({ log: { info() {}, error() {} } }));
  return a;
}

describe('validate', () => {
  const schemas = {
    params: { id: Joi.number().integer().min(1).required() },
    query: { page: Joi.number().integer().min(1).default(1) },
    body: { name: Joi.string().max(5).required(), qty: Joi.number().integer().min(1).required() },
  };

  test('converts, applies defaults and strips unknown keys', async () => {
    const res = await request(app(schemas))
      .post('/items/7?evil=1')
      .send({ name: 'ab', qty: '3', TenantId: 99 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ params: { id: 7 }, query: { page: 1 }, body: { name: 'ab', qty: 3 } });
  });

  test('reports every error (abortEarly false) across parts', async () => {
    const res = await request(app(schemas)).post('/items/0?page=-1').send({ name: 'toolong' });
    expect(res.status).toBe(400);
    const paths = res.body.error.details.map((d) => d.path).sort();
    expect(paths).toEqual(['body.name', 'body.qty', 'params.id', 'query.page']);
  });

  test('rejects operator-injection objects where scalars are expected', async () => {
    const res = await request(app(schemas))
      .post('/items/1')
      .send({ name: { $gt: '' }, qty: 1 });
    expect(res.status).toBe(400);
  });

  test('unknown part name fails at mount time', () => {
    expect(() => validate({ headers: {} })).toThrow(/unknown part/);
  });
});
