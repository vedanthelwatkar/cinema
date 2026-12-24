'use strict';
// GET /api/admin/address/pincodes/:pin — the client's address lists, read by any signed-in staff
// user like the other shared lists (D103).
const { routeTable, pageOf } = require('@cbp/common/http/routeTable');
const { createPincodes } = require('../services/pincodes.service');
const { pincodeAreas } = require('../validators/address.validators');

function addressTable(pincodes) {
  return routeTable({
    base: '/api/admin/address',
    tag: 'Address',
    routes: [
      {
        method: 'get',
        path: '/pincodes/:pin',
        perm: 'self',
        schema: pincodeAreas,
        operationId: 'listPincodeAreas',
        summary:
          'Reviewed areas of a PIN code with their state, district and, where known, city; empty when the PIN is unknown',
        response: pageOf('PincodeArea'),
        handler: (req) => pincodes.areas(req.params.pin, req.query),
      },
    ],
  });
}

const text = { type: 'string' };
const id = { type: 'integer' };
const optional = (schema) => ({ ...schema, nullable: true });
const properties = {
  id,
  name: text,
  villageName: optional(text),
  stateId: id,
  stateName: text,
  districtId: id,
  districtName: text,
  cityId: optional(id),
  cityName: optional(text),
};
const SCHEMAS = { PincodeArea: { type: 'object', required: Object.keys(properties), properties } };

function mountAddress(app, deps) {
  addressTable(createPincodes()).mount(app, deps);
}

/** OpenAPI from the same Joi schemas. */
const addressOpenApi = () => ({ paths: addressTable({}).openapi(), schemas: SCHEMAS });

module.exports = { mountAddress, addressOpenApi };
