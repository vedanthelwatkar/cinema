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
let refreshing: Promise<boolean> | null = null;
let onSessionEnded: () => void = () => {};

export const tokenStore = {
  get: (): string | null => accessToken,
  set: (t: string | null): void => {
    accessToken = t;
  },
  onSessionEnded: (fn: () => void): void => {
    onSessionEnded = fn;
  },
};

const NO_REFRESH = ['/api/admin/auth/login', '/api/admin/auth/refresh', '/api/admin/auth/logout'];

async function doRefresh(): Promise<boolean> {
  try {
    const res = await fetch('/api/admin/auth/refresh', { method: 'POST', credentials: 'same-origin' });
    if (!res.ok) {
      accessToken = null;
      return false;
    }
    const body = (await res.json()) as { accessToken: string };
    accessToken = body.accessToken;
    return true;
  } catch {
    return false;
  }
}

/**
 * Exchange the refresh cookie for a new access token. Concurrent callers in this tab share one
 * request; tabs take turns through a Web Lock, so two tabs never present the same refresh
 * cookie at once (the server treats that as token reuse and revokes the session). The cookie is
 * shared, so the tab that waits sends the already-rotated cookie.
 */
export function refreshAccessToken(): Promise<boolean> {
  refreshing ??= (async () => {
    try {
      const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
      return locks ? await locks.request('cbp-admin-refresh', doRefresh) : await doRefresh();
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function send(url: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
  return fetch(url, { ...init, headers, credentials: 'same-origin' });
}

async function parse(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const text = await res.text();
  return text ? (JSON.parse(text) as unknown) : undefined;
}

export async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  let res = await send(url, init);
  if (res.status === 401 && !NO_REFRESH.some((p) => url.startsWith(p))) {
    if (await refreshAccessToken()) res = await send(url, init);
    else onSessionEnded();
  }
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
  let res = await send(url, { method: 'GET' });
  if (res.status === 401) {
    if (await refreshAccessToken()) res = await send(url, { method: 'GET' });
    else onSessionEnded();
  }
  if (!res.ok) throw new ApiError(res.status, (await parse(res).catch(() => null)) as ApiErrorBody | null);
  return res.blob();
}
