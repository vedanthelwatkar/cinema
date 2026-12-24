import { expect, test, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useAfterSave } from './afterSave';

test('a save refreshes pickers on screen and drops the ones that are not', async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const offScreen = [
    ['ref-options', 1, '', {}],
    ['ref-label', 1, 7],
    ['ref-page-labels', 1, [7]],
    ['assignable-roles'],
    ['cinema-zone', 7],
    ['pincode', '400001'],
  ];
  for (const key of offScreen) qc.setQueryData(key, 'old');
  qc.setQueryData(['cinemas', 'list'], 'old');
  qc.setQueryData(['movies', 'list'], 'kept');
  const labels = vi.fn(async () => 'fresh');
  const { result } = renderHook(
    () => {
      useQuery({ queryKey: ['ref-labels', 1], queryFn: labels, staleTime: 60_000 });
      return useAfterSave();
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    },
  );
  await waitFor(() => expect(labels).toHaveBeenCalledTimes(1));
  await result.current('cinemas');
  await waitFor(() => expect(labels).toHaveBeenCalledTimes(2));
  // an old time zone must not be shown even for a moment: a block would be saved at the wrong time
  for (const key of offScreen) expect(qc.getQueryData(key)).toBeUndefined();
  expect(qc.getQueryState(['cinemas', 'list'])!.isInvalidated).toBe(true);
  expect(qc.getQueryState(['movies', 'list'])!.isInvalidated).toBe(false);
});
