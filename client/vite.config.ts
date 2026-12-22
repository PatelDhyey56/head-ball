import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const devBackendTarget = process.env.VITE_DEV_BACKEND_URL || 'http://127.0.0.1:2567';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    host: true,
    proxy: {
      '/api': devBackendTarget,
      '/health': devBackendTarget,
    },
  },
  preview: {
    port: 4173,
    host: true,
    proxy: {
      '/api': devBackendTarget,
      '/health': devBackendTarget,
    },
  },
});
