import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { KFLogger } from './kfLogger.js';
import type { KFLoggerOptions } from './types.js';

@Module({})
export class KFLoggerModule {
  /**
   * Register KFLogger as a global NestJS provider.
   * Import once in AppModule — KFLogger is then available in all feature modules.
   *
   * @example
   * // app.module.ts
   * imports: [KFLoggerModule.forRoot({ service: 'svc' })]
   */
  static forRoot(options: KFLoggerOptions): DynamicModule {
    const loggerInstance = new KFLogger(options);
    return {
      module: KFLoggerModule,
      global: true,
      providers: [
        {
          provide: KFLogger,
          useValue: loggerInstance,
        },
      ],
      exports: [KFLogger],
    };
  }
}
