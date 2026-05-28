import pino, { Logger as PinoLogger, LoggerOptions } from 'pino';
import type { LoggerService, LogLevel } from '@nestjs/common';
import type { KFLoggerOptions, LogContext, LogLevelENUM } from './types';

const NESTJS_TO_PINO: Record<string, LogLevelENUM> = {
  log: 'info',
  verbose: 'trace',
  debug: 'debug',
  warn: 'warn',
  error: 'error',
  fatal: 'fatal',
};

const LEVEL_ORDER: LogLevelENUM[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

function buildPino(options: KFLoggerOptions): PinoLogger {
  const isProd = process.env.NODE_ENV === 'production';
  const usePretty = !options.destination && (options.pretty ?? !isProd);
  const level: LogLevelENUM = options.level ?? (isProd ? 'info' : 'debug');

  const pinoOptions: LoggerOptions = {
    level,
    base: { service: options.service },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["set-cookie"]',
        '*.sessionToken',
        '*.registrationToken',
        '*.password',
        '*.secret',
        '*.clientSecret',
        '*.apiKey',
        '*.token',
        '*.accessToken',
        '*.refreshToken',
        '*.authorization',
        '*.key',
      ],
      censor: '[REDACTED]',
    },
    formatters: {
      level: (label: string) => ({ level: label }),
    },
    serializers: {
      err: (err: NodeJS.ErrnoException) => {
        const serialized = pino.stdSerializers.err(err);
        if (process.env.NODE_ENV !== 'development' && serialized.stack) {
          serialized.stack = serialized.stack.slice(0, 5000);
        }
        return serialized;
      },
    },
  };

  if (usePretty) {
    pinoOptions.transport = {
      target: 'pino-pretty',
      options: {
        colorize: true,
        messageFormat: '{service}/{context} {msg}',
        ignore: 'pid,hostname,service,context',
      },
    };
    return pino(pinoOptions);
  }

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}

export class KFLogger implements LoggerService {
  /** The service name bound to every log line. */
  readonly service: string;

  // Private pino instance — exposed via static factory for child loggers.
  private readonly _pino: PinoLogger;

  constructor(options: KFLoggerOptions) {
    this.service = options.service;
    this._pino = buildPino(options);
  }

  /** Internal factory used by child() to bind a pre-built pino instance. */
  private static _fromPino(service: string, pinoInstance: PinoLogger): KFLogger {
    const inst = Object.create(KFLogger.prototype) as KFLogger;
    (inst as unknown as { service: string })['service'] = service;
    (inst as unknown as { _pino: PinoLogger })['_pino'] = pinoInstance;
    return inst;
  }

  // ─── helpers ────────────────────────────────────────────────────────────────

  private _resolve(contextOrMeta?: string | LogContext): { context?: string; meta: Record<string, unknown> } {
    if (typeof contextOrMeta === 'string') return { context: contextOrMeta, meta: {} };
    return { context: undefined, meta: (contextOrMeta ?? {}) as Record<string, unknown> };
  }

  private _bindings(context?: string, meta?: Record<string, unknown>): Record<string, unknown> {
    return { ...(meta ?? {}), ...(context ? { context } : {}) };
  }

  // ─── LoggerService interface ─────────────────────────────────────────────────
  //
  // The optional 3rd `nestContext` arg captures the bound logger name that
  // NestJS's `Logger` instance appends when the caller passes a LogContext
  // object instead of a context string. Example: `new Logger('Foo').log(msg, { x })`
  // forwards as `loggerService.log(msg, { x }, 'Foo')`. Without this arg, the
  // bound 'Foo' would be silently dropped.

  log(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    const { context, meta } = this._resolve(contextOrMeta);
    this._pino.info(this._bindings(context ?? nestContext, meta), String(message));
  }

  info(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    this.log(message, contextOrMeta, nestContext);
  }

  warn(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    const { context, meta } = this._resolve(contextOrMeta);
    this._pino.warn(this._bindings(context ?? nestContext, meta), String(message));
  }

  /**
   * Log at error level.
   *
   * Signatures:
   *   error(msg)
   *   error(msg, 'ContextString')          — NestJS compat
   *   error(msg, err: Error)               — Error auto-serialized to err field
   *   error(msg, err: Error, { orgId })    — Error + extra context
   *   error(msg, { err, orgId })           — Error embedded in LogContext
   */
  error(
    message: unknown,
    errorOrMeta?: Error | string | LogContext,
    contextOrMeta?: string | LogContext,
  ): void {
    const { context, meta } = this._resolve(contextOrMeta);
    let extra: Record<string, unknown> = this._bindings(context, meta);

    if (errorOrMeta instanceof Error) {
      extra = { ...extra, err: errorOrMeta };
    } else if (typeof errorOrMeta === 'string') {
      // NestJS passes stack trace string as second arg — keep it as 'stack'
      if (errorOrMeta) extra = { ...extra, stack: errorOrMeta };
    } else if (errorOrMeta && typeof errorOrMeta === 'object') {
      extra = { ...extra, ...(errorOrMeta as Record<string, unknown>) };
    }

    this._pino.error(extra, String(message));
  }

  debug(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    const { context, meta } = this._resolve(contextOrMeta);
    this._pino.debug(this._bindings(context ?? nestContext, meta), String(message));
  }

  /** Maps to pino's 'trace' level. */
  verbose(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    const { context, meta } = this._resolve(contextOrMeta);
    this._pino.trace(this._bindings(context ?? nestContext, meta), String(message));
  }

  fatal(message: unknown, contextOrMeta?: string | LogContext, nestContext?: string): void {
    const { context, meta } = this._resolve(contextOrMeta);
    this._pino.fatal(this._bindings(context ?? nestContext, meta), String(message));
  }

  /**
   * Returns a new KFLogger with the given context fields pre-bound to every call.
   * Useful for per-request loggers: `const reqLog = logger.child({ correlationId, orgId })`.
   */
  child(boundContext: LogContext): KFLogger {
    return KFLogger._fromPino(this.service, this._pino.child(boundContext as Record<string, unknown>));
  }

  /**
   * Called by NestJS to set which log levels are active.
   * Maps the NestJS LogLevel array to pino's single-level threshold.
   * The minimum (most verbose) enabled level wins.
   */
  setLogLevels(levels: LogLevel[]): void {
    const pinoLevels = levels.map(l => NESTJS_TO_PINO[l]).filter(Boolean) as LogLevelENUM[];
    const minLevel = LEVEL_ORDER.find(l => pinoLevels.includes(l)) ?? 'info';
    this._pino.level = minLevel;
  }
}
