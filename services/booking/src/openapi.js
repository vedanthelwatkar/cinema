'use strict';
// OpenAPI from the route tables, merged by scripts/gen-spec.js.
const {
  sessionsTable,
  showsTable,
  holdsTable,
  paymentsTable,
  bookingsTable,
  SCHEMAS,
} = require('./routes/booking.routes');

module.exports = () => ({
  paths: Object.assign(
    {},
    ...[sessionsTable, showsTable, holdsTable, paymentsTable, bookingsTable].map((table) =>
      table({}).openapi(),
    ),
  ),
  schemas: SCHEMAS,
});
