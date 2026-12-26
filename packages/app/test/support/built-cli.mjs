/**
 * Puts the palimtex CLI in a folder as package.mjs ships it, and nothing else:
 * `node built-cli.mjs <folder>`. For ../cli-bundle.test.ts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import process from 'node:process';
import * as esbuild from 'esbuild';
import { CLI_FILES, cliBundle, copyPdfjs } from '../../scripts/cli-bundle.mjs';

const target = process.argv[2];
const built = `${target}-built`;
await esbuild.build(cliBundle(built));
copyPdfjs(built);
for (const file of CLI_FILES) {
  fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
  fs.copyFileSync(path.join(built, file), path.join(target, file));
}
