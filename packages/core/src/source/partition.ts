import { blankCommentsInText, stripComments } from '../project/strip-comments.js';
import { matchDefinitionStart, scanDefinition } from './definitions.js';

export type BlockKind =
  | 'preamble'
  | 'postamble'
  | 'heading'
  | 'paragraph'
  | 'list'
  | 'figure'
  | 'raw'
  | 'command'
  | 'comment'
  | 'blank';

export interface BlockMeta {
  envName?: string;
  level?: number;
  latexCmd?: string;
  starred?: boolean;
  malformed?: boolean;
  /**
   * A malformed block whose braces close in another block of the file (`\resizebox{…}{` on one
   * line, a table, then `}`): not an unbalanced brace, but its grouping cannot be checked here.
   */
  groupSpansBlocks?: boolean;
}

export interface Block {
  kind: BlockKind;
  from: number;
  to: number;
  raw: string;
  meta: BlockMeta;
}

interface LineSpan {
  raw: string;
  from: number;
  to: number;
}

const HEADING_LEVELS: Record<string, number> = {
  part: 0,
  chapter: 0,
  section: 1,
  subsection: 2,
  subsubsection: 3,
  paragraph: 4,
};

const HEADING_RE =
  /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph)(\*)?(?=\s|\{|\[|$)/;
const BEGIN_ENV_RE = /^\s*\\begin\s*\{([^}]+)\}/;
const COMMAND_RE =
  /^\\(input|include|maketitle|bibliography|bibliographystyle|printbibliography|tableofcontents|appendix|clearpage|newpage|linenumbers|centering|label)\b/;
const LITERAL_ENVS = new Set(['verbatim', 'lstlisting', 'minted', 'comment']);
const LIST_ENVS = new Set(['itemize', 'enumerate', 'description']);
const FIGURE_ENVS = new Set(['figure', 'figure*']);
const PROSE_WRAPPER_ENVS = new Set([
  'abstract',
  'quote',
  'quotation',
  'center',
  'flushleft',
  'flushright',
  'theorem',
  'lemma',
  'proposition',
  'corollary',
  'definition',
  'remark',
  'proof',
  'example',
  'appendices',
  'acknowledgments',
  'acknowledgements',
]);
/**
 * Environments that only lay out what they hold: like the ones above they open into ordinary
 * blocks, also when their first line carries arguments (`\begin{multicols}{2}`, KF-D72).
 */
const LAYOUT_WRAPPER_ENVS = new Set([
  'multicols',
  'multicols*',
  'minipage',
  'adjustwidth',
  'spacing',
  'singlespace',
  'onehalfspace',
  'doublespace',
  'landscape',
  'sloppypar',
  'titlepage',
]);

/** Whether an environment holds words as a paragraph does; not of one PalimTeX does not know. */
export const holdsWords = (envName: string): boolean =>
  [LIST_ENVS, FIGURE_ENVS, PROSE_WRAPPER_ENVS, LAYOUT_WRAPPER_ENVS].some((envs) =>
    envs.has(envName),
  );

function splitLinesWithOffsets(source: string): LineSpan[] {
  if (source.length === 0) return [];
  const rawLines = source.split(/(?<=\n)/);
  const result: LineSpan[] = [];
  let offset = 0;
  for (const raw of rawLines) {
    if (raw.length === 0) continue;
    const from = offset;
    const to = offset + raw.length;
    result.push({ raw, from, to });
    offset = to;
  }
  return result;
}

function isBlankLine(raw: string): boolean {
  return /^\s*$/.test(raw);
}

function isCommentLine(raw: string): boolean {
  return raw.trimStart().startsWith('%');
}

function matchHeading(raw: string): { latexCmd: string; level: number; starred: boolean } | null {
  const uncommented = stripComments(raw);
  const m = uncommented.match(HEADING_RE);
  if (!m?.[1]) return null;
  return {
    latexCmd: m[1],
    level: HEADING_LEVELS[m[1]] ?? 1,
    starred: m[2] === '*',
  };
}

function matchBeginEnv(raw: string): string | null {
  const uncommented = stripComments(raw);
  const m = uncommented.match(BEGIN_ENV_RE);
  return m?.[1]?.trim() ?? null;
}

function matchDisplayMathStart(raw: string): '\\[' | '$$' | null {
  const trimmed = stripComments(raw).trimStart();
  if (trimmed.startsWith('\\[')) return '\\[';
  if (trimmed.startsWith('$$')) return '$$';
  return null;
}

function matchCommand(raw: string): string | null {
  const trimmed = stripComments(raw).trimStart();
  const m = trimmed.match(COMMAND_RE);
  return m?.[1] ?? null;
}

function isNonParagraphTrigger(raw: string): boolean {
  return (
    isBlankLine(raw) ||
    isCommentLine(raw) ||
    matchHeading(raw) !== null ||
    matchBeginEnv(raw) !== null ||
    matchDisplayMathStart(raw) !== null ||
    matchCommand(raw) !== null
  );
}

function findEscapedAwareBalanceDelta(text: string): { delta: number; minDelta: number } {
  let delta = 0;
  let minDelta = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '{') {
      delta += 1;
    } else if (ch === '}') {
      delta -= 1;
      if (delta < minDelta) minDelta = delta;
    }
    i += 1;
  }
  return { delta, minDelta };
}

function scanHeadingEnd(
  lines: LineSpan[],
  startIdx: number,
  bodyEndIdx: number,
): { endIdx: number; malformed: boolean } {
  let depth = 0;
  let openedBrace = false;
  let inBracket = false;
  let startedCmd = false;

  for (let idx = startIdx; idx <= bodyEndIdx; idx++) {
    const text = stripComments(lines[idx]!.raw);
    let i = 0;
    if (!startedCmd) {
      const m = text.match(HEADING_RE);
      i = m ? m[0].length : 0;
      startedCmd = true;
    }
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (!openedBrace) {
        if (inBracket) {
          if (ch === ']') inBracket = false;
          i += 1;
          continue;
        }
        if (ch === '[') {
          inBracket = true;
          i += 1;
          continue;
        }
        if (ch === '{') {
          openedBrace = true;
          depth = 1;
          i += 1;
          continue;
        }
        if (!/\s/.test(ch)) {
          // Unexpected non-whitespace before `{`: treat heading as single line.
          return { endIdx: startIdx, malformed: true };
        }
        i += 1;
        continue;
      }

      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          return { endIdx: idx, malformed: false };
        }
      }
      i += 1;
    }

    if (!openedBrace && !inBracket && idx === startIdx) {
      // Heading command with no `{` on the same line or waiting on next line?
      // Check next line only if we haven't hit a blank/other block.
      if (idx + 1 <= bodyEndIdx && !isNonParagraphTrigger(lines[idx + 1]!.raw)) {
        continue;
      }
      return { endIdx: idx, malformed: true };
    }
  }

  return { endIdx: bodyEndIdx, malformed: true };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findMatchingEnvEnd(
  lines: LineSpan[],
  startIdx: number,
  bodyEndIdx: number,
  envName: string,
): { endIdx: number; malformed: boolean } {
  const escapedEnv = escapeRegExp(envName);

  if (LITERAL_ENVS.has(envName)) {
    const beginPattern = new RegExp(`\\\\begin\\s*\\{${escapedEnv}\\}`);
    const endLiteral = `\\end{${envName}}`;
    const firstRaw = lines[startIdx]!.raw;
    const beginMatch = beginPattern.exec(firstRaw);
    const searchStart = beginMatch ? beginMatch.index + beginMatch[0].length : 0;
    if (firstRaw.indexOf(endLiteral, searchStart) !== -1) {
      return { endIdx: startIdx, malformed: false };
    }
    for (let idx = startIdx + 1; idx <= bodyEndIdx; idx++) {
      if (lines[idx]!.raw.includes(endLiteral)) {
        return { endIdx: idx, malformed: false };
      }
    }
  } else {
    const tokenRe = new RegExp(`\\\\(begin|end)\\s*\\{${escapedEnv}\\}`, 'g');
    let depth = 0;
    for (let idx = startIdx; idx <= bodyEndIdx; idx++) {
      const text = stripComments(lines[idx]!.raw);
      tokenRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = tokenRe.exec(text)) !== null) {
        if (m[1] === 'begin') {
          depth += 1;
        } else {
          depth -= 1;
          if (depth === 0) {
            return { endIdx: idx, malformed: false };
          }
        }
      }
    }
  }

  // Unmatched: raw up to (excluding) the next blank line or bodyEndIdx.
  let endIdx = startIdx;
  while (endIdx + 1 <= bodyEndIdx && !isBlankLine(lines[endIdx + 1]!.raw)) {
    endIdx += 1;
  }
  return { endIdx, malformed: true };
}

function findDisplayMathEnd(
  lines: LineSpan[],
  startIdx: number,
  bodyEndIdx: number,
  openDelim: '\\[' | '$$',
): { endIdx: number; malformed: boolean } {
  const closeDelim = openDelim === '\\[' ? '\\]' : '$$';
  const firstText = stripComments(lines[startIdx]!.raw);
  const openPos = firstText.indexOf(openDelim);
  if (openPos !== -1 && firstText.indexOf(closeDelim, openPos + openDelim.length) !== -1) {
    return { endIdx: startIdx, malformed: false };
  }
  for (let idx = startIdx + 1; idx <= bodyEndIdx; idx++) {
    const text = stripComments(lines[idx]!.raw);
    if (text.includes(closeDelim)) {
      return { endIdx: idx, malformed: false };
    }
  }

  let endIdx = startIdx;
  while (endIdx + 1 <= bodyEndIdx && !isBlankLine(lines[endIdx + 1]!.raw)) {
    endIdx += 1;
  }
  return { endIdx, malformed: true };
}

function isStandaloneBeginEnv(raw: string, envName: string): boolean {
  const escaped = escapeRegExp(envName);
  const cleaned = stripComments(raw).trim();
  const args = LAYOUT_WRAPPER_ENVS.has(envName)
    ? '(?:\\s*(?:\\[[^\\]]*\\]|\\{[^{}]*\\}))*'
    : '(?:\\s*\\[[^\\]]*\\])?';
  return new RegExp(`^\\\\begin\\s*\\{${escaped}\\}${args}$`).test(cleaned);
}

function isStandaloneEndEnv(raw: string, envName: string): boolean {
  const escaped = escapeRegExp(envName);
  const cleaned = stripComments(raw).trim();
  return new RegExp(`^\\\\end\\s*\\{${escaped}\\}$`).test(cleaned);
}

/** The index of the line holding `offset`, searching forward from `fromIdx`. */
function lineIndexAt(lines: LineSpan[], offset: number, fromIdx: number, toIdx: number): number {
  let idx = fromIdx;
  while (idx < toIdx && lines[idx]!.to <= offset) idx += 1;
  return idx;
}

/**
 * A definition (`\newcommand`, `\newenvironment`, `\def`, … KF D26) starting at line `startIdx`,
 * read as one unit up to its last closing brace, with any definitions that follow on the same
 * or the next lines. Its body is never searched for paragraphs, headings or environments.
 * Malformed when a group never closes (then it runs to the next blank line) or the rest of its
 * last line has unbalanced braces. Null when the line starts no definition PalimTeX can read.
 */
function scanDefinitionLines(
  blanked: string,
  lines: LineSpan[],
  startIdx: number,
  bodyEndIdx: number,
): { endIdx: number; command: string; malformed: boolean } | null {
  const limit = lines[bodyEndIdx]!.to;
  const first = scanDefinition(blanked, lines[startIdx]!.from, limit);
  if (!first) return null;
  if (first.end === -1) {
    let endIdx = startIdx;
    while (endIdx + 1 <= bodyEndIdx && !isBlankLine(lines[endIdx + 1]!.raw)) endIdx += 1;
    return { endIdx, command: first.command, malformed: true };
  }

  /** Where the definitions from `end` on that line stop, and whether the rest balances. */
  const finishLine = (end: number): { endIdx: number; balanced: boolean } => {
    let at = end;
    const lineIdx = lineIndexAt(lines, at - 1, startIdx, bodyEndIdx);
    for (;;) {
      const line = lines[lineIndexAt(lines, at, lineIdx, bodyEndIdx)]!;
      const rest = blanked.slice(at, line.to);
      const next = /^[ \t]*\\/.test(rest) && matchDefinitionStart(rest) !== null;
      const scan = next ? scanDefinition(blanked, at, limit) : null;
      if (!scan || scan.end === -1) {
        const { delta, minDelta } = findEscapedAwareBalanceDelta(rest);
        return {
          endIdx: lineIndexAt(lines, at, lineIdx, bodyEndIdx),
          balanced: delta === 0 && minDelta === 0,
        };
      }
      at = scan.end;
    }
  };

  const firstLine = finishLine(first.end);
  let endIdx = firstLine.endIdx;
  if (!firstLine.balanced) return { endIdx, command: first.command, malformed: true };
  // Definitions on the lines right after it join the same block.
  while (endIdx + 1 <= bodyEndIdx) {
    const next = lines[endIdx + 1]!;
    if (matchDefinitionStart(stripComments(next.raw)) === null) break;
    const scan = scanDefinition(blanked, next.from, limit);
    if (!scan || scan.end === -1) break;
    const after = finishLine(scan.end);
    if (!after.balanced) break;
    endIdx = after.endIdx;
  }
  return { endIdx, command: first.command, malformed: false };
}

/**
 * Offsets of braces no other brace in the file closes or opens (comments blanked; verbatim-like
 * environments, the preamble and the postamble left out), in order.
 */
function unmatchedBraceOffsets(blanked: string, blocks: readonly Block[]): number[] {
  const open: number[] = [];
  const unmatched: number[] = [];
  for (const block of blocks) {
    if (block.kind === 'preamble' || block.kind === 'postamble') continue;
    if (block.meta.envName && LITERAL_ENVS.has(block.meta.envName)) continue;
    let i = block.from;
    while (i < block.to) {
      const ch = blanked[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '{') open.push(i);
      else if (ch === '}') {
        if (open.length > 0) open.pop();
        else unmatched.push(i);
      }
      i += 1;
    }
  }
  return [...unmatched, ...open].sort((a, b) => a - b);
}

function makeBlock(
  source: string,
  lines: LineSpan[],
  startIdx: number,
  endIdx: number,
  kind: BlockKind,
  meta: BlockMeta = {},
): Block {
  const from = lines[startIdx]!.from;
  const to = lines[endIdx]!.to;
  return {
    kind,
    from,
    to,
    raw: source.slice(from, to),
    meta,
  };
}

function partitionLineRange(
  source: string,
  blanked: string,
  lines: LineSpan[],
  startIdx: number,
  endIdx: number,
  blocks: Block[],
): void {
  let i = startIdx;
  while (i <= endIdx) {
    const raw = lines[i]!.raw;

    if (isBlankLine(raw)) {
      let j = i;
      while (j + 1 <= endIdx && isBlankLine(lines[j + 1]!.raw)) {
        j += 1;
      }
      blocks.push(makeBlock(source, lines, i, j, 'blank'));
      i = j + 1;
      continue;
    }

    if (isCommentLine(raw)) {
      let j = i;
      while (
        j + 1 <= endIdx &&
        !isBlankLine(lines[j + 1]!.raw) &&
        isCommentLine(lines[j + 1]!.raw)
      ) {
        j += 1;
      }
      blocks.push(makeBlock(source, lines, i, j, 'comment'));
      i = j + 1;
      continue;
    }

    const definition =
      matchDefinitionStart(stripComments(raw)) !== null
        ? scanDefinitionLines(blanked, lines, i, endIdx)
        : null;
    if (definition) {
      const meta: BlockMeta = { latexCmd: definition.command };
      if (definition.malformed) meta.malformed = true;
      blocks.push(makeBlock(source, lines, i, definition.endIdx, 'command', meta));
      i = definition.endIdx + 1;
      continue;
    }

    const heading = matchHeading(raw);
    if (heading) {
      const { endIdx: hEnd, malformed } = scanHeadingEnd(lines, i, endIdx);
      const meta: BlockMeta = {
        latexCmd: heading.latexCmd,
        level: heading.level,
        starred: heading.starred,
      };
      if (malformed) meta.malformed = true;
      blocks.push(makeBlock(source, lines, i, hEnd, 'heading', meta));
      i = hEnd + 1;
      continue;
    }

    const envName = matchBeginEnv(raw);
    if (envName !== null) {
      const { endIdx: envEnd, malformed } = findMatchingEnvEnd(lines, i, endIdx, envName);
      if (
        !malformed &&
        (PROSE_WRAPPER_ENVS.has(envName) || LAYOUT_WRAPPER_ENVS.has(envName)) &&
        envEnd > i &&
        isStandaloneBeginEnv(lines[i]!.raw, envName) &&
        isStandaloneEndEnv(lines[envEnd]!.raw, envName)
      ) {
        blocks.push(makeBlock(source, lines, i, i, 'command', { latexCmd: 'begin', envName }));
        if (i + 1 <= envEnd - 1) {
          partitionLineRange(source, blanked, lines, i + 1, envEnd - 1, blocks);
        }
        blocks.push(
          makeBlock(source, lines, envEnd, envEnd, 'command', { latexCmd: 'end', envName }),
        );
        i = envEnd + 1;
        continue;
      }

      const kind: BlockKind = malformed
        ? 'raw'
        : LIST_ENVS.has(envName)
          ? 'list'
          : FIGURE_ENVS.has(envName)
            ? 'figure'
            : 'raw';
      const meta: BlockMeta = { envName };
      if (malformed) meta.malformed = true;
      blocks.push(makeBlock(source, lines, i, envEnd, kind, meta));
      i = envEnd + 1;
      continue;
    }

    const mathDelim = matchDisplayMathStart(raw);
    if (mathDelim !== null) {
      const { endIdx: mathEnd, malformed } = findDisplayMathEnd(lines, i, endIdx, mathDelim);
      const meta: BlockMeta = { envName: 'displaymath' };
      if (malformed) meta.malformed = true;
      blocks.push(makeBlock(source, lines, i, mathEnd, 'raw', meta));
      i = mathEnd + 1;
      continue;
    }

    const cmd = matchCommand(raw);
    if (cmd !== null) {
      blocks.push(makeBlock(source, lines, i, i, 'command', { latexCmd: cmd }));
      i += 1;
      continue;
    }

    // Rule 8: paragraph. A definition on the next line starts its own block, unless it sits
    // inside a group this paragraph opened.
    let j = i;
    let balance = 0;
    let malformed = false;
    const countBraces = (k: number) => {
      const { delta, minDelta } = findEscapedAwareBalanceDelta(stripComments(lines[k]!.raw));
      if (balance + minDelta < 0) {
        malformed = true;
      }
      balance += delta;
    };
    countBraces(i);
    while (j + 1 <= endIdx) {
      const next = lines[j + 1]!.raw;
      if (isNonParagraphTrigger(next)) break;
      if (balance <= 0 && matchDefinitionStart(stripComments(next)) !== null) break;
      j += 1;
      countBraces(j);
    }
    if (balance !== 0) {
      malformed = true;
    }
    blocks.push(makeBlock(source, lines, i, j, 'paragraph', malformed ? { malformed: true } : {}));
    i = j + 1;
  }
}

/**
 * Deterministically partition a LaTeX source string into contiguous, byte/UTF-16-exact blocks.
 * Never throws; `blocks.map(b => b.raw).join('') === source`.
 */
export function partition(source: string): Block[] {
  if (source.length === 0) {
    return [];
  }

  const lines = splitLinesWithOffsets(source);
  const blanked = blankCommentsInText(source);
  const blocks: Block[] = [];

  const beginDocIdx = lines.findIndex((l) => /\\begin\s*\{document\}/.test(stripComments(l.raw)));
  let bodyStart = 0;
  let bodyEnd = lines.length - 1;

  if (beginDocIdx !== -1) {
    blocks.push(makeBlock(source, lines, 0, beginDocIdx, 'preamble'));
    bodyStart = beginDocIdx + 1;

    for (let i = bodyStart; i < lines.length; i++) {
      if (/\\end\s*\{document\}/.test(stripComments(lines[i]!.raw))) {
        bodyEnd = i - 1;
        break;
      }
    }
  }

  partitionLineRange(source, blanked, lines, bodyStart, bodyEnd, blocks);

  if (beginDocIdx !== -1 && bodyEnd < lines.length - 1) {
    blocks.push(makeBlock(source, lines, bodyEnd + 1, lines.length - 1, 'postamble'));
  }

  // Unbalanced braces of a paragraph or definition that another block of the file balances.
  const unbalanced = blocks.filter(
    (b) => b.meta.malformed && (b.kind === 'paragraph' || b.kind === 'command'),
  );
  if (unbalanced.length > 0) {
    const unmatched = unmatchedBraceOffsets(blanked, blocks);
    for (const block of unbalanced) {
      if (!unmatched.some((offset) => offset >= block.from && offset < block.to)) {
        block.meta.groupSpansBlocks = true;
      }
    }
  }

  return blocks;
}
