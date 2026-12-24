'use strict';
const Joi = require('joi');
const { toOpenApi: spec } = require('../src/http/joiOpenApi');

describe('toOpenApi states the same constraints as the validator (A3.5, A77)', () => {
  test('array min, exact length and unique', () => {
    expect(spec(Joi.array().items(Joi.number()).min(1).max(5).unique())).toMatchObject({
      minItems: 1,
      maxItems: 5,
      uniqueItems: true,
    });
    expect(spec(Joi.array().items(Joi.number()).length(3))).toMatchObject({ minItems: 3, maxItems: 3 });
  });
  test('string exact length', () => {
    expect(spec(Joi.string().length(2))).toMatchObject({ minLength: 2, maxLength: 2 });
  });
  test('positive, greater and less', () => {
    expect(spec(Joi.number().integer().positive())).toMatchObject({ type: 'integer', minimum: 1 });
    expect(spec(Joi.number().positive())).toMatchObject({ minimum: 0, exclusiveMinimum: true });
    expect(spec(Joi.number().greater(0).less(5))).toMatchObject({
      minimum: 0,
      exclusiveMinimum: true,
      maximum: 5,
      exclusiveMaximum: true,
    });
    expect(spec(Joi.number().integer().greater(0))).toMatchObject({ minimum: 1 });
  });
  test('negative, and a limit that points at another field is left out', () => {
    expect(spec(Joi.number().integer().negative())).toMatchObject({ maximum: -1 });
    expect(spec(Joi.number().min(Joi.ref('from')).max(9))).toEqual({ type: 'number', maximum: 9 });
  });
  test('text: length, pattern, email, address, choices and null', () => {
    expect(
      spec(
        Joi.string()
          .min(2)
          .max(9)
          .pattern(/^[a-z]+$/i),
      ),
    ).toEqual({
      type: 'string',
      minLength: 2,
      maxLength: 9,
      pattern: '^[a-z]+$',
    });
    expect(spec(Joi.string().email()).format).toBe('email');
    expect(spec(Joi.string().uri()).format).toBe('uri');
    expect(spec(Joi.string().valid('A', 'B').allow(null))).toMatchObject({
      enum: ['A', 'B'],
      nullable: true,
    });
  });
  test('objects: required keys and defaults, nested', () => {
    expect(
      spec(
        Joi.object({
          on: Joi.boolean().default(true),
          list: Joi.array(),
          at: Joi.object({ x: Joi.any() }).required(),
        }),
      ),
    ).toEqual({
      type: 'object',
      required: ['at'],
      properties: {
        on: { type: 'boolean', default: true },
        list: { type: 'array', items: {} },
        at: { type: 'object', properties: { x: {} } },
      },
    });
  });
});
