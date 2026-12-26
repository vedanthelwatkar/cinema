'use strict';
// Which booking emails a company sends, and what they look like (docs/backoffice.md → Booking emails, D143). They are
// queued and sent by the booking service's jobs; the switch is asked again right before an email is sent.
const { withTransaction, withTenant, getModels, LOCK, Op } = require('@cbp/db');
const { MESSAGE_KINDS } = require('@cbp/common/constants');
const { NotFoundError } = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { messages } = require('@cbp/booking-core');
const { assertTenantWide } = require('./tenantWide');

const listMessages = (ctx) =>
  withTransaction(ctx, async () => {
    const rows = await getModels().TenantSetting.findAll({
      where: withTenant(ctx, { Key: { [Op.in]: messages.SETTING_KEYS } }),
      attributes: ['Key', 'Value'],
    });
    const stored = new Map(rows.map((r) => [r.Key, r.Value]));
    return {
      items: Object.values(MESSAGE_KINDS).map((kind) => ({
        kind,
        enabled: messages.isOn(stored.get(messages.settingKeyOf(kind))),
      })),
    };
  });

/** Sets the switch to what was asked, so the same request twice changes nothing the second time. */
function updateMessage(ctx, kind, { enabled }) {
  assertTenantWide(ctx, 'Booking emails apply to the whole company');
  return withTransaction(ctx, async () => {
    const { Tenant, TenantSetting } = getModels();
    // One save at a time per company: a missing row can't be locked.
    await Tenant.findOne({ where: { Id: ctx.tenantId }, attributes: ['Id'], ...LOCK.UPDATE });
    const where = withTenant(ctx, { Key: messages.settingKeyOf(kind) });
    const row = await TenantSetting.findOne({ where, attributes: ['Id', 'Value'], ...LOCK.COMMITTED });
    if (messages.isOn(row?.Value) === enabled) return { kind, enabled };
    const Value = messages.valueOf(enabled);
    if (row)
      await TenantSetting.update(
        { Value, UpdatedBy: ctx.userId },
        { where, fields: ['Value', 'UpdatedBy', 'UpdatedAtUtc'] },
      );
    else await TenantSetting.create({ ...where, Value, CreatedBy: ctx.userId, UpdatedBy: ctx.userId });
    await audit(ctx, {
      action: enabled ? 'MESSAGE_SWITCHED_ON' : 'MESSAGE_SWITCHED_OFF',
      entity: 'messages',
      entityId: kind,
      before: { enabled: !enabled },
      after: { enabled },
    });
    return { kind, enabled };
  });
}

const dataUri = (png) => (png ? `data:image/png;base64,${png.toString('base64')}` : null);

/** The email with made-up values and one company's own name and logo. Nothing is sent. */
async function previewMessage(ctx, kind, { companyId }, { uploadRoot }) {
  const { company, tenant } = await withTransaction(ctx, async () => {
    const { Company, Tenant } = getModels();
    return {
      company: await Company.findOne({
        where: withTenant(ctx, companyId ? { Id: companyId } : {}),
        attributes: ['Id', 'Name', 'LogoPath'],
        order: [['Id', 'ASC']],
      }),
      tenant: await Tenant.findOne({ where: { Id: ctx.tenantId }, attributes: ['Name', 'SupportEmail'] }),
    };
  });
  if (companyId && !company) throw new NotFoundError();
  // Pictures are read and made outside the transaction.
  const data = messages.sampleOf(kind);
  const { subject, html } = messages.renderMessage(kind, {
    ...data,
    companyName: company?.Name ?? tenant.Name,
    supportEmail: tenant.SupportEmail,
    logoSrc: dataUri(await messages.logoPng(ctx.tenantId, uploadRoot, company?.LogoPath)),
    qrSrc: kind === MESSAGE_KINDS.BOOKING_CONFIRMED ? dataUri(await messages.qrPng(data.bookingCode)) : null,
  });
  return { subject, html };
}

module.exports = { listMessages, updateMessage, previewMessage };
