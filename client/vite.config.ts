import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export default defineConfig(({ mode }) => {
  const fileEnv = loadEnv(mode, rootDir, '');
  const pickEnv = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      if (process.env[key]) return process.env[key];
    }
    for (const key of keys) {
      if (fileEnv[key]) return fileEnv[key];
    }
    return undefined;
  };

  // Backend port (supports human-readable BACKEND_PORT as well as PORT / SERVER_PORT)
  const backendPort = parsePort(pickEnv('BACKEND_PORT', 'PORT', 'SERVER_PORT'), 2567);
  // Frontend ports (supports FRONTEND_PORT / VITE_PORT / CLIENT_PORT)
  const frontendPort = parsePort(pickEnv('FRONTEND_PORT', 'VITE_PORT', 'CLIENT_PORT'), 5173);
  const frontendPreviewPort = parsePort(
    pickEnv('FRONTEND_PREVIEW_PORT', 'VITE_PREVIEW_PORT', 'CLIENT_PREVIEW_PORT'),
    4173
  );
  const devBackendTarget =
    pickEnv('FRONTEND_PROXY_BACKEND_URL', 'VITE_DEV_BACKEND_URL') ||
    `http://127.0.0.1:${backendPort}`;

  return {
    envDir: rootDir,
    plugins: [react()],
    define: {
      'import.meta.env.VITE_BACKEND_PORT': JSON.stringify(String(backendPort)),
      'import.meta.env.VITE_CLIENT_PORT': JSON.stringify(String(frontendPort)),
      'import.meta.env.VITE_PREVIEW_PORT': JSON.stringify(String(frontendPreviewPort)),
    },
    server: {
      port: frontendPort,
      host: true,
      proxy: {
        '/api': devBackendTarget,
        '/health': devBackendTarget,
      },
    },
    preview: {
      port: frontendPreviewPort,
      host: true,
      proxy: {
        '/api': devBackendTarget,
        '/health': devBackendTarget,
      },
    },
  };
});
