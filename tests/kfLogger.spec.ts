import { Writable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';
import { HttpException, type LogLevel, type ValueProvider } from '@nestjs/common';
import type { InternalAxiosRequestConfig, AxiosResponse } from 'axios';
import {
  KFLogger,
  shouldUsePretty,
  SENSITIVE_KEYS as SENSITIVE_KEYS_SET,
  CREDENTIAL_HEADER_NAMES as CREDENTIAL_HEADER_NAMES_SET,
} from '../src/kfLogger.js';
import { KFLoggerMock } from '../src/kfLogger.mock.js';
import { KFLoggerModule } from '../src/kfLogger.module.js';
import { createLogger } from '../src/createLogger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** A parsed pino JSON log line. The shape is dynamic JSON, so specs read it
 *  through `field()` (which returns `unknown`) rather than via `any`. */
type LogLine = Record<string, unknown>;

/** Walks a path into a parsed JSON log line for assertions, returning the leaf
 *  as `unknown` (callers assert on it directly). Safe on missing segments. */
function field(line: unknown, ...path: Array<string | number>): unknown {
  let cur: unknown = line;
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string | number, unknown>)[key];
  }
  return cur;
}

/** Captures pino JSON lines into a parseable array. */
function makeTestDest(): { dest: Writable; lines: () => LogLine[] } {
  const raw: LogLine[] = [];
  const dest = new Writable({
    write(chunk: Buffer, _enc: string, done: () => void) {
      const text = chunk.toString().trim();
      if (text) {
        for (const line of text.split('\n')) {
          const trimmed = line.trim();
          if (trimmed) {
            try { raw.push(JSON.parse(trimmed)); } catch { /* skip non-JSON */ }
          }
        }
      }
      done();
    },
  });
  return { dest, lines: () => raw };
}

/**
 * Waits one event-loop tick for pino to flush.
 * Safe because pino writes synchronously to an in-memory Writable in this
 * test configuration (no transport worker thread). If pino's internal
 * buffering changes, switch to `pino.destination({ sync: true })` instead.
 */
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

describe('KFLogger', () => {
  describe('basic log output', () => {
    it('writes an info line with service and msg fields', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'debug', destination: dest });

      logger.info('hello world');
      await flush();

      expect(lines()).toHaveLength(1);
      expect(lines()[0]).toMatchObject({ service: 'test-svc', msg: 'hello world' });
      expect(field(lines()[0], 'level')).toBe('info');
    });

    it('info() is an alias for log()', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.log('via log');
      logger.info('via info');
      await flush();

      expect(lines()).toHaveLength(2);
      expect(field(lines()[0], 'level')).toBe('info');
      expect(field(lines()[1], 'level')).toBe('info');
    });

    it('warn() writes a warn-level line', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.warn('something fishy');
      await flush();

      expect(field(lines()[0], 'level')).toBe('warn');
      expect(lines()[0]).toMatchObject({ msg: 'something fishy' });
    });

    it('debug() writes a debug-level line', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'debug', destination: dest });

      logger.debug('trace info');
      await flush();

      expect(field(lines()[0], 'level')).toBe('debug');
    });

    it('verbose() maps to trace level', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'trace', destination: dest });

      logger.verbose('very verbose');
      await flush();

      expect(field(lines()[0], 'level')).toBe('trace');
    });

    it('fatal() writes a fatal-level line', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.fatal('system down');
      await flush();

      expect(field(lines()[0], 'level')).toBe('fatal');
    });

    it('an object message is JSON-stringified, not "[object Object]"', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });
      logger.info({ code: 'E_X', n: 1 } as unknown as string);
      await flush();
      expect(field(lines()[0], 'msg')).toBe('{"code":"E_X","n":1}');
    });
  });

  describe('string context (NestJS compatibility)', () => {
    it('string second arg becomes context field', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.info('starting', 'NestFactory');
      await flush();

      expect(lines()[0]).toMatchObject({ context: 'NestFactory', msg: 'starting' });
    });

    it('string context on warn', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.warn('low memory', 'MemoryService');
      await flush();

      expect(lines()[0]).toMatchObject({ context: 'MemoryService' });
    });

    it('NestJS-forwarded bound context (3rd arg) is captured when 2nd arg is meta', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      // Mirrors what `new Logger('HealthPoller').log(msg, { meta })` forwards as.
      logger.log('kf_health_probe_duration_ms', { entityId: 'a', durationMs: 5 }, 'HealthPoller');
      await flush();

      expect(lines()[0]).toMatchObject({
        context: 'HealthPoller',
        entityId: 'a',
        durationMs: 5,
        msg: 'kf_health_probe_duration_ms',
      });
    });

    it('explicit string context (2nd arg) wins over NestJS-forwarded 3rd arg', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.warn('queue stalled', 'ExplicitCtx', 'BoundCtx');
      await flush();

      expect(lines()[0]).toMatchObject({ context: 'ExplicitCtx' });
    });
  });

  describe('LogContext object', () => {
    it('LogContext fields are merged into the log line', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.info('flow created', { orgId: 'org-123', correlationId: 'req-abc' });
      await flush();

      expect(lines()[0]).toMatchObject({ orgId: 'org-123', correlationId: 'req-abc', msg: 'flow created' });
    });

    it('arbitrary fields in LogContext are included', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.warn('rate limited', { userId: 'u-999', retryAfter: 60 });
      await flush();

      expect(lines()[0]).toMatchObject({ userId: 'u-999', retryAfter: 60 });
    });
  });

  describe('error() serialization', () => {
    it('Error object in second arg is serialized to err field', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      const err = new Error('connection refused');
      logger.error('vault failed', err);
      await flush();

      expect(lines()[0]).toMatchObject({ msg: 'vault failed' });
      expect(field(lines()[0], 'err')).toBeDefined();
      expect(field(lines()[0], 'err', 'message')).toBe('connection refused');
      expect(typeof field(lines()[0], 'err', 'stack')).toBe('string');
    });

    it('Error + LogContext together', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      const err = new Error('timeout');
      logger.error('request failed', err, { orgId: 'org-456' });
      await flush();

      expect(lines()[0]).toMatchObject({ msg: 'request failed', orgId: 'org-456' });
      expect(field(lines()[0], 'err', 'message')).toBe('timeout');
    });

    it('LogContext with err key is also serialized', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      const err = new Error('disk full');
      logger.error('write failed', { err, orgId: 'org-789' });
      await flush();

      expect(field(lines()[0], 'err', 'message')).toBe('disk full');
      expect(lines()[0]).toMatchObject({ orgId: 'org-789' });
    });

    it('NestJS compat: string second arg is stored as stack field', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.error('something broke', 'Error: something broke\n    at Object.<anonymous>');
      await flush();

      expect(lines()[0]).toMatchObject({ msg: 'something broke' });
      expect(field(lines()[0], 'stack')).toContain('Error: something broke');
    });

    // logger-01-F4: a bare `error(someError)` must promote the first-arg Error
    // to the `err` field (stack + diagnostics), not silently drop it.
    it('bare error(Error) promotes the first-arg Error to the err field (logger-01-F4)', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.error(new Error('request failed'));
      await flush();

      expect(field(lines()[0], 'msg')).toBe('request failed');
      expect(field(lines()[0], 'err', 'message')).toBe('request failed');
      expect(typeof field(lines()[0], 'err', 'stack')).toBe('string');
    });

    // logger-01-F4: a bare first-arg AxiosError must still be scrubbed (the err
    // serializer runs because the Error is promoted to the err field).
    it('bare error(AxiosError) is promoted AND credential-scrubbed (logger-01-F4)', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      const e = new Error('Request failed with status code 401') as Error & Record<string, unknown>;
      e.name = 'AxiosError';
      e.isAxiosError = true;
      e.config = {
        url: 'https://api.vendor.com/oauth/token',
        method: 'post',
        headers: { Authorization: 'Bearer FIRST-ARG-SECRET' },
      };
      e.response = { status: 401, statusText: 'Unauthorized', data: { error: 'invalid_grant' } };

      logger.error(e);
      await flush();

      const serialized = JSON.stringify(lines()[0]);
      expect(serialized).not.toContain('FIRST-ARG-SECRET');
      expect(field(lines()[0], 'err', 'message')).toBe('Request failed with status code 401');
      expect(field(lines()[0], 'err', 'config', 'url')).toBe('https://api.vendor.com/oauth/token');
    });
  });

  describe('level gating', () => {
    it('debug messages are suppressed when level is info', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'info', destination: dest });

      logger.debug('this should not appear');
      logger.info('this should appear');
      await flush();

      expect(lines()).toHaveLength(1);
      expect(lines()[0]).toMatchObject({ msg: 'this should appear' });
    });

    it('setLogLevels with warn and error suppresses info', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'debug', destination: dest });

      logger.setLogLevels(['warn', 'error']);
      logger.info('suppressed');
      logger.warn('visible');
      await flush();

      expect(lines()).toHaveLength(1);
      expect(lines()[0]).toMatchObject({ msg: 'visible' });
    });

    it('setLogLevels with verbose maps to trace threshold', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'info', destination: dest });

      logger.setLogLevels(['verbose']);
      logger.verbose('trace-level msg');
      await flush();

      expect(lines()).toHaveLength(1);
      expect(field(lines()[0], 'level')).toBe('trace');
    });

    // LOGGER-4: lock in that setLogLevels(['log']) sets pino threshold to 'info'
    // suppressing debug/verbose but not info/warn/error.
    it("setLogLevels(['log']) sets pino threshold to 'info' — suppresses debug (LOGGER-4)", async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'debug', destination: dest });
      logger.setLogLevels(['log']);
      logger.debug('should be suppressed');
      logger.verbose('also suppressed');
      logger.info('info is visible');
      await flush();
      expect(lines()).toHaveLength(1);
      expect(field(lines()[0], 'msg')).toBe('info is visible');
    });

    // LOGGER-BUG-012: NestJS's empty-levels array means "disable all logging".
    // The old `?? 'info'` fallback kept info/warn/error/fatal flowing; the fix
    // sets pino to 'silent' so an operator that disables logging via
    // setLogLevels([]) truly silences every level.
    it('setLogLevels([]) silences every level (NestJS empty-array contract) (LOGGER-BUG-012)', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'trace', destination: dest });

      logger.setLogLevels([]);
      logger.verbose('suppressed');
      logger.debug('suppressed');
      logger.info('suppressed');
      logger.warn('suppressed');
      logger.error('suppressed');
      logger.fatal('suppressed');
      await flush();

      expect(lines()).toHaveLength(0);
    });

    // LOGGER-TEST-026/027: a non-empty array whose entries all fail to map is a
    // typo / future-NestJS-level path — it must NOT silence (that is reserved
    // for the explicit empty array) and must NOT throw; it falls back to 'info'.
    it("setLogLevels(['bogus']) does not throw and falls back to 'info' — debug suppressed, info visible (LOGGER-TEST-026)", async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'debug', destination: dest });

      expect(() => logger.setLogLevels(['bogus' as LogLevel])).not.toThrow();
      logger.debug('suppressed');
      logger.info('info is visible');
      await flush();

      expect(lines()).toHaveLength(1);
      expect(field(lines()[0], 'msg')).toBe('info is visible');
    });

    // LOGGER-TEST-026: setLogLevels(['fatal']) suppresses error but still emits fatal.
    it("setLogLevels(['fatal']) suppresses error but emits fatal (LOGGER-TEST-026)", async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'trace', destination: dest });

      logger.setLogLevels(['fatal']);
      logger.error('error suppressed');
      logger.fatal('fatal visible');
      await flush();

      expect(lines()).toHaveLength(1);
      expect(field(lines()[0], 'level')).toBe('fatal');
      expect(field(lines()[0], 'msg')).toBe('fatal visible');
    });
  });

  describe('child()', () => {
    it('child logger pre-binds context fields to every call', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      const child = logger.child({ correlationId: 'req-xyz', orgId: 'org-123' });
      child.info('inside request handler');
      await flush();

      expect(lines()[0]).toMatchObject({
        correlationId: 'req-xyz',
        orgId: 'org-123',
        msg: 'inside request handler',
      });
    });

    it('child logger does not affect parent logger', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      const child = logger.child({ correlationId: 'req-xyz' });
      child.info('child message');
      logger.info('parent message');
      await flush();

      expect(lines()).toHaveLength(2);
      expect(field(lines()[0], 'correlationId')).toBe('req-xyz');
      expect(field(lines()[1], 'correlationId')).toBeUndefined();
    });

    it('redacts a secret bound into the child context (no cleartext leak) — HIGH-2', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });
      const child = logger.child({ correlationId: 'req-1', apiKey: 'CHILD-SECRET', token: 'CHILD-TOK' });
      child.info('inside child');
      await flush();
      expect(field(lines()[0], 'correlationId')).toBe('req-1'); // non-secret preserved
      expect(field(lines()[0], 'apiKey')).toBe('[REDACTED]');
      expect(field(lines()[0], 'token')).toBe('[REDACTED]');
      expect(JSON.stringify(lines()[0])).not.toContain('CHILD-SECRET');
      expect(JSON.stringify(lines()[0])).not.toContain('CHILD-TOK');
    });
  });
});

describe('KFLoggerMock', () => {
  it('records log calls without console output', () => {
    const mock = new KFLoggerMock();
    mock.info('hello');
    mock.warn('careful');
    mock.error('boom');

    expect(mock.calls).toHaveLength(3);
    expect(mock.calls[0]).toMatchObject({ level: 'info', message: 'hello' });
    expect(mock.calls[1]).toMatchObject({ level: 'warn', message: 'careful' });
    expect(mock.calls[2]).toMatchObject({ level: 'error', message: 'boom' });
  });

  it('reset() clears recorded calls', () => {
    const mock = new KFLoggerMock();
    mock.info('first');
    mock.reset();

    expect(mock.calls).toHaveLength(0);
  });

  it('child() returns itself (preserves recorded calls)', () => {
    const mock = new KFLoggerMock();
    const child = mock.child({ orgId: 'org-1' });

    child.info('from child');

    expect(mock.calls).toHaveLength(1);
    expect(child).toBe(mock);
  });

  it('log() records at info level', () => {
    const mock = new KFLoggerMock();
    mock.log('nest log');
    expect(mock.calls[0]).toMatchObject({ level: 'info', message: 'nest log' });
  });

  it('debug() records at debug level', () => {
    const mock = new KFLoggerMock();
    mock.debug('debug msg');
    expect(mock.calls[0]).toMatchObject({ level: 'debug', message: 'debug msg' });
  });

  it('verbose() records at verbose level', () => {
    const mock = new KFLoggerMock();
    mock.verbose('verbose msg');
    expect(mock.calls[0]).toMatchObject({ level: 'verbose', message: 'verbose msg' });
  });

  it('fatal() records at fatal level', () => {
    const mock = new KFLoggerMock();
    mock.fatal('fatal msg');
    expect(mock.calls[0]).toMatchObject({ level: 'fatal', message: 'fatal msg' });
  });

  it('exposes a service field and records string context', () => {
    const mock = new KFLoggerMock('svc-under-test');
    expect(mock.service).toBe('svc-under-test');
    mock.warn('low mem', 'MemoryService');
    expect(mock.calls[0]).toMatchObject({ level: 'warn', message: 'low mem', context: 'MemoryService' });
  });

  // LOGGER-2: 3-arg error() form captures err + meta correctly
  it('records err field on 3-arg error() call (LOGGER-2)', () => {
    const mock = new KFLoggerMock();
    const err = new Error('boom');
    mock.error('msg', err, { orgId: '1' });
    expect(mock.calls[0].err).toBe(err);
    expect(mock.calls[0].meta).toEqual({ orgId: '1' });
    expect(mock.calls[0].level).toBe('error');
    expect(mock.calls[0].message).toBe('msg');
  });

  it('records meta on 2-arg error() call with plain object (LOGGER-2)', () => {
    const mock = new KFLoggerMock();
    mock.error('msg', { orgId: '2' });
    expect(mock.calls[0].meta).toEqual({ orgId: '2' });
    expect(mock.calls[0].err).toBeUndefined();
  });

  it('3-arg error() with string context captures context not meta (LOGGER-2)', () => {
    const mock = new KFLoggerMock();
    const err = new Error('oops');
    mock.error('msg', err, 'SomeContext');
    expect(mock.calls[0].err).toBe(err);
    expect(mock.calls[0].context).toBe('SomeContext');
    expect(mock.calls[0].meta).toBeUndefined();
  });

  // Parity with the real logger's current surface (roulette 2026-07-11 mock findings F2–F7).
  describe('real-logger parity (roulette F2–F7)', () => {
    it('bare error(Error) promotes the first-arg Error to err, message = err.message (F2)', () => {
      const mock = new KFLoggerMock();
      const err = new Error('exploded');
      mock.error(err);
      expect(mock.calls[0].err).toBe(err);
      expect(mock.calls[0].message).toBe('exploded');
      expect(mock.calls[0].level).toBe('error');
    });

    it('error(err, {meta}) keeps the first-arg Error promotion alongside meta (F2)', () => {
      const mock = new KFLoggerMock();
      const err = new Error('exploded');
      mock.error(err, { orgId: 'o-1' });
      expect(mock.calls[0].err).toBe(err);
      expect(mock.calls[0].meta).toEqual({ orgId: 'o-1' });
    });

    it('an object message is JSON-stringified like the real logger (F2)', () => {
      const mock = new KFLoggerMock();
      mock.log({ a: 1 });
      expect(mock.calls[0].message).toBe(JSON.stringify({ a: 1 }));
    });

    it('an Error in the meta slot of warn() is promoted to err, not stored as meta (F3)', () => {
      const mock = new KFLoggerMock();
      const err = new Error('careful');
      mock.warn('watch out', err);
      expect(mock.calls[0].err).toBe(err);
      expect(mock.calls[0].meta).toBeUndefined();
    });

    it('Error-in-meta promotion applies to every non-error level (F3)', () => {
      const mock = new KFLoggerMock();
      const err = new Error('e');
      mock.log('m', err);
      mock.debug('m', err);
      mock.verbose('m', err);
      mock.fatal('m', err);
      for (const call of mock.calls) {
        expect(call.err).toBe(err);
        expect(call.meta).toBeUndefined();
      }
    });

    it('warn(msg, err, nestContext) keeps the bound-logger context on the Error branch (F3/L4)', () => {
      const mock = new KFLoggerMock();
      const err = new Error('e');
      mock.warn('m', err, 'BoundLogger');
      expect(mock.calls[0].err).toBe(err);
      expect(mock.calls[0].context).toBe('BoundLogger');
    });

    it('error(msg, stackString) stores the string as stack, not context (F4)', () => {
      const mock = new KFLoggerMock();
      mock.error('boom', 'Error: boom\n    at somewhere');
      expect(mock.calls[0].stack).toBe('Error: boom\n    at somewhere');
      expect(mock.calls[0].context).toBeUndefined();
    });

    it('error(msg, stackString, contextString) captures both stack and context (F4)', () => {
      const mock = new KFLoggerMock();
      mock.error('boom', 'Error: boom\n    at somewhere', 'HttpExceptionFilter');
      expect(mock.calls[0].stack).toBe('Error: boom\n    at somewhere');
      expect(mock.calls[0].context).toBe('HttpExceptionFilter');
    });

    it('log(msg, {meta}, nestContext) records meta AND context together (F5/F6)', () => {
      const mock = new KFLoggerMock();
      mock.log('m', { orgId: 'o-1' }, 'FooService');
      expect(mock.calls[0].meta).toEqual({ orgId: 'o-1' });
      expect(mock.calls[0].context).toBe('FooService');
    });

    it('an explicit string 2nd arg wins over the nestContext 3rd arg (F5)', () => {
      const mock = new KFLoggerMock();
      mock.log('m', 'Explicit', 'Nest');
      expect(mock.calls[0].context).toBe('Explicit');
    });

    it('error(msg, {meta}, contextString) forwards the 3rd arg instead of dropping it (F7)', () => {
      const mock = new KFLoggerMock();
      mock.error('m', { orgId: 'o-1' }, 'Ctx');
      expect(mock.calls[0].meta).toEqual({ orgId: 'o-1' });
      expect(mock.calls[0].context).toBe('Ctx');
    });

    it('error(msg, {a}, {b}) merges both object args into meta like the real bindings spread (F7)', () => {
      const mock = new KFLoggerMock();
      mock.error('m', { a: 1 }, { b: 2 });
      expect(mock.calls[0].meta).toEqual({ b: 2, a: 1 });
    });
  });
});

describe('KFLogger redaction (HIGH-1)', () => {
  function capture(): { logger: KFLogger; lines: () => LogLine[] } {
    const out: LogLine[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _enc: string, cb: () => void) {
        const text = chunk.toString().trim();
        for (const line of text.split('\n')) {
          const t = line.trim();
          if (t) {
            try { out.push(JSON.parse(t)); } catch { /* skip */ }
          }
        }
        cb();
      },
    });
    const logger = new KFLogger({ service: 'test', destination, pretty: false, level: 'trace' });
    return { logger, lines: () => out };
  }

  const topLevelKeys = [
    'password', 'secret', 'apiKey', 'sessionToken', 'registrationToken',
    'token', 'accessToken', 'refreshToken', 'clientSecret', 'authorization',
  ];

  topLevelKeys.forEach((k) => {
    it(`redacts nested *.${k}`, async () => {
      const { logger, lines } = capture();
      logger.log('msg', { creds: { [k]: 'super-secret-value' } });
      await flush();
      expect(field(lines()[0], 'creds', k)).toBe('[REDACTED]');
      expect(JSON.stringify(lines()[0])).not.toContain('super-secret-value');
    });
  });

  it('redacts req.headers.authorization and req.headers.cookie', async () => {
    const { logger, lines } = capture();
    logger.log('req', { req: { headers: { authorization: 'Bearer leak', cookie: 'kf_refresh=leak' } } });
    await flush();
    expect(field(lines()[0], 'req', 'headers', 'authorization')).toBe('[REDACTED]');
    expect(field(lines()[0], 'req', 'headers', 'cookie')).toBe('[REDACTED]');
    expect(JSON.stringify(lines()[0])).not.toContain('leak');
  });

  // bare `key` is intentionally NOT redacted: it is too generic (cache key,
  // map key, idempotency key). Specific secret-shaped keys (apiKey, privateKey,
  // clientSecret, signingSecret) ARE deep-redacted. See remediation M1.
  it('does NOT redact a generic bare `key` field (single-source SENSITIVE_KEYS)', async () => {
    const { logger, lines } = capture();
    logger.log('generic key', { cacheKey: 'visible', nested: { key: 'also-visible' } });
    await flush();
    expect(field(lines()[0], 'cacheKey')).toBe('visible');
    expect(field(lines()[0], 'nested', 'key')).toBe('also-visible');
  });
});

describe('stack-trace cap (LOW-2)', () => {
  function logBigError(nodeEnv: string | undefined): LogLine {
    const prev = process.env.NODE_ENV;
    if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv;
    try {
      const lines: LogLine[] = [];
      const destination = new Writable({
        write(c: Buffer, _e: string, cb: () => void) {
          const t = c.toString().trim();
          for (const line of t.split('\n')) {
            const tr = line.trim();
            if (tr) {
              try { lines.push(JSON.parse(tr)); } catch { /* skip */ }
            }
          }
          cb();
        },
      });
      const logger = new KFLogger({ service: 'test', destination, pretty: false, level: 'trace' });
      const err = new Error('boom');
      err.stack = 'Error: boom\n' + 'a'.repeat(20000);
      logger.error('failed', err);
      return lines[0];
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  }

  it('caps stack at 5000 chars in staging', () => {
    expect((field(logBigError('staging'), 'err', 'stack') as string).length).toBeLessThanOrEqual(5000);
  });
  it('does not cap in development', () => {
    expect((field(logBigError('development'), 'err', 'stack') as string).length).toBeGreaterThan(5000);
  });
  it('does not cap when NODE_ENV is unset (local dev)', () => {
    expect((field(logBigError(undefined), 'err', 'stack') as string).length).toBeGreaterThan(5000);
  });

  // logger-01-F5: the NestJS string-stack second-arg path stores the stack at the
  // top-level `stack` key WITHOUT passing through the err serializer, so it must
  // get the same env-gated 5000-char cap.
  function logBigStringStack(nodeEnv: string | undefined): LogLine {
    const prev = process.env.NODE_ENV;
    if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv;
    try {
      const lines: LogLine[] = [];
      const destination = new Writable({
        write(c: Buffer, _e: string, cb: () => void) {
          const t = c.toString().trim();
          for (const line of t.split('\n')) {
            const tr = line.trim();
            if (tr) {
              try { lines.push(JSON.parse(tr)); } catch { /* skip */ }
            }
          }
          cb();
        },
      });
      const logger = new KFLogger({ service: 'test', destination, pretty: false, level: 'trace' });
      const bigStack = 'Error: boom\n' + 'a'.repeat(20000);
      logger.error('failed', bigStack);
      return lines[0];
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  }

  it('caps a NestJS string-stack second arg at 5000 chars in staging (logger-01-F5)', () => {
    expect((field(logBigStringStack('staging'), 'stack') as string).length).toBeLessThanOrEqual(5000);
  });
  it('does not cap a NestJS string-stack second arg in development (logger-01-F5)', () => {
    expect((field(logBigStringStack('development'), 'stack') as string).length).toBeGreaterThan(5000);
  });
});

describe('shouldUsePretty — pretty defaults OFF under test/prod, ON only in local dev', () => {
  // The pino-pretty transport is a worker thread that can't be resolved under a
  // jest ESM sandbox; defaulting it on in tests broke every consumer spec that
  // boots a real provider graph. This locks the decision so it can't regress.
  const realEnv = process.env.NODE_ENV;
  const realWorker = process.env.JEST_WORKER_ID;

  function setEnv(nodeEnv: string | undefined, jestWorker: string | undefined): void {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    if (jestWorker === undefined) delete process.env.JEST_WORKER_ID;
    else process.env.JEST_WORKER_ID = jestWorker;
  }

  afterEach(() => {
    setEnv(realEnv, realWorker);
  });

  it('defaults OFF when NODE_ENV=test', () => {
    setEnv('test', undefined);
    expect(shouldUsePretty({})).toBe(false);
  });

  it('defaults OFF when a jest worker is active (NODE_ENV unset)', () => {
    setEnv(undefined, '1');
    expect(shouldUsePretty({})).toBe(false);
  });

  it('defaults OFF in production', () => {
    setEnv('production', undefined);
    expect(shouldUsePretty({})).toBe(false);
  });

  it('defaults ON in local dev (NODE_ENV unset, no jest worker)', () => {
    setEnv(undefined, undefined);
    expect(shouldUsePretty({})).toBe(true);
  });

  it('explicit pretty:true wins even under test', () => {
    setEnv('test', '1');
    expect(shouldUsePretty({ pretty: true })).toBe(true);
  });

  it('explicit pretty:false wins even in local dev', () => {
    setEnv(undefined, undefined);
    expect(shouldUsePretty({ pretty: false })).toBe(false);
  });

  it('a custom destination disables pretty regardless of env or explicit pretty:true', () => {
    setEnv(undefined, undefined);
    const dest = new Writable({ write: (_c, _e, cb: () => void) => cb() });
    expect(shouldUsePretty({ destination: dest })).toBe(false);
    expect(shouldUsePretty({ destination: dest, pretty: true })).toBe(false);
  });

  it('constructing a KFLogger with no options under a jest worker does not throw (no worker transport)', () => {
    setEnv('test', '1');
    expect(() => new KFLogger({ service: 'pretty-default-test' })).not.toThrow();
  });

  // LOGGER-3: staging/ci must NOT activate pretty (pino-pretty is a devDep)
  it('defaults OFF when NODE_ENV=staging (LOGGER-3)', () => {
    setEnv('staging', undefined);
    expect(shouldUsePretty({})).toBe(false);
  });

  it('defaults OFF when NODE_ENV=ci (LOGGER-3)', () => {
    setEnv('ci', undefined);
    expect(shouldUsePretty({})).toBe(false);
  });
});

describe('pino-pretty dependency placement (LOW-1)', () => {
  it('pino-pretty is a devDependency, not a runtime dependency', () => {
    const pkg = JSON.parse(
      readFileSync(join(__dirname, '..', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(pkg.dependencies?.['pino-pretty']).toBeUndefined();
    expect(pkg.devDependencies?.['pino-pretty']).toBeDefined();
  });
});

describe('mock is not on the production barrel (MEDIUM-2)', () => {
  it('root barrel does not export KFLoggerMock', async () => {
    const barrel = await import('../src/index.js');
    expect((barrel as Record<string, unknown>).KFLoggerMock).toBeUndefined();
  });
  it('testing subpath exports KFLoggerMock', async () => {
    const testing = await import('../src/testing/index.js');
    expect(typeof (testing as Record<string, unknown>).KFLoggerMock).toBe('function');
  });
});

// ─── S8: deep/recursive redaction + AxiosError scrub (logger.md HIGH-1, HIGH-2) ──
// Parsed JSON log lines have an arbitrary nested shape; specs drill into them via
// the type-safe `field()` accessor (returns `unknown`) — no `any`.

function captureLogger(): { logger: KFLogger; lines: () => LogLine[] } {
  const out: LogLine[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc: string, cb: () => void) {
      const text = chunk.toString().trim();
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (t) {
          try { out.push(JSON.parse(t)); } catch { /* skip */ }
        }
      }
      cb();
    },
  });
  const logger = new KFLogger({ service: 'test', destination, pretty: false, level: 'trace' });
  return { logger, lines: () => out };
}

describe('KFLogger deep redaction (logger.md HIGH-1)', () => {
  const capture = captureLogger;
  const flushAsync = flush;

  // Imported from production source so the test set can never drift (LOGGER-N3).
  const SENSITIVE_KEYS = [...SENSITIVE_KEYS_SET];

  SENSITIVE_KEYS.forEach((k) => {
    it(`redacts a BARE TOP-LEVEL ${k}`, async () => {
      const { logger, lines } = capture();
      // KFLogger public arg order is (msg, meta) — meta is merged at the log root.
      logger.log('top-level cred', { [k]: 'SUPERSECRET' });
      await flushAsync();
      expect(field(lines()[0], k)).toBe('[REDACTED]');
      expect(JSON.stringify(lines()[0])).not.toContain('SUPERSECRET');
    });
  });

  it('redacts a deeply nested {a:{b:{authorization}}} at any depth', async () => {
    const { logger, lines } = capture();
    logger.log('deep cred', { a: { b: { authorization: 'Bearer DEEP-SECRET' } } });
    await flushAsync();
    expect(field(lines()[0], 'a', 'b', 'authorization')).toBe('[REDACTED]');
    expect(JSON.stringify(lines()[0])).not.toContain('DEEP-SECRET');
  });

  it('redacts sensitive keys INSIDE arrays', async () => {
    const { logger, lines } = capture();
    logger.log('array creds', { items: [{ token: 'ARR-TOKEN' }, { secret: 'ARR-SECRET' }] });
    await flushAsync();
    expect(field(lines()[0], 'items', 0, 'token')).toBe('[REDACTED]');
    expect(field(lines()[0], 'items', 1, 'secret')).toBe('[REDACTED]');
    expect(JSON.stringify(lines()[0])).not.toContain('ARR-TOKEN');
    expect(JSON.stringify(lines()[0])).not.toContain('ARR-SECRET');
  });

  it('redaction is case-insensitive on the key name', async () => {
    const { logger, lines } = capture();
    logger.log('mixed case', { nested: { ApiKey: 'CASE-SECRET', AUTHORIZATION: 'CASE-AUTH' } });
    await flushAsync();
    expect(field(lines()[0], 'nested', 'ApiKey')).toBe('[REDACTED]');
    expect(field(lines()[0], 'nested', 'AUTHORIZATION')).toBe('[REDACTED]');
    expect(JSON.stringify(lines()[0])).not.toContain('CASE-SECRET');
    expect(JSON.stringify(lines()[0])).not.toContain('CASE-AUTH');
  });

  it('preserves non-sensitive sibling fields and the message intact', async () => {
    const { logger, lines } = capture();
    logger.log('partial redact', {
      orgId: 'org-123',
      flowId: 'flow-abc',
      nested: { userId: 'u-9', token: 'KILL-ME' },
      count: 42,
    });
    await flushAsync();
    const line = lines()[0];
    expect(field(line, 'orgId')).toBe('org-123');
    expect(field(line, 'flowId')).toBe('flow-abc');
    expect(field(line, 'nested', 'userId')).toBe('u-9');
    expect(field(line, 'nested', 'token')).toBe('[REDACTED]');
    expect(field(line, 'count')).toBe(42);
    expect(field(line, 'msg')).toBe('partial redact');
    expect(JSON.stringify(line)).not.toContain('KILL-ME');
  });

  it('does not crash on a circular reference in the meta object', async () => {
    const { logger, lines } = capture();
    const circular: Record<string, unknown> = { token: 'CIRC-SECRET', label: 'node' };
    circular.self = circular;
    logger.log('circular meta', circular);
    await flushAsync();
    expect(lines()).toHaveLength(1);
    expect(field(lines()[0], 'token')).toBe('[REDACTED]');
    expect(field(lines()[0], 'label')).toBe('node');
    expect(JSON.stringify(lines()[0])).not.toContain('CIRC-SECRET');
  });

  it('still redacts a one-level nested key (no regression from the prior path-based config)', async () => {
    const { logger, lines } = capture();
    logger.log('one level', { creds: { token: 'ONE-LEVEL-SECRET' } });
    await flushAsync();
    expect(field(lines()[0], 'creds', 'token')).toBe('[REDACTED]');
    expect(JSON.stringify(lines()[0])).not.toContain('ONE-LEVEL-SECRET');
  });

  it('passes a Date through intact (does not mangle it to {})', async () => {
    const { logger, lines } = capture();
    logger.log('has date', { startedAt: new Date('2020-01-02T03:04:05.000Z') });
    await flushAsync();
    expect(field(lines()[0], 'startedAt')).toBe('2020-01-02T03:04:05.000Z');
  });

  it('passes a Buffer through to pino as a Buffer, not a byte-index blob', async () => {
    const { logger, lines } = capture();
    logger.log('has buffer', { buf: Buffer.from('hi') });
    await flushAsync();
    expect(field(lines()[0], 'buf', 'type')).toBe('Buffer'); // pino JSON.stringify'd the Buffer via its toJSON()
  });

  it('still redacts a sensitive key nested under a plain object alongside a Date', async () => {
    const { logger, lines } = capture();
    logger.log('mixed', { startedAt: new Date('2020-01-02T03:04:05.000Z'), creds: { token: 'KILL' } });
    await flushAsync();
    expect(field(lines()[0], 'startedAt')).toBe('2020-01-02T03:04:05.000Z');
    expect(field(lines()[0], 'creds', 'token')).toBe('[REDACTED]');
    expect(JSON.stringify(lines()[0])).not.toContain('KILL');
  });

  it('still walks and redacts a null-prototype dictionary', async () => {
    const { logger, lines } = capture();
    const dict: Record<string, unknown> = Object.create(null);
    dict.token = 'NULLPROTO-SECRET';
    dict.orgId = 'org-1';
    logger.log('null proto', { dict });
    await flushAsync();
    expect(field(lines()[0], 'dict', 'token')).toBe('[REDACTED]');
    expect(field(lines()[0], 'dict', 'orgId')).toBe('org-1');
    expect(JSON.stringify(lines()[0])).not.toContain('NULLPROTO-SECRET');
  });

  // LOGGER-1: plain-object at err key must be recursively redacted
  it('redacts a plain object at the err key (LOGGER-1)', async () => {
    const { logger, lines } = capture();
    logger.log('msg', { err: { token: 'SECRET', message: 'x' } });
    await flushAsync();
    expect(field(lines()[0], 'err')).not.toMatchObject({ token: 'SECRET' });
    expect(JSON.stringify(lines()[0])).not.toContain('SECRET');
  });

  it('leaves an actual Error instance at the err key for the serializer (LOGGER-1)', async () => {
    const { logger, lines } = capture();
    logger.log('msg', { err: new Error('boom') });
    await flushAsync();
    const parsed = lines()[0];
    expect(parsed.err).toHaveProperty('message', 'boom');
  });
});

describe('KFLogger AxiosError credential scrub (logger.md HIGH-2)', () => {
  const capture = captureLogger;
  const flushAsync = flush;

  function makeAxiosError(): Error {
    const e = new Error('Request failed with status code 401') as Error & Record<string, unknown>;
    e.name = 'AxiosError';
    e.isAxiosError = true;
    e.code = 'ERR_BAD_REQUEST';
    e.config = {
      url: 'https://api.vendor.com/oauth/token',
      method: 'post',
      headers: {
        Authorization: 'Bearer SECRET-BEARER',
        Cookie: 'sid=SECRET-COOKIE',
        'Content-Type': 'application/json',
      },
      data: '{"client_secret":"SECRET-CLIENT"}',
    };
    e.response = {
      status: 401,
      statusText: 'Unauthorized',
      data: { access_token: 'AT-LEAK', refresh_token: 'RT-LEAK', error: 'invalid_grant' },
    };
    return e;
  }

  it('strips config.headers.Authorization and Cookie from a serialized AxiosError', async () => {
    const { logger, lines } = capture();
    logger.error('vendor oauth failed', makeAxiosError());
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('SECRET-BEARER');
    expect(serialized).not.toContain('SECRET-COOKIE');
    // Header object, if present, must not carry the live values (field() returns
    // undefined when the headers were dropped entirely, which also passes).
    expect(field(lines()[0], 'err', 'config', 'headers', 'Authorization')).not.toBe('Bearer SECRET-BEARER');
    expect(field(lines()[0], 'err', 'config', 'headers', 'Cookie')).not.toBe('sid=SECRET-COOKIE');
  });

  it('scrubs tokens out of response.data on an AxiosError', async () => {
    const { logger, lines } = capture();
    logger.error('vendor oauth failed', makeAxiosError());
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('AT-LEAK');
    expect(serialized).not.toContain('RT-LEAK');
    expect(serialized).not.toContain('SECRET-CLIENT');
  });

  it('keeps useful non-secret diagnostics (message, status, url) on the AxiosError', async () => {
    const { logger, lines } = capture();
    logger.error('vendor oauth failed', makeAxiosError());
    await flushAsync();
    expect(field(lines()[0], 'msg')).toBe('vendor oauth failed');
    expect(field(lines()[0], 'err', 'message')).toBe('Request failed with status code 401');
    expect(typeof field(lines()[0], 'err', 'stack')).toBe('string');
    // The request URL is safe to log; the response status is a useful diagnostic.
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).toContain('https://api.vendor.com/oauth/token');
    expect(serialized).toContain('401');
  });

  it('leaves a plain (non-Axios) Error serialization intact', async () => {
    const { logger, lines } = capture();
    logger.error('plain failure', new Error('connection refused'));
    await flushAsync();
    expect(field(lines()[0], 'err', 'message')).toBe('connection refused');
    expect(typeof field(lines()[0], 'err', 'stack')).toBe('string');
  });

  it('drops err.request entirely (it can carry the outgoing header block)', async () => {
    const { logger, lines } = capture();
    const e = makeAxiosError() as Error & Record<string, unknown>;
    e.request = { _header: 'POST /oauth/token HTTP/1.1\r\nAuthorization: Bearer REQ-SECRET\r\n' };
    logger.error('vendor oauth failed', e);
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('REQ-SECRET');
    expect(field(lines()[0], 'err', 'request')).toBeUndefined();
  });

  it('does not echo a non-JSON (string) response.data body', async () => {
    const { logger, lines } = capture();
    const e = makeAxiosError() as Error & Record<string, unknown>;
    e.response = { status: 401, statusText: 'Unauthorized', data: '{"access_token":"STR-LEAK"}' };
    logger.error('vendor oauth failed', e);
    await flushAsync();
    expect(JSON.stringify(lines()[0])).not.toContain('STR-LEAK');
    expect(field(lines()[0], 'err', 'response', 'status')).toBe(401);
  });

  // logger-01-F6: a large plain-object response.data body must be size-bounded
  // outside dev so a noisy vendor error can't bloat the log line.
  it('truncates an oversized object response.data outside dev (logger-01-F6)', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'staging';
    try {
      const { logger, lines } = capture();
      const e = makeAxiosError() as Error & Record<string, unknown>;
      // A big validation-error-array-style body (well over the 8000-char cap).
      const bigErrors = Array.from({ length: 1000 }, (_, i) => ({
        field: `field_${i}`,
        message: 'this value is invalid and the explanation is rather long',
      }));
      e.response = { status: 422, statusText: 'Unprocessable Entity', data: { errors: bigErrors } };
      logger.error('vendor validation failed', e);
      await flushAsync();
      const data = field(lines()[0], 'err', 'response', 'data');
      expect(typeof data).toBe('string');
      expect(data as string).toMatch(/^\[response\.data truncated: \d+ chars\]$/);
      // Diagnostics still present
      expect(field(lines()[0], 'err', 'response', 'status')).toBe(422);
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  });

  it('does NOT truncate a small object response.data, and still redacts it (logger-01-F6)', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'staging';
    try {
      const { logger, lines } = capture();
      const e = makeAxiosError() as Error & Record<string, unknown>;
      e.response = {
        status: 401,
        statusText: 'Unauthorized',
        data: { error: 'invalid_grant', access_token: 'SMALL-LEAK' },
      };
      logger.error('vendor oauth failed', e);
      await flushAsync();
      // Small body is kept as an object and its secret is redacted (not truncated).
      expect(field(lines()[0], 'err', 'response', 'data', 'error')).toBe('invalid_grant');
      expect(field(lines()[0], 'err', 'response', 'data', 'access_token')).toBe('[REDACTED]');
      expect(JSON.stringify(lines()[0])).not.toContain('SMALL-LEAK');
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  });

  // logger-01-F1: AxiosHeaders is a class instance (non-plain prototype) so
  // redactDeep short-circuits and returns it UNTOUCHED, leaking Authorization /
  // Cookie / x-api-key verbatim. The fix must normalize headers to a plain dict
  // BEFORE passing to redactDeep AND delete credential keys by case-insensitive
  // name as a primary defense.
  it('redacts Authorization, Cookie, and x-api-key when config.headers is a class instance (logger-01-F1)', async () => {
    // Simulate a real axios 1.x AxiosHeaders instance: a class whose prototype
    // is NOT Object.prototype, so redactDeep's plain-object guard returns early.
    class FakeAxiosHeaders {
      [key: string]: unknown;
      constructor(init: Record<string, unknown>) {
        Object.assign(this, init);
      }
      toJSON(): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(this)) out[k] = (this as Record<string, unknown>)[k];
        return out;
      }
    }

    const { logger, lines } = capture();
    const e = new Error('Request failed with status code 401') as Error & Record<string, unknown>;
    e.name = 'AxiosError';
    e.isAxiosError = true;
    e.config = {
      url: 'https://api.vendor.com/oauth/token',
      method: 'post',
      headers: new FakeAxiosHeaders({
        Authorization: 'Bearer LIVE-TOKEN',
        'x-api-key': 'LIVE-KEY',
        Cookie: 'sid=LIVE-COOKIE',
        'Content-Type': 'application/json',
      }),
    };
    e.response = {
      status: 401,
      statusText: 'Unauthorized',
      data: { error: 'invalid_grant' },
    };

    logger.error('vendor 401', e);
    await flushAsync();

    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('LIVE-TOKEN');
    expect(serialized).not.toContain('LIVE-KEY');
    expect(serialized).not.toContain('LIVE-COOKIE');

    // The safe header fields (non-credential) should still be present
    expect(field(lines()[0], 'err', 'config', 'headers', 'Content-Type')).toBe('application/json');

    // Diagnostic fields are preserved
    expect(field(lines()[0], 'err', 'config', 'url')).toBe('https://api.vendor.com/oauth/token');
    expect(field(lines()[0], 'err', 'response', 'status')).toBe(401);
  });

  // X-Auth-Token gap: BigCommerce (and others) send the store API token as
  // X-Auth-Token on every request. It is NOT in SENSITIVE_KEYS (which matches
  // 'token' exactly, not as a substring of 'x-auth-token'), so a 4xx/5xx from
  // BigCommerce would log the live token in cleartext unless it is in
  // CREDENTIAL_HEADER_NAMES (logger-01-F1 follow-up).
  it('redacts X-Auth-Token (BigCommerce) when config.headers is a class instance', async () => {
    class FakeAxiosHeaders {
      [key: string]: unknown;
      constructor(init: Record<string, unknown>) { Object.assign(this, init); }
    }

    const { logger, lines } = capture();
    const e = new Error('Request failed with status code 403') as Error & Record<string, unknown>;
    e.name = 'AxiosError';
    e.isAxiosError = true;
    e.config = {
      url: 'https://api.bigcommerce.com/v2/orders',
      method: 'get',
      headers: new FakeAxiosHeaders({
        'X-Auth-Token': 'LIVE-BC-TOKEN',
        'Content-Type': 'application/json',
      }),
    };
    e.response = { status: 403, statusText: 'Forbidden', data: { title: 'Forbidden' } };

    logger.error('bigcommerce 403', e);
    await flushAsync();

    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('LIVE-BC-TOKEN');
    // Non-credential headers are still present
    expect(field(lines()[0], 'err', 'config', 'headers', 'Content-Type')).toBe('application/json');
  });

  // ioredis adds the refused command to its error: the arguments of AUTH are the password. (logger-920-01)
  it.each([
    ['at the top', (err: Error) => err],
    ['as a cause', (err: Error) => Object.assign(new Error('outer'), { originalError: err })],
    ['in an AggregateError', (err: Error) => new AggregateError([err], 'several')],
  ])('names the command of a Redis error without its arguments, %s', async (_where, wrap) => {
    const { logger, lines } = capture();
    const refused = Object.assign(new Error('WRONGPASS invalid username-password pair'), {
      command: { name: 'auth', args: ['user', 'PASSWORD-1'] },
    });
    logger.error('redis', wrap(refused));
    logger.warn('redis', { err: wrap(refused), other: wrap(refused) });
    await flushAsync();
    const text = JSON.stringify(lines());
    expect(text).not.toContain('PASSWORD-1');
    expect(text.match(/"command":\{"name":"auth"\}/g)).toHaveLength(3);
    expect(refused.command.args).toEqual(['user', 'PASSWORD-1']);
  });

  // Node adds the text that is no URL to its error, such as a REDIS_URL with its password. (logger-921-01)
  it.each([
    ['redis://:PASSWORD-1@h:99999999', undefined, '"input":"redis://[REDACTED]"'],
    ['PASSWORD-1@h', undefined, '"input":"[REDACTED]"'],
    ['/x?token=PASSWORD-1', 'http//:PASSWORD-1@h', '"base":"[REDACTED]"'],
  ])('does not print the text of an invalid URL: %s', async (input, base, expected) => {
    const { logger, lines } = capture();
    let err: Error | undefined;
    try {
      new URL(input, base);
    } catch (e) {
      // Jest runs tests in a realm of their own, Node's error is of the outer one: here with its fields.
      err = Object.assign(new TypeError((e as Error).message), { ...(e as Error) });
    }
    logger.error('start', err);
    logger.error('start', new Error('outer', { cause: err }));
    logger.error('start', new AggregateError([err], 'several'));
    await flushAsync();
    const text = JSON.stringify(lines()).replaceAll('\\"', '"');
    expect(text).not.toContain('PASSWORD-1');
    expect(text).toContain(expected);
    expect(text).toContain('ERR_INVALID_URL');
  });

  // LOGGER-SEC-008: an error carrying config+response is axios-shaped; scrub it
  // even when isAxiosError is explicitly false (a retry/wrapper lib can clone an
  // axios error and reset the flag). Fail closed — the structural scrub
  // (url sanitize, config.data drop, request drop, non-plain response.data drop)
  // must run, not just key-name redaction.
  it('scrubs a config+response error even when isAxiosError:false (fail closed, LOGGER-SEC-008)', async () => {
    const { logger, lines } = capture();
    const err = Object.assign(new Error('fetch fail'), {
      config: {
        url: '/api',
        method: 'post',
        headers: { Authorization: 'Bearer TOKEN' },
        data: '{"client_secret":"BODY-SECRET"}',
      },
      response: { status: 200, data: { access_token: 'AT' } },
      isAxiosError: false, // wrapper/retry lib reset the flag
    });
    logger.error('oops', err);
    await flushAsync();
    const serialized = lines()[0].err as Record<string, unknown>;
    // The safe config projection ran: url/method kept, request body dropped.
    expect(serialized).toHaveProperty('config');
    expect(field(lines()[0], 'err', 'config', 'url')).toBe('/api');
    expect(field(lines()[0], 'err', 'config', 'data')).toBeUndefined();
    // No credential survives — headers, request body, or response tokens.
    expect(JSON.stringify(lines()[0])).not.toContain('Bearer TOKEN');
    expect(JSON.stringify(lines()[0])).not.toContain('BODY-SECRET');
    expect(JSON.stringify(lines()[0])).not.toContain('"AT"');
  });
});

// ─── Cluster C: AxiosError hardening — URL sanitize + non-plain body + fail-closed ─
// LOGGER-SEC-008/009/010/011, LOGGER-BUG-002/003.
describe('KFLogger AxiosError hardening (LOGGER-SEC-008/009/010/011, BUG-002/003)', () => {
  const capture = captureLogger;
  const flushAsync = flush;

  function makeAxios(overrides: { config?: Record<string, unknown>; response?: Record<string, unknown> }): Error & Record<string, unknown> {
    const e = new Error('Request failed with status code 401') as Error & Record<string, unknown>;
    e.name = 'AxiosError';
    e.isAxiosError = true;
    e.config = overrides.config ?? { url: 'https://api.vendor.com/x', method: 'get', headers: {} };
    e.response = overrides.response ?? { status: 401, statusText: 'Unauthorized', data: { error: 'x' } };
    return e;
  }

  // LOGGER-SEC-009/010: query-string credential in config.url must be redacted.
  it('redacts a credential query parameter in config.url, keeping benign params', async () => {
    const { logger, lines } = capture();
    logger.error('vendor 401', makeAxios({
      config: { url: 'https://api.vendor.com/v1/items?api_key=LIVE-QS-KEY&page=2', method: 'get', headers: {} },
    }));
    await flushAsync();
    const url = field(lines()[0], 'err', 'config', 'url') as string;
    expect(JSON.stringify(lines()[0])).not.toContain('LIVE-QS-KEY');
    expect(url).toContain('page=2');            // benign diagnostic param kept
    expect(url).toContain('api.vendor.com');     // origin + path kept
    expect(url).toContain('/v1/items');
  });

  it('redacts a variety of credential query param names in config.url', async () => {
    const { logger, lines } = capture();
    logger.error('vendor 401', makeAxios({
      config: { url: 'https://maps.googleapis.com/x?key=GKEY&access_token=AT2&sig=SIGVAL&token=TOK', method: 'get', headers: {} },
    }));
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('GKEY');
    expect(serialized).not.toContain('AT2');
    expect(serialized).not.toContain('SIGVAL');
    expect(serialized).not.toContain('TOK');
  });

  // LOGGER-SEC-009: userinfo credentials (user:pass@host) must be stripped.
  it('strips userinfo credentials from config.url', async () => {
    const { logger, lines } = capture();
    logger.error('vendor 401', makeAxios({
      config: { url: 'https://svcuser:SUPERPASS@api.vendor.com/v1/x', method: 'get', headers: {} },
    }));
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('SUPERPASS');
    expect(serialized).not.toContain('svcuser:SUPERPASS');
  });

  // Relative URL (no origin) still gets query-param redaction.
  it('redacts credential query params in a relative config.url', async () => {
    const { logger, lines } = capture();
    logger.error('vendor 401', makeAxios({
      config: { url: '/oauth/token?client_secret=REL-SECRET&grant_type=code', method: 'post', headers: {} },
    }));
    await flushAsync();
    const url = field(lines()[0], 'err', 'config', 'url') as string;
    expect(JSON.stringify(lines()[0])).not.toContain('REL-SECRET');
    expect(url).toContain('grant_type=code');
  });

  // LOGGER-TEST-019/020: response.headers (Set-Cookie), response.config, and
  // response.request are intentionally excluded from the scrubbed AxiosError
  // projection — only status/statusText/data survive. Lock it so a regression to
  // `...response` can't leak a Set-Cookie / Authorization from the response side.
  it('excludes response.headers (Set-Cookie), response.config, and response.request from the scrub', async () => {
    const { logger, lines } = capture();
    logger.error('vendor 401', makeAxios({
      response: {
        status: 401,
        statusText: 'Unauthorized',
        data: { error: 'invalid_grant' },
        headers: { 'set-cookie': 'session=RESP-COOKIE-LEAK; HttpOnly', 'x-secret': 'RESP-HDR-LEAK' },
        config: { headers: { Authorization: 'Bearer RESP-CFG-LEAK' } },
        request: { _header: 'GET / HTTP/1.1\r\nAuthorization: Bearer REQ-LEAK\r\n' },
      },
    }));
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('RESP-COOKIE-LEAK');
    expect(serialized).not.toContain('RESP-HDR-LEAK');
    expect(serialized).not.toContain('RESP-CFG-LEAK');
    expect(serialized).not.toContain('REQ-LEAK');
    // Only the safe diagnostics survive on the response projection.
    expect(field(lines()[0], 'err', 'response', 'status')).toBe(401);
    expect(field(lines()[0], 'err', 'response', 'headers')).toBeUndefined();
    expect(field(lines()[0], 'err', 'response', 'config')).toBeUndefined();
    expect(field(lines()[0], 'err', 'response', 'request')).toBeUndefined();
  });

  // LOGGER-SEC-011 / LOGGER-BUG-002: a Buffer/binary response.data must be
  // dropped, not emitted as {type:Buffer,data:[...bytes]} (byte-encoded tokens).
  it('drops a Buffer response.data instead of byte-encoding it (outside dev)', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'staging';
    try {
      const { logger, lines } = capture();
      const bodyBuf = Buffer.from(JSON.stringify({ access_token: 'BUF-LEAK-TOKEN' }));
      logger.error('vendor 401', makeAxios({
        response: { status: 401, statusText: 'Unauthorized', data: bodyBuf },
      }));
      await flushAsync();
      const serialized = JSON.stringify(lines()[0]);
      expect(serialized).not.toContain('BUF-LEAK-TOKEN');
      // The bytes of 'BUF-LEAK-TOKEN' must not be emitted as a Buffer byte array.
      expect(serialized).not.toContain('"type":"Buffer"');
      expect(field(lines()[0], 'err', 'response', 'data')).toBe('[REDACTED]');
      expect(field(lines()[0], 'err', 'response', 'status')).toBe(401);
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  });

  it('drops a typed-array response.data instead of emitting its bytes', async () => {
    const { logger, lines } = capture();
    const bytes = new TextEncoder().encode('{"refresh_token":"UINT8-LEAK"}');
    logger.error('vendor 401', makeAxios({
      response: { status: 500, statusText: 'Server Error', data: bytes },
    }));
    await flushAsync();
    expect(JSON.stringify(lines()[0])).not.toContain('UINT8-LEAK');
    expect(field(lines()[0], 'err', 'response', 'data')).toBe('[REDACTED]');
  });

  // LOGGER-BUG-003: credential-shaped own props on an Error — including the new
  // normalized-variant keys — are redacted in the err-serializer output.
  it('redacts new-variant credential own-props on an Error (LOGGER-BUG-003)', async () => {
    const { logger, lines } = capture();
    const err = Object.assign(new Error('boom'), {
      private_key: 'PK-LEAK', idToken: 'IDT-LEAK', webhookSecret: 'WHS-LEAK', orgId: 'org-1',
    });
    logger.error('enriched', err);
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('PK-LEAK');
    expect(serialized).not.toContain('IDT-LEAK');
    expect(serialized).not.toContain('WHS-LEAK');
    expect(field(lines()[0], 'err', 'private_key')).toBe('[REDACTED]');
    expect(field(lines()[0], 'err', 'idToken')).toBe('[REDACTED]');
    expect(field(lines()[0], 'err', 'webhookSecret')).toBe('[REDACTED]');
    expect(field(lines()[0], 'err', 'orgId')).toBe('org-1');
  });
});

// ─── AxiosError credentials leak from EVERY position, not just top-level `err` ──
// redactDeep short-circuits on any Error (class instance) and pino applies the
// `err` serializer to the TOP-LEVEL `err` key ONLY. So an AxiosError under any
// other key, nested under a nested `err`, or wrapped inside another Error /
// AggregateError was serialized via its own-enumerable props (config.headers,
// response.data) verbatim — leaking Authorization / Cookie / OAuth tokens.
// These lock the leak closed at all four positions (LOGGER-SEC-001..004,
// LOGGER-BUG-001, LOGGER-XUX-001, LOGGER-TEST-001).
describe('KFLogger AxiosError scrub applies at ANY position (LOGGER-SEC-001..004)', () => {
  const capture = captureLogger;
  const flushAsync = flush;

  function makeAxiosError(): Error & Record<string, unknown> {
    const e = new Error('Request failed with status code 401') as Error & Record<string, unknown>;
    e.name = 'AxiosError';
    e.isAxiosError = true;
    e.code = 'ERR_BAD_REQUEST';
    e.config = {
      url: 'https://api.vendor.com/oauth/token',
      method: 'post',
      headers: {
        Authorization: 'Bearer LEAK-BEARER',
        Cookie: 'sid=LEAK-COOKIE',
        'Content-Type': 'application/json',
      },
      data: '{"client_secret":"LEAK-CLIENT"}',
    };
    e.response = {
      status: 401,
      statusText: 'Unauthorized',
      data: { access_token: 'LEAK-AT', refresh_token: 'LEAK-RT', error: 'invalid_grant' },
    };
    return e;
  }

  function assertNoCredentials(line: LogLine): void {
    const serialized = JSON.stringify(line);
    expect(serialized).not.toContain('LEAK-BEARER');
    expect(serialized).not.toContain('LEAK-COOKIE');
    expect(serialized).not.toContain('LEAK-CLIENT');
    expect(serialized).not.toContain('LEAK-AT');
    expect(serialized).not.toContain('LEAK-RT');
  }

  // (a) AxiosError under a NON-`err` key (the `{ error: err }` vs `{ err }` typo class).
  it('scrubs an AxiosError placed under a non-err key (error) — LOGGER-SEC-001 / LOGGER-BUG-001', async () => {
    const { logger, lines } = capture();
    logger.error('vendor call failed', { error: makeAxiosError(), orgId: 'org-1' });
    await flushAsync();
    assertNoCredentials(lines()[0]);
    // Non-secret sibling context survives.
    expect(field(lines()[0], 'orgId')).toBe('org-1');
    // The error is still serialized (message + a safe diagnostic survive).
    expect(field(lines()[0], 'error', 'message')).toBe('Request failed with status code 401');
  });

  it('scrubs an AxiosError placed under a non-err key (cause) — LOGGER-TEST-001', async () => {
    const { logger, lines } = capture();
    logger.info('x', { cause: makeAxiosError() });
    await flushAsync();
    assertNoCredentials(lines()[0]);
  });

  // (b) AxiosError nested under a nested `err` key (depth >= 1).
  it('scrubs an AxiosError nested under a nested err key — LOGGER-SEC-002 / LOGGER-XUX-001', async () => {
    const { logger, lines } = capture();
    logger.error('vendor failed', { ctx: { err: makeAxiosError() } });
    await flushAsync();
    assertNoCredentials(lines()[0]);
  });

  it('scrubs an AxiosError nested inside an array of results — LOGGER-SEC-002', async () => {
    const { logger, lines } = capture();
    logger.log('batch done', { results: [{ err: makeAxiosError() }] });
    await flushAsync();
    assertNoCredentials(lines()[0]);
  });

  // (c) AxiosError wrapped inside another Error / AggregateError.
  it('scrubs an AxiosError wrapped in an own property of another Error — LOGGER-SEC-003', async () => {
    const { logger, lines } = capture();
    const wrapped = Object.assign(new Error('sync failed'), { originalError: makeAxiosError() });
    logger.error('sync failed', wrapped);
    await flushAsync();
    assertNoCredentials(lines()[0]);
    // Wrapper diagnostics survive.
    expect(field(lines()[0], 'err', 'message')).toBe('sync failed');
  });

  it('scrubs AxiosErrors inside an AggregateError.errors array — LOGGER-SEC-003', async () => {
    const { logger, lines } = capture();
    const agg = new AggregateError([makeAxiosError(), makeAxiosError()], 'all vendor calls failed');
    logger.error('aggregate failure', agg);
    await flushAsync();
    assertNoCredentials(lines()[0]);
  });

  it('scrubs an AxiosError attached as an Error cause under a non-err key — LOGGER-SEC-003', async () => {
    const { logger, lines } = capture();
    const wrapped = new Error('wrapper', { cause: makeAxiosError() });
    logger.error('failed', { failure: wrapped });
    await flushAsync();
    assertNoCredentials(lines()[0]);
  });

  // (d) Credential-shaped own properties on a plain (non-Axios) Error.
  it('redacts credential-shaped own properties on a plain Error at the err key — LOGGER-SEC-004', async () => {
    const { logger, lines } = capture();
    const err = Object.assign(new Error('boom'), { token: 'OWN-TOKEN', apiKey: 'OWN-APIKEY', orgId: 'org-9' });
    logger.error('enriched error', err);
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('OWN-TOKEN');
    expect(serialized).not.toContain('OWN-APIKEY');
    expect(field(lines()[0], 'err', 'token')).toBe('[REDACTED]');
    expect(field(lines()[0], 'err', 'apiKey')).toBe('[REDACTED]');
    // Non-secret own property and message survive.
    expect(field(lines()[0], 'err', 'orgId')).toBe('org-9');
    expect(field(lines()[0], 'err', 'message')).toBe('boom');
  });

  it('redacts credential-shaped own properties on a plain Error under a non-err key — LOGGER-SEC-004', async () => {
    const { logger, lines } = capture();
    const err = Object.assign(new Error('boom'), { password: 'OWN-PASSWORD' });
    logger.error('enriched error', { failure: err });
    await flushAsync();
    expect(JSON.stringify(lines()[0])).not.toContain('OWN-PASSWORD');
    expect(field(lines()[0], 'failure', 'password')).toBe('[REDACTED]');
  });
});

// ─── Cluster A: key coverage — SENSITIVE_KEYS twins + CREDENTIAL_HEADER_NAMES ──
// LOGGER-SEC-005/006/007, LOGGER-XUX-002, LOGGER-TEST-002. Redaction was
// exact-match only (private_key != privateKey) and CREDENTIAL_HEADER_NAMES was
// not a subset of SENSITIVE_KEYS, so plain-meta header dicts leaked. Matching is
// now separator-insensitive and the two sets are unified.
describe('KFLogger key coverage (LOGGER-SEC-005/006/007, XUX-002, TEST-002)', () => {
  const capture = captureLogger;
  const flushAsync = flush;

  // LOGGER-SEC-006/007: snake_case / camelCase twins + previously-missing keys
  // are all redacted from plain-object meta, at any depth.
  const twinKeys = [
    'private_key', 'privateKey',
    'session_token', 'sessionToken',
    'signing_secret', 'signingSecret',
    'registration_token', 'registrationToken',
    'id_token', 'idToken',
    'authToken', 'auth_token',
    'apiSecret', 'api_secret',
    'webhookSecret', 'webhook_secret',
    'bearerToken',
    'x-goog-api-key',
  ];
  twinKeys.forEach((k) => {
    it(`redacts the credential-key variant "${k}" in plain meta`, async () => {
      const { logger, lines } = capture();
      logger.warn('vendor call', { creds: { [k]: 'TWIN-SECRET-VALUE' } });
      await flushAsync();
      expect(field(lines()[0], 'creds', k)).toBe('[REDACTED]');
      expect(JSON.stringify(lines()[0])).not.toContain('TWIN-SECRET-VALUE');
    });
  });

  // LOGGER-SEC-005 / LOGGER-XUX-002: x-auth-token and authentication existed only
  // in CREDENTIAL_HEADER_NAMES (AxiosError path). A plain-meta headers dict
  // carrying them must now also be redacted.
  it('redacts x-auth-token and authentication from a plain-object headers dict', async () => {
    const { logger, lines } = capture();
    logger.warn('bigcommerce 403', {
      headers: { 'x-auth-token': 'BC-STORE-TOKEN', authentication: 'AUTHN-SECRET' },
    });
    await flushAsync();
    expect(field(lines()[0], 'headers', 'x-auth-token')).toBe('[REDACTED]');
    expect(field(lines()[0], 'headers', 'authentication')).toBe('[REDACTED]');
    expect(JSON.stringify(lines()[0])).not.toContain('BC-STORE-TOKEN');
    expect(JSON.stringify(lines()[0])).not.toContain('AUTHN-SECRET');
  });

  // LOGGER-TEST-002 / LOGGER-SEC-005: CREDENTIAL_HEADER_NAMES is now exported and
  // a strict subset of the deep-redaction set — every header name it lists is
  // redacted from plain-object meta (the drift-proof guarantee SENSITIVE_KEYS has).
  it('every CREDENTIAL_HEADER_NAMES entry is redacted from plain-object meta (subset lock)', async () => {
    for (const header of CREDENTIAL_HEADER_NAMES_SET) {
      const { logger, lines } = capture();
      logger.warn('req diag', { headers: { [header]: 'HEADER-DRIFT-SECRET' } });
      await flushAsync();
      expect(field(lines()[0], 'headers', header)).toBe('[REDACTED]');
      expect(JSON.stringify(lines()[0])).not.toContain('HEADER-DRIFT-SECRET');
    }
  });

  // LOGGER-TEST-002: every credential header is scrubbed on the class-instance
  // AxiosError path (logger-01-F1), not only the 4 that had ad-hoc specs.
  it('every CREDENTIAL_HEADER_NAMES entry is scrubbed on a class-instance AxiosError header', async () => {
    class FakeAxiosHeaders {
      [key: string]: unknown;
      constructor(init: Record<string, unknown>) { Object.assign(this, init); }
    }
    for (const header of CREDENTIAL_HEADER_NAMES_SET) {
      const { logger, lines } = capture();
      const e = new Error('Request failed with status code 401') as Error & Record<string, unknown>;
      e.name = 'AxiosError';
      e.isAxiosError = true;
      e.config = {
        url: 'https://api.vendor.com/x',
        method: 'get',
        headers: new FakeAxiosHeaders({ [header]: 'AXIOS-HEADER-SECRET', 'Content-Type': 'application/json' }),
      };
      e.response = { status: 401, statusText: 'Unauthorized', data: { error: 'x' } };
      logger.error('vendor 401', e);
      await flushAsync();
      expect(JSON.stringify(lines()[0])).not.toContain('AXIOS-HEADER-SECRET');
    }
  });
});

// ─── Cluster B: redactDeep robustness — depth cap + DAG memoization ───────────
// LOGGER-PERF-001 (deep nesting threw RangeError out of the log call) and
// LOGGER-PERF-002 (shared subtrees re-walked once per reference path →
// exponential CPU/allocation on DAG-shaped meta).
describe('KFLogger redactDeep robustness (LOGGER-PERF-001, LOGGER-PERF-002)', () => {
  const capture = captureLogger;
  const flushAsync = flush;

  it('does not throw on deeply nested meta and truncates at the depth cap (LOGGER-PERF-001)', async () => {
    const { logger, lines } = capture();
    // Far deeper than the uncapped recursion could survive (RangeError class).
    let deep: Record<string, unknown> = { bottom: 'DEEP-BOTTOM-SECRET' };
    for (let i = 0; i < 20000; i++) deep = { child: deep };
    expect(() => { logger.log('deep meta', { deep }); }).not.toThrow();
    await flushAsync();
    expect(lines()).toHaveLength(1);
    expect(JSON.stringify(lines()[0])).toContain('[Truncated: max depth]');
    // The bottom is below the cap, so it is cut off (never serialized).
    expect(JSON.stringify(lines()[0])).not.toContain('DEEP-BOTTOM-SECRET');
  });

  it('still redacts a secret above the depth cap on deeply nested meta', async () => {
    const { logger, lines } = capture();
    let deep: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 5000; i++) deep = { child: deep };
    logger.log('deep with shallow secret', { token: 'SHALLOW-SECRET', deep });
    await flushAsync();
    expect(field(lines()[0], 'token')).toBe('[REDACTED]');
    expect(JSON.stringify(lines()[0])).not.toContain('SHALLOW-SECRET');
  });

  it('walks each distinct object once on DAG-shaped meta — no exponential re-walk (LOGGER-PERF-002)', async () => {
    const { logger } = capture();
    // A shared leaf reached via 2^12 reference paths. With the old pop-from-seen
    // walk, redactDeep re-reads the leaf once per path (2^12 = 4096 reads). With
    // memoization it is walked once.
    const leaf: Record<string, unknown> = {};
    let reads = 0;
    Object.defineProperty(leaf, 'data', {
      enumerable: true,
      configurable: true,
      get() { reads++; return 'leaf-value'; },
    });
    let node: Record<string, unknown> = leaf;
    for (let i = 0; i < 12; i++) node = { a: node, b: node };
    logger.log('dag meta', { root: node });
    await flushAsync();
    // Memoized: the shared leaf is read a small constant number of times, not 2^12.
    expect(reads).toBeLessThanOrEqual(2);
  });

  it('preserves redaction correctness on a diamond (shared but non-cyclic) subtree', async () => {
    const { logger, lines } = capture();
    const shared: Record<string, unknown> = { token: 'DIAMOND-SECRET', label: 'shared' };
    logger.log('diamond', { left: shared, right: shared });
    await flushAsync();
    expect(field(lines()[0], 'left', 'token')).toBe('[REDACTED]');
    expect(field(lines()[0], 'right', 'token')).toBe('[REDACTED]');
    expect(field(lines()[0], 'left', 'label')).toBe('shared');
    expect(field(lines()[0], 'right', 'label')).toBe('shared');
    expect(JSON.stringify(lines()[0])).not.toContain('DIAMOND-SECRET');
  });
});

// ─── Cluster D: entry-point argument handling ─────────────────────────────────
// LOGGER-SEC-012/013 (object message redaction), LOGGER-XUX-003 / LOGGER-BUG-004
// (Error 2nd arg on non-error methods), LOGGER-BUG-005 (error first-arg
// promotion with a 2nd arg), LOGGER-TEST-003 (3-arg NestJS error),
// LOGGER-PERF-003/004 (level-enabled guard).
describe('KFLogger entry-point argument handling', () => {
  const capture = captureLogger;
  const flushAsync = flush;

  function makeAxiosError(): Error & Record<string, unknown> {
    const e = new Error('Request failed with status code 401') as Error & Record<string, unknown>;
    e.name = 'AxiosError';
    e.isAxiosError = true;
    e.config = {
      url: 'https://api.vendor.com/x',
      method: 'get',
      headers: { Authorization: 'Bearer 2ND-ARG-SECRET', 'Content-Type': 'application/json' },
    };
    e.response = { status: 401, statusText: 'Unauthorized', data: { access_token: 'RESP-2ND-SECRET' } };
    return e;
  }

  // LOGGER-SEC-012/013: an object passed in the MESSAGE slot (the pino-vs-NestJS
  // arg-order trap) is redacted before being JSON.stringify'd into `msg`.
  it('redacts credential fields in an object message before stringifying (LOGGER-SEC-012/013)', async () => {
    const { logger, lines } = capture();
    logger.info({ accessToken: 'MSG-LEAK', orgId: 'org-1', nested: { token: 'MSG-NESTED' } } as unknown as string);
    await flushAsync();
    const msg = field(lines()[0], 'msg') as string;
    expect(msg).not.toContain('MSG-LEAK');
    expect(msg).not.toContain('MSG-NESTED');
    expect(msg).toContain('[REDACTED]');
    expect(msg).toContain('org-1'); // non-secret survives
  });

  it('still stringifies a non-secret object message unchanged', async () => {
    const { logger, lines } = capture();
    logger.info({ code: 'E_X', n: 1 } as unknown as string);
    await flushAsync();
    expect(field(lines()[0], 'msg')).toBe('{"code":"E_X","n":1}');
  });

  // LOGGER-XUX-003 / LOGGER-BUG-004: an Error as the 2nd arg on warn/log/debug/
  // verbose/fatal must be promoted to `err` (scrubbed), not spread as meta.
  (['warn', 'log', 'debug', 'verbose', 'fatal'] as const).forEach((method) => {
    it(`${method}(msg, AxiosError) promotes + scrubs the error instead of leaking headers (LOGGER-XUX-003)`, async () => {
      const { logger, lines } = capture();
      logger[method]('request failed', makeAxiosError() as unknown as never);
      await flushAsync();
      const serialized = JSON.stringify(lines()[0]);
      expect(serialized).not.toContain('2ND-ARG-SECRET');
      expect(serialized).not.toContain('RESP-2ND-SECRET');
      // The error survived as diagnostics (not silently destroyed).
      expect(field(lines()[0], 'err', 'message')).toBe('Request failed with status code 401');
    });

    it(`${method}(msg, plainError) preserves message + stack (not silently dropped) (LOGGER-BUG-004)`, async () => {
      const { logger, lines } = capture();
      logger[method]('something failed', new Error('boom-plain') as unknown as never);
      await flushAsync();
      expect(field(lines()[0], 'err', 'message')).toBe('boom-plain');
      expect(typeof field(lines()[0], 'err', 'stack')).toBe('string');
    });
  });

  // LOGGER-BUG-005: error(err, meta) / error(err, 'Ctx') must still promote the
  // first-arg Error so stack + Axios scrub survive.
  it('error(Error, meta) promotes the first-arg Error to err (LOGGER-BUG-005)', async () => {
    const { logger, lines } = capture();
    logger.error(new Error('boom'), { orgId: 'org-9' });
    await flushAsync();
    expect(field(lines()[0], 'err', 'message')).toBe('boom');
    expect(typeof field(lines()[0], 'err', 'stack')).toBe('string');
    expect(field(lines()[0], 'orgId')).toBe('org-9');
  });

  it('error(AxiosError, meta) promotes AND scrubs the first-arg error (LOGGER-BUG-005)', async () => {
    const { logger, lines } = capture();
    logger.error(makeAxiosError(), { orgId: 'org-9' });
    await flushAsync();
    expect(JSON.stringify(lines()[0])).not.toContain('2ND-ARG-SECRET');
    expect(field(lines()[0], 'err', 'message')).toBe('Request failed with status code 401');
    expect(field(lines()[0], 'orgId')).toBe('org-9');
  });

  it('error(Error, "Ctx") promotes the first-arg Error to err (LOGGER-BUG-005)', async () => {
    const { logger, lines } = capture();
    logger.error(new Error('ctx-boom'), 'SomeContext');
    await flushAsync();
    expect(field(lines()[0], 'err', 'message')).toBe('ctx-boom');
    expect(typeof field(lines()[0], 'err', 'stack')).toBe('string');
  });

  // LOGGER-TEST-003: the canonical NestJS 3-arg forward from app.useLogger.
  it('error(msg, stackString, contextString) — NestJS 3-arg form (LOGGER-TEST-003)', async () => {
    const { logger, lines } = capture();
    logger.error('boom', 'Error: boom\n    at Object.<anonymous>', 'ExceptionsHandler');
    await flushAsync();
    expect(field(lines()[0], 'msg')).toBe('boom');
    expect(field(lines()[0], 'stack')).toContain('Error: boom');
    expect(field(lines()[0], 'context')).toBe('ExceptionsHandler');
  });

  it('error(msg, Error, contextString) captures err + context (LOGGER-TEST-003)', async () => {
    const { logger, lines } = capture();
    logger.error('framework error', new Error('inner'), 'ExceptionsHandler');
    await flushAsync();
    expect(field(lines()[0], 'err', 'message')).toBe('inner');
    expect(field(lines()[0], 'context')).toBe('ExceptionsHandler');
  });

  // LOGGER-PERF-003/004: a suppressed level must not do message serialization
  // (or meta binding) — pino's disabled-level cost must be preserved.
  it('does not serialize the message object for a suppressed level (LOGGER-PERF-003/004)', async () => {
    const out: LogLine[] = [];
    const dest = new Writable({
      write(chunk: Buffer, _enc: string, cb: () => void) {
        const t = chunk.toString().trim();
        for (const line of t.split('\n')) { const s = line.trim(); if (s) { try { out.push(JSON.parse(s)); } catch { /* skip */ } } }
        cb();
      },
    });
    const logger = new KFLogger({ service: 'test', destination: dest, pretty: false, level: 'info' });
    let touched = 0;
    const msg: Record<string, unknown> = {};
    Object.defineProperty(msg, 'field', { enumerable: true, get() { touched++; return 'v'; } });
    logger.debug(msg as unknown as string);   // suppressed at level 'info'
    logger.verbose(msg as unknown as string); // suppressed
    await flushAsync();
    expect(touched).toBe(0);
    expect(out).toHaveLength(0);
  });
});

// ─── Cluster E: real axios AxiosHeaders/AxiosError (LOGGER-TEST-004) ───────────
// The class-instance header scrub (logger-01-F1) was verified only against a
// hand-rolled FakeAxiosHeaders. This exercises it against the REAL axios 1.x
// AxiosHeaders + AxiosError so an upstream change to their internals (headers
// moved behind a Symbol/accessor, own-property layout change) can't leave the
// security fix green while production leaks or drops diagnostics.
describe('KFLogger real-axios credential scrub (LOGGER-TEST-004)', () => {
  const capture = captureLogger;
  const flushAsync = flush;
  const { AxiosError, AxiosHeaders } = axios;

  function realAxiosError(): Error {
    const headers = new AxiosHeaders();
    headers.set('Authorization', 'Bearer REAL-AXIOS-BEARER');
    headers.set('X-Api-Key', 'REAL-AXIOS-KEY');
    headers.set('Cookie', 'sid=REAL-AXIOS-COOKIE');
    headers.set('Content-Type', 'application/json');
    const config = {
      url: 'https://api.vendor.com/oauth/token?api_key=REAL-QS-KEY',
      method: 'post',
      headers,
    } as unknown as InternalAxiosRequestConfig;
    const response = {
      status: 401,
      statusText: 'Unauthorized',
      headers: new AxiosHeaders(),
      config,
      data: { access_token: 'REAL-AXIOS-AT', refresh_token: 'REAL-AXIOS-RT' },
    } as unknown as AxiosResponse;
    return new AxiosError('Request failed with status code 401', 'ERR_BAD_REQUEST', config, {}, response);
  }

  it('scrubs a real AxiosError (headers, url query cred, response tokens) at the err key', async () => {
    const { logger, lines } = capture();
    logger.error('vendor oauth failed', realAxiosError());
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('REAL-AXIOS-BEARER');
    expect(serialized).not.toContain('REAL-AXIOS-KEY');
    expect(serialized).not.toContain('REAL-AXIOS-COOKIE');
    expect(serialized).not.toContain('REAL-AXIOS-AT');
    expect(serialized).not.toContain('REAL-AXIOS-RT');
    expect(serialized).not.toContain('REAL-QS-KEY');
    // Diagnostics survive the scrub.
    expect(field(lines()[0], 'err', 'message')).toBe('Request failed with status code 401');
    expect(field(lines()[0], 'err', 'response', 'status')).toBe(401);
    expect(field(lines()[0], 'err', 'config', 'headers', 'Content-Type')).toBe('application/json');
  });

  it('scrubs a real AxiosError promoted from the meta slot (warn spread path)', async () => {
    const { logger, lines } = capture();
    logger.warn('vendor call failed', realAxiosError() as unknown as never);
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('REAL-AXIOS-BEARER');
    expect(serialized).not.toContain('REAL-AXIOS-AT');
    expect(field(lines()[0], 'err', 'message')).toBe('Request failed with status code 401');
  });

  it('scrubs a real AxiosError nested under a non-err key', async () => {
    const { logger, lines } = capture();
    logger.error('batch failed', { failures: [{ cause: realAxiosError() }] });
    await flushAsync();
    const serialized = JSON.stringify(lines()[0]);
    expect(serialized).not.toContain('REAL-AXIOS-BEARER');
    expect(serialized).not.toContain('REAL-AXIOS-AT');
    expect(serialized).not.toContain('REAL-QS-KEY');
  });
});

// ─── Compound credential-key names (DTO-XUX-002/003/004/005) ──────────────────
// The shared-dto wave proved real DTO fields whose keys the exact-match-on-
// normalized design did NOT cover: their tails ARE credential nouns but the whole
// name isn't an entry. Close the compound-name class via a normalized-suffix rule.
describe('KFLogger compound credential-key redaction (DTO-XUX-002/003/004/005)', () => {
  const capture = captureLogger;
  const flushAsync = flush;

  // The 7 real leaking field names: assist secret-from-form (secretValue),
  // eval settings (anthropic/openai/geminiApiKey), token-svc webhook config
  // (alert/billingWebhookSecret), trigger config (pollingSecret).
  const COMPOUND_SECRETS = ['secretValue', 'anthropicApiKey', 'openaiApiKey', 'geminiApiKey', 'alertWebhookSecret', 'billingWebhookSecret', 'pollingSecret'];

  COMPOUND_SECRETS.forEach((k) => {
    it(`redacts compound key "${k}" in plain meta (top-level + nested)`, async () => {
      const { logger, lines } = capture();
      logger.warn('cfg', { [k]: 'TOP-LEAK', nested: { [k]: 'NESTED-LEAK' } });
      await flushAsync();
      expect(field(lines()[0], k)).toBe('[REDACTED]');
      expect(field(lines()[0], 'nested', k)).toBe('[REDACTED]');
      expect(JSON.stringify(lines()[0])).not.toContain('TOP-LEAK');
      expect(JSON.stringify(lines()[0])).not.toContain('NESTED-LEAK');
    });

    it(`redacts compound key "${k}" bound into a child() logger`, async () => {
      const { logger, lines } = capture();
      const child = logger.child({ correlationId: 'r1', [k]: 'CHILD-LEAK' });
      child.info('inside child');
      await flushAsync();
      expect(field(lines()[0], k)).toBe('[REDACTED]');
      expect(JSON.stringify(lines()[0])).not.toContain('CHILD-LEAK');
    });

    it(`redacts compound key "${k}" as an Error own-property`, async () => {
      const { logger, lines } = capture();
      const err = Object.assign(new Error('boom'), { [k]: 'ERR-LEAK' });
      logger.error('failed', err);
      await flushAsync();
      expect(field(lines()[0], 'err', k)).toBe('[REDACTED]');
      expect(JSON.stringify(lines()[0])).not.toContain('ERR-LEAK');
    });

    it(`redacts compound key "${k}" inside an object message (arg-order trap)`, async () => {
      const { logger, lines } = capture();
      logger.info({ [k]: 'MSG-LEAK', orgId: 'o1' } as unknown as string);
      await flushAsync();
      const msg = field(lines()[0], 'msg') as string;
      expect(msg).not.toContain('MSG-LEAK');
      expect(msg).toContain('[REDACTED]');
    });
  });

  // Negative guards: benign keys that merely CONTAIN a credential noun as a
  // substring (not a compound-safe tail) must NOT be redacted — the suffix rule
  // uses unambiguous tails (apikey/privatekey/…), never bare token/secret/key.
  const BENIGN_KEYS = ['maxTokens', 'tokenCount', 'publicKey', 'keyboardShortcut', 'monkey'];
  BENIGN_KEYS.forEach((k) => {
    it(`does NOT redact benign key "${k}"`, async () => {
      const { logger, lines } = capture();
      logger.info('cfg', { [k]: 'benign-value' });
      await flushAsync();
      expect(field(lines()[0], k)).toBe('benign-value');
    });
  });
});

describe('factory + module (L7)', () => {
  it('createLogger returns a KFLogger', () => {
    expect(createLogger({ service: 'x' })).toBeInstanceOf(KFLogger);
  });
  it('forRoot registers a global KFLogger provider via useValue', () => {
    const mod = KFLoggerModule.forRoot({ service: 'svc' });
    expect(mod.global).toBe(true);
    expect(mod.exports).toContain(KFLogger);
    const provider = mod.providers?.find(
      (p): p is ValueProvider => 'provide' in p && p.provide === KFLogger,
    );
    expect(provider).toBeDefined();
    expect(provider!.useValue).toBeInstanceOf(KFLogger);
  });
});

// ─── Review-roulette findings 2026-07-11 ──────────────────────────────────────
// M1 memo marker-baking, L1 node-budget width, L2 throwing accessor, L4
// nestContext drop on the Error-2nd-arg branch, L5 normalizeKey separators,
// L6 aggregateErrors key-name contract.
describe('KFLogger roulette findings 2026-07-11', () => {
  const capture = captureLogger;
  const flushAsync = flush;

  // M1: the memo must not bake a path-dependent [Circular] marker produced on
  // one reference path into the output served to a DIFFERENT path. `child` is
  // first walked under `root` (where `child.parent === root` IS an ancestor →
  // [Circular]); reached again via `direct`, its `parent` is NOT an ancestor of
  // the walk and must serialize as a real object (whose own `child` back-edge is
  // the actual cycle point).
  it('does not reuse a memoized [Circular] marker on an acyclic reference path (M1)', async () => {
    const { logger, lines } = capture();
    const root: Record<string, unknown> = {};
    const child: Record<string, unknown> = { parent: root, data: 'real' };
    root.child = child;
    logger.log('marker reuse', { root, direct: child });
    await flushAsync();
    const line = lines()[0];
    // Both paths keep the non-marker payload.
    expect(field(line, 'root', 'child', 'data')).toBe('real');
    expect(field(line, 'direct', 'data')).toBe('real');
    // Via `direct`, parent is reachable acyclically: it must be an OBJECT whose
    // own child back-edge is the circular point — not the baked string marker.
    expect(field(line, 'direct', 'parent', 'child')).toBe('[Circular]');
  });

  // L1: the node budget must bound total FIELDS walked, not just container
  // entries — a single very wide object must trip the cap.
  it('truncates a single pathologically wide object at the node budget (L1)', async () => {
    const { logger, lines } = capture();
    const wide: Record<string, number> = {};
    for (let i = 0; i < 100_001; i++) wide[`k${i}`] = i;
    logger.log('wide meta', { wide });
    await flushAsync();
    const out = field(lines()[0], 'wide');
    expect(out).toBeDefined();
    const values = Object.values(out as Record<string, unknown>);
    expect(values.some((v) => v === '[Truncated: max nodes]')).toBe(true);
  });

  // L2: a throwing accessor in plain-object meta must not throw out of the
  // caller's logger.info(...) — the field gets a marker, siblings survive.
  it('a throwing getter in meta does not throw out of the log call (L2)', async () => {
    const { logger, lines } = capture();
    const meta = {
      ok: 1,
      get evil(): string {
        throw new Error('accessor exploded');
      },
      nested: {
        fine: 'yes',
        get deep(): string {
          throw new Error('nested accessor exploded');
        },
      },
    };
    expect(() => logger.info('accessor safety', meta)).not.toThrow();
    await flushAsync();
    const line = lines()[0];
    expect(field(line, 'msg')).toBe('accessor safety');
    expect(field(line, 'ok')).toBe(1);
    expect(field(line, 'evil')).toBe('[Threw on access]');
    expect(field(line, 'nested', 'fine')).toBe('yes');
    expect(field(line, 'nested', 'deep')).toBe('[Threw on access]');
  });

  // L4: warn/log/debug/verbose/fatal with an Error 2nd arg must still apply the
  // 3rd-arg NestJS bound-logger context, like the non-error branch does.
  it('keeps nestContext when an Error is the 2nd arg to warn (L4)', async () => {
    const { logger, lines } = capture();
    logger.warn('partial failure', new Error('downstream 503') as unknown as never, 'SyncService');
    await flushAsync();
    const line = lines()[0];
    expect(field(line, 'context')).toBe('SyncService');
    expect(field(line, 'err', 'message')).toBe('downstream 503');
  });

  // L5: credential keys with `.` or space separators must normalize into the
  // same membership/suffix rules as -/_ twins.
  it('redacts dot- and space-separated credential keys (L5)', async () => {
    const { logger, lines } = capture();
    logger.info('separators', {
      'api.key': 'SEP-DOT-SECRET',
      'api key': 'SEP-SPACE-SECRET',
      'client.secret': 'SEP-DOT-CLIENT',
      'rate.limit': 'not-secret',
    });
    await flushAsync();
    const line = lines()[0];
    expect(field(line, 'api.key')).toBe('[REDACTED]');
    expect(field(line, 'api key')).toBe('[REDACTED]');
    expect(field(line, 'client.secret')).toBe('[REDACTED]');
    expect(field(line, 'rate.limit')).toBe('not-secret');
    expect(JSON.stringify(line)).not.toContain('SEP-DOT-SECRET');
    expect(JSON.stringify(line)).not.toContain('SEP-SPACE-SECRET');
  });

  // L6: contract test — the safe AggregateError re-derivation keys on
  // pino-std-serializers' `aggregateErrors` field name. If pino renames it, this
  // fails loudly instead of the scrub branch silently going dead.
  it('serializes AggregateError under the aggregateErrors key with nested AxiosError scrubbed (L6)', async () => {
    const { logger, lines } = capture();
    const nested = new Error('Request failed with status code 401') as Error & Record<string, unknown>;
    nested.name = 'AxiosError';
    nested.isAxiosError = true;
    nested.config = {
      url: 'https://api.vendor.com/oauth/token',
      method: 'post',
      headers: { Authorization: 'Bearer AGG-LEAK-BEARER' },
      data: '{"client_secret":"AGG-LEAK-CLIENT"}',
    };
    nested.response = { status: 401, data: { access_token: 'AGG-LEAK-AT' } };
    const agg = new AggregateError([nested], 'all vendor calls failed');
    logger.error('aggregate failure', agg);
    await flushAsync();
    const line = lines()[0];
    // Key-name contract: the scrub branch fires on `aggregateErrors`.
    const entries = field(line, 'err', 'aggregateErrors');
    expect(Array.isArray(entries)).toBe(true);
    expect(field(line, 'err', 'aggregateErrors', 0, 'message')).toBe(
      'Request failed with status code 401',
    );
    // Nested axios credential surfaces are gone end-to-end.
    expect(field(line, 'err', 'aggregateErrors', 0, 'config', 'data')).toBeUndefined();
    const serialized = JSON.stringify(line);
    expect(serialized).not.toContain('AGG-LEAK-BEARER');
    expect(serialized).not.toContain('AGG-LEAK-CLIENT');
    expect(serialized).not.toContain('AGG-LEAK-AT');
  });
});

describe('reserved structural keys in caller meta (roulette types.ts M1)', () => {
  it('meta cannot override the per-line service identity on info()', async () => {
    const { dest, lines } = makeTestDest();
    const logger = new KFLogger({ service: 'real-svc', pretty: false, destination: dest });

    logger.info('hello', { service: 'spoofed-svc', orgId: 'org-1' });
    await flush();

    expect(field(lines()[0], 'service')).toBe('real-svc');
    expect(field(lines()[0], 'meta_service')).toBe('spoofed-svc');
    expect(field(lines()[0], 'orgId')).toBe('org-1');
  });

  it('renames every reserved structural key (level/msg/time/pid/hostname) instead of colliding', async () => {
    const { dest, lines } = makeTestDest();
    const logger = new KFLogger({ service: 'real-svc', pretty: false, destination: dest });

    logger.info('hello', { level: 'fatal', msg: 'spoofed-msg', time: 0, pid: -1, hostname: 'spoofed-host' });
    await flush();

    const line = lines()[0];
    expect(field(line, 'level')).toBe('info');
    expect(field(line, 'msg')).toBe('hello');
    expect(field(line, 'meta_level')).toBe('fatal');
    expect(field(line, 'meta_msg')).toBe('spoofed-msg');
    expect(field(line, 'meta_time')).toBe(0);
    expect(field(line, 'meta_pid')).toBe(-1);
    expect(field(line, 'meta_hostname')).toBe('spoofed-host');
  });

  it('error() meta object in the 2nd-arg slot cannot override service', async () => {
    const { dest, lines } = makeTestDest();
    const logger = new KFLogger({ service: 'real-svc', pretty: false, destination: dest });

    logger.error('boom', { service: 'spoofed-svc' });
    await flush();

    expect(field(lines()[0], 'service')).toBe('real-svc');
    expect(field(lines()[0], 'meta_service')).toBe('spoofed-svc');
  });

  it('child() bound context cannot override service', async () => {
    const { dest, lines } = makeTestDest();
    const logger = new KFLogger({ service: 'real-svc', pretty: false, destination: dest });

    logger.child({ service: 'spoofed-svc', correlationId: 'c-1' }).info('from child');
    await flush();

    expect(field(lines()[0], 'service')).toBe('real-svc');
    expect(field(lines()[0], 'meta_service')).toBe('spoofed-svc');
    expect(field(lines()[0], 'correlationId')).toBe('c-1');
  });

  it('context and err keep their existing documented behavior (not renamed)', async () => {
    const { dest, lines } = makeTestDest();
    const logger = new KFLogger({ service: 'real-svc', pretty: false, destination: dest });

    logger.info('hello', { context: 'MetaCtx' });
    await flush();

    expect(field(lines()[0], 'context')).toBe('MetaCtx');
    expect(field(lines()[0], 'meta_context')).toBeUndefined();
  });
});

describe('service name validation (roulette types.ts L4)', () => {
  it('constructor throws on an empty service name', () => {
    expect(() => new KFLogger({ service: '' })).toThrow(/non-empty/);
  });

  it('constructor throws on a whitespace-only service name', () => {
    expect(() => new KFLogger({ service: '   ' })).toThrow(/non-empty/);
  });

  it('createLogger enforces the same guard', () => {
    expect(() => createLogger({ service: '' })).toThrow(/non-empty/);
  });
});

// What code or a library attached to an Error is redacted like any other field.
describe('KFLogger objects attached to an Error (logger-002-01)', () => {
  const body = () => ({ message: 'bad', access_token: 'LEAK-1', nested: { password: 'LEAK-2', message: 'x' } });

  it.each(['err', 'failure'])('redacts an attached object that has a message, at the %s key', async (key) => {
    const { logger, lines } = captureLogger();
    logger.error('call failed', { [key]: Object.assign(new Error('a'), { body: body() }) });
    await flush();
    expect(JSON.stringify(lines()[0])).not.toContain('LEAK');
    expect(field(lines()[0], key, 'body')).toEqual({
      message: 'bad',
      access_token: '[REDACTED]',
      nested: { password: '[REDACTED]', message: 'x' },
    });
  });

  it('redacts the response object of a Nest HttpException', async () => {
    const { logger, lines } = captureLogger();
    logger.error(new HttpException({ message: 'bad', token: 'LEAK-1' }, 400));
    await flush();
    expect(JSON.stringify(lines()[0])).not.toContain('LEAK');
    expect(field(lines()[0], 'err', 'response')).toEqual({ message: 'bad', token: '[REDACTED]' });
  });

  it('redacts an attached error that is no instance of Error, and keeps its message', async () => {
    class ForeignError {
      message = 'foreign';
      token = 'LEAK-1';
      isAxiosError = true;
      config = { url: 'https://u:LEAK-3@api.invalid/x', data: 'LEAK-4' };
      details = body();
    }
    const { logger, lines } = captureLogger();
    logger.error('call failed', Object.assign(new Error('a'), { inner: new ForeignError() }));
    await flush();
    expect(JSON.stringify(lines()[0])).not.toContain('LEAK');
    expect(field(lines()[0], 'err', 'inner', 'type')).toBe('ForeignError');
    expect(field(lines()[0], 'err', 'inner', 'message')).toBe('foreign');
  });

  it('survives an attached object that refers to itself', async () => {
    const loop: Record<string, unknown> = { message: 'bad', token: 'LEAK-1' };
    loop.self = loop;
    const { logger, lines } = captureLogger();
    logger.error('call failed', Object.assign(new Error('a'), { body: loop }));
    await flush();
    expect(field(lines()[0], 'err', 'body')).toEqual({ message: 'bad', token: '[REDACTED]', self: '[Circular]' });
  });
});

describe('KFLogger database errors (logger-002-02)', () => {
  // As typeorm's QueryFailedError: the fields of the driver's error are copied to it.
  function queryFailed(detail: string, code = '23505'): Error {
    const fromDriver = { severity: 'ERROR', code, detail, table: 'users', constraint: 'UQ_email' };
    const driverError = Object.assign(new Error('duplicate key value violates unique constraint "UQ_email"'), fromDriver);
    return Object.assign(new Error(driverError.message), fromDriver, {
      query: 'UPDATE users SET password = $1 WHERE email = $2',
      parameters: ['$2b$HASH', 'a@b.example'],
      driverError,
    });
  }

  it.each(['err', 'failure'])('logs how many parameters a query had, not their values, at the %s key', async (key) => {
    const { logger, lines } = captureLogger();
    logger.error('save failed', { [key]: queryFailed('Key (email)=(a@b.example) already exists.') });
    await flush();
    const text = JSON.stringify(lines()[0]);
    expect(text).not.toContain('HASH');
    expect(text).not.toContain('a@b.example');
    expect(field(lines()[0], key, 'parameters')).toBe('[2 parameters]');
    expect(field(lines()[0], key, 'query')).toBe('UPDATE users SET password = $1 WHERE email = $2');
    expect(field(lines()[0], key, 'constraint')).toBe('UQ_email');
    expect(field(lines()[0], key, 'detail')).toBe('Key (email)=([REDACTED]) already exists.');
    expect(field(lines()[0], key, 'driverError', 'detail')).toBe('Key (email)=([REDACTED]) already exists.');
  });

  it('leaves out the values of a row that a constraint refused', async () => {
    const { logger, lines } = captureLogger();
    logger.error('save failed', queryFailed('Failing row contains (1, a@b.example, $2b$HASH, (x),\n null).'));
    await flush();
    expect(field(lines()[0], 'err', 'detail')).toBe('Failing row contains [REDACTED]');
  });

  it('keeps a detail without values, such as that of a deadlock', async () => {
    const detail = 'Process 1 waits for ShareLock on transaction 2; blocked by process 3.';
    const { logger, lines } = captureLogger();
    logger.error('save failed', queryFailed(detail, '40P01'));
    await flush();
    expect(field(lines()[0], 'err', 'detail')).toBe(detail);
  });

  const logged = async (err: Error): Promise<Record<string, unknown>> => {
    const { logger, lines } = captureLogger();
    logger.error(err);
    await flush();
    expect(JSON.stringify(lines()[0])).not.toContain('SECRET');
    return field(lines()[0], 'err') as Record<string, unknown>;
  };
  const pgError = (message: string, fields: Record<string, unknown>) =>
    Object.assign(new Error(message), { severity: 'ERROR', routine: 'x', ...fields });

  it.each([
    ['Key (name)=(a) SECRET (b) already exists.', 'Key (name)=([REDACTED]) already exists.'],
    ['Key (lower(email))=(SECRET)=(SECRET) already exists.', 'Key (lower(email))=([REDACTED]) already exists.'],
    ['Key (a, b)=(1, SECRET) is not present in table "users".', 'Key (a, b)=([REDACTED]) is not present in table "users".'],
    ['Schlüssel »(email)=(SECRET)« existiert bereits.', 'Schlüssel [REDACTED]'],
    ['Fehlgeschlagene Zeile enthält (1, SECRET (x)).', 'Fehlgeschlagene Zeile enthält [REDACTED]'],
  ])('keeps columns and words of the detail %s', async (detail, expected) => {
    expect((await logged(pgError('refused', { code: '23505', detail }))).detail).toBe(expected);
  });

  it('leaves out the document that Postgres quotes when it refuses JSON', async () => {
    const err = await logged(
      pgError('invalid input syntax for type json', {
        code: '22P02',
        detail: 'Token "SECRET)=(SECRET" is invalid.',
        where: 'JSON data, line 1: {"password":"SECRET\nunnamed portal parameter $1 = \'SECRET\'',
        hint: 'Use "SECRET".',
        internalQuery: 'SELECT SECRET',
        table: 'users',
      }),
    );
    expect(err).toMatchObject({
      detail: 'Token [REDACTED]',
      where: 'JSON data, line [REDACTED]',
      hint: 'Use [REDACTED]',
      internalQuery: '[REDACTED]',
      table: 'users',
      message: 'invalid input syntax for type json',
    });
  });

  it('leaves out what a function of the database wrote into detail and hint', async () => {
    const err = await logged(pgError('refused', { code: 'P0001', routine: 'exec_stmt_raise', detail: 'mail is SECRET', hint: 'not SECRET' }));
    expect(err).toMatchObject({ detail: '[REDACTED]', hint: '[REDACTED]', message: 'refused' });
  });

  it('cuts a value from the message and the stack, also as the cause of another error', async () => {
    const cause = pgError('invalid input syntax for type uuid: "SECRET\nSECRET"', { code: '22P02' });
    expect((await logged(cause)).message).toBe('invalid input syntax for type uuid: [REDACTED]');
    const err = await logged(new Error('load failed', { cause }));
    expect(err.message).toBe('load failed: invalid input syntax for type uuid: [REDACTED]');
    expect(err.stack).toContain('caused by: Error: invalid input syntax for type uuid: [REDACTED]\n');
  });

  it('keeps the message of a violated constraint', async () => {
    const message = 'duplicate key value violates unique constraint "UQ_email"';
    expect((await logged(pgError(message, { code: '23505' }))).message).toBe(message);
  });

  it('logs an error of mysql2 without its values', async () => {
    const mysqlError = (errno: number, message: string) =>
      Object.assign(new Error(message), { errno, sqlState: '23000', sqlMessage: message, sql: "INSERT INTO `user_roles` (email) VALUES ('SECRET')" });
    expect(await logged(mysqlError(1062, "Duplicate entry 'SECRET' for key 'x' SECRET' for key 'users.email'"))).toMatchObject({
      message: "Duplicate entry [REDACTED] for key 'users.email'",
      sqlMessage: "Duplicate entry [REDACTED] for key 'users.email'",
      sql: 'INSERT INTO user_roles [REDACTED]',
    });
    expect((await logged(mysqlError(1366, "Incorrect integer value: 'SECRET' for column 'a' at row 1"))).message).toBe('Incorrect integer value: [REDACTED]');
    expect((await logged(mysqlError(1146, "Table 'app.users' doesn't exist"))).message).toBe("Table 'app.users' doesn't exist");
  });

  it('logs an error of mongodb without its values', async () => {
    const message = 'E11000 duplicate key error collection: db.users index: email_1 dup key: { email: "SECRET" }';
    class MongoBulkWriteError extends Error {
      override get name(): string {
        return 'MongoBulkWriteError';
      }
    }
    const err = Object.assign(new MongoBulkWriteError(message), {
      code: 11000,
      keyPattern: { email: 1 },
      keyValue: { email: 'SECRET' },
      errorResponse: { errmsg: message, keyValue: { email: 'SECRET' } },
      writeErrors: [{ err: { op: { email: 'SECRET' } }, index: 3, code: 11000 }],
      result: new Map([['SECRET', 'SECRET']]),
    });
    expect(await logged(err)).toMatchObject({
      message: 'E11000 duplicate key error collection: db.users index: email_1 dup key: [REDACTED]',
      keyPattern: { email: 1 },
      keyValue: { email: '[REDACTED]' },
      writeErrors: [{ index: 3, code: 11000 }],
    });
  });

  it('takes no longer for a long detail that looks like many keys', async () => {
    const started = Date.now();
    await logged(pgError('refused', { code: '23505', detail: `Key ${'=('.repeat(500_000)}` }));
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('leaves parameters and detail of other errors alone', async () => {
    const { logger, lines } = captureLogger();
    logger.error('x', Object.assign(new Error('a'), { parameters: ['page'], detail: 'Field (a)=(b)' }));
    await flush();
    expect(field(lines()[0], 'err', 'parameters')).toEqual(['page']);
    expect(field(lines()[0], 'err', 'detail')).toBe('Field (a)=(b)');
  });
});
