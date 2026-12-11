'use strict';
// Shared OpenAPI components used by every service spec (scripts/gen-spec.js).
const CODES = require('../errors/codes');

// A6.5: the codes a response can carry (CLIENT_CLOSED is only logged, never sent).
const SENT_CODES = Object.values(CODES).filter((c) => c !== CODES.CLIENT_CLOSED);

module.exports = {
  securitySchemes: {
    bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
  },
  schemas: {
    ErrorBody: {
      type: 'object',
      required: ['error'],
      properties: {
        error: {
          type: 'object',
          required: ['code', 'message', 'requestId'],
          properties: {
            code: { type: 'string', enum: SENT_CODES },
            message: { type: 'string' },
            details: {
              description:
                'Field errors for VALIDATION_ERROR; otherwise an object, e.g. { reason } for CONFLICT, UNPROCESSABLE and SERVICE_BUSY, { field } for DUPLICATE (docs/api-conventions.md → Errors)',
            },
            requestId: { type: 'string' },
          },
        },
      },
    },
  },
  responses: {
    BadRequest: {
      description: 'Validation failed (VALIDATION_ERROR)',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorBody' } } },
    },
    Unauthenticated: {
      description: 'Missing or invalid credentials (UNAUTHENTICATED)',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorBody' } } },
    },
    Forbidden: {
      description: 'Not permitted (FORBIDDEN)',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorBody' } } },
    },
    NotFound: {
      description: 'Missing or another tenant’s resource (NOT_FOUND)',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorBody' } } },
    },
    Conflict: {
      description: 'State conflict',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorBody' } } },
    },
    TooManyRequests: {
      description: 'Rate limited (RATE_LIMITED)',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorBody' } } },
    },
  },
};
