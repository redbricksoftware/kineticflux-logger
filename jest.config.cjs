// Native-ESM jest via ts-jest (mirrors shared-dto/token-svc). Requires
// NODE_OPTIONS=--experimental-vm-modules (set in the `test` script). We do NOT
// set isolatedModules: it conflicts with emitDecoratorMetadata (TS1272) and the
// transpile-only path degrades decorator metadata. TS151002 is advisory here.
module.exports = {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  roots: ['<rootDir>/tests'],
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  setupFiles: ['reflect-metadata'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { useESM: true, tsconfig: 'tsconfig.test.json', diagnostics: { ignoreCodes: [151002] } }],
  },
};
