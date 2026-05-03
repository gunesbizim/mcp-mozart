import pino, { type Logger } from 'pino';

export type { Logger };

export interface LogOptions {
  level?: pino.Level;
  pretty?: boolean;
  module?: string;
}

const REDACT_PATHS = [
  'env.ANTHROPIC_API_KEY',
  'env.*_KEY',
  'env.*_TOKEN',
  'env.Authorization',
  '*.password',
];

export function createLogger(opts: LogOptions = {}): Logger {
  const level = opts.level ?? (process.env.MOZART_LOG_LEVEL as pino.Level | undefined) ?? 'info';
  const base = opts.module ? { module: opts.module } : {};
  const transport = opts.pretty
    ? {
        target: 'pino-pretty',
        options: { destination: 2, colorize: true, ignore: 'pid,hostname' },
      }
    : undefined;
  return pino({
    level,
    base,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    transport,
  });
}

export function nullLogger(): Logger {
  return pino({ level: 'silent' });
}
