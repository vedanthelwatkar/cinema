import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// The admin app talks to backoffice through the same origin (/api/admin) so the refresh
// cookie (SameSite=Strict, Path=/api/admin/auth) works. In production the client's proxy does this.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    strictPort: true,
    proxy: { '/api/admin': { target: 'http://localhost:4002', changeOrigin: false } },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    exclude: ['node_modules/**', 'dist/**'],
  },
});
