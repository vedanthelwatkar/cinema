// Times arrive in UTC; staff read and enter them in the cinema's time zone (IANA name).
// Display only: the server stores and compares UTC.

/** Zone for times that belong to no cinema (staff sign-ins, statutory tax dates). */
export const STAFF_TZ = 'Asia/Kolkata';

// Intl formatters are costly to build: one per zone, reused (R30).
const partsFormatters = new Map<string, Intl.DateTimeFormat>();
const displayFormatters = new Map<string, Intl.DateTimeFormat>();

function cached(map: Map<string, Intl.DateTimeFormat>, tz: string, make: () => Intl.DateTimeFormat) {
  let f = map.get(tz);
  if (!f) {
    f = make();
    map.set(tz, f);
  }
  return f;
}

function parts(utcMs: number, tz: string) {
  const f = cached(
    partsFormatters,
    tz,
    () =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
  );
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return {
    y: Number(p.year),
    mo: Number(p.month),
    d: Number(p.day),
    h: Number(p.hour),
    mi: Number(p.minute),
    s: Number(p.second),
  };
}

/** The wall clock in `tz` at a UTC instant, as if it were UTC (ms). */
function wallAt(utcMs: number, tz: string): number {
  const p = parts(utcMs, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) + (utcMs % 1000);
}

const HOUR = 3_600_000;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * "2026-12-24T18:30" read as wall time in `tz` → UTC ISO string. Throws on anything that isn't
 * a real calendar time. Around a DST change it follows the usual ("compatible") rule: a time
 * that happens twice is the earlier instant; a time skipped by the clock moving forward is
 * moved forward by the gap (02:30 in a 02:00→03:00 jump is 03:30).
 */
export function zonedToUtc(local: string, tz: string): string {
  const m = LOCAL.exec(local);
  if (!m) throw new Error(`Invalid local time: ${local}`);
  const [y, mo, d, h, mi, s] = m.slice(1).map((v) => Number(v ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(wall);
  if (
    h > 23 ||
    mi > 59 ||
    s > 59 ||
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d
  )
    throw new Error(`Invalid local time: ${local}`);

  // The zone's offset a day before and after this wall time; on an ordinary day both agree. Less than a day
  // would not get past a change in a zone 13 hours from UTC.
  const before = wallAt(wall - 24 * HOUR, tz) - (wall - 24 * HOUR);
  const after = wallAt(wall + 24 * HOUR, tz) - (wall + 24 * HOUR);
  const fits = [wall - before, wall - after].filter((u) => wallAt(u, tz) === wall).sort((a, b) => a - b);
  // Two fits: the time repeats (fall-back), take the earlier. None: it was skipped
  // (spring-forward), use the offset from before the jump, which lands after it.
  const utc = fits[0] ?? wall - before;
  return new Date(utc).toISOString();
}

/** Like zonedToUtc, but null instead of throwing (for inputs mid-edit). */
export function tryZonedToUtc(local: string, tz: string): string | null {
  try {
    return zonedToUtc(local, tz);
  } catch {
    return null;
  }
}

const pad = (n: number) => String(n).padStart(2, '0');

/** UTC ISO → "24 Dec 2026, 18:30" in `tz`. */
export function formatDateTime(utc: string | null | undefined, tz: string): string {
  if (!utc) return '';
  const date = new Date(utc);
  if (Number.isNaN(date.getTime())) return '';
  return cached(
    displayFormatters,
    tz,
    () =>
      new Intl.DateTimeFormat('en-IN', {
        timeZone: tz,
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }),
  ).format(date);
}

/** UTC ISO → "2026-12-24T18:30" wall time in `tz` (for inputs). */
export function utcToZoned(utc: string, tz: string): string {
  const p = parts(new Date(utc).getTime(), tz);
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}

/** Today's date (YYYY-MM-DD) on the wall calendar of `tz`. */
export const todayIn = (tz: string): string => utcToZoned(new Date().toISOString(), tz).slice(0, 10);
