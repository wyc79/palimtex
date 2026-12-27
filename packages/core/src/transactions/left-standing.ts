/**
 * `palimtex recover` with an accept nobody can tell should be undone: its record may be an older
 * copy, or its words were written again since (`recover.ts`). The paper is not changed; of each file
 * that has what the accept wrote, the text from before it and the text now are kept as earlier
 * versions (`../snapshots/kept-texts.ts`), so that the person can still go either way, whatever
 * happens to the folder with the record.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EventActor } from '../events/index.js';
import { keepFileText } from '../snapshots/checkpoints.js';
import {
  type KeptText,
  type KeptTextFrom,
  keptTextName,
  listKeptTexts,
  readKeptText,
} from '../snapshots/kept-texts.js';
import { whyNotWritten } from '../util/atomic-file.js';
import { listed } from '../util/format.js';
import { fromProjectRel } from '../util/paths.js';
import type { TxJournal } from './index.js';
import { type RecoveryResult, recoverIncompleteTransaction } from './recover.js';

export interface AcceptRecovered extends RecoveryResult {
  /** The texts kept of the files whose accept was neither undone nor confirmed. */
  keptTexts?: KeptText[];
}

const PALIMTEX: EventActor = { kind: 'system', name: 'palimtex' };

/** The text as it is kept already, so that a copy put back again and again makes no more of them. */
function keptBefore(root: string, file: string, from: KeptTextFrom, data: Buffer) {
  return listKeptTexts(root, { file }).find((kept) => {
    try {
      return kept.from === from && readKeptText(root, kept.id).bytes.equals(data);
    } catch {
      return false; // Not on this computer yet.
    }
  });
}

async function keep(
  root: string,
  file: string,
  from: KeptTextFrom,
  data: Buffer,
  now: Date,
): Promise<KeptText | undefined> {
  const there = keptBefore(root, file, from, data);
  if (there) return there;
  const made = await keepFileText(root, PALIMTEX, {
    file: fromProjectRel(root, file),
    data,
    name: keptTextName(file, from, now),
    now,
  });
  return made && listKeptTexts(root, { file }).find(({ id }) => id === made.checkpointId);
}

/** {@link recoverIncompleteTransaction}, with both texts kept where it could not be told. */
export async function recoverAccept(
  root: string,
  options: { now?: Date } = {},
): Promise<AcceptRecovered> {
  const result = recoverIncompleteTransaction(root);
  const { leftStanding = [], keptIn, reason, message } = result;
  if (leftStanding.length === 0 || !keptIn || reason === 'undone-before') return result;

  const now = options.now ?? new Date();
  const folder = fromProjectRel(root, keptIn);
  const keptTexts: KeptText[] = [];
  const said: string[] = [];
  try {
    const { sourceTargets } = JSON.parse(
      fs.readFileSync(path.join(folder, 'tx-journal.json'), 'utf8'),
    ) as TxJournal;
    for (const { relPath, backupRelPath } of sourceTargets) {
      if (!leftStanding.includes(relPath)) continue;
      const backup =
        backupRelPath && path.join(folder, path.posix.relative('palimtex/state', backupRelPath));
      const before =
        backup && (await keep(root, relPath, 'before-accept', fs.readFileSync(backup), now));
      const after = await keep(
        root,
        relPath,
        'with-accept',
        fs.readFileSync(fromProjectRel(root, relPath)),
        now,
      );
      if (before) said.push(`${relPath} from before the accept is kept as “${before.name}”.`);
      if (after) said.push(`${relPath} as it is now is kept as “${after.name}”.`);
      for (const kept of [before, after]) if (kept) keptTexts.push(kept);
    }
  } catch (error) {
    said.push(
      `Not every text could be kept as an earlier version (${whyNotWritten(error)}). The files from before the accept are in ${keptIn}.`,
    );
  }
  if (keptTexts.some(({ from }) => from === 'before-accept')) {
    said.push(
      'To undo the accept after all, put the text from before it back: open it under Compare with in the desktop app and choose Put This Text Back, or run “palimtex kept-texts put-back” with its name.',
    );
  }
  const others = leftStanding.filter((relPath) => !keptTexts.some(({ file }) => file === relPath));
  if (others.length > 0) {
    said.push(`What ${listed(others)} held before the accept, if anything, is in ${keptIn}.`);
  }
  return {
    ...result,
    message: [message, ...said].filter(Boolean).join(' '),
    ...(keptTexts.length > 0 ? { keptTexts } : {}),
  };
}
