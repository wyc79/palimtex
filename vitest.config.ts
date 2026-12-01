import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    globalSetup: ['./vitest.global-setup.ts'],
    // Scenario tests spawn the CLI and latexmk; under full-suite load 5 s is too tight.
    testTimeout: 30000,
  },
  resolve: {
    alias: {
      '@palimtex/core/browser': fileURLToPath(
        new URL('./packages/core/src/browser.ts', import.meta.url),
      ),
      '@palimtex/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@palimtex/webview-doc': fileURLToPath(
        new URL('./packages/webview-doc/src/index.ts', import.meta.url),
      ),
      '@palimtex/webview-pdf': fileURLToPath(
        new URL('./packages/webview-pdf/src/index.ts', import.meta.url),
      ),
    },
  },
});
