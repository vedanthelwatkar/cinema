import { QueryClient } from '@tanstack/react-query';
import { ApiError } from './http';

/** 4xx answers (validation, permission, not found, conflict) are final: retrying can't help (A85). */
export const shouldRetry = (failures: number, err: unknown): boolean =>
  failures < 1 && !(err instanceof ApiError && err.status >= 400 && err.status < 500);

/** The app's one query cache; the auth store clears it whenever a session ends (R5). */
export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: shouldRetry, refetchOnWindowFocus: false } },
});
