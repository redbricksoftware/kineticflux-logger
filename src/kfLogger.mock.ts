import type { LoggerService } from '@nestjs/common';

export interface MockLogCall {
  level: string;
  message: string;
  meta?: unknown;
}

/**
 * Silent test double for KFLogger. Emits no console output.
 * Inject via `{ provide: KFLogger, useValue: new KFLoggerMock() }` in test modules.
 */
export class KFLoggerMock implements LoggerService {
  readonly calls: MockLogCall[] = [];

  log(message: string, meta?: unknown): void {
    this.calls.push({ level: 'info', message, meta });
  }

  info(message: string, meta?: unknown): void {
    this.calls.push({ level: 'info', message, meta });
  }

  warn(message: string, meta?: unknown): void {
    this.calls.push({ level: 'warn', message, meta });
  }

  error(message: string, meta?: unknown): void {
    this.calls.push({ level: 'error', message, meta });
  }

  debug(message: string, meta?: unknown): void {
    this.calls.push({ level: 'debug', message, meta });
  }

  verbose(message: string, meta?: unknown): void {
    this.calls.push({ level: 'verbose', message, meta });
  }

  fatal(message: string, meta?: unknown): void {
    this.calls.push({ level: 'fatal', message, meta });
  }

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
