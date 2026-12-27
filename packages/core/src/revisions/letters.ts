/**
 * What a change may do to the letters of a paper's files, checked in one place: when it is
 * proposed or captured, before a view asks about accepting it, and when it is accepted.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { diffArrays } from 'diff';
import { type DocumentTexts, type InputEncoding, documentTexts } from '../project/encodings.js';
import { FileNotReadYet } from '../project/index.js';
import { LOCAL_SUPPORT_EXTENSIONS, isTextInputFile } from '../snapshots/index.js';
import type { SourceOp } from '../source/ops.js';
import { UNREAD } from '../util/encoding.js';
import { plural } from '../util/format.js';
import {
  CONVERT_THE_PAPER,
  NotUtf8Error,
  decodePaperText,
  isUtf8Text,
  lostLetters,
  readPaperText,
} from '../util/paper-text.js';
import { stagedAssetPath, toPosix } from '../util/paths.js';
import { statedEngine } from '../verify/engine.js';
import { ReviewError, readCurrentState } from './index.js';
import type { AssetOp, Restores } from './types.js';

/** A change as a proposal or a recorded suggestion gives it. */
export interface PaperChange {
  sourceOps?: readonly SourceOp[];
  assetOps?: readonly AssetOp[];
  restores?: Restores;
}

/** Reads a project file; one that does not block throws `FileNotReadYet` first. */
type ReadBytes = (absFile: string) => { data: Buffer };
const fromDisk: ReadBytes = (absFile) => ({ data: fs.readFileSync(absFile) });

/** Pictures and archives without text to read: a session never shows them line by line. */
const TAKEN_WHOLE: ReadonlySet<string> = new Set([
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
const extensionOf = (file: string) => path.extname(file).toLowerCase();
export const isTakenWhole = (file: string): boolean => TAKEN_WHOLE.has(extensionOf(file));

/** Pictures, in whatever form each is saved: one may be made anew in another. */
const isPictureFile = (file: string): boolean =>
  isTakenWhole(file) || ['.svg', '.ps'].includes(extensionOf(file));

/** What a person writes a paper in: a new one is refused when it is not UTF-8. */
const isLatexOrBib = (file: string): boolean => /\.(tex|bib)$/i.test(file);

/**
 * What to do about a new version of a class or a style that is not UTF-8, when one is among these
 * files: it is mostly a publisher's, so nobody is told to convert it.
 */
export function notToBeConverted(files: readonly string[]): string | undefined {
  return files.some((file) => LOCAL_SUPPORT_EXTENSIONS.has(extensionOf(file)))
    ? 'A class or a style that others made is not to be converted: an agent asks the person what to do.'
    : undefined;
}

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
  /** For a revert: the text the change it takes back took out. */
  putsBack?: readonly string[];
}

export const textChange = (op: SourceOp): TextChange => ({
  relPath: toPosix(op.relPath),
  before: op.expectedOriginal,
  after: op.replacement,
});

const signsIn = (text: string): number => text.split(UNREAD).length - 1;
const WORD_RE = /[\p{L}\p{M}\p{N}\uFFFD]+/gu;
const wordsOf = (text: string): string[] => text.match(WORD_RE) ?? [];
const isBroken = (word: string): boolean => word.includes(UNREAD);
const brokenWords = (text: string): string[] =>
  isBroken(text) ? wordsOf(text).filter(isBroken) : [];

/**
 * Whether `word` is the broken word `was` with some or all of its lost letters put right, and no
 * more: its other letters are there in order, and one letter at most for each that was lost.
 */
function isPutRight(was: string, word: string): boolean {
  if (signsIn(word) >= signsIn(was)) return false;
  const letters = Array.from(word.normalize('NFC'));
  /** How far into `word` the letters of `was` so far can reach. */
  let ends = new Set([0]);
  for (const letter of was.normalize('NFC')) {
    const next = new Set<number>();
    for (const at of ends) {
      if (letter === UNREAD) next.add(at);
      if (at < letters.length && (letter === UNREAD || letters[at] === letter)) next.add(at + 1);
    }
    ends = next;
  }
  return ends.has(letters.length);
}

/** The words of one stretch in which two texts differ: those gone, and those in their place. */
interface Stretch {
  gone: string[];
  come: string[];
}
/** So many words may differ for that to be told; past it, all of a text is one stretch. */
const MOST_COMPARED = 4000;

function stretchesOf(before: string, after: string): Stretch[] {
  const [gone, come] = [wordsOf(before), wordsOf(after)];
  const parts = diffArrays(gone, come, { maxEditLength: MOST_COMPARED });
  if (!parts) return [{ gone, come }];
  const stretches: Stretch[] = [];
  let last: Stretch | undefined;
  for (const { added, removed, value } of parts) {
    if (!added && !removed) {
      last = undefined;
      continue;
    }
    if (!last) stretches.push((last = { gone: [], come: [] }));
    (added ? last.come : last.gone).push(...value);
  }
  return stretches;
}

/**
 * Refuse changes that put in a word with a letter that could not be read, as one copied from a
 * file read in the wrong encoding has. One already in the paper may stay, move or go: as often as
 * the changes take it out, or keep it in the words they are about, they may put it in. So may an
 * edit put in a broken word of its own with some of its letters put right: where that word was, or
 * known by the letters it has left, but once only, and never in the place of a word that was whole
 * (KF D161: a word with no letter left could be any).
 */
function assertNoBrokenWords(
  changes: readonly TextChange[],
  nothing = 'Nothing was changed.',
): void {
  if (!changes.some(({ after }) => after.includes(UNREAD))) return;
  const there = changes.flatMap(({ before, putsBack = [] }) =>
    [before, ...putsBack].flatMap(brokenWords),
  );
  /** Each word there makes room for one, itself or what is left of it. */
  const makesRoom = (fits: (was: string) => boolean): boolean => {
    const at = there.findIndex(fits);
    if (at >= 0) there.splice(at, 1);
    return at >= 0;
  };
  const others = changes.flatMap(({ relPath, before, after }) => {
    const words = brokenWords(after).filter((word) => !makesRoom((was) => was === word));
    return words.length > 0
      ? [{ relPath, before, words, stretches: stretchesOf(before, after) }]
      : [];
  });
  /** One of `these` is what `word` was, rather one with as many letters. */
  const comesFrom = (word: string, these: readonly string[]): boolean => {
    const isIt = (was: string) => these.includes(was) && isPutRight(was, word);
    return makesRoom((was) => was.length === word.length && isIt(was)) || makesRoom(isIt);
  };
  // First those with all their letters again: what they were makes room for no other.
  for (const { gone, come } of others.flatMap(({ stretches }) => stretches)) {
    for (const word of come) if (!isBroken(word)) comesFrom(word, gone);
  }
  for (const { relPath, before, words, stretches } of others) {
    const come = new Set(stretches.flatMap((stretch) => stretch.come));
    const whole = stretches
      .flatMap(({ gone }) => gone)
      .filter((word) => !isBroken(word) && !come.has(word));
    const known = brokenWords(before).filter((word) => /[^\uFFFD]/.test(word));
    for (const word of words) {
      const there = stretches.flatMap((stretch) =>
        stretch.come.includes(word) ? stretch.gone : [],
      );
      const wasWhole = whole.some((it) => isPutRight(word, it));
      if (!wasWhole && (comesFrom(word, there) || comesFrom(word, known))) continue;
      throw new ReviewError(
        'LETTER_NOT_READABLE',
        `The new text for ${relPath} has “${word}”. “${UNREAD}” stands for a letter that could not be read, so the paper would get a broken word. ${nothing} Write the word with its own letters and suggest the change again.`,
      );
    }
  }
}

const ACCENTED_WORD_RE = /[\p{L}\p{M}\p{N}]*[^\0-\x7f][\p{L}\p{M}\p{N}]*/gu;
export const isAscii = (text: string): boolean => !/[^\0-\x7f]/.test(text);

/** Why accented letters written as UTF-8 come out wrong in a document's PDF, or could. */
export type OtherEncoding = InputEncoding | { notUtf8: string[] };

/**
 * Why new accented letters do not belong in `relPath`, a file that has none yet: a document that
 * reads it says its files are in another encoding, or does not say and another file of it is not
 * UTF-8. A file no document reads (a new one) is judged as part of every document. Undefined when
 * they do belong: also under XeLaTeX and LuaLaTeX, where the document says it uses one, as those
 * read UTF-8 whatever the line says.
 */
export function otherEncodingOf(
  projectRoot: string,
  relPath: string,
  readers: { isUtf8?: (absFile: string) => boolean; readText?: (absFile: string) => string } = {},
): OtherEncoding | undefined {
  const absRoot = path.resolve(projectRoot);
  const { isUtf8 = (absFile) => isUtf8Text(fs.readFileSync(absFile)), readText = readPaperText } =
    readers;
  const why = ({ rootTex, inputenc, texts }: DocumentTexts): OtherEncoding | undefined => {
    if (inputenc?.utf8) return undefined;
    const notUtf8 = inputenc
      ? []
      : texts.filter((file) => {
          const abs = path.join(absRoot, file);
          return file !== relPath && isFile(abs) && !isUtf8(abs);
        });
    if (!inputenc && notUtf8.length === 0) return undefined;
    const engine = statedEngine(absRoot, rootTex, readText(path.join(absRoot, rootTex)));
    return engine && engine !== 'pdflatex' ? undefined : (inputenc ?? { notUtf8 });
  };
  const documents = documentTexts(absRoot, readers.readText);
  const reading = documents.filter(
    ({ texts, styles }) => texts.includes(relPath) || styles.includes(relPath),
  );
  const reasons = (reading.length > 0 ? reading : documents).map(why);
  const some = reasons.find((reason) => reason !== undefined);
  return reading.length > 0 || reasons.every((reason) => reason !== undefined) ? some : undefined;
}

/**
 * Refuse accented letters in a file that has none yet, of a paper that is in another encoding
 * (`why`): PalimTeX writes UTF-8, and they would come out wrong in the PDF without a word.
 */
export function assertLettersBelong(
  why: OtherEncoding,
  { relPath, after, putsBack = [] }: Omit<TextChange, 'before'>,
  nothing = 'Nothing was changed.',
): void {
  const words: string[] = after.match(ACCENTED_WORD_RE) ?? [];
  const word = words.find((it) => !putsBack.some((text) => text.includes(it)));
  if (word === undefined) return;
  const [reason, come] =
    'line' in why
      ? [`${why.file} says ${why.line}`, why.certain ? 'would come' : 'could come']
      : [
          `${why.notUtf8.join(', ')} of the same paper ${why.notUtf8.length === 1 ? 'is' : 'are'} not saved as UTF-8`,
          // Without an inputenc line it is up to the LaTeX that builds the paper.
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
  for (const change of changes) {
    const { relPath, after } = change;
    if (isAscii(after) || !isPaperText(relPath)) continue;
    if (!reasons.has(relPath)) {
      const abs = path.resolve(root, relPath);
      const hasNone = !isFile(abs) || isAscii(readText(abs));
      reasons.set(relPath, hasNone ? whyNotIn(root, relPath, { isUtf8, readText }) : undefined);
    }
    const why = reasons.get(relPath);
    if (why) assertLettersBelong(why, change, nothing);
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

/** A file put whole in the place of another, or a new one (no `before`). */
export interface WholeFile {
  file: string;
  before?: Buffer;
  after: Buffer;
}

/**
 * Refuse files that would lose letters by being put whole in the place of others (the one rule for
 * every file, whichever way it comes: proposed, captured, made by a command, or accepted):
 *
 * - whatever it is, a picture too, it does not come with letters nobody could read (`lostLetters`);
 * - a text file of the paper is UTF-8 before and after, and so is a new `.tex` or `.bib`; a new
 *   class or style, which others made, is taken as it is;
 * - any other text that was not UTF-8 does not become UTF-8, which is how a program saves what it
 *   misread. A picture may be made anew in another form.
 */
export function assertWholeFilesKept(
  files: readonly WholeFile[],
  isPaperText: (relPath: string) => boolean,
  words: {
    nothing?: string;
    /** Said of the paper's files that are not UTF-8, in place of `NotUtf8Error`'s own words. */
    notUtf8?: (files: readonly string[]) => string;
    newNotUtf8?: (files: readonly string[]) => string;
  } = {},
): void {
  const { nothing = 'Nothing was changed.' } = words;
  const changed = files.filter(({ file, before }) => before && !isPictureFile(file));
  const isText = ({ file }: WholeFile) => isPaperText(file);
  const named = (list: readonly WholeFile[]) => list.map(({ file }) => file).sort();
  const notUtf8 = named(
    changed.filter(
      (it) => !isUtf8Text(it.before!) && (isUtf8Text(it.after) || lostSome(it) || isText(it)),
    ),
  );
  if (notUtf8.length > 0) throw new NotUtf8Error(notUtf8, words.notUtf8?.(notUtf8));
  const newNotUtf8 = named(
    files.filter((it) => (it.before ? isText(it) : isLatexOrBib(it.file)) && !isUtf8Text(it.after)),
  );
  if (newNotUtf8.length > 0) {
    throw new NotUtf8Error(
      newNotUtf8,
      words.newNotUtf8?.(newNotUtf8) ??
        `The new version of ${newNotUtf8.join(', ')} is not saved as UTF-8, so its accented letters cannot be read. ${nothing} ${notToBeConverted(newNotUtf8) ?? 'Save it as UTF-8 and suggest it again.'}`,
    );
  }
  for (const { file, before, after } of files) {
    const lost = lostLetters(before, after);
    if (lost === 0) continue;
    const parts = isPictureFile(file) ? plural(lost, 'part') : plural(lost, 'letter');
    // Sure only where the file was no such text, or cannot be: a person may have written the sign.
    const misread = before ? !isUtf8Text(before) : isTakenWhole(file) && !/\.eps$/i.test(file);
    throw new ReviewError(
      'LETTER_NOT_READABLE',
      misread
        ? `The new ${file} has ${parts} replaced by “${UNREAD}”: a program took it for UTF-8 text when it was not, and saved it so. ${nothing} Make it again from the original, with a program that keeps the form it is saved in.`
        : `The new ${file} has “${UNREAD}” ${lost === 1 ? 'in one more place' : `in ${lost} more places`} than before. That sign stands for a letter that could not be read, so PalimTeX does not take it into the paper. ${nothing} If a program made the file, make it again with one that reads the original in the form it is saved in.`,
    );
  }
}

const lostSome = ({ before, after }: WholeFile) => lostLetters(before, after) > 0;

/** The words a whole file puts in the place of others, where it is text a person reads. */
function textOfWhole({ file, before, after }: WholeFile): TextChange[] {
  if (isPictureFile(file) || !isUtf8Text(after) || (before && !isUtf8Text(before))) return [];
  const text = (bytes: Buffer | undefined) => (bytes ? decodePaperText(bytes).text : '');
  return [{ relPath: file, before: text(before), after: text(after) }];
}

/** All of it, for a file not staged yet: what {@link assertLettersKept} says of it once it is. */
export function assertWholeFileFits(root: string, whole: WholeFile): void {
  const isPaperText = paperTextTest(root);
  assertWholeFilesKept([whole], isPaperText);
  assertWordsFit(root, textOfWhole(whole), { isPaperText });
}

/**
 * Refuse, before anything is recorded or written, a change that would damage letters: in the words
 * it puts in (`assertWordsFit`), in a file it changes that is not UTF-8, or in one it brings whole
 * (`assertWholeFilesKept`). `readFile` reads the project's files (default: from disk).
 */
export function assertLettersKept(
  root: string,
  changes: Iterable<PaperChange>,
  readFile: ReadBytes = fromDisk,
): void {
  const texts: TextChange[] = [];
  const whole: WholeFile[] = [];
  const isPaperText = paperTextTest(root, readFile);
  const notUtf8 = new Set<string>();
  const inPaper = (relPath: string) => {
    const abs = path.resolve(root, relPath);
    return isFile(abs) ? readFile(abs).data : undefined;
  };
  for (const { sourceOps = [], assetOps = [], restores } of changes) {
    const putsBack = restores?.kind === 'revert' ? wordsTakenOut(root, restores.revisionId) : [];
    for (const op of sourceOps) {
      const bytes = inPaper(op.relPath);
      if (bytes && !isUtf8Text(bytes)) notUtf8.add(toPosix(op.relPath));
      texts.push({ ...textChange(op), putsBack });
    }
    for (const op of assetOps) {
      if (op.kind === 'reference_existing') continue;
      const staged = op.stagedRelPath && stagedAssetPath(root, op.stagedRelPath);
      if (!staged || !isFile(staged)) continue; // Accepting says that it is gone.
      const file = toPosix(op.targetRelPath);
      const before = inPaper(file);
      const after = fs.readFileSync(staged);
      const made = { file, after, ...(before ? { before } : {}) };
      whole.push(made);
      texts.push(...textOfWhole(made));
    }
  }
  if (notUtf8.size > 0) throw new NotUtf8Error([...notUtf8].sort());
  assertWholeFilesKept(whole, isPaperText);
  assertWordsFit(root, texts, { readFile, isPaperText });
}

/** What an accepted change took out: a revert may put it back, a broken word too. */
function wordsTakenOut(root: string, revisionId: string): string[] {
  const reverted = readCurrentState(root).revisions.get(revisionId);
  return reverted?.sourceOps.map((op) => op.expectedOriginal) ?? [];
}
