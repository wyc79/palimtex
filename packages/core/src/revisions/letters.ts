/**
 * What a change may do to the letters of a paper's files, checked in one place: when it is
 * proposed or captured, before a view asks about accepting it, and when it is accepted.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type OtherEncoding, documentTexts, otherEncodingOf } from '../project/encodings.js';
import { FileNotReadYet } from '../project/index.js';
import { isTextInputFile } from '../snapshots/index.js';
import type { SourceOp } from '../source/ops.js';
import { UNREAD } from '../util/encoding.js';
import {
  CONVERT_THE_PAPER,
  NotUtf8Error,
  decodePaperText,
  isUtf8Text,
} from '../util/paper-text.js';
import { stagedAssetPath, toPosix } from '../util/paths.js';
import { ReviewError } from './index.js';
import type { AssetOp } from './types.js';

/** A change as a proposal or a recorded suggestion gives it. */
export interface PaperChange {
  sourceOps?: readonly SourceOp[];
  assetOps?: readonly AssetOp[];
}

/** Reads a project file; one that does not block throws `FileNotReadYet` first. */
type ReadBytes = (absFile: string) => { data: Buffer };
const fromDisk: ReadBytes = (absFile) => ({ data: fs.readFileSync(absFile) });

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
export function paperTextTest(
  root: string,
  readFile: ReadBytes = fromDisk,
): (relPath: string) => boolean {
  let read: Set<string> | undefined;
  return (relPath) => {
    if (isTextInputFile(relPath)) return true;
    if (isPictureFile(relPath)) return false;
    read ??= new Set(readByDocuments(root, readFile));
    return read.has(toPosix(relPath));
  };
}

function readByDocuments(root: string, readFile: ReadBytes): string[] {
  try {
    const readText = (absFile: string) => decodePaperText(readFile(absFile).data).text;
    return documentTexts(root, readText).flatMap(({ texts }) => texts);
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    return []; // No document to look at.
  }
}

const isFile = (abs: string) => fs.existsSync(abs) && fs.statSync(abs).isFile();

/** One text put in the place of another. */
interface TextChange {
  relPath: string;
  before: string;
  after: string;
}

export const textChange = (op: SourceOp): TextChange => ({
  relPath: toPosix(op.relPath),
  before: op.expectedOriginal,
  after: op.replacement,
});

const BROKEN_WORD_RE = /[\p{L}\p{M}\p{N}\uFFFD]*\uFFFD[\p{L}\p{M}\p{N}\uFFFD]*/gu;
const brokenWords = (text: string): string[] =>
  text.includes(UNREAD) ? (text.match(BROKEN_WORD_RE) ?? []) : [];
const countUnread = (text: string) => text.split(UNREAD).length - 1;

/**
 * Refuse changes that put in a word with a letter that could not be read, as one copied from a
 * file read in the wrong encoding has. One already in the paper may stay, move or go.
 */
function assertNoBrokenWords(
  changes: readonly TextChange[],
  nothing = 'Nothing was changed.',
): void {
  if (!changes.some(({ after }) => after.includes(UNREAD))) return;
  const there = changes.flatMap(({ before }) => brokenWords(before));
  for (const { relPath, before, after } of changes) {
    if (countUnread(after) <= countUnread(before)) continue;
    for (const word of brokenWords(after)) {
      const at = there.indexOf(word);
      if (at >= 0) {
        there.splice(at, 1);
        continue;
      }
      throw new ReviewError(
        'LETTER_NOT_READABLE',
        `The new text for ${relPath} has “${word}”, a word with a letter that could not be read, so the paper would get a broken word. ${nothing} Write the word with its own letters and suggest the change again.`,
      );
    }
  }
}

const ACCENTED_WORD_RE = /[\p{L}\p{M}\p{N}]*[^\0-\x7f][\p{L}\p{M}\p{N}]*/u;
export const isAscii = (text: string): boolean => !/[^\0-\x7f]/.test(text);

/**
 * Refuse accented letters in a file that has none yet, of a paper that is in another encoding
 * (`why`): PalimTeX writes UTF-8, and they would come out wrong in the PDF without a word.
 */
export function assertLettersBelong(
  why: OtherEncoding,
  relPath: string,
  after: string,
  nothing = 'Nothing was changed.',
): void {
  const word = ACCENTED_WORD_RE.exec(after)?.[0];
  if (word === undefined) return;
  // Without an inputenc line it is up to the LaTeX that builds the paper.
  const [reason, come] =
    'line' in why
      ? [`${why.file} says ${why.line}`, 'would come']
      : [
          `${why.notUtf8.join(', ')} of the same paper ${why.notUtf8.length === 1 ? 'is' : 'are'} not saved as UTF-8`,
          'could come',
        ];
  throw new ReviewError(
    'LETTERS_NEED_UTF8',
    `“${word}” cannot go into ${relPath}: ${reason}, and PalimTeX writes UTF-8, so the letters that are not plain ASCII ${come} out wrong in the PDF. ${nothing} Write them the LaTeX way, such as \\'e for é, or, to have them as they are, ${CONVERT_THE_PAPER}`,
  );
}

/** {@link assertLettersBelong} for changes to files of the project, whichever need it. */
function assertNewLettersBelong(
  root: string,
  changes: readonly TextChange[],
  isPaperText: (relPath: string) => boolean,
  opts: { nothing?: string; readFile?: ReadBytes },
): void {
  const { nothing, readFile = fromDisk } = opts;
  const isUtf8 = (absFile: string) => isUtf8Text(readFile(absFile).data);
  const readText = (absFile: string) => decodePaperText(readFile(absFile).data).text;
  /** By file with no accented letter yet: why none belongs there, if so. */
  const reasons = new Map<string, OtherEncoding | undefined>();
  for (const { relPath, after } of changes) {
    if (isAscii(after) || !isPaperText(relPath)) continue;
    if (!reasons.has(relPath)) {
      const abs = path.resolve(root, relPath);
      const hasNone = !isFile(abs) || isAscii(readText(abs));
      reasons.set(relPath, hasNone ? whyNotIn(root, relPath, { isUtf8, readText }) : undefined);
    }
    const why = reasons.get(relPath);
    if (why) assertLettersBelong(why, relPath, after, nothing);
  }
}

function whyNotIn(
  root: string,
  relPath: string,
  readers: Parameters<typeof otherEncodingOf>[2],
): OtherEncoding | undefined {
  try {
    return otherEncodingOf(root, relPath, readers);
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    return undefined; // No document to look at.
  }
}

/** What the words of a change may be, whoever makes it: `nothing` says what was not done. */
export function assertWordsFit(
  root: string,
  changes: readonly TextChange[],
  opts: { nothing?: string; readFile?: ReadBytes; isPaperText?: (relPath: string) => boolean } = {},
): void {
  assertNoBrokenWords(changes, opts.nothing);
  assertNewLettersBelong(
    root,
    changes,
    opts.isPaperText ?? paperTextTest(root, opts.readFile),
    opts,
  );
}

/**
 * Refuse, before anything is recorded or written, a change that would damage letters. A file put
 * whole in the place of another counts too: a text file of the paper is UTF-8 before and after,
 * and no other file that was not becomes UTF-8. A program that read it as UTF-8 and saved it has
 * lost every letter it could not read, and nobody is shown that. `readFile` reads the project's
 * files (default: from disk).
 */
export function assertLettersKept(
  root: string,
  changes: Iterable<PaperChange>,
  readFile: ReadBytes = fromDisk,
): void {
  const texts: TextChange[] = [];
  const isPaperText = paperTextTest(root, readFile);
  const notUtf8 = new Set<string>();
  const newNotUtf8 = new Set<string>();
  const inPaper = (relPath: string) => {
    const abs = path.resolve(root, relPath);
    return isFile(abs) ? readFile(abs).data : undefined;
  };
  for (const { sourceOps = [], assetOps = [] } of changes) {
    for (const op of sourceOps) {
      const bytes = inPaper(op.relPath);
      if (bytes && !decodePaperText(bytes).exact) notUtf8.add(toPosix(op.relPath));
      texts.push(textChange(op));
    }
    for (const op of assetOps) {
      if (op.kind === 'reference_existing' || isPictureFile(op.targetRelPath)) continue;
      const before = inPaper(op.targetRelPath);
      const staged = op.stagedRelPath && stagedAssetPath(root, op.stagedRelPath);
      const after = staged && isFile(staged) ? fs.readFileSync(staged) : undefined;
      if (!before || !after) continue; // A new file is taken as it is.
      const [was, is] = [decodePaperText(before), decodePaperText(after)];
      const file = toPosix(op.targetRelPath);
      if (!was.exact && (is.exact || isPaperText(file))) notUtf8.add(file);
      else if (was.exact && !is.exact && isPaperText(file)) newNotUtf8.add(file);
      else if (was.exact && is.exact) {
        texts.push({ relPath: file, before: was.text, after: is.text });
      }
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
  assertWordsFit(root, texts, { readFile, isPaperText });
}
