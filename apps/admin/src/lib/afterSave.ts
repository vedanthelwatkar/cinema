// What every save refreshes. Pickers, list labels and a cinema's time zone are cached for minutes
// under their own keys, so a page that refreshed only its own list left the old names (and, for seat
// blocks, the old time zone) on the other screens.
import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';

/** Caches filled from other records' data: any save may have changed them. */
const REFERENCE_KEYS = [
  'ref-options',
  'ref-label',
  'ref-labels',
  'ref-page-labels',
  'assignable-roles',
  'cinema-zone',
  'company-gstins',
] as const;
/** Looked up for a PIN being typed: never fetched again under the open form, only next time. */
const PINCODE_KEY = 'pincode';

/**
 * `await afterSave('brands')` after a write: refreshes the lists cached under the given keys and every
 * reference cache. Done when the lists on screen are fresh; reference data loads in the background.
 */
export function useAfterSave() {
  const qc = useQueryClient();
  return useCallback(
    async (...keys: string[]): Promise<void> => {
      // Not on screen: dropped, so the next page never starts with the old value.
      for (const key of [...REFERENCE_KEYS, PINCODE_KEY])
        qc.removeQueries({ queryKey: [key], type: 'inactive' });
      for (const key of REFERENCE_KEYS) void qc.invalidateQueries({ queryKey: [key] });
      await Promise.all(keys.map((key) => qc.invalidateQueries({ queryKey: [key] })));
    },
    [qc],
  );
}
