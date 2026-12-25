// Left navigation, grouped as in the mockups (docs/frontend.md). Visibility by permission is
// cosmetic only; every route is enforced by the server.
import type { Me } from './api/generated/backoffice';

export interface NavItem {
  key: string;
  label: string;
  path: string;
  /** shown when the user can read ANY of these modules */
  modules?: string[];
  platformOnly?: boolean;
}

export interface NavGroup {
  key: string;
  label: string;
  items: NavItem[];
}

export const NAV: NavGroup[] = [
  {
    key: 'dashboard',
    label: 'Dashboard',
    items: [{ key: 'dashboard', label: 'Dashboard', path: '/', modules: ['Dashboard'] }],
  },
  {
    key: 'movies',
    label: 'Movies',
    items: [
      { key: 'movies', label: 'Movies', path: '/movies', modules: ['Movies'] },
      { key: 'distributors', label: 'Distributors', path: '/movies/distributors', modules: ['Movies'] },
      { key: 'people', label: 'Cast & crew', path: '/movies/people', modules: ['Movies'] },
    ],
  },
  {
    key: 'shows',
    label: 'Shows',
    items: [{ key: 'schedules', label: 'Schedules', path: '/schedules', modules: ['Schedules'] }],
  },
  {
    key: 'ticketing',
    label: 'Ticketing',
    items: [
      { key: 'pricing', label: 'Pricing', path: '/pricing', modules: ['Pricing'] },
      { key: 'vouchers', label: 'Vouchers', path: '/vouchers', modules: ['Vouchers'] },
      { key: 'bookings', label: 'Bookings', path: '/bookings', modules: ['Bookings'] },
    ],
  },
  {
    key: 'tax',
    label: 'Tax Management',
    items: [
      { key: 'tax', label: 'Tax policies', path: '/tax', modules: ['Tax'] },
      { key: 'show-tax', label: 'Show tax', path: '/tax/show-tax', modules: ['Tax'] },
      { key: 'tax-simulator', label: 'Tax simulator', path: '/tax/simulator', modules: ['Tax'] },
    ],
  },
  {
    key: 'masters',
    label: 'Master Data',
    items: [
      { key: 'masters', label: 'Masters', path: '/masters', modules: ['Masters'] },
      { key: 'cinemas', label: 'Cinemas', path: '/cinemas', modules: ['Cinemas'] },
      { key: 'screens', label: 'Screens & layouts', path: '/screens', modules: ['Screens'] },
    ],
  },
  {
    key: 'inventory',
    label: 'Inventory / F&B',
    items: [
      { key: 'inventory', label: 'Inventory', path: '/inventory', modules: ['Inventory'] },
      { key: 'purchasing', label: 'Purchasing', path: '/purchasing', modules: ['Purchasing'] },
    ],
  },
  {
    key: 'partners',
    label: 'Partners',
    items: [{ key: 'partners', label: 'Partners', path: '/partners', modules: ['Partners'] }],
  },
  {
    key: 'users',
    label: 'Users & Roles',
    items: [
      { key: 'users', label: 'Users', path: '/users', modules: ['Users'] },
      { key: 'roles', label: 'Roles', path: '/roles', modules: ['Roles'] },
    ],
  },
  {
    key: 'settings',
    label: 'Settings',
    items: [
      {
        key: 'payment-accounts',
        label: 'Payment accounts',
        path: '/settings/payment-accounts',
        modules: ['Settings'],
      },
      { key: 'settings', label: 'Settings', path: '/settings', modules: ['Settings'] },
    ],
  },
  {
    key: 'platform',
    label: 'Platform',
    items: [
      { key: 'tenants', label: 'Tenants', path: '/platform/tenants', platformOnly: true },
      { key: 'shared-lists', label: 'Shared lists', path: '/platform/masters', platformOnly: true },
    ],
  },
];

export function canSee(me: Pick<Me, 'isPlatformAdmin' | 'permissions'>, item: NavItem): boolean {
  if (item.platformOnly) return me.isPlatformAdmin;
  if (me.isPlatformAdmin) return false; // platform admins hold no tenant permissions
  return (item.modules ?? []).some((m) => (me.permissions[m] ?? []).includes('read'));
}

/** Groups with only the items the user may see; empty groups dropped. */
export function visibleNav(me: Pick<Me, 'isPlatformAdmin' | 'permissions'>): NavGroup[] {
  return NAV.map((g) => ({ ...g, items: g.items.filter((i) => canSee(me, i)) })).filter(
    (g) => g.items.length > 0,
  );
}
