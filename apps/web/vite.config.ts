import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Customer booking app. Empty shell in Week 1; pages arrive from Week 3 (docs/frontend.md).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api/booking': { target: 'http://localhost:4001', changeOrigin: false } },
  },
});
