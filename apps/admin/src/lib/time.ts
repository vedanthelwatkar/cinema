// Times arrive in UTC; staff read and enter them in the cinema's time zone (IANA name).
// Display only: the server stores and compares UTC.

function parts(utcMs: number, tz: string) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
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

/** Zone offset (ms, local − UTC) at a UTC instant. */
function offsetAt(utcMs: number, tz: string): number {
  const p = parts(utcMs, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(utcMs / 1000) * 1000;
}

/** "2026-12-24T18:30" read as wall time in `tz` → UTC ISO string. */
export function zonedToUtc(local: string, tz: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(local);
  if (!m) throw new Error(`Invalid local time: ${local}`);
  const [y, mo, d, h, mi] = m.slice(1, 6).map(Number) as [number, number, number, number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let utc = wall - offsetAt(wall, tz);
  utc = wall - offsetAt(utc, tz); // second pass settles DST edges
  return new Date(utc).toISOString();
}

const pad = (n: number) => String(n).padStart(2, '0');

/** UTC ISO → "24 Dec 2026, 18:30" in `tz`. */
export function formatDateTime(utc: string | null | undefined, tz: string): string {
  if (!utc) return '';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: tz,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(utc));
}

/** UTC ISO → "2026-12-24T18:30" wall time in `tz` (for inputs). */
export function utcToZoned(utc: string, tz: string): string {
  const p = parts(new Date(utc).getTime(), tz);
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}
