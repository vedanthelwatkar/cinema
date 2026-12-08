import { create } from 'zustand';
import type { Me } from '../api/generated/backoffice';
import {
  getApiAdminAuthMe,
  postApiAdminAuthLogin,
  postApiAdminAuthLogout,
} from '../api/generated/backoffice';
import { refreshAccessToken, tokenStore } from '../api/http';
import { queryClient } from '../api/queryClient';

type Status = 'unknown' | 'authenticated' | 'anonymous';

interface AuthState {
  status: Status;
  me: Me | null;
  bootstrap: () => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  sessionEnded: () => void;
}

async function loadMe(): Promise<Me> {
  const res = await getApiAdminAuthMe();
  return res.data as Me;
}

export const useAuth = create<AuthState>((set) => ({
  status: 'unknown',
  me: null,
  // On page load the access token is gone (memory only): try the refresh cookie once.
  async bootstrap() {
    if (!(await refreshAccessToken())) return set({ status: 'anonymous', me: null });
    try {
      set({ status: 'authenticated', me: await loadMe() });
    } catch {
      set({ status: 'anonymous', me: null });
    }
  },
  async login(email, password) {
    const res = await postApiAdminAuthLogin({ email, password });
    if (res.status !== 200) return;
    tokenStore.set(res.data.accessToken);
    set({ status: 'authenticated', me: await loadMe() });
  },
  async logout() {
    try {
      await postApiAdminAuthLogout();
    } finally {
      tokenStore.set(null);
      // The next person at a shared counter PC must not see this user's cached data.
      queryClient.clear();
      set({ status: 'anonymous', me: null });
    }
  },
  sessionEnded() {
    tokenStore.set(null);
    queryClient.clear();
    set({ status: 'anonymous', me: null });
  },
}));

tokenStore.onSessionEnded(() => useAuth.getState().sessionEnded());
