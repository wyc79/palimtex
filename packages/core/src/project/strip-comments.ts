/**
 * LaTeX `%` comments, for one line or a whole text. Browser-safe (no Node imports).
 * A `%` preceded by an odd number of backslashes is escaped (`\%`).
 */

/** The index of the first unescaped `%` in a single line, or -1. */
function commentStart(line: string): number {
  let backslashes = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\') {
      backslashes++;
      continue;
    }
    if (ch === '%' && backslashes % 2 === 0) return i;
    backslashes = 0;
  }
  return -1;
}

/** Remove content from the first unescaped `%` in a single line. */
export function stripComments(line: string): string {
  const start = commentStart(line);
  return start < 0 ? line : line.slice(0, start);
}

/**
 * Remove the comment on every line of a multi-line text (a whole file or block), keeping the
 * line breaks as they were. Use this, not `stripComments`, for anything longer than one line.
 */
export function stripCommentsFromText(text: string): string {
  return text.replace(/[^\r\n]+/g, (line) => stripComments(line));
}

/**
 * Replace every comment in a multi-line text with spaces, so an offset found in the result
 * points at the same character in `text`.
 */
export function blankCommentsInText(text: string): string {
  return text.replace(/[^\r\n]+/g, (line) => {
    const start = commentStart(line);
    return start < 0 ? line : line.slice(0, start) + ' '.repeat(line.length - start);
  });
}
