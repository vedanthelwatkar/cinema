import { holds } from '../users/permissions';
import { useAuth } from './store';

/**
 * Whether to offer a control that needs this permission. Cosmetic: the server decides, so with no
 * signed-in user known (tests, first paint) everything is offered.
 */
export function useCan(module: string, action: 'read' | 'create' | 'edit' | 'delete'): boolean {
  const me = useAuth((s) => s.me);
  return me === null || holds(me.permissions, module, action);
}

/** useCan for records every cinema shares (roles, tax policies): also needs access to every cinema. */
export function useCanTenantWide(module: string, action: Parameters<typeof useCan>[1]): boolean {
  const can = useCan(module, action);
  const me = useAuth((s) => s.me);
  return can && (me === null || me.tenantWide);
}
