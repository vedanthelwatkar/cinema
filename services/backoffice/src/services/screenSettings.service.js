'use strict';
// Screen tabs saved as whole lists, compare-and-setting the screen's RowVersion (like company
// tabs, D37): supported movie formats (ScreenFormat) and online seat rules (OnlineSeatRule).
// Cinema scope applies through screens.findById / touch (out of scope → 404).
const { withTenant, getModels, Op, LOCK } = require('@cbp/db');
const { invalid } = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { addedInactive } = require('./addedRefs');
const { assertNoFutureShows } = require('./futureShows');
const { CHANNEL_TYPES, SHOW_STATUS } = require('@cbp/common/constants');
const { rowVersionB64 } = require('../masters/createMasterService');

/** @param {ReturnType<import('../masters/createMasterService').createMasterService>} screens */
function createScreenSettings(screens) {
  const m = () => getModels();

  // ---- formats ----------------------------------------------------------------------------------

  async function loadFormats(ctx, screenId) {
    const rows = await m().ScreenFormat.findAll({
      where: withTenant(ctx, { ScreenId: screenId }),
      attributes: ['MovieFormatId'],
      order: [['MovieFormatId', 'ASC']],
    });
    return rows.map((r) => r.MovieFormatId);
  }

  function getFormats(ctx, screenId) {
    return screens.read(ctx, async () => {
      const screen = await screens.findById(ctx, screenId, ['Id', 'RowVersion']);
      return { movieFormatIds: await loadFormats(ctx, screenId), rowVersion: rowVersionB64(screen) };
    });
  }

  async function replaceFormats(ctx, screenId, { rowVersion, movieFormatIds }) {
    return screens.write(ctx, 'formats', async () => {
      // Scope and rowVersion first (out of scope → 404 before anything is read).
      const newRowVersion = await screens.touch(ctx, screenId, rowVersion);
      const before = await loadFormats(ctx, screenId);
      // As for a film's formats (D111); a draft is checked again when it is opened.
      const removed = before.filter((id) => !movieFormatIds.includes(id));
      if (removed.length)
        await assertNoFutureShows(
          ctx,
          { ScreenId: screenId, MovieFormatId: { [Op.in]: removed } },
          'A format you took off this screen',
          { [Op.in]: [SHOW_STATUS.OPEN, SHOW_STATUS.CLOSED] },
        );
      // Global master: only active formats can be added; ones already on the screen stay.
      const details = await addedInactive(
        ctx,
        'MovieFormat',
        movieFormatIds.map((id) => ({ id })),
        'id',
        before,
        (i) => `body.movieFormatIds.${i}`,
      );
      if (details.length) throw invalid(details);
      await m().ScreenFormat.destroy({ where: withTenant(ctx, { ScreenId: screenId }) });
      if (movieFormatIds.length)
        await m().ScreenFormat.bulkCreate(
          movieFormatIds.map((MovieFormatId) => ({
            TenantId: ctx.tenantId,
            ScreenId: screenId,
            MovieFormatId,
            CreatedBy: ctx.userId,
          })),
        );
      await audit(ctx, {
        action: 'SCREEN_FORMATS_REPLACED',
        entity: 'Screen',
        entityId: screenId,
        before,
        after: movieFormatIds,
      });
      return { movieFormatIds: [...movieFormatIds].sort((a, b) => a - b), rowVersion: newRowVersion };
    });
  }

  // ---- online seat rules ------------------------------------------------------------------------

  const ruleDto = (r) => ({
    seatCategoryId: r.SeatCategoryId,
    salesChannelId: r.SalesChannelId,
    releaseMinutesBeforeShow: r.ReleaseMinutesBeforeShow ?? null,
    maxOnlinePercent: r.MaxOnlinePercent ?? null,
  });

  async function loadRules(ctx, screenId) {
    const rows = await m().OnlineSeatRule.findAll({
      where: withTenant(ctx, { ScreenId: screenId }),
      attributes: ['SeatCategoryId', 'SalesChannelId', 'ReleaseMinutesBeforeShow', 'MaxOnlinePercent'],
      order: [['SeatCategoryId', 'ASC']],
    });
    return rows
      .map(ruleDto)
      .sort((a, b) => a.seatCategoryId - b.seatCategoryId || a.salesChannelId - b.salesChannelId);
  }

  function getRules(ctx, screenId) {
    return screens.read(ctx, async () => {
      const screen = await screens.findById(ctx, screenId, ['Id', 'RowVersion']);
      return { items: await loadRules(ctx, screenId), rowVersion: rowVersionB64(screen) };
    });
  }

  /** Categories active in the tenant; channels active, ONLINE (rules are about online sales). */
  async function assertRuleRefs(ctx, items) {
    const catIds = [...new Set(items.map((i) => i.seatCategoryId))];
    const chIds = [...new Set(items.map((i) => i.salesChannelId))];
    // Sequential: a transaction owns one connection, which runs one query at a time (A32).
    const cats = await m().SeatCategory.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: catIds }, IsActive: true }),
      attributes: ['Id'],
      ...LOCK.HOLD,
    });
    const chans = await m().SalesChannel.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: chIds }, IsActive: true }),
      attributes: ['Id', 'ChannelType'],
      ...LOCK.HOLD,
    });
    const okCat = new Set(cats.map((c) => c.Id));
    const chan = new Map(chans.map((c) => [c.Id, c.ChannelType]));
    const details = [];
    items.forEach((it, i) => {
      if (!okCat.has(it.seatCategoryId))
        details.push({
          path: `body.items.${i}.seatCategoryId`,
          message: 'does not exist or is inactive',
          type: 'ref.invalid',
        });
      if (!chan.has(it.salesChannelId))
        details.push({
          path: `body.items.${i}.salesChannelId`,
          message: 'does not exist or is inactive',
          type: 'ref.invalid',
        });
      else if (chan.get(it.salesChannelId) !== CHANNEL_TYPES.ONLINE)
        details.push({
          path: `body.items.${i}.salesChannelId`,
          message: 'must be an online channel',
          type: 'channel.offline',
        });
    });
    if (details.length) throw invalid(details.slice(0, 100));
  }

  async function replaceRules(ctx, screenId, { rowVersion, items }) {
    return screens.write(ctx, 'online-rules', async () => {
      const newRowVersion = await screens.touch(ctx, screenId, rowVersion);
      const before = await loadRules(ctx, screenId);
      if (items.length) await assertRuleRefs(ctx, items);
      await m().OnlineSeatRule.destroy({ where: withTenant(ctx, { ScreenId: screenId }) });
      const rows = items.map((it) => ({
        TenantId: ctx.tenantId,
        ScreenId: screenId,
        SeatCategoryId: it.seatCategoryId,
        SalesChannelId: it.salesChannelId,
        ReleaseMinutesBeforeShow: it.releaseMinutesBeforeShow,
        MaxOnlinePercent: it.maxOnlinePercent,
        CreatedBy: ctx.userId,
        UpdatedBy: ctx.userId,
      }));
      if (rows.length) await m().OnlineSeatRule.bulkCreate(rows);
      // A57: the rules as written, in loadRules()'s order: no re-read of the rows just inserted.
      const after = rows
        .map(ruleDto)
        .sort((a, b) => a.seatCategoryId - b.seatCategoryId || a.salesChannelId - b.salesChannelId);
      await audit(ctx, {
        action: 'ONLINE_SEAT_RULES_REPLACED',
        entity: 'Screen',
        entityId: screenId,
        before,
        after,
      });
      return { items: after, rowVersion: newRowVersion };
    });
  }

  return { getFormats, replaceFormats, getRules, replaceRules };
}

module.exports = { createScreenSettings };
