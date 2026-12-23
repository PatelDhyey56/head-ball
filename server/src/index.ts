import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { Server, matchMaker } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { HEAD_BALL_ROOM_NAME } from '@headball/shared';
import { loadServerConfig, type ServerConfig } from './config.js';
import { logger } from './logger.js';
import { HeadBallRoom } from './rooms/HeadBallRoom.js';
import { roomRegistry } from './rooms/roomRegistry.js';
import { ensureRapierInitialized } from './simulation/PhysicsWorld.js';

function extractHostname(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    return endBracket > 0 ? trimmed.slice(1, endBracket) : trimmed;
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function isOriginAllowed(
  requestOrigin: string | undefined,
  hostHeader: string | undefined,
  allowedOrigins: string[] | null
): boolean {
  if (!requestOrigin || !allowedOrigins) {
    return true;
  }

  const normalizedOrigin = requestOrigin.replace(/\/+$/, '').toLowerCase();
  if (allowedOrigins.includes(normalizedOrigin)) {
    return true;
  }

  try {
    const parsedOrigin = new URL(requestOrigin);
    if (allowedOrigins.includes(parsedOrigin.hostname.toLowerCase())) {
      return true;
    }
    if (hostHeader) {
      const reqHostname = extractHostname(hostHeader);
      if (parsedOrigin.hostname.toLowerCase() === reqHostname) {
        return true;
      }
    }
  } catch {
    return false;
  }

  return false;
}

export interface StartedServer {
  app: express.Express;
  httpServer: http.Server;
  gameServer: Server;
  host: string;
  connectHost: string;
  port: number;
  close: () => Promise<void>;
}

export async function startHeadBallServer(
  overrides: Partial<ServerConfig> = {}
): Promise<StartedServer> {
  const config = loadServerConfig(overrides);
  await ensureRapierInitialized();

  const app = express();
  app.set('trust proxy', 1);

  const allowedOrigins =
    config.clientOrigin === '*'
      ? null
      : config.clientOrigin
          .split(',')
          .map((item) => item.trim().replace(/\/+$/, '').toLowerCase())
          .filter(Boolean);

  const checkRequestOrigin = (req: {
    headers: http.IncomingHttpHeaders;
  }): { allow: boolean; origin?: string } => {
    const rawOrigin = req.headers.origin;
    const requestOrigin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    const forwardedHost = req.headers['x-forwarded-host'];
    const rawHost =
      (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) || req.headers.host;
    const hostHeader = Array.isArray(rawHost) ? rawHost[0] : rawHost;
    return {
      allow: isOriginAllowed(requestOrigin, hostHeader, allowedOrigins),
      origin: requestOrigin,
    };
  };

  // Support Chrome Private Network Access (PNA) preflights when frontend accesses a LAN IP backend
  app.use((req, res, next) => {
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    next();
  });

  const corsMiddleware = cors((req, callback) => {
    const { allow } = checkRequestOrigin(req);
    callback(null, {
      origin: allow,
      credentials: true,
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: [
        'Origin',
        'X-Requested-With',
        'Content-Type',
        'Accept',
        'Authorization',
        'Cache-Control',
        'Pragma',
      ],
    });
  });

  app.use(corsMiddleware);
  app.options('*', corsMiddleware);
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      activeRooms: roomRegistry.size(),
      tickRateHz: config.tickRateHz,
      snapshotRateHz: config.snapshotRateHz,
      matchDurationMs: config.matchDurationMs,
      reconnectGraceSeconds: config.reconnectGraceSeconds,
    });
  });

  app.get('/api/rooms/:code', (req, res) => {
    const resolved = roomRegistry.resolve(req.params.code);
    if (!resolved.ok) {
      res.status(resolved.status).json({
        code: resolved.code,
        message: resolved.message,
      });
      return;
    }

    res.json({
      roomId: resolved.entry.roomId,
      roomCode: resolved.entry.roomCode,
    });
  });

  // Serve built client static files in production if present
  const clientDistDir = path.resolve(
    fileURLToPath(new URL('../../client/dist', import.meta.url))
  );
  if (existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get('*', (req, res, next) => {
      if (
        req.path.startsWith('/api') ||
        req.path.startsWith('/matchmake') ||
        req.path === '/health'
      ) {
        next();
        return;
      }
      res.sendFile(path.join(clientDistDir, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);
  httpServer.on('connection', (socket) => {
    socket.setNoDelay(true);
  });

  // Ensure Colyseus /matchmake/* routes obey CLIENT_ORIGIN, same-hostname cross-port calls, and Chrome PNA preflights
  matchMaker.controller.DEFAULT_CORS_HEADERS['Access-Control-Allow-Headers'] =
    'Origin, X-Requested-With, Content-Type, Accept, Authorization, Cache-Control, Pragma';
  matchMaker.controller.getCorsHeaders = (req: IncomingMessage) => {
    const { allow, origin } = checkRequestOrigin(req);
    const headers: Record<string, string> = {
      Vary: 'Origin',
    };
    if (req.headers['access-control-request-private-network'] === 'true') {
      headers['Access-Control-Allow-Private-Network'] = 'true';
    }
    if (allow) {
      headers['Access-Control-Allow-Origin'] = origin || '*';
      headers['Access-Control-Allow-Credentials'] = 'true';
    } else {
      headers['Access-Control-Allow-Origin'] = 'null';
    }
    return headers;
  };

  const gameServer = new Server({
    transport: new WebSocketTransport({
      server: httpServer,
      perMessageDeflate: false,
    }),
  });

  gameServer.define(HEAD_BALL_ROOM_NAME, HeadBallRoom, {
    configOverrides: config,
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(config.port, config.host, () => resolve());
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
  const actualHost = typeof addr === 'object' && addr && addr.address ? addr.address : config.host;
  const connectHost =
    actualHost === '0.0.0.0' || actualHost === '::' || actualHost === '::1'
      ? process.env.BACKEND_PUBLIC_HOST || '127.0.0.1'
      : actualHost;

  logger.info('Server', 'Head Ball backend server listening', {
    backendHost: actualHost,
    backendPort: actualPort,
    tickRateHz: config.tickRateHz,
    snapshotRateHz: config.snapshotRateHz,
  });

  return {
    app,
    httpServer,
    gameServer,
    host: actualHost,
    connectHost,
    port: actualPort,
    close: async () => {
      await gameServer.gracefullyShutdown(false);
    },
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  startHeadBallServer()
    .then((started) => {
      const shutdown = (signal: string) => {
        logger.info('Server', `Received ${signal}, shutting down gracefully`);
        started
          .close()
          .then(() => process.exit(0))
          .catch(() => process.exit(1));
      };
      process.once('SIGTERM', () => shutdown('SIGTERM'));
      process.once('SIGINT', () => shutdown('SIGINT'));
    })
    .catch((err) => {
      logger.error('Server', 'Fatal startup error', {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    });
}
