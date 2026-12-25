import { create } from 'zustand';
import type { Me } from '../api/generated/backoffice';
import {
  changePassword,
  getApiAdminAuthMe,
  postApiAdminAuthLogin,
  postApiAdminAuthLogout,
} from '../api/generated/backoffice';
import {
  ApiError,
  REFRESH_TIMEOUT_MS,
  refreshAccessToken,
  refreshSession,
  tokenStore,
  withRefreshLock,
} from '../api/http';
import { queryClient } from '../api/queryClient';

/** unreachable: the server didn't answer on page load, so whether the session is still good isn't known */
type Status = 'unknown' | 'authenticated' | 'anonymous' | 'unreachable';

/**
 * Set from the click on Sign out until the server has confirmed it, because until then the
 * refresh cookie is valid. This flag (not a token) survives F5 so the next page load signs out
 * first instead of refreshing into the previous user's session (A7.2). A new sign-in removes it:
 * the cookie is then the next person's.
 */
export const LOGOUT_PENDING_KEY = 'cbp-admin-logout-pending';

/** Tabs share the refresh cookie, so they also share sign-in and sign-out (A7.3). */
type AuthMessage = { type: 'ended' } | { type: 'login'; sub: string; tid: number | null };
const channel: BroadcastChannel | null =
  typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('cbp-admin-auth') : null;

interface AuthState {
  status: Status;
  me: Me | null;
  /** the server hasn't confirmed the last sign-out; LoginPage offers Retry */
  logoutPending: boolean;
  /** a session ended in this tab: the next sign-in starts at "/", not the previous user's page */
  ended: boolean;
  bootstrap: () => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  retryLogout: () => Promise<boolean>;
  /** The answer carries this session's new access token; its cookie replaces the refresh token. */
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  sessionEnded: () => void;
  clearEnded: () => void;
}

const identityOf = (me: Pick<Me, 'id' | 'tenantId'>) => ({ sub: String(me.id), tid: me.tenantId });

async function loadMe(): Promise<Me> {
  const res = await getApiAdminAuthMe();
  return res.data as Me;
}

const storage = (): Storage | null => (typeof localStorage !== 'undefined' ? localStorage : null);

const timeLimit = () => ({ signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) });

export const useAuth = create<AuthState>((set, get) => {
  /** Forget everything this tab knows about the session, at once and before any network call. */
  const endLocally = (broadcast: boolean) => {
    tokenStore.endSession();
    void queryClient.cancelQueries();
    // The next person at a shared counter PC must not see this user's cached data (R5).
    queryClient.clear();
    set({ status: 'anonymous', me: null, ended: true });
    if (broadcast) channel?.postMessage({ type: 'ended' } satisfies AuthMessage);
  };

  /**
   * Ask the server to revoke the refresh cookie; true when nothing is left to revoke. Sign-out and
   * sign-in take turns (in every tab), so this never sends or clears the cookie of a sign-in that
   * is under way, and one that got there first has removed the flag: its session stays.
   */
  const serverLogout = (): Promise<boolean> =>
    withRefreshLock(async () => {
      let done = true;
      if (storage()?.getItem(LOGOUT_PENDING_KEY) !== null) {
        try {
          await postApiAdminAuthLogout(timeLimit());
          storage()?.removeItem(LOGOUT_PENDING_KEY);
        } catch {
          done = false;
        }
      }
      set({ logoutPending: !done });
      return done;
    });

  const signedIn = (me: Me) => {
    tokenStore.setIdentity(identityOf(me));
    set({ status: 'authenticated', me, logoutPending: false });
  };

  channel?.addEventListener('message', (e: MessageEvent<AuthMessage>) => {
    if (e.data.type === 'login') set({ logoutPending: false });
    const { status, me } = get();
    if (status !== 'authenticated' || !me) return;
    if (e.data.type === 'ended') endLocally(false);
    else if (e.data.type === 'login') {
      const mine = identityOf(me);
      if (e.data.sub !== mine.sub || e.data.tid !== mine.tid) endLocally(false);
    }
  });

  return {
    status: 'unknown',
    me: null,
    logoutPending: false,
    ended: false,
    // On page load the access token is gone (memory only): try the refresh cookie once.
    async bootstrap() {
      set({ status: 'unknown' });
      if (storage()?.getItem(LOGOUT_PENDING_KEY) && !(await serverLogout()))
        return set({ status: 'anonymous', me: null });
      const session = await refreshSession();
      if (session !== 'ok')
        return set({ status: session === 'ended' ? 'anonymous' : 'unreachable', me: null });
      try {
        signedIn(await loadMe());
      } catch (err) {
        tokenStore.endSession();
        const refused = err instanceof ApiError && (err.status === 401 || err.status === 403);
        set({ status: refused ? 'anonymous' : 'unreachable', me: null });
      }
    },
    async login(email, password) {
      queryClient.clear();
      const res = await withRefreshLock(async () => {
        const answer = await postApiAdminAuthLogin({ email, password }, timeLimit());
        if (answer.status === 200) {
          // From here the cookie is this person's: no earlier sign-out may use it, in any tab.
          storage()?.removeItem(LOGOUT_PENDING_KEY);
          const { id, tenantId } = answer.data.user;
          channel?.postMessage({ type: 'login', ...identityOf({ id, tenantId }) } satisfies AuthMessage);
        }
        return answer;
      });
      if (res.status !== 200) return;
      tokenStore.set(res.data.accessToken);
      let me: Me;
      try {
        me = await loadMe();
      } catch (err) {
        tokenStore.endSession();
        throw err;
      }
      signedIn(me);
    },
    async logout() {
      endLocally(true);
      storage()?.setItem(LOGOUT_PENDING_KEY, '1');
      await serverLogout();
    },
    retryLogout: serverLogout,
    async changePassword(currentPassword, newPassword) {
      const before = get().me;
      // A fresh token first: the change itself can't refresh, it holds the refresh lock. Without
      // the lock, a refresh sent with the cookie this call replaces would end the session.
      await refreshAccessToken();
      await withRefreshLock(async () => {
        const res = await changePassword({ currentPassword, newPassword }, timeLimit());
        // Signed out (or someone else signed in) while waiting: that session's token isn't ours.
        if (res.status === 200 && get().me === before) tokenStore.set(res.data.accessToken);
      });
    },
    sessionEnded() {
      endLocally(true);
    },
    clearEnded() {
      set({ ended: false });
    },
  };
});

tokenStore.onSessionEnded(() => useAuth.getState().sessionEnded());
