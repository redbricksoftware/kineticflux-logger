import lib from '@kineticflux/eslint-config/lib';

export default [
  ...lib,
  { files: ['src/**/*.ts', 'tests/**/*.ts'] },
  { ignores: ['dist/**', 'node_modules/**'] },
];
