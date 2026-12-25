// The one HTTP entry point (Orval mutator). Access token lives in memory only; the refresh
// token is an httpOnly cookie the browser sends to /api/admin/auth/refresh. A 401 triggers one
// shared ("single-flight") refresh, then the request is retried once.

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown; requestId?: string };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  readonly requestId: string | undefined;

  constructor(status: number, body: Partial<ApiErrorBody> | null) {
    const e = body?.error;
    super(e?.message ?? `Request failed (${status})`);
    this.status = status;
    this.code = e?.code ?? 'UNKNOWN';
    this.details = e?.details;
    this.requestId = e?.requestId;
  }
}

let accessToken: string | null = null;
/** ok: new access token; ended: the server refused the session; unreachable: try again later. */
export type RefreshResult = 'ok' | 'ended' | 'unreachable';
let refreshing: { epoch: number; result: Promise<RefreshResult> } | null = null;
let onSessionEnded: () => void = () => {};
/** Bumped whenever the session ends here: a refresh started before can't revive it (A82). */
let epoch = 0;
/** Who this tab is signed in as; a refreshed token for anyone else ends the session (A7.3). */
let identity: { sub: string; tid: number | null } | null = null;

/** Requests under the cross-tab lock give up after this; a hung one would hold it forever (A7.7). */
export const REFRESH_TIMEOUT_MS = 15_000;

export const tokenStore = {
  get: (): string | null => accessToken,
  set: (t: string | null): void => {
    accessToken = t;
  },
  /** The signed-in user, so a refreshed token for another user or tenant is refused. */
  setIdentity: (id: { sub: string; tid: number | null } | null): void => {
    identity = id;
  },
  /** Sign-out / session end in this tab: forget the token and outdate refreshes in flight. */
  endSession: (): void => {
    epoch += 1;
    accessToken = null;
    identity = null;
  },
  onSessionEnded: (fn: () => void): void => {
    onSessionEnded = fn;
  },
};

/** The claims we compare (no verification: the server verifies, this only spots a switch). */
function claimsOf(token: string): { sub?: unknown; tid?: unknown } | null {
  try {
    const part = token.split('.')[1] ?? '';
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(json) as { sub?: unknown; tid?: unknown };
  } catch {
    return null;
  }
}

const NO_REFRESH = [
  '/api/admin/auth/login',
  '/api/admin/auth/refresh',
  '/api/admin/auth/logout',
  '/api/admin/auth/change-password', // holds the refresh lock itself (withRefreshLock)
];

/** One at a time, in every tab, may use or replace the shared refresh cookie; in the order asked. */
export function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? (locks.request('cbp-admin-refresh', fn) as Promise<T>) : fn();
}

async function doRefresh(started: number): Promise<RefreshResult> {
  if (started !== epoch) return 'ended'; // signed out while waiting for the other tabs
  try {
    const res = await fetch('/api/admin/auth/refresh', {
      method: 'POST',
      // The server refuses cookie-only posts without it (a cross-site form can't send it).
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    if (started !== epoch) return 'ended'; // signed out meanwhile: never revive the token
    if (res.status === 401 || res.status === 403) {
      accessToken = null;
      return 'ended';
    }
    // A proxy 5xx or an unreadable body is not the session ending (R30): keep the user signed in.
    if (!res.ok) return 'unreachable';
    const body = (await res.json()) as { accessToken?: unknown };
    if (started !== epoch) return 'ended';
    if (typeof body?.accessToken !== 'string' || !body.accessToken) return 'unreachable';
    // The refresh cookie is shared by all tabs: another tab may have signed in someone else.
    const claims = claimsOf(body.accessToken);
    if (identity && (!claims || claims.sub !== identity.sub || (claims.tid ?? null) !== identity.tid)) {
      accessToken = null;
      return 'ended';
    }
    accessToken = body.accessToken;
    return 'ok';
  } catch {
    return 'unreachable'; // offline / connection dropped / timed out
  }
}

/** One refresh per session: a new sign-in never takes the previous session's. */
export function refreshSession(): Promise<RefreshResult> {
  if (refreshing?.epoch === epoch) return refreshing.result;
  const started = epoch;
  const mine = {
    epoch: started,
    result: withRefreshLock(() => doRefresh(started)).finally(() => {
      if (refreshing === mine) refreshing = null;
    }),
  };
  refreshing = mine;
  return mine.result;
}

/**
 * Exchange the refresh cookie for a new access token. Concurrent callers in this tab share one
 * request; tabs take turns through a Web Lock, so two tabs never present the same refresh
 * cookie at once (the server treats that as token reuse and revokes the session). The cookie is
 * shared, so the tab that waits sends the already-rotated cookie.
 */
export async function refreshAccessToken(): Promise<boolean> {
  return (await refreshSession()) === 'ok';
}

/** 401 → one refresh, then the request again. Only a refused refresh ends the session. */
async function withRefresh(url: string, init: RequestInit): Promise<Response> {
  const used = accessToken;
  const started = epoch;
  const res = await send(url, init);
  if (res.status !== 401 || NO_REFRESH.some((p) => url.startsWith(p))) return res;
  // The session this request belonged to is over: its 401 says nothing about the one now signed
  // in, and repeating it would act as another user.
  if (epoch !== started) return res;
  // Another request already refreshed while this one was out: retry with that token (A85).
  if (accessToken && accessToken !== used) return send(url, init);
  const r = await refreshSession();
  if (epoch !== started) return res;
  if (r === 'ok') return send(url, init);
  if (r === 'ended') onSessionEnded();
  return res;
}

async function send(url: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
  // A bodiless POST (logout) still declares JSON: the server's cross-site guard requires it.
  if (init.body === undefined && init.method === 'POST' && !headers.has('Content-Type'))
    headers.set('Content-Type', 'application/json');
  return fetch(url, { ...init, headers, credentials: 'same-origin' });
}

async function parse(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const text = await res.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // An HTML error page from a proxy (502/503/504/413): the status says enough (R30).
    if (res.ok)
      throw new ApiError(res.status, {
        error: { code: 'BAD_RESPONSE', message: 'Unreadable server response.' },
      });
    return undefined;
  }
}

export async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await withRefresh(url, init);
  const body = await parse(res);
  if (!res.ok) throw new ApiError(res.status, (body as ApiErrorBody | undefined) ?? null);
  return { data: body, status: res.status, headers: res.headers } as T;
}

export default apiFetch;

/**
 * Authenticated binary download (company documents are never public, so a plain link can't
 * carry the token). Same refresh-once rule as apiFetch. URL comes from the generated client.
 */
export async function apiDownload(url: string): Promise<Blob> {
  const res = await withRefresh(url, { method: 'GET' });
  if (!res.ok) throw new ApiError(res.status, (await parse(res).catch(() => null)) as ApiErrorBody | null);
  return res.blob();
}
