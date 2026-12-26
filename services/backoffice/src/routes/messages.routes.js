'use strict';
// /api/admin/messages — the emails customers get about their booking: which are sent, and a preview (module Settings).
const { MODULES, ACTIONS, MESSAGE_KINDS } = require('@cbp/common/constants');
const { routeTable } = require('@cbp/common/http/routeTable');
const s = require('../services/messages.service');
const v = require('../validators/messages.validators');

const table = (env) =>
  routeTable({
    base: '/api/admin/messages',
    tag: 'Messages',
    routes: [
      {
        method: 'get',
        path: '/',
        perm: [MODULES.Settings, ACTIONS.read],
        operationId: 'listMessages',
        summary: 'The kinds of booking email, and which of them are sent',
        response: 'BookingMessageList',
        handler: (req) => s.listMessages(req.ctx),
      },
      {
        method: 'put',
        path: '/:kind',
        perm: [MODULES.Settings, ACTIONS.edit],
        schema: v.update,
        operationId: 'updateMessage',
        summary: 'Switch a kind of booking email on or off; head office only',
        response: 'BookingMessage',
        handler: (req) => s.updateMessage(req.ctx, req.params.kind, req.body),
      },
      {
        method: 'get',
        path: '/:kind/preview',
        perm: [MODULES.Settings, ACTIONS.read],
        schema: v.preview,
        operationId: 'previewMessage',
        summary:
          'What the email looks like, with made-up values and the logo of one company; nothing is sent',
        response: 'BookingMessagePreview',
        handler: (req) =>
          s.previewMessage(req.ctx, req.params.kind, req.query, { uploadRoot: env.UPLOAD_ROOT }),
      },
    ],
  });

const object = (properties) => ({ type: 'object', required: Object.keys(properties), properties });
const SCHEMAS = {
  BookingMessage: object({
    kind: { type: 'string', enum: Object.values(MESSAGE_KINDS) },
    enabled: { type: 'boolean' },
  }),
  BookingMessageList: object({
    items: { type: 'array', items: { $ref: '#/components/schemas/BookingMessage' } },
  }),
  BookingMessagePreview: object({
    subject: { type: 'string' },
    html: { type: 'string', description: 'A whole HTML page; show it in a sandboxed frame' },
  }),
};

const mountMessages = (app, { env, ...deps }) => table(env).mount(app, deps);

/** OpenAPI from the same Joi schemas. */
const messagesOpenApi = () => ({ paths: table({}).openapi(), schemas: SCHEMAS });

module.exports = { mountMessages, messagesOpenApi };
