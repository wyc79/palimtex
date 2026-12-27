/**
 * What the Settings page asks about references' PDFs: the palimtex CLI looks for them in a process
 * of its own, as reading a shared folder for the first time can take minutes.
 */
import * as path from 'node:path';
import { runCli } from '../agent/paper-tools.js';
import type { HostInitParams } from '../shared/protocol.js';
import type { ApiServices } from './vscode/index.js';

/** It answers by itself after 40 s with how far it got. */
const TIMEOUT_MS = 120_000;

type Asked =
  | { look: true; again?: boolean }
  /** A person's answer on the page, as recorded from nobody else. */
  | { confirm: string; pdf?: string; none?: true; takeBack?: true };

export function registerReferences(
  { commands }: Pick<ApiServices, 'commands'>,
  { cliPath }: Pick<HostInitParams, 'cliPath'>,
): void {
  const cli = {
    execPath: process.execPath,
    script: cliPath,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  };
  commands.registerBuiltin('palimtex.app.references', async (root, given) => {
    const asked = given as Asked;
    const args =
      'look' in asked
        ? ['references', 'list', ...(asked.again ? ['--look-again'] : [])]
        : [
            ...['references', 'confirm', '--human-confirm'],
            asked.takeBack
              ? '--take-back'
              : asked.pdf === undefined
                ? '--none'
                : `--pdf=${asked.pdf}`,
            ...['--', asked.confirm],
          ];
    const answer = await runCli(
      { root: path.resolve(String(root)), cli },
      args,
      undefined,
      TIMEOUT_MS,
    );
    if (!answer.ok) throw new Error(answer.error.message);
    return answer.data;
  });
}
