'use strict';
// GST slabs split evenly (intra-state GST: SGST = CGST), each half at most 20% (the highest GST
// rate is 40%). The validator refuses the same; this is the backstop (docs/tax-engine.md).
const { addConstraint } = require('../src/migrationHelpers');

module.exports = {
  async up(queryInterface) {
    await addConstraint(
      queryInterface,
      'CK_TaxPolicyGstSlab_EvenSplit',
      'ALTER TABLE dbo.TaxPolicyGstSlab ADD CONSTRAINT CK_TaxPolicyGstSlab_EvenSplit CHECK (SgstBp = CgstBp AND CgstBp <= 2000);',
    );
  },

  async down() {
    // A check constraint only; nothing that holds data. Leave it in place.
  },
};
