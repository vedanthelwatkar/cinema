/**
 * The browser's name of an uploaded file, as the server accepts it: cut to what it keeps (150) and
 * without invisible characters. `fallback` when nothing is left.
 */
export function cleanFileName(name: string | undefined, fallback: string): string {
  const cleaned = [...(name ?? '')]
    .filter((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return (
        c >= 0x20 &&
        !(c >= 0x7f && c <= 0x9f) &&
        !(c >= 0x200b && c <= 0x200f) &&
        !(c >= 0x202a && c <= 0x202e) &&
        !(c >= 0x2066 && c <= 0x2069)
      );
    })
    .join('')
    .trim();
  return (cleaned || fallback).slice(0, 150);
}
