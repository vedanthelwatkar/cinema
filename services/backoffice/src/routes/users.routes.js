'use strict';
// /api/admin/users (module Users) and /api/admin/roles (module Roles). Routes and OpenAPI come
// from one table each (http/routeTable.js); rules live in services/users.service.js and
// services/roles.service.js (docs/backoffice.md → Tenant & users, D41).
const { MODULES, ACTIONS, USER_STATUS } = require('@cbp/common/constants');
const { routeTable, pageOf } = require('@cbp/common/http/routeTable');
const { createUsersService } = require('../services/users.service');
const { createRolesService } = require('../services/roles.service');
const v = require('../validators/users.validators');
const { userWriteLimiter, userProbeLimiter } = require('@cbp/common/rateLimiters');

const U = MODULES.Users;
const R = MODULES.Roles;
const { read, create, edit } = ACTIONS;

function userTable(service) {
  return routeTable({
    base: '/api/admin/users',
    tag: 'Users',
    routes: [
      {
        method: 'get',
        path: '/',
        perm: [U, read],
        schema: v.users.list,
        operationId: 'listUsers',
        summary:
          'Staff users, paginated; search name/email, filter status/role/cinema. Restricted staff see users of their cinemas',
        response: 'UserPage',
        handler: (req) => service.list(req.ctx, req.query),
      },
      {
        method: 'get',
        path: '/assignable-roles',
        perm: [U, [create, edit]],
        operationId: 'listAssignableRoles',
        summary: 'Roles the caller may grant (they hold every permission of the role)',
        response: 'RoleRefList',
        handler: (req) => service.assignableRoles(req.ctx),
      },
      {
        method: 'get',
        path: '/:id',
        perm: [U, read],
        schema: v.users.get,
        operationId: 'getUser',
        summary: 'A user with roles and assigned cinemas; another tenant or out of scope → 404',
        response: 'UserDetail',
        handler: (req) => service.get(req.ctx, req.params.id),
      },
      {
        method: 'post',
        path: '/',
        created: true,
        perm: [U, create],
        schema: v.users.create,
        operationId: 'createUser',
        limit: true,
        summary:
          'Create a user with a password, roles and cinemas; they can sign in at once. Email is unique platform-wide',
        response: 'UserDetail',
        conflict: 'DUPLICATE (email)',
        handler: (req) => service.create(req.ctx, req.body),
      },
      {
        method: 'put',
        path: '/:id',
        perm: [U, edit],
        schema: v.users.update,
        operationId: 'updateUser',
        limit: true,
        summary: 'Update name, email, mobile; send rowVersion',
        response: 'UserDetail',
        conflict: 'STALE_WRITE or DUPLICATE (email)',
        handler: (req) => service.update(req.ctx, req.params.id, req.body),
      },
      {
        method: 'post',
        path: '/:id/deactivate',
        perm: [U, edit],
        schema: v.users.toggle,
        operationId: 'deactivateUser',
        summary:
          'Deactivate and revoke every session in one transaction; never yourself; the last active tenant admin is refused (409 LAST_ADMIN)',
        response: 'UserDetail',
        conflict: 'STALE_WRITE or CONFLICT (LAST_ADMIN)',
        handler: (req) => service.setStatus(req.ctx, req.params.id, req.body, false),
      },
      {
        method: 'post',
        path: '/:id/activate',
        perm: [U, edit],
        schema: v.users.toggle,
        operationId: 'activateUser',
        summary: 'Reactivate a user; never yourself',
        response: 'UserDetail',
        conflict: 'STALE_WRITE',
        handler: (req) => service.setStatus(req.ctx, req.params.id, req.body, true),
      },
      {
        method: 'post',
        path: '/:id/reset-password',
        perm: [U, edit],
        schema: v.users.setPassword,
        limit: true,
        operationId: 'resetUserPassword',
        summary:
          'Set a new password for a user and end their sessions; not your own, not a tenant admin’s. Refused unless the caller holds every permission the user holds',
        response: 'UserDetail',
        conflict: 'STALE_WRITE',
        handler: (req) => service.setPassword(req.ctx, req.params.id, req.body),
      },
      {
        method: 'put',
        path: '/:id/roles',
        perm: [U, edit],
        schema: v.users.roles,
        operationId: 'replaceUserRoles',
        summary:
          "Replace the user's roles; not your own; only roles whose permissions you hold; never drops the last active tenant admin",
        response: 'UserDetail',
        conflict: 'STALE_WRITE or CONFLICT (LAST_ADMIN)',
        handler: (req) => service.replaceRoles(req.ctx, req.params.id, req.body),
      },
      {
        method: 'put',
        path: '/:id/cinemas',
        perm: [U, edit],
        schema: v.users.cinemas,
        operationId: 'replaceUserCinemas',
        summary:
          "Replace the user's cinemas (UserCinema); not your own; restricted staff assign only their cinemas",
        response: 'UserDetail',
        conflict: 'STALE_WRITE',
        handler: (req) => service.replaceCinemas(req.ctx, req.params.id, req.body),
      },
    ],
  });
}

function roleTable(service) {
  return routeTable({
    base: '/api/admin/roles',
    tag: 'Roles',
    routes: [
      {
        method: 'get',
        path: '/',
        perm: [R, read],
        schema: v.roles.list,
        operationId: 'listRoles',
        summary: 'Roles with their permission grid, paginated',
        response: 'RolePage',
        handler: (req) => service.list(req.ctx, req.query),
      },
      {
        method: 'get',
        path: '/:id',
        perm: [R, read],
        schema: v.roles.get,
        operationId: 'getRole',
        summary: 'A role with its permission grid',
        response: 'Role',
        handler: (req) => service.get(req.ctx, req.params.id),
      },
      {
        method: 'post',
        path: '/',
        created: true,
        perm: [R, create],
        schema: v.roles.create,
        operationId: 'createRole',
        summary: 'Create a custom role; only permissions you hold',
        response: 'Role',
        conflict: 'DUPLICATE (name)',
        handler: (req) => service.create(req.ctx, req.body),
      },
      {
        method: 'put',
        path: '/:id',
        perm: [R, edit],
        schema: v.roles.update,
        operationId: 'updateRole',
        summary: 'Replace a custom role (name + grid); system roles and roles you hold are refused (403)',
        response: 'Role',
        conflict: 'STALE_WRITE or DUPLICATE (name)',
        handler: (req) => service.update(req.ctx, req.params.id, req.body),
      },
      {
        method: 'delete',
        path: '/:id',
        status: 204,
        perm: [R, ACTIONS.delete],
        schema: v.roles.remove,
        operationId: 'deleteRole',
        summary: 'Delete a custom role nobody holds (409 IN_USE otherwise); rowVersion in the query',
        response: null,
        conflict: 'STALE_WRITE or CONFLICT (IN_USE)',
        handler: (req) => service.remove(req.ctx, req.params.id, req.query),
      },
    ],
  });
}

const str = { type: 'string' };
const nstr = { type: 'string', nullable: true };
const int = { type: 'integer' };
const roleRef = {
  type: 'object',
  required: ['id', 'name', 'isSystem'],
  properties: { id: int, name: str, isSystem: { type: 'boolean' } },
};
const permissionsSchema = {
  type: 'object',
  additionalProperties: { type: 'array', items: { type: 'string', enum: Object.values(ACTIONS) } },
};
const userProps = {
  id: int,
  email: str,
  name: str,
  mobile: nstr,
  status: { type: 'string', enum: Object.values(USER_STATUS) },
  lastLoginAtUtc: { ...nstr, format: 'date-time' },
  lockedUntilUtc: { ...nstr, format: 'date-time' },
  roles: { type: 'array', items: { $ref: '#/components/schemas/RoleRef' } },
  rowVersion: str,
  createdAtUtc: { type: 'string', format: 'date-time' },
  updatedAtUtc: { type: 'string', format: 'date-time' },
};
const SCHEMAS = {
  RoleRef: roleRef,
  RoleRefList: {
    type: 'object',
    required: ['items'],
    properties: { items: { type: 'array', items: { $ref: '#/components/schemas/RoleRef' } } },
  },
  User: { type: 'object', required: Object.keys(userProps), properties: userProps },
  UserDetail: {
    type: 'object',
    required: [...Object.keys(userProps), 'cinemaIds'],
    properties: { ...userProps, cinemaIds: { type: 'array', items: int } },
  },
  UserPage: pageOf('User'),
  Role: {
    type: 'object',
    required: ['id', 'name', 'isSystem', 'permissions', 'rowVersion', 'createdAtUtc', 'updatedAtUtc'],
    properties: {
      id: int,
      name: str,
      isSystem: { type: 'boolean' },
      permissions: permissionsSchema,
      rowVersion: str,
      createdAtUtc: { type: 'string', format: 'date-time' },
      updatedAtUtc: { type: 'string', format: 'date-time' },
    },
  },
  RolePage: pageOf('Role'),
};

function mountUsersAndRoles(app, { authenticate, tenantContext, env, limits = {}, throttle }) {
  userTable(createUsersService({ env, throttle })).mount(app, {
    authenticate,
    tenantContext,
    limiter: [userProbeLimiter(limits.userProbes), userWriteLimiter(limits.userWrites)],
  });
  roleTable(createRolesService()).mount(app, { authenticate, tenantContext });
}

/** OpenAPI for src/openapi.js (services are never called). */
function usersOpenApi() {
  return {
    paths: { ...userTable({}).openapi(), ...roleTable({}).openapi() },
    schemas: SCHEMAS,
  };
}

module.exports = { mountUsersAndRoles, usersOpenApi };
