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

type ByteOrder = 'little' | 'big';
const SIGN = UNREAD.charCodeAt(0);

function utf16Text(bytes: Buffer, order: ByteOrder): string {
  return (order === 'big' ? Buffer.from(bytes).swap16() : bytes).toString('utf16le');
}

/**
 * What a text does not have: control characters (but line ends, tabs, and the zeros a UTF-16 text
 * read as UTF-8 is left with), and numbers that stand for no character.
 */
const NOT_IN_TEXT_RE = /(?![\0\t\n\v\f\r])[\p{Cc}\p{Co}\p{Cs}\p{Cn}]/u;
const LOOKED_AT = 8192;

/**
 * Whether bytes without a mark plainly are UTF-16 text in this order: every two of them are a
 * character a text can have, and one at least is plain ASCII, as a space or a line end is. The
 * numbers and pixels of other files soon are none; those of a few bytes can be taken for text.
 */
function isUtf16Text(bytes: Buffer, order: ByteOrder): boolean {
  const highByte = order === 'big' ? 0 : 1;
  let ascii = false;
  for (let at = 0; at < bytes.length;) {
    let end = Math.min(at + LOOKED_AT, bytes.length);
    // Not between the two halves of one character.
    if (end < bytes.length && bytes[end - 2 + highByte]! >> 2 === 0xd8 >> 2) end -= 2;
    const text = utf16Text(bytes.subarray(at, end), order);
    if (NOT_IN_TEXT_RE.test(text)) return false;
    ascii ||= /[\t\n\r -~]/.test(text);
    at = end;
  }
  return ascii;
}

/**
 * Or most of them are plain ASCII or the sign for a letter that was lost: what a program leaves
 * that read a picture, or a UTF-16 text, as UTF-8, a few control characters among them. The zeros
 * such a UTF-16 text is left with are half of it at most.
 */
function isMostlyPlain(bytes: Buffer, order: ByteOrder): boolean {
  let [plain, zeros] = [0, 0];
  for (let at = 0; at < bytes.length; at += 2) {
    const pair = order === 'big' ? bytes.readUInt16BE(at) : bytes.readUInt16LE(at);
    if (pair === 0) zeros += 1;
    else if ((pair >= 0x20 && pair < 0x7f) || pair === SIGN) plain += 1;
    else if (pair === 0x09 || pair === 0x0a || pair === 0x0d) plain += 1;
  }
  const others = bytes.length / 2 - zeros - plain;
  return plain > others && zeros <= plain + others;
}

const UNREAD_UTF8 = Buffer.from(UNREAD, 'utf8');
const UNREAD_UTF16 = { little: Buffer.from([0xfd, 0xff]), big: Buffer.from([0xff, 0xfd]) };

/** How often `sign` is in `bytes`, at every `step`th place only. */
function countOf(bytes: Buffer, sign: Buffer, step = 1): number {
  let count = 0;
  for (let at = bytes.indexOf(sign); at >= 0; at = bytes.indexOf(sign, at + 1)) {
    if (at % step === 0) count += 1;
  }
  return count;
}

function unreadInUtf16(bytes: Buffer): number {
  const pairs = bytes.subarray(0, bytes.length - (bytes.length % 2));
  const marked = {
    little: pairs[0] === 0xff && pairs[1] === 0xfe,
    big: pairs[0] === 0xfe && pairs[1] === 0xff,
  };
  const counts = (['little', 'big'] as const).map((order) => {
    const count = countOf(pairs, UNREAD_UTF16[order], 2);
    const isThis =
      marked.little || marked.big
        ? marked[order]
        : count > 0 && (isUtf16Text(pairs, order) || isMostlyPlain(pairs, order));
    return isThis ? count : 0;
  });
  return Math.max(...counts);
}

/**
 * How many letters `after` lost where `before` (nothing, for a new file) had them. A program that
 * takes a file for UTF-8 when it is not has the replacement character for all it could not read,
 * whatever the file was, and saves it as UTF-8 (a UTF-16 table keeps its zero bytes, a picture
 * stops being one) or as UTF-16. Any other bytes, and text without that character, have lost none.
 */
export function lostLetters(before: Buffer | undefined, after: Buffer): number {
  const now = isUtf8(after) ? countOf(after, UNREAD_UTF8) : unreadInUtf16(after);
  if (now === 0 || !before) return now;
  return Math.max(0, now - Math.max(countOf(before, UNREAD_UTF8), unreadInUtf16(before)));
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
