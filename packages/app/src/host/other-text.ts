/**
 * When another program changed a file under unsaved text, the person chooses which text it gets.
 * The other one is kept as an earlier version of the paper where this window lists it with the
 * ones to compare with, as nobody would find it otherwise. So is the text a file has when a kept
 * one is put back into it (kept-texts.ts).
 */
import * as path from 'node:path';
import {
  documentsOfFile,
  hasProjectConfig,
  keepFileText,
  keptTextName,
  toPosix,
  watched,
} from '@palimtex/core';
import { findFiles } from './files.js';
import { folderReader, listedDocuments, projectRootIn } from './paper.js';

/** How long the person waits, to be asked and again for their answer to be done. */
const LIMIT_MS = 3_000;

const inTime = <T>(work: Promise<T>): Promise<T> =>
  watched(work, LIMIT_MS, () => new Error('It took too long'));

/**
 * The project whose versions hold this file, when the window's left side lists one of them: never
 * for a file outside the window's folder, whose documents it does not show.
 */
async function projectListing(
  file: string,
  folder: string | undefined,
): Promise<string | undefined> {
  if (!folder) return undefined;
  const root = projectRootIn(folder, file);
  if (!hasProjectConfig(root)) return undefined;
  const files = folderReader(folder);
  const holding = new Set(await documentsOfFile(root, file, files));
  if (holding.size === 0) return undefined;
  const tex = (await findFiles(folder)).files.filter((name) => name.endsWith('.tex'));
  const isListed = (await listedDocuments(folder, tex, files)).some((document) => {
    const rootTex = path.join(folder, ...document.path.split('/'));
    const isOfIt = projectRootIn(folder, rootTex) === root;
    return isOfIt && holding.has(toPosix(path.relative(root, rootTex)));
  });
  return isListed ? root : undefined;
}

/** Whether the person will find a text of this file that is kept; not, when that takes long. */
export const isOtherTextKept = (file: string, folder: string | undefined): Promise<boolean> =>
  inTime(projectListing(file, folder)).then(
    (root) => root !== undefined,
    () => false,
  );

/** Whose text is kept: the person's, another program's, or the file's own that makes room. */
const FROM = { mine: 'typed', theirs: 'other-program', replaced: 'replaced' } as const;

/** False where it is not kept. */
export function keepOtherText(
  file: string,
  folder: string | undefined,
  data: Buffer,
  whose: keyof typeof FROM,
  now = new Date(),
  note?: string,
): Promise<boolean> {
  const until = Date.now() + LIMIT_MS;
  const keep = async () => {
    const root = await projectListing(file, folder);
    if (!root) return false;
    const kept = await keepFileText(
      root,
      { kind: 'system', name: 'palimtex' },
      {
        file,
        data,
        name: keptTextName(file, FROM[whose], now),
        ...(note ? { note } : {}),
        now,
        // Nothing is stored any more once the person was told that it is not kept.
        limitMs: Math.max(1, until - Date.now()),
      },
    );
    return kept !== undefined;
  };
  return inTime(keep());
}
