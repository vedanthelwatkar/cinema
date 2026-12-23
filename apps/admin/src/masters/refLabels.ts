// Labels of a reference list, for table cells and filters: one request per source, one map per
// loaded list (R23).
import { useQueries, useQuery } from '@tanstack/react-query';
import { objectKey } from '../lib/objectKey';
import type { Option, RefSource } from './fields';

/** Every row of a source (inactive ones marked). */
export function useAllOptions(source: RefSource | undefined) {
  return useQuery({
    // keyed by the source, not a column name: two lists may share a column name
    queryKey: ['ref-labels', source ? objectKey(source) : null],
    queryFn: () => source!.all!(),
    enabled: Boolean(source?.all),
    staleTime: 60_000,
  });
}

const labelMaps = new WeakMap<Option[], Map<unknown, string>>();
const EMPTY_LABELS = new Map<unknown, string>();
export function labelMap(data: Option[] | undefined): Map<unknown, string> {
  if (!data) return EMPTY_LABELS;
  let m = labelMaps.get(data);
  if (!m) {
    m = new Map(data.map((o) => [o.value, o.label]));
    labelMaps.set(data, m);
  }
  return m;
}

/** id → text for a cell; "—" when the list was refused or failed (a bare id tells nothing). */
export function useRefLabel(source: RefSource): (value: unknown) => string {
  const { data, isError } = useAllOptions(source);
  return (value) => (value == null ? '' : isError ? '—' : (labelMap(data).get(value) ?? `#${String(value)}`));
}

/**
 * The same for the columns of a list page whose source is too long to load (no `all`): one request
 * per source for the ids on the page, not one per cell. A page has at most 100 rows.
 */
export function usePageLabels(
  columns: { key: string; ref?: RefSource }[],
  rows: Record<string, unknown>[],
): (source: RefSource, value: unknown) => string {
  const sources = [...new Set(columns.flatMap((c) => (c.ref?.getMany ? [c.ref] : [])))];
  const idsOf = (source: RefSource) => [
    ...new Set(
      columns
        .filter((c) => c.ref === source)
        .flatMap((c) => rows.map((r) => r[c.key]))
        .filter((v): v is number => typeof v === 'number'),
    ),
  ];
  const found = useQueries({
    queries: sources.map((source) => {
      const ids = idsOf(source).sort((a, b) => a - b);
      return {
        queryKey: ['ref-page-labels', objectKey(source), ids],
        queryFn: () => source.getMany!(ids),
        enabled: ids.length > 0,
        staleTime: 60_000,
      };
    }),
  });
  return (source, value) => {
    if (value == null) return '';
    const r = found[sources.indexOf(source)];
    if (r?.isError) return '—';
    return r?.data ? (labelMap(r.data).get(value) ?? `#${String(value)}`) : '…';
  };
}
