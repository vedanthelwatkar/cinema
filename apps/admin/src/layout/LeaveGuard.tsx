// Asks before unsaved edits are lost: on a move to another page inside the app (links, Back) and
// on closing or reloading the browser tab. Needs a data router (main.tsx).
import { useEffect } from 'react';
import { useBlocker } from 'react-router';
import { hasUnsaved, LEAVE_MESSAGE } from '../lib/unsaved';

export function LeaveGuard() {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => hasUnsaved() && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (window.confirm(LEAVE_MESSAGE)) blocker.proceed();
    else blocker.reset();
  }, [blocker]);
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      if (hasUnsaved()) e.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);
  return null;
}
