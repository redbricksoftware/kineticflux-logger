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
   * override the default in either direction — unless a `destination` is set,
   * which disables pretty regardless (pino cannot pipe a transport to an
   * arbitrary stream).
   */
  pretty?: boolean;
  /**
   * Custom destination stream. When provided, pino writes raw JSON to this stream
   * instead of stdout. Intended for tests capturing output: writes are
   * synchronous with no worker-thread transport and no backpressure handling,
   * so do NOT point high-volume production logs at a naive stream — prefer
   * stdout + a log shipper in production.
   * Cannot be combined with pretty:true — when destination is set, pretty is ignored.
   */
  destination?: Writable;
}

/**
 * Structured context fields attached to a log call (or pre-bound via `child()`).
 *
 * Reserved keys: pino's structural / base-binding keys — `service`, `level`,
 * `time`, `msg`, `pid`, `hostname` — must not be supplied here; KFLogger renames
 * them to `meta_<key>` so caller meta can never spoof the line's identity
 * fields. `context` sets the per-call context binding (an explicit context
 * string argument wins over it), and an `err` field carrying an Error routes
 * through the scrubbing error serializer.
 */
export interface LogContext {
  correlationId?: string;
  userId?: string;
  orgId?: string;
  /** Escape hatch for arbitrary structured fields. */
  [key: string]: unknown;
}
