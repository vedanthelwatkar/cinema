// The whole of a small global list (languages, formats), for pickers that offer a part of it.
import { useQuery } from '@tanstack/react-query';
import { listAll } from './resources';

/** Active rows of a global master, plus any inactive ones already selected. */
export function useGlobalOptions(key: string, list: (p: { pageSize: number }) => Promise<{ data: unknown }>) {
  return useQuery({
    queryKey: [key, 'all'],
    staleTime: 60_000,
    // every page: small global lists, and inactive rows are needed to label old choices (A7.5)
    queryFn: () => listAll(list),
  });
}
