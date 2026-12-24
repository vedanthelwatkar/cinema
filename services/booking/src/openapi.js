'use strict';
// OpenAPI from the route tables, merged by scripts/gen-spec.js.
const { sessionsTable, showsTable, holdsTable, SCHEMAS } = require('./routes/booking.routes');

module.exports = () => ({
  paths: Object.assign({}, ...[sessionsTable, showsTable, holdsTable].map((table) => table({}).openapi())),
  schemas: SCHEMAS,
});
