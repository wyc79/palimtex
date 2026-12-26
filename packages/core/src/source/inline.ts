import { findBalanced } from '../latex/commands.js';

export type InlineTokenKind =
  'text' | 'math' | 'cite' | 'ref' | 'label' | 'format' | 'macro' | 'comment' | 'escape';

export interface InlineTokenMeta {
  command?: string;
  keys?: string[];
  target?: string;
  innerFrom?: number;
  innerTo?: number;
}

export interface InlineToken {
  kind: InlineTokenKind;
  from: number;
  to: number;
  raw: string;
  meta?: InlineTokenMeta;
}

const ESCAPE_CHARS = new Set(['%', '&', '_', '$', '#', '{', '}']);
const CITE_COMMANDS = new Set([
  'cite',
  'citep',
  'citet',
  'citeauthor',
  'parencite',
  'textcite',
  'autocite',
  'citeyear',
  'citealp',
  'citealt',
  'footcite',
]);
const REF_COMMANDS = new Set(['ref', 'eqref', 'cref', 'Cref', 'autoref', 'pageref']);
const FORMAT_COMMANDS = new Set(['textbf', 'textit', 'emph', 'underline']);

function skipWhitespace(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) {
    i += 1;
  }
  return i;
}

function findInlineDollarMathEnd(text: string, startIndex: number): number {
  let i = startIndex + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '$') {
      return i;
    }
    i += 1;
  }
  return -1;
}

function findParenMathEnd(text: string, startIndex: number): number {
  let i = startIndex + 2;
  while (i < text.length - 1) {
    if (text[i] === '\\' && text[i + 1] === ')') {
      return i + 1;
    }
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Lossless inline LaTeX tokenizer.
 * `tokens.map(t => t.raw).join('') === text` and contiguous from `baseOffset`.
 */
export function tokenizeInline(text: string, baseOffset = 0): InlineToken[] {
  if (text.length === 0) return [];

  const tokens: InlineToken[] = [];
  let textStart = 0;

  const flushText = (endIdx: number): void => {
    if (endIdx > textStart) {
      tokens.push({
        kind: 'text',
        from: baseOffset + textStart,
        to: baseOffset + endIdx,
        raw: text.slice(textStart, endIdx),
      });
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    // Comment: unescaped % to before newline
    if (ch === '%') {
      flushText(i);
      let end = i + 1;
      while (end < text.length && text[end] !== '\n' && text[end] !== '\r') {
        end += 1;
      }
      tokens.push({
        kind: 'comment',
        from: baseOffset + i,
        to: baseOffset + end,
        raw: text.slice(i, end),
      });
      i = end;
      textStart = i;
      continue;
    }

    // Inline $...$ math (avoid consuming $$ as empty math)
    if (ch === '$' && text[i + 1] !== '$') {
      const closeIdx = findInlineDollarMathEnd(text, i);
      if (closeIdx !== -1 && closeIdx > i + 1) {
        flushText(i);
        const end = closeIdx + 1;
        tokens.push({
          kind: 'math',
          from: baseOffset + i,
          to: baseOffset + end,
          raw: text.slice(i, end),
        });
        i = end;
        textStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1]!;

      // Escaped special char: \%, \&, \_, \$, \#, \{, \}
      if (ESCAPE_CHARS.has(next)) {
        flushText(i);
        const end = i + 2;
        tokens.push({
          kind: 'escape',
          from: baseOffset + i,
          to: baseOffset + end,
          raw: text.slice(i, end),
        });
        i = end;
        textStart = i;
        continue;
      }

      // \( ... \) inline math
      if (next === '(') {
        const closeEnd = findParenMathEnd(text, i);
        if (closeEnd !== -1) {
          flushText(i);
          const end = closeEnd + 1;
          tokens.push({
            kind: 'math',
            from: baseOffset + i,
            to: baseOffset + end,
            raw: text.slice(i, end),
          });
          i = end;
          textStart = i;
          continue;
        }
        i += 2;
        continue;
      }

      // Named macro \<letters>[*]
      if (/[A-Za-z]/.test(next)) {
        let nameEnd = i + 1;
        while (nameEnd < text.length && /[A-Za-z]/.test(text[nameEnd]!)) {
          nameEnd += 1;
        }
        const cmd = text.slice(i + 1, nameEnd);
        let cursor = nameEnd;
        if (text[cursor] === '*') {
          cursor += 1;
        }

        if (CITE_COMMANDS.has(cmd)) {
          let scan = skipWhitespace(text, cursor);
          let okArgs = true;
          while (text[scan] === '[') {
            const closeOpt = findBalanced(text, scan, '[', ']');
            if (closeOpt === -1) {
              okArgs = false;
              break;
            }
            scan = skipWhitespace(text, closeOpt + 1);
          }
          if (okArgs && text[scan] === '{') {
            const closeBrace = findBalanced(text, scan, '{', '}');
            if (closeBrace !== -1) {
              flushText(i);
              const keys = text
                .slice(scan + 1, closeBrace)
                .split(',')
                .map((k) => k.trim())
                .filter(Boolean);
              const end = closeBrace + 1;
              tokens.push({
                kind: 'cite',
                from: baseOffset + i,
                to: baseOffset + end,
                raw: text.slice(i, end),
                meta: { command: cmd, keys },
              });
              i = end;
              textStart = i;
              continue;
            }
          }
          // Unbalanced cite: fall back to text
          i = nameEnd;
          continue;
        }

        if (REF_COMMANDS.has(cmd)) {
          const scan = skipWhitespace(text, cursor);
          if (text[scan] === '{') {
            const closeBrace = findBalanced(text, scan, '{', '}');
            if (closeBrace !== -1) {
              flushText(i);
              const end = closeBrace + 1;
              tokens.push({
                kind: 'ref',
                from: baseOffset + i,
                to: baseOffset + end,
                raw: text.slice(i, end),
                meta: { command: cmd, target: text.slice(scan + 1, closeBrace).trim() },
              });
              i = end;
              textStart = i;
              continue;
            }
          }
          i = nameEnd;
          continue;
        }

        if (cmd === 'label') {
          const scan = skipWhitespace(text, cursor);
          if (text[scan] === '{') {
            const closeBrace = findBalanced(text, scan, '{', '}');
            if (closeBrace !== -1) {
              flushText(i);
              const end = closeBrace + 1;
              tokens.push({
                kind: 'label',
                from: baseOffset + i,
                to: baseOffset + end,
                raw: text.slice(i, end),
                meta: { command: cmd, target: text.slice(scan + 1, closeBrace).trim() },
              });
              i = end;
              textStart = i;
              continue;
            }
          }
          i = nameEnd;
          continue;
        }

        if (FORMAT_COMMANDS.has(cmd)) {
          const scan = skipWhitespace(text, cursor);
          if (text[scan] === '{') {
            const closeBrace = findBalanced(text, scan, '{', '}');
            if (closeBrace !== -1) {
              flushText(i);
              const end = closeBrace + 1;
              tokens.push({
                kind: 'format',
                from: baseOffset + i,
                to: baseOffset + end,
                raw: text.slice(i, end),
                meta: {
                  command: cmd,
                  innerFrom: baseOffset + scan + 1,
                  innerTo: baseOffset + closeBrace,
                },
              });
              i = end;
              textStart = i;
              continue;
            }
          }
          i = nameEnd;
          continue;
        }

        // Generic macro: \cmd followed by any balanced [...] or {...} groups
        let scan = cursor;
        let balanced = true;
        while (true) {
          const nextNonWs = skipWhitespace(text, scan);
          if (text[nextNonWs] === '[') {
            const closeOpt = findBalanced(text, nextNonWs, '[', ']');
            if (closeOpt === -1) {
              balanced = false;
              break;
            }
            scan = closeOpt + 1;
          } else if (text[nextNonWs] === '{') {
            const closeBrace = findBalanced(text, nextNonWs, '{', '}');
            if (closeBrace === -1) {
              balanced = false;
              break;
            }
            scan = closeBrace + 1;
            // One target: a group after an image is the words that follow it (KF-D72).
            if (cmd === 'includegraphics') break;
          } else {
            break;
          }
        }
        if (!balanced) {
          i = nameEnd;
          continue;
        }
        flushText(i);
        tokens.push({
          kind: 'macro',
          from: baseOffset + i,
          to: baseOffset + scan,
          raw: text.slice(i, scan),
          meta: { command: cmd },
        });
        i = scan;
        textStart = i;
        continue;
      }

      // Other two-char escape like \\ or \,
      i += 2;
      continue;
    }

    i += 1;
  }

  flushText(text.length);
  return tokens;
}

const DOLLARS = /\\(?:verb|lstinline)\*?([^\w\s*]).*?\1|\\[\s\S]|%.*|\$/g;

/** Where `words` have a `$` that begins or ends a formula: not `\$`, nor one in a note or `\verb`. */
const dollarsIn = (words: string): number[] =>
  [...words.matchAll(DOLLARS)].filter(({ 0: sign }) => sign === '$').map(({ index }) => index);

/**
 * Where the words of one paragraph have a `$` too many, which leaves a formula without its end: of
 * several, the one without which the formulas are shortest (`costs $5, or $x$`).
 */
export function loneDollar(words: string): number | undefined {
  const signs = dollarsIn(words);
  if (signs.length % 2 === 0) return undefined;
  const inFormulas = (without: number) =>
    signs
      .filter((sign) => sign !== without)
      .reduce((all, sign, i) => all + (i % 2 === 0 ? -sign : sign), 0);
  return signs.reduce((best, sign) => (inFormulas(sign) < inFormulas(best) ? sign : best));
}

/**
 * `words`, written in a field where `was` stood: a `$` put in that has no other in its paragraph is
 * the sign a reader sees, `\$`, or the paper no longer builds (KF D144). Two are a formula, and one
 * that was there is left alone.
 */
export function withDollarSigns(words: string, was = ''): string {
  const before = dollarsIn(was).length;
  if (before % 2 === 1 || dollarsIn(words).length <= before) return words;
  return words
    .split(/(\n[ \t]*\r?\n)/)
    .map((paragraph) => {
      const sign = loneDollar(paragraph);
      return sign === undefined
        ? paragraph
        : `${paragraph.slice(0, sign)}\\${paragraph.slice(sign)}`;
    })
    .join('');
}
