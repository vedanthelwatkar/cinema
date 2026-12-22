import { holds } from '../users/permissions';
import { useAuth } from './store';

/**
 * Whether to offer a control that needs this permission. Cosmetic: the server decides, so with no
 * signed-in user known (tests, first paint) everything is offered.
 */
export function useCan(module: string, action: 'read' | 'edit' | 'delete'): boolean {
  const me = useAuth((s) => s.me);
  return me === null || holds(me.permissions, module, action);
}
