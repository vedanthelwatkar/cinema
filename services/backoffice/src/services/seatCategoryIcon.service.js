'use strict';
// Seat-category icon (scope v2, D80): one re-encoded WebP per category, stored in the database
// so POS, website and partners all show the same icon. Writes compare-and-set the category's
// RowVersion (sent as If-Match, since the multipart body carries only the file) and are audited.
const Joi = require('joi');
const { getModels, literal } = require('@cbp/db');
const { audit } = require('@cbp/common/audit');
const { NotFoundError, ValidationError } = require('@cbp/common/errors');
const { encodeIcon } = require('@cbp/common/upload');
const { assertTenantWide } = require('./tenantWide');

const IF_MATCH = Joi.string()
  .trim()
  .pattern(/^"?[A-Za-z0-9+/]{11}=?"?$/, 'row version')
  .required();

/** The category's rowVersion from If-Match (quotes optional), or a 400 naming the header. */
function rowVersionFrom(header) {
  const { error, value } = IF_MATCH.validate(header);
  if (error)
    throw new ValidationError('Request validation failed.', [
      { path: 'headers.if-match', message: 'must be the category rowVersion', type: 'any.required' },
    ]);
  return value.replace(/"/g, '');
}

/** The icon shows at every cinema, like the category itself (D105). */
const assertIconTenantWide = (ctx) => assertTenantWide(ctx, 'Seat categories belong to every cinema');

function createSeatCategoryIcon(master) {
  async function get(ctx, id) {
    return master.read(ctx, async () => {
      const row = await getModels().SeatCategory.findOne({
        where: master.baseWhere(ctx, { Id: id }),
        attributes: ['IconImage', 'IconSha256'],
      });
      if (!row || !row.IconImage) throw new NotFoundError();
      return { buffer: Buffer.from(row.IconImage), sha256: row.IconSha256 };
    });
  }

  async function set(ctx, id, ifMatch, file) {
    const rv = rowVersionFrom(ifMatch);
    if (!file)
      throw new ValidationError('Request validation failed.', [
        { path: 'body.file', message: 'is required', type: 'any.required' },
      ]);
    // Another tenant's or a missing category is a 404 before any image work (no CPU spent on it).
    await master.read(ctx, () => master.findById(ctx, id, ['Id']));
    assertIconTenantWide(ctx);
    // Decode and re-encode outside the write transaction: no locks are held while sharp works.
    const icon = await encodeIcon(file);
    return master.write(ctx, 'icon', async () => {
      const rowVersion = await master.touch(ctx, id, rv, { IconImage: icon.buffer, IconSha256: icon.sha256 });
      await audit(ctx, {
        action: 'SEAT_CATEGORY_ICON_SET',
        entity: 'SeatCategory',
        entityId: id,
        after: { iconSha256: icon.sha256, bytes: icon.buffer.length },
      });
      return { iconSha256: icon.sha256, rowVersion };
    });
  }

  async function remove(ctx, id, ifMatch) {
    const rv = rowVersionFrom(ifMatch);
    await master.read(ctx, () => master.findById(ctx, id, ['Id']));
    assertIconTenantWide(ctx);
    return master.write(ctx, 'icon', async () => {
      // A bound null would travel as NVARCHAR, which SQL Server won't convert to VARBINARY.
      const rowVersion = await master.touch(ctx, id, rv, { IconImage: literal('NULL'), IconSha256: null });
      await audit(ctx, { action: 'SEAT_CATEGORY_ICON_REMOVED', entity: 'SeatCategory', entityId: id });
      return { iconSha256: null, rowVersion };
    });
  }

  return { get, set, remove };
}

module.exports = { createSeatCategoryIcon, rowVersionFrom };
