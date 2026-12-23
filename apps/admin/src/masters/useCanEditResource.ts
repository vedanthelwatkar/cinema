import { useAuth } from '../auth/store';
import { useCan } from '../auth/useCan';
import type { MasterResource } from './resources';

/** Platform admins for a shared list; else the module's permission and, for a tenant-wide-only master (F10), access to every cinema. */
function useMay(resource: MasterResource, action: 'create' | 'edit', wideOnly?: boolean): boolean {
  const can = useCan(resource.module ?? 'Masters', action);
  const me = useAuth((s) => s.me);
  if (resource.platformOnly) return me === null || me.isPlatformAdmin;
  return can && (!wideOnly || me === null || me.tenantWide);
}

/** Whether to offer "New". Cosmetic: the server decides. */
export function useCanCreateResource(resource: MasterResource): boolean {
  return useMay(resource, 'create', resource.tenantWideOnly || resource.tenantWideCreate);
}

/** Whether to offer editing of a master. Cosmetic: the server decides. */
export function useCanEditResource(resource: MasterResource): boolean {
  return useMay(resource, 'edit', resource.tenantWideOnly);
}
