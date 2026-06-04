import type { LoggerService } from '@nestjs/common';

export interface MockLogCall {
  level: string;
  message: string;
  context?: string;
  err?: Error;
  meta?: unknown;
}

/**
 * Silent test double for KFLogger. Emits no console output.
 * Inject via `{ provide: KFLogger, useValue: new KFLoggerMock() }` in test modules.
 */
export class KFLoggerMock implements LoggerService {
  readonly calls: MockLogCall[] = [];
  readonly service: string;

  constructor(service = 'mock') {
    this.service = service;
  }

  private record(level: string, message: string, contextOrMeta?: unknown): void {
    if (typeof contextOrMeta === 'string') this.calls.push({ level, message, context: contextOrMeta });
    else if (contextOrMeta !== undefined) this.calls.push({ level, message, meta: contextOrMeta });
    else this.calls.push({ level, message });
  }

  log(message: string, contextOrMeta?: unknown): void { this.record('info', message, contextOrMeta); }

  info(message: string, contextOrMeta?: unknown): void { this.record('info', message, contextOrMeta); }

  warn(message: string, contextOrMeta?: unknown): void { this.record('warn', message, contextOrMeta); }

  error(message: string, errorOrMeta?: Error | string | unknown, contextOrMeta?: unknown): void {
    if (errorOrMeta instanceof Error) {
      // 3-arg form: error(msg, err, context?)
      const call: MockLogCall = { level: 'error', message, err: errorOrMeta };
      if (typeof contextOrMeta === 'string') call.context = contextOrMeta;
      else if (contextOrMeta !== undefined) call.meta = contextOrMeta;
      this.calls.push(call);
    } else {
      // 2-arg form (NestJS compat / plain meta)
      this.record('error', message, errorOrMeta);
    }
  }

  debug(message: string, contextOrMeta?: unknown): void { this.record('debug', message, contextOrMeta); }

  verbose(message: string, contextOrMeta?: unknown): void { this.record('verbose', message, contextOrMeta); }

  fatal(message: string, contextOrMeta?: unknown): void { this.record('fatal', message, contextOrMeta); }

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
