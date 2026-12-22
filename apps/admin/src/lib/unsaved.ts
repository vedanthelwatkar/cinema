// Which forms on screen hold edits that aren't saved yet. Kept outside React so a save can clear
// its mark and navigate in the same step. LeaveGuard asks before such edits are thrown away.
import { useEffect, useState } from 'react';

const open = new Set<object>();
export const hasUnsaved = (): boolean => open.size > 0;

export const LEAVE_MESSAGE = 'You have unsaved changes. Leave and lose them?';
/** Before closing a drawer or leaving a page: true when nothing is lost, or the user agrees. */
export const mayDiscard = (): boolean => !hasUnsaved() || window.confirm(LEAVE_MESSAGE);

export interface Unsaved {
  mark: () => void;
  clear: () => void;
}

/** One form's mark; it goes when the form leaves the screen. */
export function useUnsaved(): Unsaved {
  const [unsaved] = useState<Unsaved>(() => {
    const me = {};
    return { mark: () => void open.add(me), clear: () => void open.delete(me) };
  });
  useEffect(() => () => unsaved.clear(), [unsaved]);
  return unsaved;
}
