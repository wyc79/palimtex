import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/**
 * Build core + CLI once before any test file runs. CLI tests spawn `packages/cli/dist`;
 * building it from several test files at once raced and left an inconsistent dist.
 */
export default function setup(): void {
  const repoRoot = fileURLToPath(new URL('.', import.meta.url));
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc, '-b', 'packages/core', 'packages/cli'], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
}
