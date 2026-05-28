import { Writable } from 'stream';
import { readFileSync } from 'fs';
import { join } from 'path';
import { KFLogger } from '../src/kfLogger';
import { KFLoggerMock } from '../src/kfLogger.mock';

/** Captures pino JSON lines into a parseable array. */
function makeTestDest(): { dest: Writable; lines: () => Record<string, unknown>[] } {
  const raw: Record<string, unknown>[] = [];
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

/** Wait for pino to flush its async write queue. */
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
      expect((lines()[0] as any).level).toBe('info');
    });

    it('info() is an alias for log()', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.log('via log');
      logger.info('via info');
      await flush();

      expect(lines()).toHaveLength(2);
      expect((lines()[0] as any).level).toBe('info');
      expect((lines()[1] as any).level).toBe('info');
    });

    it('warn() writes a warn-level line', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.warn('something fishy');
      await flush();

      expect((lines()[0] as any).level).toBe('warn');
      expect(lines()[0]).toMatchObject({ msg: 'something fishy' });
    });

    it('debug() writes a debug-level line', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'debug', destination: dest });

      logger.debug('trace info');
      await flush();

      expect((lines()[0] as any).level).toBe('debug');
    });

    it('verbose() maps to trace level', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, level: 'trace', destination: dest });

      logger.verbose('very verbose');
      await flush();

      expect((lines()[0] as any).level).toBe('trace');
    });

    it('fatal() writes a fatal-level line', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.fatal('system down');
      await flush();

      expect((lines()[0] as any).level).toBe('fatal');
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
      expect((lines()[0] as any).err).toBeDefined();
      expect((lines()[0] as any).err.message).toBe('connection refused');
      expect(typeof (lines()[0] as any).err.stack).toBe('string');
    });

    it('Error + LogContext together', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      const err = new Error('timeout');
      logger.error('request failed', err, { orgId: 'org-456' });
      await flush();

      expect(lines()[0]).toMatchObject({ msg: 'request failed', orgId: 'org-456' });
      expect((lines()[0] as any).err.message).toBe('timeout');
    });

    it('LogContext with err key is also serialized', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      const err = new Error('disk full');
      logger.error('write failed', { err, orgId: 'org-789' });
      await flush();

      expect((lines()[0] as any).err.message).toBe('disk full');
      expect(lines()[0]).toMatchObject({ orgId: 'org-789' });
    });

    it('NestJS compat: string second arg is stored as stack field', async () => {
      const { dest, lines } = makeTestDest();
      const logger = new KFLogger({ service: 'test-svc', pretty: false, destination: dest });

      logger.error('something broke', 'Error: something broke\n    at Object.<anonymous>');
      await flush();

      expect(lines()[0]).toMatchObject({ msg: 'something broke' });
      expect((lines()[0] as any).stack).toContain('Error: something broke');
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
      expect((lines()[0] as any).level).toBe('trace');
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
      expect((lines()[0] as any).correlationId).toBe('req-xyz');
      expect((lines()[1] as any).correlationId).toBeUndefined();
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
});

describe('KFLogger redaction (HIGH-1)', () => {
  function capture(): { logger: KFLogger; lines: () => any[] } {
    const out: any[] = [];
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

  function flushAsync(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
  }

  const topLevelKeys = [
    'password', 'secret', 'apiKey', 'sessionToken', 'registrationToken',
    'token', 'accessToken', 'refreshToken', 'clientSecret', 'authorization', 'key',
  ];

  topLevelKeys.forEach((k) => {
    it(`redacts nested *.${k}`, async () => {
      const { logger, lines } = capture();
      logger.log('msg', { creds: { [k]: 'super-secret-value' } });
      await flushAsync();
      expect(lines()[0].creds[k]).toBe('[REDACTED]');
      expect(JSON.stringify(lines()[0])).not.toContain('super-secret-value');
    });
  });

  it('redacts req.headers.authorization and req.headers.cookie', async () => {
    const { logger, lines } = capture();
    logger.log('req', { req: { headers: { authorization: 'Bearer leak', cookie: 'kf_refresh=leak' } } });
    await flushAsync();
    expect(lines()[0].req.headers.authorization).toBe('[REDACTED]');
    expect(lines()[0].req.headers.cookie).toBe('[REDACTED]');
    expect(JSON.stringify(lines()[0])).not.toContain('leak');
  });
});

describe('stack-trace cap (LOW-2)', () => {
  function logBigError(nodeEnv: string): any {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = nodeEnv;
    try {
      const lines: any[] = [];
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
      process.env.NODE_ENV = prev;
    }
  }

  it('caps stack at 5000 chars in staging', () => {
    expect(logBigError('staging').err.stack.length).toBeLessThanOrEqual(5000);
  });
  it('does not cap in development', () => {
    expect(logBigError('development').err.stack.length).toBeGreaterThan(5000);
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
    const barrel = await import('../src/index');
    expect((barrel as any).KFLoggerMock).toBeUndefined();
  });
  it('testing subpath exports KFLoggerMock', async () => {
    const testing = await import('../src/testing/index');
    expect(typeof (testing as any).KFLoggerMock).toBe('function');
  });
});
