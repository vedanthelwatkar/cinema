'use strict';
// /api/admin/settings — the company's own settings (module Settings), read and saved as a whole.
const { MODULES, ACTIONS } = require('@cbp/common/constants');
const { routeTable } = require('@cbp/common/http/routeTable');
const s = require('../services/settings.service');
const v = require('../validators/settings.validators');

const table = routeTable({
  base: '/api/admin/settings',
  tag: 'Settings',
  routes: [
    {
      method: 'get',
      path: '/',
      perm: [MODULES.Settings, ACTIONS.read],
      operationId: 'getSettings',
      summary: "The company's settings",
      response: 'CompanySettings',
      handler: (req) => s.getSettings(req.ctx),
    },
    {
      method: 'put',
      path: '/',
      perm: [MODULES.Settings, ACTIONS.edit],
      schema: v.update,
      operationId: 'updateSettings',
      summary: "Save the company's settings; head office only",
      response: 'CompanySettings',
      conflict: 'STALE_WRITE',
      handler: (req) => s.updateSettings(req.ctx, req.body),
    },
  ],
});

const whole = (description) => ({ type: 'integer', description });
const properties = {
  holdMinutes: whole('How long seats are held for a customer who has not paid; counts from the next hold'),
  maxSeatsPerBooking: whole('Online only; the box office has no such limit'),
  maxHeldSeatsPerAddress: whole('Seats that guests of one internet address may hold at once in one show'),
  businessDayStartHour: whole('0 to 23; the default of a new cinema, existing ones keep theirs'),
  rowVersion: { type: 'string' },
};
const SCHEMAS = { CompanySettings: { type: 'object', required: Object.keys(properties), properties } };

const mountSettings = (app, deps) => table.mount(app, deps);

/** OpenAPI from the same Joi schemas. */
const settingsOpenApi = () => ({ paths: table.openapi(), schemas: SCHEMAS });

module.exports = { mountSettings, settingsOpenApi };
