// Seat categories of the tenant with their colours (designer paint + legend). Inactive ones are
// loaded too so seats of an older layout still show their colour; only active ones can be painted.
import { useQuery } from '@tanstack/react-query';
import { listSeatCategories } from '../api/generated/backoffice';
import type { SeatCategoryPage } from '../api/generated/backoffice';

export interface Category {
  id: number;
  name: string;
  colorHex: string;
  isActive: boolean;
}

const NONE: Category[] = [];

export function useCategories(): Category[] {
  const { data } = useQuery({
    queryKey: ['seat-categories', 'all'],
    queryFn: async () => {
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
  return data ?? NONE;
}
