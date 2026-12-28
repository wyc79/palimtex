/**
 * The process speech models run in (../src/speech/worker.ts) as one ES module. The runner stays
 * outside it, as installed: it finds its native library beside itself.
 */
import * as path from 'node:path';
import { URL, fileURLToPath } from 'node:url';

export const speechBundle = (outdir) => ({
  entryPoints: [path.join(fileURLToPath(new URL('../src/speech', import.meta.url)), 'worker.ts')],
  outfile: path.join(outdir, 'worker.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'linked',
  external: ['transcribe-cpp'],
  logLevel: 'warning',
});
