import { useAuth } from '../auth/store';
import { useCan } from '../auth/useCan';
import type { MasterResource } from './resources';

/** Whether to offer editing of a master: the module's edit permission and, for a tenant-wide-only
 * one (F10), access to every cinema. Cosmetic: the server decides. */
export function useCanEditResource(resource: MasterResource): boolean {
  const can = useCan(resource.module ?? 'Masters', 'edit');
  const me = useAuth((s) => s.me);
  return can && (!resource.tenantWideOnly || me === null || me.tenantWide);
}
