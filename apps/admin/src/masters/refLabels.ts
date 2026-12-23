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

/** The same for a list too long to load (a source with no `all`): one request per value shown, cached. */
export function useRowLabels(source: RefSource, values: (string | number)[]): string[] {
  const found = useQueries({
    queries: values.map((v) => ({
      queryKey: ['ref-label', objectKey(source), v],
      queryFn: () => source.get!(v),
      staleTime: 60_000,
      retry: false,
    })),
  });
  return found.map((r) => (r.isError ? '—' : (r.data?.label ?? '…')));
}
