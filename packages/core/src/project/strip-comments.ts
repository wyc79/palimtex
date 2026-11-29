/**
 * Remove content from the first unescaped `%` in a single line.
 * A `%` preceded by an odd number of backslashes is escaped (`\%`).
 */
export function stripComments(line: string): string {
  let backslashes = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\') {
      backslashes++;
      continue;
    }
    if (ch === '%' && backslashes % 2 === 0) {
      return line.slice(0, i);
    }
    backslashes = 0;
  }
  return line;
}
