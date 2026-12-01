import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/dist/**', 'tests/fixtures/**', 'node_modules/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Plain-JS Node scripts (browser scenario runner).
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { ...globals.node, WebSocket: 'readonly' } },
  },
  {
    // Shared helpers loaded into scenario pages.
    files: ['scripts/**/*.js'],
    languageOptions: { globals: { ...globals.browser } },
  },
);
