import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// The admin app talks to backoffice through the same origin (/api/admin) so the refresh
// cookie (SameSite=Strict, Path=/api/admin/auth) works. In production the client's proxy does this.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    strictPort: true,
    proxy: {
      '/api/admin': { target: 'http://127.0.0.1:4002', changeOrigin: false },
      // Uploaded images: backoffice serves them in development, the proxy in production.
      '/uploads': { target: 'http://127.0.0.1:4002', changeOrigin: false },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    // A72: AntD-heavy suites run past the 5 s default on a loaded machine.
    testTimeout: 15_000,
    exclude: ['node_modules/**', 'dist/**'],
    // Run by .github/scripts/coverage.js (floor in .github/coverage-thresholds.json, D44).
    // Generated clients, tests and the entry file are not app code to cover.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/api/generated/**',
        'src/test/**',
        'src/**/*.test.{ts,tsx}',
        'src/main.tsx',
        'src/**/*.d.ts',
      ],
    },
  },
});
