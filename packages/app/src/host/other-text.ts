/**
 * When another program changed a file under unsaved text, the person chooses which text it gets.
 * The other one is kept as an earlier version of the paper, listed with the ones to compare with.
 */
import * as path from 'node:path';
import { findProjectRoot, hasProjectConfig, keepFileText, localClock } from '@palimtex/core';

function projectOf(file: string): string | undefined {
  const root = findProjectRoot(path.dirname(file));
  return root !== null && hasProjectConfig(root) ? root : undefined;
}

/** Versions are kept where PalimTeX is set up. */
export const isOtherTextKept = (file: string): boolean => projectOf(file) !== undefined;

/** False where they are not. */
export async function keepOtherText(
  file: string,
  data: Buffer,
  whose: 'mine' | 'theirs',
  now = new Date(),
): Promise<boolean> {
  const root = projectOf(file);
  if (!root) return false;
  const { date, hours, minutes } = localClock(now);
  const from = whose === 'mine' ? 'as typed here, not saved' : 'as another program wrote it';
  await keepFileText(
    root,
    { kind: 'system', name: 'palimtex' },
    {
      file,
      data,
      name: `${path.basename(file)} ${from}, ${date} ${hours}:${minutes}`,
      now,
      // The person waits for it.
      stallMs: 3000,
    },
  );
  return true;
}
