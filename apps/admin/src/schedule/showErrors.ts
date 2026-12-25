// The refusals of the show routes in words, from an error of a request or from one item of a result list.
import type {
  CopyShowsResultItemsItemError,
  OpenShowsResultItemsItemError,
} from '../api/generated/backoffice';
import { ApiError } from '../api/http';
import { enumLabel } from '../lib/labels';
import { formatMoney } from '../lib/money';
import { formatDateTime } from '../lib/time';

export interface OverlapShow {
  id: number;
  movieTitle: string;
  startsAtUtc: string;
  endsAtUtc: string;
  cleaningMinutes: number;
}
interface Refusal {
  code: string;
  message: string;
  details?: unknown;
}
interface Details {
  reason?: string;
  column?: string;
  bookings?: number;
  shows?: OverlapShow[];
  problems?: { field: string; message: string }[];
  categories?: { seatCategoryId: number; name: string; pricePaise?: number; taxReason?: string }[];
}
const detailsOf = (e: Refusal) => (e.details ?? {}) as Details;

/** The shows in the way of a save the server refused, or null for any other error. */
export const overlapOf = (err: unknown): OverlapShow[] | null =>
  err instanceof ApiError && err.code === 'SHOW_OVERLAP' ? (detailsOf(err).shows ?? []) : null;

export const overlapText = (s: OverlapShow, timeZone: string): string =>
  `${s.movieTitle}: ${formatDateTime(s.startsAtUtc, timeZone)} to ${formatDateTime(s.endsAtUtc, timeZone)}, then ${String(s.cleaningMinutes)} minutes of cleaning`;

/** How many bookings stand in the way of cancelling a show, or null for any other error. */
export const bookingsOf = (err: unknown): number | null =>
  err instanceof ApiError && detailsOf(err).reason === 'HAS_BOOKINGS' ? (detailsOf(err).bookings ?? 0) : null;

/** Someone changed the show's status meanwhile: what is on screen no longer fits. */
export const statusChanged = (err: unknown): boolean =>
  err instanceof ApiError &&
  (err.code === 'SHOW_NOT_OPEN' || ['NOT_DRAFT', 'SHOW_CANCELLED'].includes(detailsOf(err).reason ?? ''));

export interface PriceProblem {
  seatCategoryId: number;
  name: string;
  text: string;
}

/** The seat categories whose price keeps a show from selling (PRICES_MISSING, TAX_REFUSED); [] otherwise. */
export function priceProblemsOf(e: unknown): PriceProblem[] {
  const refusal = e as Refusal | null;
  if (refusal?.code !== 'UNPROCESSABLE') return [];
  const { reason, column, categories = [] } = detailsOf(refusal);
  return categories.map((c) => ({
    seatCategoryId: c.seatCategoryId,
    name: c.name,
    text:
      reason === 'PRICES_MISSING'
        ? column === 'price3dPaise'
          ? 'Needs a 3D extra (0 for none)'
          : 'Needs a price above 0'
        : `No tax for ${formatMoney(c.pricePaise)}: ${enumLabel(c.taxReason ?? 'unknown').toLowerCase()}`,
  }));
}

/** "movieFormatId" and its message → "Film format is not a format of this film" */
function fieldText(field: string, message: string): string {
  const name = field
    .replace(/Id$/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/^movie\b/, 'film');
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ${message}`;
}

/** Why one show of a list was refused, in one text. */
export function refusalText(
  e: NonNullable<CopyShowsResultItemsItemError | OpenShowsResultItemsItemError>,
  timeZone: string,
): string {
  const prices = priceProblemsOf(e);
  if (prices.length) return `${e.message} ${prices.map((p) => `${p.name}: ${p.text}`).join('; ')}`;
  if (e.code === 'SHOW_OVERLAP')
    return `${e.message} ${(detailsOf(e).shows ?? []).map((s) => overlapText(s, timeZone)).join('; ')}`;
  if (e.code === 'VALIDATION_ERROR' && Array.isArray(e.details))
    return (e.details as { path?: string; message?: string }[])
      .map((d) => fieldText(String(d.path).replace(/^body\./, ''), String(d.message)))
      .join('; ');
  // the film or screen was changed since the draft was saved
  const { problems = [] } = detailsOf(e);
  if (problems.length) return `${e.message} ${problems.map((p) => fieldText(p.field, p.message)).join('; ')}`;
  return e.message;
}
