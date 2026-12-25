/**
 * What a change may do to the letters of a paper's files, checked in one place: when it is
 * proposed or captured, before a view asks about accepting it, and when it is accepted.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { documentTexts } from '../project/encodings.js';
import { isTextInputFile } from '../snapshots/index.js';
import type { SourceOp } from '../source/ops.js';
import { NotUtf8Error, decodePaperText } from '../util/paper-text.js';
import { stagedAssetPath, toPosix } from '../util/paths.js';
import type { AssetOp } from './types.js';

/** A change as a proposal or a recorded suggestion gives it. */
export interface PaperChange {
  sourceOps?: readonly SourceOp[];
  assetOps?: readonly AssetOp[];
}

/** Pictures and archives: always exchanged whole, whatever is in them. */
const PICTURE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.pdf',
  '.eps',
  '.tiff',
  '.bmp',
  '.ico',
  '.zip',
  '.gz',
]);
export const isPictureFile = (file: string): boolean =>
  PICTURE_EXTENSIONS.has(path.extname(file).toLowerCase());

/**
 * Whether a file is the paper's text: LaTeX, bibliography and style files by their ending, and
 * whatever else a document reads (`\input{plot.tikz}`). The documents are looked at only when the
 * ending does not say.
 */
export function paperTextTest(root: string): (relPath: string) => boolean {
  let read: Set<string> | undefined;
  return (relPath) => {
    if (isTextInputFile(relPath)) return true;
    if (isPictureFile(relPath)) return false;
    read ??= new Set(readByDocuments(root));
    return read.has(toPosix(relPath));
  };
}

function readByDocuments(root: string): string[] {
  try {
    return documentTexts(root).flatMap(({ texts }) => texts);
  } catch {
    return []; // No document to look at.
  }
}

function readBytes(abs: string): Buffer | undefined {
  return fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs) : undefined;
}

/**
 * Refuse, before anything is recorded or written, a change that would damage letters. A file put
 * whole in the place of another counts too: a text file of the paper is UTF-8 before and after,
 * and no other file that was not becomes UTF-8. A program that read it as UTF-8 and saved it has
 * lost every letter it could not read, and nobody is shown that.
 */
export function assertLettersKept(root: string, changes: Iterable<PaperChange>): void {
  const isPaperText = paperTextTest(root);
  const notUtf8 = new Set<string>();
  const newNotUtf8 = new Set<string>();
  const saysNow = (relPath: string) => readBytes(path.resolve(root, relPath));
  for (const { sourceOps = [], assetOps = [] } of changes) {
    for (const op of sourceOps) {
      const bytes = saysNow(op.relPath);
      if (bytes && !decodePaperText(bytes).exact) notUtf8.add(toPosix(op.relPath));
    }
    for (const op of assetOps) {
      if (op.kind === 'reference_existing' || isPictureFile(op.targetRelPath)) continue;
      const before = saysNow(op.targetRelPath);
      const staged = op.stagedRelPath && stagedAssetPath(root, op.stagedRelPath);
      const after = staged ? readBytes(staged) : undefined;
      if (!before || !after) continue; // A new file is taken as it is.
      const [was, is] = [decodePaperText(before).exact, decodePaperText(after).exact];
      const file = toPosix(op.targetRelPath);
      if (!was && (is || isPaperText(file))) notUtf8.add(file);
      else if (was && !is && isPaperText(file)) newNotUtf8.add(file);
    }
  }
  if (notUtf8.size > 0) throw new NotUtf8Error([...notUtf8].sort());
  if (newNotUtf8.size > 0) {
    const files = [...newNotUtf8].sort();
    throw new NotUtf8Error(
      files,
      `The new version of ${files.join(', ')} is not saved as UTF-8, so its accented letters cannot be read. Nothing was changed. Save it as UTF-8 and suggest it again.`,
    );
  }
}
