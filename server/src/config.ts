import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  DEFAULT_MATCH_DURATION_MS,
  DEFAULT_RECONNECT_GRACE_SECONDS,
  DEFAULT_SNAPSHOT_RATE_HZ,
  DEFAULT_TICK_RATE_HZ,
  DEFAULT_WAITING_ROOM_TTL_MS,
} from '@headball/shared';

// Capture explicit shell/process overrides before dotenv loads root .env
const shellPortRaw = process.env.BACKEND_PORT ?? process.env.PORT ?? process.env.SERVER_PORT;
const shellHostRaw = process.env.BACKEND_HOST ?? process.env.HOST;

dotenv.config({ path: fileURLToPath(new URL('../../.env', import.meta.url)) });
dotenv.config();

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export interface ServerConfig {
  port: number;
  host: string;
  clientOrigin: string;
  tickRateHz: number;
  snapshotRateHz: number;
  matchDurationMs: number;
  reconnectGraceSeconds: number;
  waitingRoomTtlMs: number;
}

export function loadServerConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const envPort = shellPortRaw ?? process.env.BACKEND_PORT ?? process.env.PORT ?? process.env.SERVER_PORT;
  const envHost = shellHostRaw || process.env.BACKEND_HOST || process.env.HOST || '0.0.0.0';

  return {
    port: overrides.port ?? parsePositiveInt(envPort, 2567),
    host: overrides.host ?? envHost,
    clientOrigin: overrides.clientOrigin ?? (process.env.CLIENT_ORIGIN || '*'),
    tickRateHz: overrides.tickRateHz ?? parsePositiveInt(process.env.TICK_RATE_HZ, DEFAULT_TICK_RATE_HZ),
    snapshotRateHz:
      overrides.snapshotRateHz ?? parsePositiveInt(process.env.SNAPSHOT_RATE_HZ, DEFAULT_SNAPSHOT_RATE_HZ),
    matchDurationMs:
      overrides.matchDurationMs ?? parsePositiveInt(process.env.MATCH_DURATION_MS, DEFAULT_MATCH_DURATION_MS),
    reconnectGraceSeconds:
      overrides.reconnectGraceSeconds ??
      parsePositiveInt(process.env.RECONNECT_GRACE_SECONDS, DEFAULT_RECONNECT_GRACE_SECONDS),
    waitingRoomTtlMs:
      overrides.waitingRoomTtlMs ??
      parsePositiveInt(process.env.WAITING_ROOM_TTL_MS, DEFAULT_WAITING_ROOM_TTL_MS),
  };
}
