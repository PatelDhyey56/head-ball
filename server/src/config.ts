import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  DEFAULT_MATCH_DURATION_MS,
  DEFAULT_RECONNECT_GRACE_SECONDS,
  DEFAULT_SNAPSHOT_RATE_HZ,
  DEFAULT_TICK_RATE_HZ,
  DEFAULT_UDP_PORT,
  DEFAULT_WAITING_ROOM_TTL_MS,
  type IceServerConfig,
} from '@headball/shared';

// Capture explicit shell/process overrides before dotenv loads root .env
const shellPortRaw = process.env.BACKEND_PORT ?? process.env.PORT ?? process.env.SERVER_PORT;
const shellHostRaw = process.env.BACKEND_HOST ?? process.env.HOST;
const shellUdpPortRaw = process.env.UDP_PORT;
const shellUdpHostRaw = process.env.UDP_HOST;

dotenv.config({ path: fileURLToPath(new URL('../../.env', import.meta.url)) });
dotenv.config();

function parsePortValue(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : fallback;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseIceServers(raw: string | undefined): IceServerConfig[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as IceServerConfig[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return trimmed
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean)
    .map((urls) => ({ urls }));
}

export interface ServerConfig {
  port: number;
  host: string;
  udpPort: number;
  udpHost: string;
  iceServers: IceServerConfig[];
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
  const envUdpPort = shellUdpPortRaw ?? process.env.UDP_PORT;
  const envUdpHost = shellUdpHostRaw || process.env.UDP_HOST || envHost;

  return {
    port: overrides.port ?? parsePortValue(envPort, 2567),
    host: overrides.host ?? envHost,
    udpPort: overrides.udpPort ?? parsePortValue(envUdpPort, DEFAULT_UDP_PORT),
    udpHost: overrides.udpHost ?? envUdpHost,
    iceServers: overrides.iceServers ?? parseIceServers(process.env.ICE_SERVERS),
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
