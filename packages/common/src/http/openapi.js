'use strict';
// Shared OpenAPI components used by every service spec (scripts/gen-spec.js).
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
            code: { type: 'string' },
            message: { type: 'string' },
            details: {},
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
