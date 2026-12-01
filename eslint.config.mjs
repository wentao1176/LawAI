import js from '@eslint/js';
import ts from 'typescript-eslint';

export default [
  { ignores: ['dist/**', 'release/**', '.qa/**'] },
  { files: ['**/*.{ts,tsx,mjs}'], rules: { 'no-debugger': 'error', 'no-empty': ['error', { allowEmptyCatch: true }] } },
  ...ts.configs.recommended.map(config => ({
    ...config,
    files: ['**/*.{ts,tsx}']
  })),
  { files: ['scripts/**/*.mjs'], rules: { ...js.configs.recommended.rules, 'no-undef': 'off' } }
];
