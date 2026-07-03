import type { Writable } from 'node:stream';

export type KFLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface KFLoggerOptions {
  /** Which service is logging — appears as the 'service' field on every line. */
  service: string;
  /** Minimum log level. Defaults to 'info' when NODE_ENV==='production', 'debug' otherwise (dev/staging/test/ci). */
  level?: KFLogLevel;
  /**
   * Use pino-pretty for human-readable output. Defaults to true only on a local
   * dev box — i.e. when NODE_ENV is 'development' or unset AND no jest worker is
   * active. Every other env ('production', 'staging', 'ci', 'test') defaults it
   * off. The pretty transport is a worker thread that can't be resolved under a
   * jest ESM sandbox, so it must stay off in tests; set this explicitly to
   * override the default in either direction.
   */
  pretty?: boolean;
  /**
   * Custom destination stream. When provided, pino writes raw JSON to this stream
   * instead of stdout. Used in tests to capture output; can also be used for
   * custom production transports.
   * Cannot be combined with pretty:true — when destination is set, pretty is ignored.
   */
  destination?: Writable;
}

export interface LogContext {
  correlationId?: string;
  userId?: string;
  orgId?: string;
  /** Escape hatch for arbitrary structured fields. */
  [key: string]: unknown;
}
