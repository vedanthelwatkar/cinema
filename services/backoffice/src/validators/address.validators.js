'use strict';
const { listQuery } = require('@cbp/common/pagination');
const f = require('../masters/fields');

// Always by area name, so no ?sort=.
const { page, pageSize } = listQuery({ name: 'AreaName' }, 'name');

module.exports = {
  pincodeAreas: { params: { pin: f.pincode().required() }, query: { page, pageSize } },
};
