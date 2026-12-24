// Map the server's standard error body onto UI: 400 details → form fields, STALE_WRITE → reload
// prompt. The server owns every rule; the UI only shows what it says.
import { ApiError } from './http';

export interface FieldError {
  name: (string | number)[];
  errors: string[];
}

interface Detail {
  path?: unknown;
  message?: unknown;
}

/** "body.items.0.gstin" → ['items', 0, 'gstin']; non-body paths (params/query) are skipped. */
export function toFieldName(path: string): (string | number)[] | null {
  const parts = path.split('.');
  if (parts[0] !== 'body' || parts.length < 2) return null;
  return parts.slice(1).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
}

/** Field errors from a 400 VALIDATION_ERROR, grouped per field; [] for anything else. */
export function serverFieldErrors(err: unknown): FieldError[] {
  if (!(err instanceof ApiError) || err.status !== 400 || !Array.isArray(err.details)) return [];
  const byField = new Map<string, FieldError>();
  for (const d of err.details as Detail[]) {
    if (typeof d?.path !== 'string') continue;
    const name = toFieldName(d.path);
    if (!name) continue;
    const key = name.join('.');
    const entry = byField.get(key) ?? { name, errors: [] };
    entry.errors.push(typeof d.message === 'string' ? d.message : 'Invalid value');
    byField.set(key, entry);
  }
  return [...byField.values()];
}

/** Messages of a 400 about the request as a whole ("send this or that"), which belong to no field. */
export function wholeRequestErrors(err: unknown): string[] {
  if (!(err instanceof ApiError) || err.status !== 400 || !Array.isArray(err.details)) return [];
  return (err.details as Detail[])
    .filter((d) => d?.path === 'body' && typeof d.message === 'string')
    .map((d) => String(d.message));
}

/** For a request without a form: the 400 details in one line; anything else as describeError. */
export function problemText(err: unknown): string {
  if (err instanceof ApiError && err.status === 400 && Array.isArray(err.details) && err.details.length)
    return (err.details as Detail[])
      .map((d) => `${String(d.path).replace(/^body\.?/, '')} ${String(d.message)}`.trim())
      .join('; ');
  return describeError(err);
}

export const isStale = (err: unknown): boolean => err instanceof ApiError && err.code === 'STALE_WRITE';

export const STALE_MESSAGE =
  'Someone else changed this record while you were editing. Reload it to see their changes, then make yours again.';

/** One line for a toast: the server message, plus the request id support asks for. */
export function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'DUPLICATE') {
      const field = (err.details as { field?: string } | undefined)?.field;
      return field ? `This ${field} is already in use.` : err.message;
    }
    return err.requestId ? `${err.message} (ref ${err.requestId})` : err.message;
  }
  return err instanceof Error ? err.message : 'Something went wrong.';
}

/** For a 409 DUPLICATE: the field to mark on the form, if the server named one. */
export function duplicateField(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== 'DUPLICATE') return null;
  const field = (err.details as { field?: string } | undefined)?.field;
  return field && field !== 'unknown' ? field : null;
}
