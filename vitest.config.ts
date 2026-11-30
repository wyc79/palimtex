import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts'],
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
