'use strict';
// For the bookings screen of the back office (D141, services/backoffice/src/services/bookings.service.js): bookings by
// mobile number, refunds by status, and the payments that need attention. Indexes only: no data is touched, so
// down() may drop them.
const { createIndex, indexExists, run } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    await createIndex(
      queryInterface,
      'dbo.Booking',
      'IX_Booking_TenantId_CustomerMobile',
      'CREATE INDEX IX_Booking_TenantId_CustomerMobile ON dbo.Booking (TenantId, CustomerMobile) WHERE CustomerMobile IS NOT NULL;',
    );
    await createIndex(
      queryInterface,
      'dbo.Refund',
      'IX_Refund_TenantId_Status',
      'CREATE INDEX IX_Refund_TenantId_Status ON dbo.Refund (TenantId, Status, CreatedAtUtc);',
    );
    // Nearly empty: a row leaves it as soon as its payment is settled or answered.
    await createIndex(
      queryInterface,
      'dbo.Payment',
      'IX_Payment_TenantId_Attention',
      'CREATE INDEX IX_Payment_TenantId_Attention ON dbo.Payment (TenantId, CreatedAtUtc) WHERE NextCheckAtUtc IS NOT NULL AND FailedTries >= 5;',
    );
  },

  async down(queryInterface) {
    if (await indexExists(queryInterface, 'dbo.Booking', 'IX_Booking_TenantId_CustomerMobile'))
      await run(queryInterface, 'DROP INDEX IX_Booking_TenantId_CustomerMobile ON dbo.Booking;');
    if (await indexExists(queryInterface, 'dbo.Refund', 'IX_Refund_TenantId_Status'))
      await run(queryInterface, 'DROP INDEX IX_Refund_TenantId_Status ON dbo.Refund;');
    if (await indexExists(queryInterface, 'dbo.Payment', 'IX_Payment_TenantId_Attention'))
      await run(queryInterface, 'DROP INDEX IX_Payment_TenantId_Attention ON dbo.Payment;');
  },
};
