/**
 * What TeX does not read of a text: `%` comments, for one line or a whole text, conditionals and
 * literal environments. Browser-safe (no Node imports).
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

const blank = (text: string): string => text.replace(/[^\r\n]/g, ' ');

const CONDITIONAL_RE =
  /\\(?:if(?:x|num|dim|odd|vmode|hmode|mmode|inner|void|hbox|vbox|eof|true|false|case|cat|defined|csname|fontchar|incsname|xetex|XeTeX|luatex|LuaTeX|pdftex|PDFTeX|tutex|TUTeX)|else|fi)(?![A-Za-z@])/g;

/**
 * Conditionals `opener` (a global pattern) finds, blanked to their `\fi`, nested ones counted for
 * TeX's own `\if…` tests; with `keepElse` only to their own `\else`. Offsets are kept.
 */
export function blankConditionals(
  text: string,
  opener: RegExp,
  opts: { keepElse?: boolean } = {},
): string {
  let out = text;
  for (const open of text.matchAll(opener)) {
    let depth = 1;
    let end = text.length;
    CONDITIONAL_RE.lastIndex = open.index + open[0].length;
    for (let token = CONDITIONAL_RE.exec(text); token; token = CONDITIONAL_RE.exec(text)) {
      if (token[0] === '\\else') {
        if (depth > 1 || !opts.keepElse) continue;
      } else {
        depth += token[0] === '\\fi' ? -1 : 1;
        if (depth > 0) continue;
      }
      end = token.index + token[0].length;
      break;
    }
    out = out.slice(0, open.index) + blank(out.slice(open.index, end)) + out.slice(end);
  }
  return out;
}

/** Text that is set as it is written, where a `%` is no comment. */
export const LITERAL_RE =
  /\\begin\s*\{(verbatim\*?|Verbatim|lstlisting|minted|comment)\}[\s\S]*?\\end\s*\{\1\}|\\verb\*?([^A-Za-z*\s])[^\r\n]*?\2/g;

/** A text with what TeX does not run blanked: comments, verbatim text and `\iffalse` parts. */
export function blankDeadText(text: string): string {
  const live = blankCommentsInText(text).replace(LITERAL_RE, blank);
  return blankConditionals(live, /\\iffalse(?![A-Za-z@])/g, { keepElse: true });
}
