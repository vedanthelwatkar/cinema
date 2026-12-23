'use strict';
// Joi schemas for /api/admin/users and /api/admin/roles (stripUnknown via validate()).
const Joi = require('joi');
const { listQuery } = require('@cbp/common/pagination');
const { MODULES, ACTIONS, USER_STATUS } = require('@cbp/common/constants');
const f = require('../masters/fields');

const idParam = { id: f.id().required() };
const ids = (max) => Joi.array().items(f.id()).max(max).unique().default([]);
// A6.8: the one sort allow-list per resource; the services import these.
const USER_SORT = Object.freeze({
  name: 'Name',
  email: 'Email',
  createdAt: 'CreatedAtUtc',
  lastLogin: 'LastLoginAtUtc',
  id: 'Id',
});
const ROLE_SORT = Object.freeze({ name: 'Name', createdAt: 'CreatedAtUtc', id: 'Id' });
const MAX_ROLES = 20;
const MAX_CINEMAS = 500;

const userFields = {
  email: f.email().required(),
  name: f.name(150).required(),
  mobile: f.phone().allow(null).empty('').default(null),
};

const users = {
  list: {
    query: {
      ...listQuery(USER_SORT, 'name'),
      q: Joi.string().trim().max(100).allow(''),
      status: Joi.string().valid(...Object.values(USER_STATUS)),
      roleId: f.id(),
      cinemaId: f.id(),
    },
  },
  get: { params: idParam },
  create: {
    body: {
      ...userFields,
      password: f.newPassword(),
      roleIds: ids(MAX_ROLES),
      cinemaIds: ids(MAX_CINEMAS),
    },
  },
  update: {
    params: idParam,
    body: {
      ...userFields,
      rowVersion: f.rowVersion(),
      // A2.1: needed when you change your own email (a stolen access token alone can't).
      currentPassword: Joi.string().max(200),
    },
  },
  toggle: { params: idParam, body: { rowVersion: f.rowVersion() } },
  setPassword: { params: idParam, body: { rowVersion: f.rowVersion(), newPassword: f.newPassword() } },
  roles: { params: idParam, body: { rowVersion: f.rowVersion(), roleIds: ids(MAX_ROLES).required() } },
  cinemas: { params: idParam, body: { rowVersion: f.rowVersion(), cinemaIds: ids(MAX_CINEMAS).required() } },
};

/** { Module: ['read','create','edit','delete'] }: known modules, unique actions; the others need read. */
const permissions = Joi.object(
  Object.fromEntries(
    Object.values(MODULES).map((mod) => [
      mod,
      Joi.array()
        .items(Joi.string().valid(...Object.values(ACTIONS)))
        .unique()
        .max(Object.keys(ACTIONS).length)
        .custom((v, h) => (v.length && !v.includes(ACTIONS.read) ? h.error('permissions.readRequired') : v))
        .messages({
          'permissions.readRequired': '{{#label}} must include read when create, edit or delete is granted',
        }),
    ]),
  ),
)
  .options({ stripUnknown: false })
  .default({})
  .description('module → actions, e.g. { "Screens": ["read", "edit"] }');

const roleName = Joi.string()
  .trim()
  .min(2)
  .max(50)
  .pattern(/^[a-z][a-z0-9_]*$/, 'lower_snake_case')
  .invalid('platform_admin')
  .required();

const roles = {
  list: {
    query: {
      ...listQuery(ROLE_SORT, 'name'),
      q: Joi.string().trim().max(50).allow(''),
      isSystem: Joi.boolean(),
    },
  },
  get: { params: idParam },
  create: { body: { name: roleName, permissions } },
  // Required: the grid replaces the old one, so leaving it out must not clear it.
  update: {
    params: idParam,
    body: { name: roleName, permissions: permissions.required(), rowVersion: f.rowVersion() },
  },
  remove: { params: idParam, query: { rowVersion: f.rowVersion() } },
};

module.exports = { users, roles, USER_SORT, ROLE_SORT, MAX_ROLES, MAX_CINEMAS };
