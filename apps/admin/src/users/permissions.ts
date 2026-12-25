// Module × action grid for custom roles. The module list is checked against the generated
// request type, so a module added on the server fails the typecheck here until it is listed.
import type { CreateRoleBodyPermissions, RolePermissionsItem } from '../api/generated/backoffice';

export const MODULES = [
  'Dashboard',
  'Users',
  'Roles',
  'Masters',
  'Cinemas',
  'Screens',
  'Movies',
  'Schedules',
  'Pricing',
  'Tax',
  'Vouchers',
  'Bookings',
  'Refunds',
  'Customers',
  'Inventory',
  'Purchasing',
  'Reports',
  'Partners',
  'Settings',
] as const satisfies readonly (keyof CreateRoleBodyPermissions)[];

type Missing = Exclude<keyof CreateRoleBodyPermissions, (typeof MODULES)[number]>;
// Fails to compile when the server has a module this list lacks.
export const MODULES_COMPLETE: [Missing] extends [never] ? true : Missing = true;

export const ACTIONS: RolePermissionsItem[] = ['read', 'create', 'edit', 'delete'];

export type Grid = Record<string, RolePermissionsItem[]>;

/**
 * Toggle one cell. UX only (the server enforces the same): create/edit/delete pull in read, and
 * clearing read clears the module.
 */
export function toggle(grid: Grid, module: string, action: RolePermissionsItem, on: boolean): Grid {
  const cur = new Set(grid[module] ?? []);
  if (on) {
    cur.add(action);
    cur.add('read');
  } else if (action === 'read') cur.clear();
  else cur.delete(action);
  const next = { ...grid };
  if (cur.size) next[module] = ACTIONS.filter((a) => cur.has(a));
  else delete next[module];
  return next;
}

/** Toggle one action for several modules, by the same rules as one cell. */
export const toggleColumn = (
  grid: Grid,
  modules: readonly string[],
  action: RolePermissionsItem,
  on: boolean,
): Grid => modules.reduce((g, module) => toggle(g, module, action, on), grid);

/** Whether the signed-in user holds this permission (cosmetic: greys out what they can't grant). */
export const holds = (mine: Record<string, string[]> | undefined, module: string, action: string) =>
  Boolean(mine?.[module]?.includes(action));

/** Whether the signed-in user holds everything a role grants (no user known: yes, the server decides). */
export const withinMine = (mine: Record<string, string[]> | undefined, grid: Record<string, string[]>) =>
  mine === undefined ||
  Object.entries(grid).every(([module, actions]) => actions.every((a) => holds(mine, module, a)));
