// Seat categories of the tenant with their colours (designer paint + legend). Inactive ones are
// loaded too so seats of an older layout still show their colour; only active ones can be painted.
import { queryOptions, useQuery } from '@tanstack/react-query';
import { listSeatCategories } from '../api/generated/backoffice';
import type { SeatCategoryPage } from '../api/generated/backoffice';

export interface Category {
  id: number;
  name: string;
  colorHex: string;
  isActive: boolean;
}

const NONE: Category[] = [];

/** The query itself, for a page that must say when the list could not be loaded. */
export const categoryList = queryOptions({
  queryKey: ['seat-categories', 'all'],
  queryFn: async (): Promise<Category[]> => {
    const page = (await listSeatCategories({ pageSize: 100 })).data as SeatCategoryPage;
    return page.items.map((c) => ({
      id: c.id,
      name: c.name,
      colorHex: c.colorHex,
      isActive: c.isActive,
    }));
  },
  staleTime: 60_000,
});

export function useCategories(): Category[] {
  return useQuery(categoryList).data ?? NONE;
}
