/**
 * The one place a paper's text files are turned into text and back. A file is only ever changed
 * when its text gives back its bytes: one that is not UTF-8 (Latin-1, say) can be read, shown and
 * built, and every write refuses it, because each letter that could not be read would be replaced.
 */
import { isUtf8 } from 'node:buffer';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_CODES, type ExitCode } from '../index.js';
import { BYTE_ORDER_MARK, UNREAD, withoutMark } from './encoding.js';

export interface PaperText {
  /** The text, without the byte-order mark some programs begin a file with. */
  text: string;
  /** The file begins with that mark: it is written back, and never counts as text. */
  marked: boolean;
  /** The text gives back the file's bytes: UTF-8, with no zero bytes (as UTF-16 has). */
  exact: boolean;
}

export function decodePaperText(bytes: Buffer): PaperText {
  const raw = bytes.toString('utf8');
  const text = withoutMark(raw);
  return { text, marked: text !== raw, exact: isUtf8Text(bytes) };
}

export function isUtf8Text(bytes: Buffer): boolean {
  return isUtf8(bytes) && !bytes.includes(0);
}

const UNREAD_BYTES = Buffer.from(UNREAD, 'utf8');

function countUnread(bytes: Buffer): number {
  let count = 0;
  for (let at = bytes.indexOf(UNREAD_BYTES); at >= 0; at = bytes.indexOf(UNREAD_BYTES, at + 3)) {
    count += 1;
  }
  return count;
}

/**
 * How many letters `after` lost where `before` (nothing, for a new file) had them. A program that
 * takes a file for UTF-8 when it is not saves valid UTF-8 with the replacement character for all
 * it could not read, whatever the file was: a UTF-16 table keeps its zero bytes, a picture stops
 * being one. Proper bytes that are no UTF-8, and text without that character, have lost none.
 */
export function lostLetters(before: Buffer | undefined, after: Buffer): number {
  if (!after.includes(UNREAD_BYTES) || !isUtf8(after)) return 0;
  return Math.max(0, countUnread(after) - (before ? countUnread(before) : 0));
}

/** The bytes of a text, with the byte-order mark where the file had one. */
export function encodePaperText(text: string, marked: boolean): Buffer {
  return Buffer.from(marked ? BYTE_ORDER_MARK + text : text, 'utf8');
}

/** A paper's file as text; letters that are not UTF-8 read as the replacement character. */
export function readPaperText(absFile: string): string {
  return decodePaperText(fs.readFileSync(absFile)).text;
}

/** `files` in words: "a.tex", "a.tex and b.tex", "a.tex, b.tex and c.tex". */
function listed(files: readonly string[]): string {
  return files.length < 2 ? files.join('') : `${files.slice(0, -1).join(', ')} and ${files.at(-1)}`;
}

/** Why PalimTeX does not change files that are not UTF-8, in words. */
export function notUtf8Reason(files: readonly string[]): string {
  const [are, them, their] = files.length === 1 ? ['is', 'it', 'its'] : ['are', 'them', 'their'];
  return `${listed(files)} ${are} not saved as UTF-8, so PalimTeX can show ${them}, build ${them} and keep comments on ${them}, but not change ${them}: that would damage ${their} accented letters.`;
}

/**
 * What can be done about it, for people and agents alike. Whether a paper is converted is the
 * person's to say: PalimTeX does not do it, and an agent that reads this must not either.
 */
export const CONVERT_THE_PAPER =
  'the paper’s files have to be saved as UTF-8 first, in a text editor that can, such as VS Code; if the paper has a line like \\usepackage[latin1]{inputenc}, write utf8 there instead of latin1. An agent asks the person to do this and does not convert the paper itself.';
export const SAVE_AS_UTF8 = `To make changes, ${CONVERT_THE_PAPER}`;

/** Both, for the places that name such files before anyone asks for a change. */
export function notUtf8Notice(files: readonly string[]): string {
  return `${notUtf8Reason(files)} ${SAVE_AS_UTF8}`;
}

/** A change was asked for in files that are not UTF-8. Thrown before anything is written. */
export class NotUtf8Error extends Error {
  readonly code = 'FILE_NOT_UTF8';
  readonly exitCode: ExitCode = EXIT_CODES.VALIDATION;

  constructor(
    /** Project-relative. */
    readonly files: readonly string[],
    message = `${notUtf8Reason(files)} Nothing was changed. ${SAVE_AS_UTF8}`,
  ) {
    super(message);
    this.name = 'NotUtf8Error';
  }
}

/** Refuse a change to any of these project files that is not UTF-8 (one not there yet is fine). */
export function assertUtf8Files(root: string, relPaths: Iterable<string>): void {
  const files = [...new Set(relPaths)].filter((relPath) => {
    const abs = path.resolve(root, relPath);
    return (
      fs.existsSync(abs) &&
      fs.statSync(abs).isFile() &&
      !decodePaperText(fs.readFileSync(abs)).exact
    );
  });
  if (files.length > 0) throw new NotUtf8Error(files.sort());
}
