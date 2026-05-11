import { KFLogger } from './kfLogger';
import type { KFLoggerOptions } from './types';

/**
 * Standalone factory — creates a KFLogger without requiring NestJS DI.
 * Use in bootstrap scripts, startup assertions, and non-NestJS contexts.
 *
 * @example
 * const logger = createLogger({ service: 'svc' });
 * logger.info('Server starting');
 */
export function createLogger(options: KFLoggerOptions): KFLogger {
  return new KFLogger(options);
}
