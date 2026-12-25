// The show form's values ↔ the request body. Prices keep their place in the list, so a server error on
// body.prices.1.pricePaise is the second row of the form.
import type {
  CreateShowBody,
  CreateShowBodySalesChannelsItem,
  ShowDetail,
  ShowPrice,
} from '../api/generated/backoffice';
import { ApiError } from '../api/http';
import type { Category } from '../screens/useCategories';
import type { CinemaClock } from './timeline';

export interface ShowFormValues {
  screenId?: number;
  movieId?: number;
  languageId?: number;
  movieFormatId?: number;
  soundFormatId?: number | null;
  businessDate?: string;
  time?: string;
  trailerMinutes?: number;
  intervalMinutes?: number | null;
  endCreditMinutes?: number | null;
  bookingOpensAtUtc?: string | null;
  bookingClosesMinutes?: number;
  isSpecialShow?: boolean;
  isPaidPreview?: boolean;
  remarks?: string | null;
  /** ids of the open channels; undefined = not touched */
  salesChannels?: number[];
  prices?: { pricePaise?: number | null; price3dPaise?: number | null }[];
}

export interface PriceRow {
  seatCategoryId: number;
  name: string;
}

/** Every active seat category, plus any the show has a price for. */
export function priceRows(categories: Category[], prices: ShowPrice[]): PriceRow[] {
  const priced = new Set(prices.map((p) => p.seatCategoryId));
  const listed = categories.filter((c) => c.isActive || priced.has(c.id));
  const known = new Set(listed.map((c) => c.id));
  return [
    ...listed.map((c) => ({ seatCategoryId: c.id, name: c.isActive ? c.name : `${c.name} (inactive)` })),
    ...prices
      .filter((p) => !known.has(p.seatCategoryId))
      .map((p) => ({ seatCategoryId: p.seatCategoryId, name: `#${String(p.seatCategoryId)}` })),
  ];
}

/** A new show starts with what is usual at the cinema. */
export const newShowValues = (
  businessDate: string,
  usual: Pick<CinemaClock, 'trailerMinutes' | 'bookingClosesMinutes'>,
  screenId?: number,
): ShowFormValues => ({
  screenId,
  businessDate,
  trailerMinutes: usual.trailerMinutes,
  bookingClosesMinutes: usual.bookingClosesMinutes,
  isSpecialShow: false,
  isPaidPreview: false,
});

/** What a show has copied from its film; empty for another film, whose own values then apply. */
export const filmValues = (show: ShowDetail | null, movieId: number | undefined): ShowFormValues => {
  const own = show && show.movieId === movieId ? show : null;
  return {
    languageId: own?.languageId,
    movieFormatId: own?.movieFormatId,
    soundFormatId: own?.soundFormatId ?? undefined,
    intervalMinutes: own?.intervalMinutes,
    endCreditMinutes: own?.endCreditMinutes ?? undefined,
    salesChannels: undefined,
  };
};

export function showValues(show: ShowDetail, rows: PriceRow[]): ShowFormValues {
  const prices = new Map(show.prices.map((p) => [p.seatCategoryId, p]));
  return {
    ...filmValues(show, show.movieId),
    screenId: show.screenId,
    movieId: show.movieId,
    businessDate: show.businessDate,
    time: show.time,
    trailerMinutes: show.trailerMinutes,
    bookingOpensAtUtc: show.bookingOpensAtUtc,
    bookingClosesMinutes: show.bookingClosesMinutes,
    isSpecialShow: show.isSpecialShow,
    isPaidPreview: show.isPaidPreview,
    remarks: show.remarks,
    prices: rows.map((r) => ({
      pricePaise: prices.get(r.seatCategoryId)?.pricePaise ?? null,
      price3dPaise: prices.get(r.seatCategoryId)?.price3dPaise ?? null,
    })),
  };
}

/**
 * @param rows     the price rows on screen, or null when the user may not change prices (left out = unchanged)
 * @param channels the channels to send, or undefined to leave them to the server
 * @param sameFilm the show keeps its film: emptied end credits are then "none", not "the film's own"
 */
export function toShowBody(
  v: ShowFormValues,
  o: { rows: PriceRow[] | null; channels: CreateShowBodySalesChannelsItem[] | undefined; sameFilm: boolean },
): CreateShowBody {
  return {
    screenId: v.screenId!,
    movieId: v.movieId!,
    languageId: v.languageId!,
    movieFormatId: v.movieFormatId!,
    soundFormatId: v.soundFormatId ?? null,
    businessDate: v.businessDate!,
    time: v.time!.slice(0, 5),
    trailerMinutes: v.trailerMinutes,
    intervalMinutes: v.intervalMinutes ?? undefined,
    endCreditMinutes: v.endCreditMinutes ?? (o.sameFilm ? null : undefined),
    bookingOpensAtUtc: v.bookingOpensAtUtc ?? null,
    bookingClosesMinutes: v.bookingClosesMinutes,
    isSpecialShow: v.isSpecialShow ?? false,
    isPaidPreview: v.isPaidPreview ?? false,
    remarks: v.remarks || null,
    ...(o.channels ? { salesChannels: o.channels } : {}),
    ...(o.rows
      ? {
          prices: o.rows.map((r, i) => ({
            seatCategoryId: r.seatCategoryId,
            pricePaise: v.prices?.[i]?.pricePaise ?? null,
            price3dPaise: v.prices?.[i]?.price3dPaise ?? null,
          })),
        }
      : {}),
  };
}

/**
 * Errors about a row's hidden id, moved to what the user sees: the channel list (naming the channel) or
 * the price box of the category.
 */
export function onVisibleFields(err: unknown, channelNames: string[]): unknown {
  if (!(err instanceof ApiError) || !Array.isArray(err.details)) return err;
  const details = (err.details as { path?: unknown; message?: unknown }[]).map((d) => {
    const path = String(d.path);
    const channel = /^body\.salesChannels\.(\d+)\b/.exec(path);
    if (channel) {
      const name = channelNames[Number(channel[1])] ?? '';
      const text = String(d.message);
      return { ...d, path: 'body.salesChannels', message: text.startsWith(name) ? text : `${name}: ${text}` };
    }
    return { ...d, path: path.replace(/^(body\.prices\.\d+)\.seatCategoryId$/, '$1.pricePaise') };
  });
  return new ApiError(err.status, {
    error: { code: err.code, message: err.message, details, requestId: err.requestId ?? '' },
  });
}
