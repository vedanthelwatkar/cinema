// List state (search, filters, page) lives in the URL so a view can be bookmarked, shared and
// walked with Back/Forward. One parser and one set of setters for every list page.
import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

/** A positive whole number from the URL, or null (a hand-edited "abc" or "1.5" is ignored; A90). */
export const positiveInt = (v: string | null): number | null => {
  const n = Number(v);
  return v !== null && Number.isInteger(n) && n > 0 ? n : null;
};

export const pageParams = (sp: URLSearchParams): { page: number; pageSize: number } => ({
  page: positiveInt(sp.get('page')) ?? 1,
  pageSize: Math.min(positiveInt(sp.get('pageSize')) ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
});

/**
 * Goes to the last real page when the loaded one is past the end (its last row was deactivated or
 * filtered out meanwhile, or an old link): the table would show an empty page.
 */
export function useLastRealPage(
  data: { page: number; pageSize: number; total: number } | undefined,
  goTo: (page: number) => void,
) {
  const last = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const pastEnd = data !== undefined && data.page > last;
  const latest = useRef(goTo);
  latest.current = goTo;
  useEffect(() => {
    if (pastEnd) latest.current(last);
  }, [pastEnd, last]);
}

export function useListParams() {
  const [sp, setSp] = useSearchParams();
  /** Set or clear one filter; a changed filter starts again at page 1. */
  const setParam = (k: string, v: string | null | undefined) => {
    const next = new URLSearchParams(sp);
    if (!v) next.delete(k);
    else next.set(k, v);
    next.delete('page');
    setSp(next);
  };
  /** Set or clear several at once; `keepPage` for what filters nothing (an open drawer). */
  const setParams = (values: Record<string, string | null>, keepPage = false) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(values)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    if (!keepPage) next.delete('page');
    setSp(next);
  };
  /** Table pagination props for a loaded page of the list. */
  const pagination = (data: { page: number; pageSize: number; total: number } | undefined) => ({
    current: data?.page ?? 1,
    pageSize: data?.pageSize ?? DEFAULT_PAGE_SIZE,
    total: data?.total ?? 0,
    showSizeChanger: true,
    pageSizeOptions: [DEFAULT_PAGE_SIZE, 50, MAX_PAGE_SIZE],
    onChange: (page: number, pageSize: number) => {
      const next = new URLSearchParams(sp);
      next.set('page', String(page));
      next.set('pageSize', String(pageSize));
      setSp(next);
    },
  });
  /** For useLastRealPage: replaces the URL, so Back doesn't return to the empty page. */
  const correctPage = (page: number) => {
    const next = new URLSearchParams(sp);
    next.set('page', String(page));
    setSp(next, { replace: true });
  };
  return { sp, setParam, setParams, pagination, correctPage };
}
