import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    globalSetup: ['./vitest.global-setup.ts'],
    // Turns each worker's event loop between tests and fails a test that blocks it for 30 s,
    // so synchronous CLI and latexmk runs cannot add up to vitest's 60 s worker call timeout.
    // Each test file's own folder for PalimTeX's records on this computer (vitest.machine-dir.ts).
    setupFiles: ['./vitest.setup.ts', './vitest.machine-dir.ts'],
    // Scenario tests spawn the CLI and latexmk; under full-suite load 5 s is too tight.
    testTimeout: 30000,
  },
  resolve: {
    alias: {
      '@palimtex/core/browser': fileURLToPath(
        new URL('./packages/core/src/browser.ts', import.meta.url),
      ),
      '@palimtex/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@palimtex/webview-doc/pictures': fileURLToPath(
        new URL('./packages/webview-doc/src/pictures.ts', import.meta.url),
      ),
      '@palimtex/webview-doc': fileURLToPath(
        new URL('./packages/webview-doc/src/index.ts', import.meta.url),
      ),
      '@palimtex/webview-pdf': fileURLToPath(
        new URL('./packages/webview-pdf/src/index.ts', import.meta.url),
      ),
    },
  },
});
