'use strict';
// Cinema seat rules (D83), each saved as a whole list compare-and-setting the cinema's RowVersion
// (like operating hours): seat channel rules (block a scope ONLINE or at the POS) and house-seat
// release rules (house seats back on sale N minutes before the show, by weekday and date range).
// Cinema scope applies through master.findById / touch (out of scope → 404). Screens must belong
// to the cinema; categories added must be active; a seat label must exist on that screen.
const { withTenant, getModels, Op, LOCK } = require('@cbp/db');
const { invalid } = require('@cbp/common/errors');
const { audit } = require('@cbp/common/audit');
const { isoDay } = require('@cbp/common/time');
const { LAYOUT_STATUS } = require('@cbp/common/constants');
const { rowVersionB64 } = require('../masters/createMasterService');

// ISO weekday 1 (Monday) … 7 (Sunday) ↔ bit 0 … bit 6 of DaysOfWeek.
const toMask = (days) => days.reduce((m, d) => m | (1 << (d - 1)), 0);
const fromMask = (mask) => [1, 2, 3, 4, 5, 6, 7].filter((d) => mask & (1 << (d - 1)));

const channelDto = (r) => ({
  screenId: r.ScreenId ?? null,
  seatCategoryId: r.SeatCategoryId ?? null,
  seatLabel: r.SeatLabel ?? null,
  blockFor: r.BlockFor,
  note: r.Note ?? null,
});
const channelOrder = (a, b) =>
  (a.screenId ?? 0) - (b.screenId ?? 0) ||
  (a.seatCategoryId ?? 0) - (b.seatCategoryId ?? 0) ||
  String(a.seatLabel ?? '').localeCompare(String(b.seatLabel ?? '')) ||
  a.blockFor.localeCompare(b.blockFor);

const releaseDto = (r) => ({
  screenId: r.ScreenId ?? null,
  releaseMinutesBeforeShow: r.ReleaseMinutesBeforeShow,
  daysOfWeek: fromMask(r.DaysOfWeek),
  fromDate: isoDay(r.FromDate),
  toDate: isoDay(r.ToDate),
  note: r.Note ?? null,
});
const releaseOrder = (a, b) =>
  (a.screenId ?? 0) - (b.screenId ?? 0) ||
  String(a.fromDate ?? '').localeCompare(String(b.fromDate ?? '')) ||
  b.releaseMinutesBeforeShow - a.releaseMinutesBeforeShow;

const detail = (i, field, message, type) => ({ path: `body.items.${i}.${field}`, message, type });

/** @param {ReturnType<import('../masters/createMasterService').createMasterService>} master */
function createCinemaSeatRules(master) {
  const m = () => getModels();

  /**
   * Screens named by the items belong to this cinema (one query; LOCK.HOLD like other refs).
   * Newly used screens must be active; ones the list already had may stay (like categories).
   */
  async function screenProblems(ctx, cinemaId, items, before) {
    const ids = [...new Set(items.map((i) => i.screenId).filter((v) => v !== null))];
    if (!ids.length) return [];
    const rows = await m().Screen.findAll({
      where: withTenant(ctx, { Id: { [Op.in]: ids }, CinemaId: cinemaId }),
      attributes: ['Id', 'IsActive'],
      ...LOCK.HOLD,
    });
    const active = new Map(rows.map((r) => [r.Id, Boolean(r.IsActive)]));
    const had = new Set(before.map((b) => b.screenId));
    return items.flatMap((it, i) => {
      if (it.screenId === null) return [];
      if (!active.has(it.screenId))
        return [detail(i, 'screenId', 'is not a screen of this cinema', 'ref.invalid')];
      if (!active.get(it.screenId) && !had.has(it.screenId))
        return [detail(i, 'screenId', 'is inactive', 'ref.inactive')];
      return [];
    });
  }

  // ---- seat channel rules ---------------------------------------------------------------------

  async function loadChannel(ctx, cinemaId) {
    const rows = await m().SeatChannelRule.findAll({
      where: withTenant(ctx, { CinemaId: cinemaId }),
      attributes: ['ScreenId', 'SeatCategoryId', 'SeatLabel', 'BlockFor', 'Note'],
    });
    return rows.map(channelDto).sort(channelOrder);
  }

  function getChannelRules(ctx, cinemaId) {
    return master.read(ctx, async () => {
      const cinema = await master.findById(ctx, cinemaId, ['Id', 'RowVersion']);
      return { items: await loadChannel(ctx, cinemaId), rowVersion: rowVersionB64(cinema) };
    });
  }

  async function channelProblems(ctx, cinemaId, items, before) {
    const details = await screenProblems(ctx, cinemaId, items, before);
    // Categories: newly referenced ones must be active in the tenant (ones already used stay).
    const had = new Set(before.map((b) => b.seatCategoryId));
    const catIds = [...new Set(items.map((i) => i.seatCategoryId).filter((v) => v !== null && !had.has(v)))];
    if (catIds.length) {
      const cats = await m().SeatCategory.findAll({
        where: withTenant(ctx, { Id: { [Op.in]: catIds }, IsActive: true }),
        attributes: ['Id'],
        ...LOCK.HOLD,
      });
      const ok = new Set(cats.map((c) => c.Id));
      items.forEach((it, i) => {
        if (catIds.includes(it.seatCategoryId) && !ok.has(it.seatCategoryId))
          details.push(detail(i, 'seatCategoryId', 'does not exist or is inactive', 'ref.invalid'));
      });
    }
    // Seat labels added by this save must name a seat of a published layout still in use or
    // scheduled (a label only in a draft may never exist); ones already in the list may stay.
    // No lock: a published version's seats never change.
    // Only on screens that passed the check above: a screen outside this cinema (maybe outside
    // the user's scope) must not reveal which seat labels it has.
    const badScreen = new Set(details.map((d) => d.path));
    const hadSeat = new Set(before.map((b) => `${b.screenId}|${b.seatLabel}`));
    const seatItems = items.filter(
      (it, i) =>
        it.seatLabel !== null &&
        !badScreen.has(`body.items.${i}.screenId`) &&
        !hadSeat.has(`${it.screenId}|${it.seatLabel}`),
    );
    if (seatItems.length) {
      const layouts = await m().ScreenLayout.findAll({
        where: withTenant(ctx, {
          ScreenId: { [Op.in]: [...new Set(seatItems.map((s) => s.screenId))] },
          Status: LAYOUT_STATUS.PUBLISHED,
          // one day of slack: the last date is cinema-local
          [Op.or]: [
            { EffectiveToDate: null },
            { EffectiveToDate: { [Op.gte]: isoDay(new Date(Date.now() - 86400000)) } },
          ],
        }),
        attributes: ['Id'],
      });
      const seats = await m().Seat.findAll({
        where: withTenant(ctx, {
          ScreenLayoutId: { [Op.in]: layouts.map((l) => l.Id).concat(-1) },
          Label: { [Op.in]: [...new Set(seatItems.map((s) => s.seatLabel))] },
        }),
        attributes: ['ScreenId', 'Label'],
      });
      const known = new Set(seats.map((s) => `${s.ScreenId}|${s.Label}`));
      const checked = new Set(seatItems);
      items.forEach((it, i) => {
        if (checked.has(it) && !known.has(`${it.screenId}|${it.seatLabel}`))
          details.push(detail(i, 'seatLabel', 'is not a seat of that screen', 'ref.invalid'));
      });
    }
    return details;
  }

  async function replaceChannelRules(ctx, cinemaId, { rowVersion, items }) {
    return master.write(ctx, 'seat-channel-rules', async () => {
      const newRowVersion = await master.touch(ctx, cinemaId, rowVersion);
      const before = await loadChannel(ctx, cinemaId);
      if (items.length) {
        const details = await channelProblems(ctx, cinemaId, items, before);
        if (details.length) throw invalid(details.slice(0, 100));
      }
      await m().SeatChannelRule.destroy({ where: withTenant(ctx, { CinemaId: cinemaId }) });
      const rows = items.map((it) => ({
        TenantId: ctx.tenantId,
        CinemaId: cinemaId,
        ScreenId: it.screenId,
        SeatCategoryId: it.seatCategoryId,
        SeatLabel: it.seatLabel,
        BlockFor: it.blockFor,
        Note: it.note,
        CreatedBy: ctx.userId,
        UpdatedBy: ctx.userId,
      }));
      if (rows.length) await m().SeatChannelRule.bulkCreate(rows);
      // A57: the rules as written, in load order: no re-read of the rows just inserted.
      const after = rows.map(channelDto).sort(channelOrder);
      await audit(ctx, {
        action: 'SEAT_CHANNEL_RULES_REPLACED',
        entity: 'Cinema',
        entityId: cinemaId,
        before: { items: before },
        after: { items: after },
      });
      return { items: after, rowVersion: newRowVersion };
    });
  }

  // ---- house-seat release rules ---------------------------------------------------------------

  async function loadRelease(ctx, cinemaId) {
    const rows = await m().HouseSeatReleaseRule.findAll({
      where: withTenant(ctx, { CinemaId: cinemaId }),
      attributes: ['ScreenId', 'ReleaseMinutesBeforeShow', 'DaysOfWeek', 'FromDate', 'ToDate', 'Note'],
    });
    return rows.map(releaseDto).sort(releaseOrder);
  }

  function getReleaseRules(ctx, cinemaId) {
    return master.read(ctx, async () => {
      const cinema = await master.findById(ctx, cinemaId, ['Id', 'RowVersion']);
      return { items: await loadRelease(ctx, cinemaId), rowVersion: rowVersionB64(cinema) };
    });
  }

  async function replaceReleaseRules(ctx, cinemaId, { rowVersion, items }) {
    return master.write(ctx, 'house-release-rules', async () => {
      const newRowVersion = await master.touch(ctx, cinemaId, rowVersion);
      const before = await loadRelease(ctx, cinemaId);
      const details = items.flatMap((it, i) =>
        it.fromDate !== null && it.toDate !== null && it.toDate < it.fromDate
          ? [detail(i, 'toDate', '"toDate" must be on or after "fromDate"', 'date.min')]
          : [],
      );
      if (items.length) details.push(...(await screenProblems(ctx, cinemaId, items, before)));
      if (details.length) throw invalid(details.slice(0, 100));
      await m().HouseSeatReleaseRule.destroy({ where: withTenant(ctx, { CinemaId: cinemaId }) });
      const rows = items.map((it) => ({
        TenantId: ctx.tenantId,
        CinemaId: cinemaId,
        ScreenId: it.screenId,
        ReleaseMinutesBeforeShow: it.releaseMinutesBeforeShow,
        DaysOfWeek: toMask(it.daysOfWeek),
        FromDate: it.fromDate,
        ToDate: it.toDate,
        Note: it.note,
        CreatedBy: ctx.userId,
        UpdatedBy: ctx.userId,
      }));
      if (rows.length) await m().HouseSeatReleaseRule.bulkCreate(rows);
      const after = rows.map(releaseDto).sort(releaseOrder);
      await audit(ctx, {
        action: 'HOUSE_RELEASE_RULES_REPLACED',
        entity: 'Cinema',
        entityId: cinemaId,
        before: { items: before },
        after: { items: after },
      });
      return { items: after, rowVersion: newRowVersion };
    });
  }

  return { getChannelRules, replaceChannelRules, getReleaseRules, replaceReleaseRules };
}

module.exports = { createCinemaSeatRules, toMask, fromMask };
