'use strict';
// Who sold a ticket, as it was at that moment (D123): a reprint after staff change the company still shows it right.
// The name is empty only on rows made before the confirm existed; the GSTIN also when the seller has none in that state.
const { columnExists, run } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    if (!(await columnExists(queryInterface, 'dbo.Booking', 'SellerLegalName')))
      await run(queryInterface, 'ALTER TABLE dbo.Booking ADD SellerLegalName NVARCHAR(150) NULL;');
    if (!(await columnExists(queryInterface, 'dbo.Booking', 'SellerGstin')))
      await run(queryInterface, 'ALTER TABLE dbo.Booking ADD SellerGstin CHAR(15) NULL;');
  },

  async down() {
    throw new Error('202612301090-booking-seller: down() refuses to drop columns that may hold data');
  },
};
