import { defineConfig } from 'orval';

// Generated client for backoffice. Never hand-edit src/api/generated (npm run gen:api).
export default defineConfig({
  backoffice: {
    input: { target: '../../openapi/backoffice.json' },
    output: {
      target: './src/api/generated/backoffice.ts',
      mode: 'single',
      client: 'react-query',
      httpClient: 'fetch',
      clean: true,
      override: { mutator: { path: './src/api/http.ts', name: 'apiFetch' } },
    },
  },
});
