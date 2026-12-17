import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      'tests/fixtures/**',
      'node_modules/**',
      '.vscode-test/**',
      '.worktrees/**',
      'packages/app/release/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Plain-JS Node scripts (browser and VS Code scenario runners, VS Code scenarios).
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { ...globals.node, WebSocket: 'readonly' } },
  },
  {
    // Shared helpers loaded into scenario pages.
    files: ['scripts/**/*.js'],
    languageOptions: { globals: { ...globals.browser } },
  },
);
