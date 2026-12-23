'use strict';
const Joi = require('joi');
const f = require('../masters/fields');

const email = Joi.string().trim().lowercase().email({ tlds: false, allowUnicode: false }).max(254).required();

module.exports = {
  login: {
    body: {
      email,
      // Policy is checked at set/reset time; login only bounds the input.
      password: Joi.string().min(1).max(200).required(),
    },
  },
  refresh: { body: {} },
  logout: { body: {} },
  changePassword: {
    body: {
      currentPassword: Joi.string().min(1).max(200).required(),
      newPassword: f.newPassword(),
    },
  },
  me: { query: {} },
};
