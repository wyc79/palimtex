/**
 * The mark some programs begin a UTF-8 file with (browser-safe). It is part of the file, never of
 * its text: no place in a paper counts it.
 */
export const BYTE_ORDER_MARK = '\uFEFF';

export function withoutMark(text: string): string {
  return text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text;
}
