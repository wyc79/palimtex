/**
 * How the built-in agent's engine is bundled (build.mjs, and the test that uses it as built): Pi
 * and its providers, in parts so that a provider's code is read only when it is used.
 */
import * as path from 'node:path';
import { URL, fileURLToPath } from 'node:url';

/** ESM whose CommonJS dependencies still call `require`. */
export const esm = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'linked',
  banner: {
    js: "import { createRequire as __palimtexRequire } from 'node:module'; const require = __palimtexRequire(import.meta.url);",
  },
  logLevel: 'warning',
};

export function agentBundle(outdir) {
  const src = fileURLToPath(new URL('../src', import.meta.url));
  return {
    ...esm,
    minify: true,
    sourcemap: false,
    splitting: true,
    external: ['electron'],
    entryPoints: [path.join(src, 'agent', 'pi-engine.ts')],
    outdir,
    outExtension: { '.js': '.mjs' },
  };
}
