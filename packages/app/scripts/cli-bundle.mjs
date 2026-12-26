/**
 * How the palimtex CLI is bundled for the app (build.mjs, and the test that runs it as shipped):
 * one ESM file, so that the CLI still knows when it is the entry, and beside it PDF.js, which the
 * CLI reads references' PDFs with and no bundle takes in (core's pdf/page-text.ts looks there).
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { esm } from './agent-bundle.mjs';

const require = createRequire(import.meta.url);

/** What of dist/cli the packaged app ships. */
export const CLI_FILES = ['palimtex.mjs', 'pdfjs/pdf.min.mjs', 'pdfjs/pdf.worker.mjs'];

export function cliBundle(outdir) {
  return {
    ...esm,
    entryPoints: [fileURLToPath(new URL('../../cli/src/index.ts', import.meta.url))],
    outfile: path.join(outdir, 'palimtex.mjs'),
  };
}

export function copyPdfjs(outdir) {
  const from = path.join(
    path.dirname(require.resolve('pdfjs-dist/package.json')),
    'legacy',
    'build',
  );
  const to = path.join(outdir, 'pdfjs');
  fs.mkdirSync(to, { recursive: true });
  fs.copyFileSync(path.join(from, 'pdf.min.mjs'), path.join(to, 'pdf.min.mjs'));
  // The name PDF.js itself asks for, without a worker thread.
  fs.copyFileSync(path.join(from, 'pdf.worker.min.mjs'), path.join(to, 'pdf.worker.mjs'));
}
