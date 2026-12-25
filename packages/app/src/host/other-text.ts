/**
 * When another program changed a file under unsaved text, the person chooses which text it gets.
 * The other one is kept as an earlier version of the paper, listed with the ones to compare with:
 * of a file that is in a document, as nobody would find it otherwise.
 */
import * as path from 'node:path';
import {
  AsyncProjectFileReader,
  documentsOfFile,
  findProjectRoot,
  hasProjectConfig,
  keepFileText,
  localClock,
} from '@palimtex/core';

/** The person waits for it. */
const STALL_MS = 3_000;
/** A checkpoint's name has a limit, and a file's name can be nearly as long. */
const NAME_LENGTH = 100;

function projectOf(file: string): string | undefined {
  const root = findProjectRoot(path.dirname(file));
  return root !== null && hasProjectConfig(root) ? root : undefined;
}

const shortened = (name: string): string =>
  name.length > NAME_LENGTH ? `${name.slice(0, NAME_LENGTH - 20)}…${name.slice(-19)}` : name;

/** Whether the person will find a text of this file that is kept. */
export async function isOtherTextKept(file: string): Promise<boolean> {
  const root = projectOf(file);
  if (!root) return false;
  const reader = new AsyncProjectFileReader(root, STALL_MS);
  return (await documentsOfFile(root, file, reader).catch(() => [])).length > 0;
}

/** False where it is not kept. */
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
  const kept = await keepFileText(
    root,
    { kind: 'system', name: 'palimtex' },
    {
      file,
      data,
      name: `${shortened(path.basename(file))} ${from}, ${date} ${hours}:${minutes}`,
      now,
      stallMs: STALL_MS,
    },
  );
  return kept !== undefined;
}
