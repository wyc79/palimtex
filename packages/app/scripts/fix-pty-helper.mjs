/**
 * node-pty 1.1.0's macOS prebuilds ship `spawn-helper` without the execute bit, so every
 * terminal fails with "posix_spawnp failed". Run after install (postinstall) and by the build.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export function fixPtyHelper() {
  let prebuilds;
  try {
    const require = createRequire(import.meta.url);
    prebuilds = path.join(path.dirname(require.resolve('node-pty/package.json')), 'prebuilds');
  } catch {
    return;
  }
  if (!fs.existsSync(prebuilds)) return;
  for (const dir of fs.readdirSync(prebuilds)) {
    const helper = path.join(prebuilds, dir, 'spawn-helper');
    if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fixPtyHelper();
}
