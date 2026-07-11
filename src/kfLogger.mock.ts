import type { LoggerService } from '@nestjs/common';
import type { LogContext } from './types.js';

export interface MockLogCall {
  level: string;
  message: string;
  context?: string;
  err?: Error;
  /** NestJS compat: string 2nd arg to error() is a stack trace (uncapped here, unlike the real logger). */
  stack?: string;
  meta?: unknown;
}

/**
 * Silent test double for KFLogger. Emits no console output.
 * Inject via `{ provide: KFLogger, useValue: new KFLoggerMock() }` in test modules.
 *
 * Call-shape parity mirrors the real logger (see kfLogger.ts LoggerService block):
 * - non-error levels accept `(message, contextOrMeta?, nestContext?)`; an Error in
 *   the 2nd slot is promoted to `err`, a string becomes `context` (winning over
 *   the 3rd arg), an object becomes `meta` with `nestContext` as `context`.
 * - error() accepts `(message, Error | stackString | meta?, contextOrMeta?)` and
 *   promotes a bare first-arg Error to `err`.
 * - non-string messages are stringified the same way (Error → .message,
 *   object → JSON.stringify).
 *
 * Intentionally NOT modelled: redaction (assertions want the raw values — test
 * the redaction contract against a real KFLogger + capture stream), stack-trace
 * capping, level gating, and child() context binding.
 */
export class KFLoggerMock implements LoggerService {
  readonly calls: MockLogCall[] = [];
  readonly service: string;

  constructor(service = 'mock') {
    this.service = service;
  }

  private record(level: string, message: unknown, contextOrMeta?: string | LogContext | Error, nestContext?: string): void {
    const call: MockLogCall = { level, message: stringifyMessage(message) };
    if (contextOrMeta instanceof Error) {
      // Mirrors _emit's Error branch: promote to err, keep the bound-logger context.
      call.err = contextOrMeta;
      if (nestContext !== undefined) call.context = nestContext;
    } else if (typeof contextOrMeta === 'string') {
      call.context = contextOrMeta;
    } else {
      if (contextOrMeta !== undefined) call.meta = contextOrMeta;
      if (nestContext !== undefined) call.context = nestContext;
    }
    this.calls.push(call);
  }

  log(message: unknown, contextOrMeta?: string | LogContext | Error, nestContext?: string): void { this.record('info', message, contextOrMeta, nestContext); }

  info(message: unknown, contextOrMeta?: string | LogContext | Error, nestContext?: string): void { this.record('info', message, contextOrMeta, nestContext); }

  warn(message: unknown, contextOrMeta?: string | LogContext | Error, nestContext?: string): void { this.record('warn', message, contextOrMeta, nestContext); }

  error(message: unknown, errorOrMeta?: Error | string | LogContext, contextOrMeta?: string | LogContext): void {
    const call: MockLogCall = { level: 'error', message: stringifyMessage(message) };

    // 3rd arg resolves like the real _resolve: string → context, object → meta.
    let meta: Record<string, unknown> | undefined;
    if (typeof contextOrMeta === 'string') call.context = contextOrMeta;
    else if (contextOrMeta !== undefined) meta = { ...(contextOrMeta as Record<string, unknown>) };

    if (errorOrMeta instanceof Error) {
      call.err = errorOrMeta;
    } else if (typeof errorOrMeta === 'string') {
      // NestJS error(message, stack, context) compat — the string is a stack trace.
      if (errorOrMeta) call.stack = errorOrMeta;
    } else if (errorOrMeta && typeof errorOrMeta === 'object') {
      meta = { ...(meta ?? {}), ...(errorOrMeta as Record<string, unknown>) };
    }

    // logger-01-F4/BUG-005 parity: bare error(err) / error(err, meta) promotes to err.
    if (message instanceof Error && call.err === undefined) call.err = message;

    if (meta !== undefined) call.meta = meta;
    this.calls.push(call);
  }

  debug(message: unknown, contextOrMeta?: string | LogContext | Error, nestContext?: string): void { this.record('debug', message, contextOrMeta, nestContext); }

  verbose(message: unknown, contextOrMeta?: string | LogContext | Error, nestContext?: string): void { this.record('verbose', message, contextOrMeta, nestContext); }

  fatal(message: unknown, contextOrMeta?: string | LogContext | Error, nestContext?: string): void { this.record('fatal', message, contextOrMeta, nestContext); }

  /** Returns itself — child context is intentionally not modelled in tests. */
  child(_?: unknown): this {
    return this;
  }

  setLogLevels(): void {
    // no-op in tests
  }

  /** Clear recorded calls between test cases. */
  reset(): void {
    this.calls.length = 0;
  }
}

/** Same semantics as the real messageToString, minus redaction (mock records raw values). */
function stringifyMessage(message: unknown): string {
  if (typeof message === 'string') return message;
  if (message instanceof Error) return message.message;
  if (message !== null && typeof message === 'object') {
    try { return JSON.stringify(message); } catch { return String(message); }
  }
  return String(message);
}
