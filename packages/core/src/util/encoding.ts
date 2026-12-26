/**
 * What a file's encoding leaves in its text (browser-safe): the mark some programs begin a UTF-8
 * file with, and the letters of a file that is not UTF-8, which cannot be read.
 */

/** Part of the file, never of its text: no place in a paper counts it. */
export const BYTE_ORDER_MARK = '\uFEFF';

export function withoutMark(text: string): string {
  return text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text;
}

/** What each letter that cannot be read is shown as. */
export const UNREAD = '\uFFFD';

/**
 * How to look for `words` in a `text` when the letters of one of them could not be read, as when
 * the file was saved in another form since, or the words come from the PDF: any accented letter may
 * then be any other, and each keeps its place. Otherwise the letters as they are.
 */
export function comparableLetters(text: string, words: string): (value: string) => string {
  return text.includes(UNREAD) === words.includes(UNREAD)
    ? (value) => value
    : (value) => value.replace(/[^\0-\x7f]/g, UNREAD);
}
