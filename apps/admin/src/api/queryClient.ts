import { QueryClient } from '@tanstack/react-query';

/** The app's one query cache; the auth store clears it whenever a session ends (R5). */
export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});
