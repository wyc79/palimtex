import { findBalanced, skipWs } from '../latex/commands.js';
import { blankDeadText } from '../project/strip-comments.js';
import { scanDefinition } from './definitions.js';
import { type TextChange, applyTextChanges } from './edit-history.js';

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
/** Commands that have words for a reader after their first group. */
const WORDS_SECOND = new Set(['href', 'textcolor']);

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

/** One edit of a file's text, as a suggestion makes it. */
export interface SuggestedEdit {
  from: number;
  to: number;
  replacement: string;
}

const PAIRED =
  /(?<skipped>\\[\\{}$%]|%.*)|(?<paragraphEnd>\n[ \t]*\r?\n)|\\(?:begin|end)\{[^{}]*\}|\\[()[\]]|\$|(?:\\[A-Za-z]+)?\{|\}/g;
/** What an edit can put in or take out for a pair to lose one half; or it is in a command's name. */
const PAIR_SIGNS = /[{}$%\n\\]/;
const IN_COMMAND = /\\(?:[A-Za-z]*|(?:begin|end)\{[^{}\n]*)$/;
const CLOSING = /^(?:\}|\\end\{.*\}|\\[)\]])$/s;
const FORMAT = /^\\(?:textbf|emph|textit|underline)\{$/;
const FORMULA = /^(?:\$|\\\()$/;
const PARAGRAPH_END = '\n\n';

const otherHalf = (opening: string): string => {
  // Its name not yet whole, it is a brace as any other.
  if (/^\\begin\{.*\}$/s.test(opening)) return opening.replace('begin', 'end');
  if (opening === '\\(' || opening === '\\[') return opening === '\\(' ? '\\)' : '\\]';
  return opening === '$' ? opening : '}';
};

const firstHalf = (closing: string): string => {
  if (closing.startsWith('\\end')) return closing.replace('end', 'begin');
  if (closing === '\\)' || closing === '\\]') return closing === '\\)' ? '\\(' : '\\[';
  return '{';
};

/**
 * The halves in `latex` whose other half is not there: of braces, with the command before one, of
 * environments and of formulas. `open`: those still open at its end, the outermost first; a
 * paragraph's end ends formats and formulas.
 */
function halvesIn(latex: string): { closed: RegExpExecArray[]; open: RegExpExecArray[] } {
  const open: RegExpExecArray[] = [];
  const closed: RegExpExecArray[] = [];
  const endsHere = (half?: RegExpExecArray) =>
    half !== undefined && (FORMAT.test(half[0]) || FORMULA.test(half[0]));
  for (const token of latex.matchAll(PAIRED)) {
    const { skipped, paragraphEnd } = token.groups!;
    const last = open.at(-1);
    if (skipped) continue;
    if (paragraphEnd) while (endsHere(open.at(-1))) closed.push(open.pop()!);
    else if (last && otherHalf(last[0]) === token[0]) open.pop();
    else if (CLOSING.test(token[0])) {
      // It ends what is around those still open: they are the ones alone, not it.
      const i = open.map(({ 0: half }) => otherHalf(half)).lastIndexOf(token[0]);
      closed.push(...(i < 0 ? [token] : open.splice(i).slice(1)));
    } else open.push(token);
  }
  return { closed, open };
}

/**
 * `words` to be put in `text` at `at`: where a paragraph ends in them inside formats, those end
 * with it and begin again in the next one, as the editor writes it; a formula is not cut in two.
 */
export function endingFormats(text: string, at: number, words: string): string {
  const before = text
    .slice(0, at)
    .split(/\n[ \t]*\r?\n/)
    .at(-1)!;
  return words.split(PARAGRAPH_END).reduce((put, part) => {
    const { open } = halvesIn(before + put);
    if (open.some(({ 0: half }) => FORMULA.test(half))) return `${put} ${part}`;
    const isFormat = open.map(({ 0: half }) => FORMAT.test(half));
    const formats = open.slice(isFormat.lastIndexOf(false) + 1);
    const again = formats.map(({ 0: half }) => half).join('');
    return `${put}${'}'.repeat(formats.length)}${PARAGRAPH_END}${again}${part}`;
  });
}

/** `latex` but for each half of a pair whose other half is not there. */
export function withPairs(latex: string): string {
  const { closed, open } = halvesIn(latex);
  let out = '';
  let at = 0;
  for (const { 0: half, index } of [...closed, ...open].sort((a, b) => a.index - b.index)) {
    out += latex.slice(at, index);
    at = index + half.length;
  }
  return out + latex.slice(at);
}

/** Whether a place is in the name of a command, or of an environment where it begins or ends. */
export const isInCommand = (source: string, at: number): boolean =>
  IN_COMMAND.test(source.slice(Math.max(0, at - 40), at));

/** What LaTeX is in the middle of where a text ends. */
export interface LatexAtEnd {
  /** A formula, code between two signs (`\verb|…|`), or what a command takes that is no words. */
  isInUnit: boolean;
  /** The environments still open, the outermost first; `\[` is one, `displaymath`. */
  environments: string[];
}

/** A command up to the sign that its code begins with, and ends with. */
const CODE = String.raw`\\(?:verb\*?\s*|(?:lstinline|mintinline\s*(?:\[[^\]]*\]\s*)?\{[^{}]*\})\s*(?:\[[^\]]*\]\s*)?(?![{[]))(?![A-Za-z\s])`;
/** What LaTeX reads as one or as the beginning of one: formulas and code first, when they have an end. */
const UNITS = new RegExp(
  [
    String.raw`\$\$(?:\\[\s\S]|\$(?!\$)|[^\\$])*\$\$`,
    String.raw`\$(?!\$)(?:\\[\s\S]|[^\\$])*\$`,
    String.raw`\\\((?:\\[^)]|[^\\])*\\\)`,
    String.raw`${CODE}(?<sign>.).*?\k<sign>`,
    String.raw`(?<unended>\$\$?|\\\(|${CODE})`,
    String.raw`(?<display>\\[[\]])`,
    String.raw`\\begin\s*\{(?<begin>[^{}]*)\}`,
    String.raw`\\end\s*\{(?<end>[^{}]*)\}`,
    String.raw`\\(?<command>[A-Za-z]+)\*?`,
    String.raw`\\[\s\S]`,
  ].join('|'),
  'g',
);

/** Whether a command ends with its one target: what follows that is words (KF-D72). */
const isEndedByTarget = (command: string): boolean =>
  [CITE_COMMANDS, REF_COMMANDS, FORMAT_COMMANDS].some((names) => names.has(command)) ||
  command === 'label' ||
  command === 'includegraphics';

/** Where reading goes on after what a command takes, from `at` on; -1 in the middle of it. */
function afterArguments(text: string, at: number, command = ''): number {
  let end = at;
  let targets = 0;
  for (;;) {
    const start = skipWs(text, end);
    const [open, close] = text[start] === '[' ? ['[', ']'] : ['{', '}'];
    if (text[start] !== open) return end;
    const last = findBalanced(text, start, open!, close!);
    const isWords = open === '{' && targets === 1 && WORDS_SECOND.has(command);
    if (last < 0) return isWords ? start + 1 : -1;
    end = last + 1;
    if (open === '{') targets += 1;
    if (targets === 1 && isEndedByTarget(command)) return end;
  }
}

/**
 * What LaTeX is in the middle of at the end of `latex`, for what is written next there (KF D196).
 * What was begun in an earlier paragraph is over, but for an environment.
 */
export function readingAt(latex: string): LatexAtEnd {
  const environments: string[] = [];
  let isInUnit = false;
  for (const text of blankDeadText(latex).split(/\n[ \t]*\r?\n/)) {
    isInUnit = false;
    UNITS.lastIndex = 0;
    for (let unit = UNITS.exec(text); unit; unit = UNITS.exec(text)) {
      const { unended, display, begin, end, command } = unit.groups!;
      const after = UNITS.lastIndex;
      const ended = display === '\\]' ? 'displaymath' : end;
      if (ended !== undefined && environments.includes(ended))
        environments.length = environments.lastIndexOf(ended);
      const begun = display === '\\[' ? 'displaymath' : begin;
      if (begun !== undefined) environments.push(begun);
      let next = unended === undefined ? after : -1;
      if (begin !== undefined) next = afterArguments(text, after);
      if (command !== undefined)
        next =
          scanDefinition(text, unit.index, text.length)?.end ??
          afterArguments(text, after, command);
      isInUnit ||= next < 0;
      UNITS.lastIndex = Math.max(after, next);
    }
  }
  return { isInUnit, environments };
}

/** A half as it is one with any of its kind: a format's brace is a brace. */
const signOf = ({ 0: half }: RegExpExecArray): string => half.replace(/^\\[A-Za-z]+\{$/, '{');

/**
 * The halves of pairs that `edits` of `source`, made together, leave without the other that has it
 * there now, in the text they make; undefined when two are over each other: they cannot be.
 */
export function halvesLeft(
  source: string,
  edits: readonly SuggestedEdit[],
): RegExpExecArray[] | undefined {
  const changes = edits
    .map(({ from, to, replacement }) => ({
      from,
      removed: source.slice(from, to),
      inserted: replacement,
    }))
    .sort((a, b) => a.from - b.from || a.removed.length - b.removed.length);
  const canLeave = changes.some(
    ({ from, removed, inserted }) =>
      PAIR_SIGNS.test(removed + inserted) || isInCommand(source, from),
  );
  if (!canLeave) return [];
  // Over each other they cannot be made together: neither is the other half.
  const isOver = ({ from }: TextChange, i: number) =>
    i > 0 && from < changes[i - 1]!.from + changes[i - 1]!.removed.length;
  if (changes.some(isOver)) return undefined;
  const halves = (latex: string) => {
    const { closed, open } = halvesIn(latex);
    return [...closed, ...open];
  };
  const before = halves(source).map(signOf);
  let grown = 0;
  const putIn = changes.map(({ from, removed, inserted }) => {
    const at = from + grown;
    grown += inserted.length - removed.length;
    return [at, at + inserted.length] as const;
  });
  const isPutIn = ({ index }: RegExpExecArray) =>
    putIn.some(([from, to]) => from <= index && index < to);
  // Of two alike, the one that was there is not the one that was typed.
  return halves(applyTextChanges(source, changes))
    .sort((a, b) => Number(isPutIn(a)) - Number(isPutIn(b)) || a.index - b.index)
    .filter((half) => {
      const i = before.indexOf(signOf(half));
      if (i >= 0) before.splice(i, 1);
      return i < 0;
    });
}

/**
 * Whether `edits` of `source`, made together, leave half of a pair without the other that has it
 * there now (KF D144): LaTeX would no longer build.
 */
export const leavesHalf = (source: string, edits: readonly SuggestedEdit[]): boolean =>
  halvesLeft(source, edits)?.length !== 0;

/** A half without the other, for a person: what is missing to it, and the words beside it. */
export interface HalfAlone {
  half: string;
  other: string;
  /** The words after it, or those before it when it ends something. */
  words: string;
  isEnd: boolean;
}

/** The first half that `edits` leave alone. */
export function halfAlone(source: string, edits: readonly SuggestedEdit[]): HalfAlone | undefined {
  const [first] = (halvesLeft(source, edits) ?? []).sort((a, b) => a.index - b.index);
  if (!first) return undefined;
  const half = signOf(first);
  const isEnd = CLOSING.test(half);
  const line = isEnd
    ? /[^\n]*$/.exec(first.input.slice(0, first.index))![0]
    : /^[^\n]*/.exec(first.input.slice(first.index + first[0].length))![0];
  const words = line.trim().split(/\s+/);
  const some = isEnd ? words.slice(-4) : words.slice(0, 4);
  return { half, other: isEnd ? firstHalf(half) : otherHalf(half), words: some.join(' '), isEnd };
}

/** What waits for the other half of a pair (KF D144, D190): which one, and what to do. */
export function waitsForHalf(alone: HalfAlone | undefined): string {
  if (!alone)
    return 'Not a suggestion yet: a change leaves one half of a pair in the LaTeX without the other. It is kept here until the other half is there, or this one is taken out too.';
  const { half, other, words, isEnd } = alone;
  const which = `the ${half}${words && ` ${isEnd ? 'after' : 'before'} “${words}”`}`;
  return half === '$'
    ? `Not a suggestion yet: ${which}. A second $ makes it a formula. Once you leave the paragraph, it is a dollar sign.`
    : `Not a suggestion yet: ${which} has no ${other}. What you typed there is kept here, and is suggested once you type the ${other}, or take the ${half} out.`;
}

/**
 * Whether replacing `was` with `next` (after turning a lone `$` into `\$`, as the host does)
 * leaves half of a pair without the other; if so, the plain-language message Document View uses.
 */
export function halfPairMessage(was: string, next: string): string | undefined {
  const checked = withDollarSigns(next, was);
  const edit = { from: 0, to: was.length, replacement: checked };
  if (!leavesHalf(was, [edit])) return undefined;
  return waitsForHalf(halfAlone(was, [edit]));
}
