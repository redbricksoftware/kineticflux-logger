import lib from '@kineticflux/eslint-config/lib';

export default [
  ...lib,
  { ignores: ['dist/**', 'node_modules/**'] },
];
