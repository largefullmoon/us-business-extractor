import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The built SPA is served by the Node backend at the same origin, so API calls
// use relative /api paths. In `npm run dev`, proxy /api to the local backend.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': process.env.API_TARGET || 'http://127.0.0.1:4123',
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
