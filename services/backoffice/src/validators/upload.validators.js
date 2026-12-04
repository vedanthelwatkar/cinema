'use strict';
const Joi = require('joi');
const { ENABLED_ENTITIES } = require('@cbp/common/upload');

module.exports = {
  upload: {
    params: {
      entity: Joi.string()
        .valid(...ENABLED_ENTITIES)
        .required(),
    },
  },
};
