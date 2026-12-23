import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

function isWildcardHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '0.0.0.0' ||
    normalized === '::' ||
    normalized === '[::]' ||
    normalized === '*' ||
    normalized === 'true'
  );
}

function getPrimaryLanIp(): string | null {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        return info.address;
      }
    }
  }
  return null;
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

  // Backend host & port (supports BACKEND_PORT / PORT and BACKEND_HOST / HOST / BACKEND_PUBLIC_HOST)
  const backendPort = parsePort(pickEnv('BACKEND_PORT', 'PORT', 'SERVER_PORT'), 2567);
  const backendHostRaw = (pickEnv('BACKEND_HOST', 'HOST') || '0.0.0.0').trim();
  const backendPublicHost = (pickEnv('BACKEND_PUBLIC_HOST', 'SERVER_IP', 'HOST_IP') || '').trim();
  const explicitBackendConnectHost =
    backendPublicHost || (!isWildcardHost(backendHostRaw) ? backendHostRaw : '');
  const proxyHost = explicitBackendConnectHost || getPrimaryLanIp() || '127.0.0.1';

  // Frontend host & ports (supports FRONTEND_HOST / VITE_HOST and FRONTEND_PORT / VITE_PORT)
  const frontendPort = parsePort(pickEnv('FRONTEND_PORT', 'VITE_PORT', 'CLIENT_PORT'), 5173);
  const frontendPreviewPort = parsePort(
    pickEnv('FRONTEND_PREVIEW_PORT', 'VITE_PREVIEW_PORT', 'CLIENT_PREVIEW_PORT'),
    4173
  );
  const frontendHostRaw = (pickEnv('FRONTEND_HOST', 'VITE_HOST', 'CLIENT_HOST') || '0.0.0.0').trim();
  const frontendHost: string | boolean =
    frontendHostRaw.toLowerCase() === 'false'
      ? false
      : isWildcardHost(frontendHostRaw)
        ? true
        : frontendHostRaw;

  const devBackendTarget =
    pickEnv('FRONTEND_PROXY_BACKEND_URL', 'VITE_DEV_BACKEND_URL') ||
    `http://${proxyHost}:${backendPort}`;

  return {
    envDir: rootDir,
    plugins: [react()],
    define: {
      'import.meta.env.VITE_BACKEND_HOST': JSON.stringify(explicitBackendConnectHost),
      'import.meta.env.VITE_BACKEND_PORT': JSON.stringify(String(backendPort)),
      'import.meta.env.VITE_CLIENT_PORT': JSON.stringify(String(frontendPort)),
      'import.meta.env.VITE_PREVIEW_PORT': JSON.stringify(String(frontendPreviewPort)),
    },
    server: {
      port: frontendPort,
      host: frontendHost,
      proxy: {
        '/api': devBackendTarget,
        '/health': devBackendTarget,
        '/ws': {
          target: devBackendTarget.replace(/^http/, 'ws'),
          ws: true,
        },
      },
    },
    preview: {
      port: frontendPreviewPort,
      host: frontendHost,
      proxy: {
        '/api': devBackendTarget,
        '/health': devBackendTarget,
        '/ws': {
          target: devBackendTarget.replace(/^http/, 'ws'),
          ws: true,
        },
      },
    },
  };
});
