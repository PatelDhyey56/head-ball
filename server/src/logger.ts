export type LogLevel = 'info' | 'warn' | 'error';

function formatLog(level: LogLevel, scope: string, message: string, meta?: Record<string, unknown>): string {
  const payload = {
    ts: new Date().toISOString(),
    level,
    scope,
    message,
    ...(meta ? { meta } : {}),
  };
  return JSON.stringify(payload);
}

export const logger = {
  info(scope: string, message: string, meta?: Record<string, unknown>): void {
    console.log(formatLog('info', scope, message, meta));
  },
  warn(scope: string, message: string, meta?: Record<string, unknown>): void {
    console.warn(formatLog('warn', scope, message, meta));
  },
  error(scope: string, message: string, meta?: Record<string, unknown>): void {
    console.error(formatLog('error', scope, message, meta));
  },
};
