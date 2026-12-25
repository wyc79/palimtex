import { type IncludeGraphics, findBalanced, findIncludeGraphics } from '../latex/commands.js';
import { type Block, partition } from '../source/partition.js';
import { findAllOccurrences } from '../source/ops.js';
import { comparableLetters } from '../util/encoding.js';

export const MAX_LINE_HEIGHT_PT = 36;
export const ANCHOR_CONFIDENCE_THRESHOLD = 0.85;

/**
 * Positioned text fragment extracted from a PDF page in top-left PDF points.
 */
export interface PdfTextItem {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ColumnBand {
  xMin: number;
  xMax: number;
}

const LIGATURE_MAP: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
  '\u2018': "'",
  '\u2019': "'",
  '\u201C': '"',
  '\u201D': '"',
  '\u2013': '--',
  '\u2014': '---',
  '\u00A0': ' ',
};

/**
 * Expand standard Unicode typographic ligatures and normalize smart quotes/spaces.
 */
export function expandLigatures(text: string): string {
  return text.replace(/[\uFB00-\uFB06\u2018\u2019\u201C\u201D\u2013\u2014\u00A0]/g, (ch) => {
    return LIGATURE_MAP[ch] ?? ch;
  });
}

/**
 * Rejoin end-of-line soft-hyphenated words across line breaks (e.g. `source-\nmapped` -> `sourcemapped`).
 */
export function rejoinHyphenatedWords(text: string): string {
  return text.replace(/([A-Za-z])-\s*\r?\n\s*([A-Za-z])/g, '$1$2');
}

/**
 * Normalize PDF extracted text for source matching (ligatures, soft hyphens, whitespace).
 */
export function normalizePdfSelectionText(text: string): string {
  const dehyphenated = rejoinHyphenatedWords(expandLigatures(text));
  return dehyphenated.replace(/\s+/g, ' ').trim();
}

/**
 * Detect 1 or 2 column horizontal bands on a PDF page using a center-gutter projection gap.
 */
export function detectColumnBands(items: readonly PdfTextItem[], pageWidth: number): ColumnBand[] {
  if (items.length === 0 || pageWidth <= 0) {
    return [{ xMin: 0, xMax: Math.max(pageWidth, 612) }];
  }

  // Filter out standalone numeric line-number tokens when detecting prose column ink spans.
  const bodyItems = items.filter((it) => {
    const trimmed = it.str.trim();
    if (!trimmed) return false;
    return !/^\d{1,4}$/.test(trimmed);
  });
  const pool = bodyItems.length > 0 ? bodyItems : items;

  const leftBound = Math.max(0, Math.min(...pool.map((i) => i.x)));
  const rightBound = Math.min(pageWidth, Math.max(...pool.map((i) => i.x + Math.max(i.w, 1))));
  const gutterSearchStart = pageWidth * 0.4;
  const gutterSearchEnd = pageWidth * 0.6;

  // Check 1pt vertical slices across the central band for a true column gutter (>= 8pt wide).
  const binStart = Math.floor(gutterSearchStart);
  const binEnd = Math.ceil(gutterSearchEnd);
  const occupied = new Uint8Array(Math.max(1, binEnd - binStart + 1));

  for (const it of pool) {
    const x0 = Math.max(binStart, Math.floor(it.x));
    const x1 = Math.min(binEnd, Math.ceil(it.x + Math.max(it.w, 1)));
    for (let x = x0; x <= x1; x++) {
      occupied[x - binStart] = 1;
    }
  }

  let bestGapStart = -1;
  let bestGapLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let idx = 0; idx < occupied.length; idx++) {
    if (occupied[idx] === 0) {
      if (curStart === -1) curStart = binStart + idx;
      curLen += 1;
      if (curLen > bestGapLen) {
        bestGapLen = curLen;
        bestGapStart = curStart;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  if (
    bestGapLen >= 8 &&
    bestGapStart > leftBound + 20 &&
    bestGapStart + bestGapLen < rightBound - 20
  ) {
    let actualStart = bestGapStart;
    let actualEnd = bestGapStart + bestGapLen;
    if (actualStart === binStart) {
      const leftEdges = pool
        .filter((it) => it.x + Math.max(it.w, 1) <= binStart)
        .map((it) => it.x + Math.max(it.w, 1));
      if (leftEdges.length > 0) actualStart = Math.max(...leftEdges);
    }
    if (actualEnd >= binEnd) {
      const rightEdges = pool.filter((it) => it.x >= binEnd).map((it) => it.x);
      if (rightEdges.length > 0) actualEnd = Math.min(...rightEdges);
    }
    const gutterMid = (actualStart + actualEnd) / 2;
    return [
      { xMin: 0, xMax: gutterMid },
      { xMin: gutterMid, xMax: pageWidth },
    ];
  }

  return [{ xMin: 0, xMax: pageWidth }];
}

/**
 * Remove `lineno` margin line-number items located in outer page margins or narrow inter-column gutters.
 */
export function filterLinenoMarginItems(
  items: readonly PdfTextItem[],
  pageWidth: number,
): { items: PdfTextItem[]; filteredCount: number } {
  if (items.length === 0) {
    return { items: [], filteredCount: 0 };
  }
  const bands = detectColumnBands(items, pageWidth);
  const isTwoCol = bands.length === 2;
  const gutterCenter = isTwoCol ? bands[0]!.xMax : -1;

  const kept: PdfTextItem[] = [];
  let filteredCount = 0;

  for (const item of items) {
    const trimmed = item.str.trim();
    const isLineNumToken = /^\d{1,4}$/.test(trimmed);
    if (isLineNumToken && pageWidth > 0) {
      const centerX = item.x + Math.max(item.w, 0) / 2;
      const inOuterLeftMargin = centerX < pageWidth * 0.11;
      const inOuterRightMargin = centerX > pageWidth * 0.89;
      const inCenterGutter =
        isTwoCol && Math.abs(centerX - gutterCenter) <= Math.max(14, pageWidth * 0.032);
      if (inOuterLeftMargin || inOuterRightMargin || inCenterGutter) {
        filteredCount += 1;
        continue;
      }
    }
    kept.push(item);
  }

  return { items: kept, filteredCount };
}

/**
 * Order PDF text items column-by-column, top-to-bottom within lines, left-to-right.
 */
export function orderColumnAwareItems(
  items: readonly PdfTextItem[],
  pageWidth: number,
): PdfTextItem[] {
  if (items.length <= 1) return [...items];
  const bands = detectColumnBands(items, pageWidth);

  const assignColumn = (it: PdfTextItem): number => {
    const cx = it.x + Math.max(it.w, 0) / 2;
    for (let i = 0; i < bands.length; i++) {
      const b = bands[i]!;
      if (cx >= b.xMin && cx <= b.xMax) return i;
    }
    return 0;
  };

  return [...items].sort((a, b) => {
    const colA = assignColumn(a);
    const colB = assignColumn(b);
    if (colA !== colB) return colA - colB;

    const lineTol = Math.max(3, Math.min(a.h || 8, b.h || 8) * 0.45);
    if (Math.abs(a.y - b.y) > lineTol) {
      return a.y - b.y;
    }
    return a.x - b.x;
  });
}

const TRANSPARENT_FORMAT_MACROS = new Set([
  'textbf',
  'textit',
  'emph',
  'underline',
  'texttt',
  'textsc',
  'textrm',
  'textsf',
  'mathrm',
  'mathbf',
  'mathit',
  'mathcal',
  'section',
  'subsection',
  'subsubsection',
  'paragraph',
  'caption',
  'footnote',
]);

/**
 * Commands whose arguments are not text, dropped with them so a title set as
 * `{\fontsize{60}{66}\selectfont Word\\\color{gray}Other}` reads "Word Other" (KF D27):
 * how many brace groups each takes (optional `[…]` arguments are skipped too).
 */
const NON_TEXT_ARG_COMMANDS: Record<string, number> = {
  fontsize: 2,
  color: 1,
  pagecolor: 1,
  vspace: 1,
  hspace: 1,
  addvspace: 1,
  rule: 2,
  fontfamily: 1,
  fontseries: 1,
  fontshape: 1,
  fontencoding: 1,
  usefont: 4,
  linespread: 1,
  setlength: 2,
  addtolength: 2,
  setcounter: 2,
  includegraphics: 1,
};

/** Commands whose leading arguments are not text but whose last one is (`\textcolor{red}{Word}`). */
const TEXT_AFTER_ARGS_COMMANDS: Record<string, number> = {
  textcolor: 1,
  colorbox: 1,
  fcolorbox: 2,
  raisebox: 1,
  scalebox: 1,
  resizebox: 2,
  parbox: 1,
  makebox: 0,
  framebox: 0,
};

/** Line and paragraph breaks other than `\\`: each reads as one space. */
const BREAK_COMMANDS = new Set(['newline', 'linebreak', 'par', 'break', 'cr']);

/** The offset after spaces and tabs from `k`. */
function skipBlanks(tex: string, k: number): number {
  let i = k;
  while (i < tex.length && (tex[i] === ' ' || tex[i] === '\t')) i += 1;
  return i;
}

/** The offset after any `[…]` arguments (and blanks) from `k`. */
function skipOptionalArgs(tex: string, k: number): number {
  let i = skipBlanks(tex, k);
  while (tex[i] === '[') {
    const close = findBalanced(tex, i, '[', ']');
    if (close === -1) return i;
    i = skipBlanks(tex, close + 1);
  }
  return i;
}

/** The offset after `count` brace groups, each maybe after `[…]` arguments, from `k`. */
function skipBraceArgs(tex: string, k: number, count: number): number {
  let i = skipOptionalArgs(tex, k);
  for (let n = 0; n < count; n++) {
    if (tex[i] !== '{') return i;
    const close = findBalanced(tex, i, '{', '}');
    if (close === -1) return tex.length;
    i = skipOptionalArgs(tex, close + 1);
  }
  return i;
}

/**
 * Strip LaTeX comments and formatting wrappers into plain searchable text while retaining
 * a character-for-character map back to UTF-16 offsets in `tex`. Line breaks (`\\`, `\\[2pt]`,
 * `\newline`) read as one space, and font, size, colour and spacing commands with their
 * non-text arguments as nothing.
 */
export function stripLatexWithOffsetMap(tex: string): { plain: string; toRawOffset: number[] } {
  const plainChars: string[] = [];
  const toRawOffset: number[] = [];

  const pushChar = (ch: string, rawIdx: number): void => {
    plainChars.push(ch);
    toRawOffset.push(rawIdx);
  };

  let i = 0;
  while (i < tex.length) {
    const ch = tex[i]!;

    // Line comments: skip from unescaped `%` until newline.
    if (ch === '%') {
      while (i < tex.length && tex[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '\\') {
      const next = tex[i + 1];
      if (next === undefined) {
        i += 1;
        continue;
      }
      // Escaped special chars like \%, \_, \&, \$
      if (!/[A-Za-z]/.test(next)) {
        if (next === '\\') {
          // A line break: `\\`, `\\*`, `\\[2pt]`.
          pushChar(' ', i);
          i = skipOptionalArgs(tex, tex[i + 2] === '*' ? i + 3 : i + 2);
          continue;
        }
        if (next !== ' ' && next !== '\n') {
          pushChar(next, i);
        }
        i += 2;
        continue;
      }

      // Command name
      let j = i + 1;
      while (j < tex.length && /[A-Za-z]/.test(tex[j]!)) {
        j += 1;
      }
      const cmd = tex.slice(i + 1, j);
      if (tex[j] === '*') j += 1;

      if (TRANSPARENT_FORMAT_MACROS.has(cmd)) {
        // Skip optional [..] arg before {..}
        let k = j;
        while (k < tex.length && (tex[k] === ' ' || tex[k] === '\t')) k += 1;
        if (tex[k] === '[') {
          let optDepth = 1;
          k += 1;
          while (k < tex.length && optDepth > 0) {
            if (tex[k] === '\\') k += 2;
            else {
              if (tex[k] === '[') optDepth += 1;
              else if (tex[k] === ']') optDepth -= 1;
              k += 1;
            }
          }
          while (k < tex.length && (tex[k] === ' ' || tex[k] === '\t')) k += 1;
        }
        if (tex[k] === '{') {
          // Drop `\cmd{` and let inner content flow; closing `}` will be dropped below.
          i = k + 1;
          continue;
        }
      }

      // Custom/inline macro like `\method{}` or `\cite{foo}` or `\ref{sec:1}`
      // Skip optional args and keep space or inner content for single-arg unknown macros?
      // For cite/ref/label/eqref, drop the macro + its args so prose aligns cleanly.
      if (
        cmd === 'cite' ||
        cmd === 'citep' ||
        cmd === 'citet' ||
        cmd === 'ref' ||
        cmd === 'eqref' ||
        cmd === 'autoref' ||
        cmd === 'label' ||
        cmd === 'begin' ||
        cmd === 'end'
      ) {
        let k = j;
        while (k < tex.length && (tex[k] === ' ' || tex[k] === '\t')) k += 1;
        while (k < tex.length && (tex[k] === '[' || tex[k] === '{')) {
          const open = tex[k]!;
          const close = findBalanced(tex, k, open, open === '[' ? ']' : '}');
          k = close === -1 ? tex.length : close + 1;
        }
        i = k;
        continue;
      }

      const nonTextArgs = NON_TEXT_ARG_COMMANDS[cmd];
      if (nonTextArgs !== undefined) {
        i = skipBraceArgs(tex, j, nonTextArgs);
        continue;
      }
      const leadingArgs = TEXT_AFTER_ARGS_COMMANDS[cmd];
      if (leadingArgs !== undefined) {
        // Drop the leading arguments and `{` of the text, whose content flows on.
        const k = skipBraceArgs(tex, j, leadingArgs);
        i = tex[k] === '{' ? k + 1 : k;
        continue;
      }
      if (BREAK_COMMANDS.has(cmd)) {
        pushChar(' ', i);
        let k = skipOptionalArgs(tex, j);
        if (tex[k] === '{' && tex[k + 1] === '}') k += 2;
        i = k;
        continue;
      }

      // Unknown macro like `\method{}`: skip command + empty `{}` so adjacent prose joins cleanly.
      let k = j;
      if (tex[k] === '{' && tex[k + 1] === '}') {
        k += 2;
      }
      i = k;
      continue;
    }

    if (ch === '{' || ch === '}' || ch === '$') {
      i += 1;
      continue;
    }

    if (ch === '\r' || ch === '\n' || ch === '\t') {
      pushChar(' ', i);
      i += 1;
      continue;
    }

    if (ch === '~') {
      pushChar(' ', i);
      i += 1;
      continue;
    }

    pushChar(ch, i);
    i += 1;
  }

  return { plain: plainChars.join(''), toRawOffset };
}

function collapseSpacesWithMap(
  text: string,
  rawMap: readonly number[],
): { norm: string; normToRaw: number[] } {
  const out: string[] = [];
  const normToRaw: number[] = [];
  let inSpace = true; // trim leading spaces
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      if (!inSpace) {
        out.push(' ');
        normToRaw.push(rawMap[i] ?? 0);
        inSpace = true;
      }
    } else {
      out.push(ch);
      normToRaw.push(rawMap[i] ?? 0);
      inSpace = false;
    }
  }
  while (out.length > 0 && out[out.length - 1] === ' ') {
    out.pop();
    normToRaw.pop();
  }
  return { norm: out.join(''), normToRaw };
}

export interface QuoteAlignmentResult {
  status: 'valid' | 'source_block' | 'ambiguous' | 'unmapped';
  from?: number;
  to?: number;
  confidence: number;
  candidateCount: number;
}

/**
 * Compute 1-based line start offsets for a UTF-16 text buffer.
 */
function lineStartOffsets(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

/**
 * Find the block in `partition(sourceText)` enclosing a 1-based line number.
 */
export function findBlockAtLine(sourceText: string, lineOneBased: number): Block | null {
  const starts = lineStartOffsets(sourceText);
  const clampedLine = Math.max(1, Math.min(lineOneBased, starts.length));
  const offset = starts[clampedLine - 1] ?? 0;
  const blocks = partition(sourceText);
  for (const b of blocks) {
    // A line that starts where a block ends is the next block's.
    if (offset >= b.from && (offset < b.to || b.to === sourceText.length) && b.kind !== 'blank') {
      return b;
    }
  }
  return blocks.find((b) => b.from >= offset && b.kind !== 'blank') ?? null;
}

/**
 * The pictures of the passage at a line, as offsets into `text`: a figure's, or those of a
 * paragraph (or of its line) that holds nothing but pictures. Undefined where there are words:
 * a place in those is not a place on a picture.
 */
export function picturesAtLine(
  text: string,
  line: number,
): { from: number; to: number; includes: IncludeGraphics[] } | undefined {
  const block = findBlockAtLine(text, line);
  if (!block) return undefined;
  const within = (from: number, to: number) => {
    const includes = findIncludeGraphics(text.slice(from, to)).map((include) => ({
      ...include,
      from: include.from + from,
      to: include.to + from,
      pathFrom: include.pathFrom + from,
      pathTo: include.pathTo + from,
    }));
    return includes.length > 0 ? { from, to, includes } : undefined;
  };
  if (block.kind === 'figure') return within(block.from, block.to);
  const starts = lineStartOffsets(text);
  const lineFrom = starts[Math.min(Math.max(1, line), starts.length) - 1]!;
  const spans: [number, number][] = [
    [block.from, block.to],
    [lineFrom, starts[Math.min(Math.max(1, line), starts.length)] ?? text.length],
  ];
  for (const [from, to] of spans) {
    if (onlyPictures(text.slice(from, to))) return within(from, to);
  }
  return undefined;
}

/** The pictures LaTeX is about, as it names them: a figure's, or where there is nothing else. */
export function picturesNamedIn(latex: string): string[] {
  const isFigure = /^\s*\\begin\s*\{(?:figure|wrapfigure|teaserfigure)\*?\}/.test(latex);
  return isFigure || onlyPictures(latex)
    ? findIncludeGraphics(latex).map((include) => include.path)
    : [];
}

function onlyPictures(latex: string): boolean {
  const includes = findIncludeGraphics(latex);
  let rest = '';
  let at = 0;
  for (const include of includes) {
    rest += latex.slice(at, include.from);
    at = include.to;
  }
  return includes.length > 0 && hasNoWords(rest + latex.slice(at));
}

/** Whether LaTeX left around pictures only lays them out (`\hfill`, `\hspace{1em}`, `\\[2pt]`). */
function hasNoWords(latex: string): boolean {
  const left = latex
    .replace(/(?<!\\)%.*/g, '')
    .replace(/\\(?:begin|end)\s*\{[^{}]*\}(?:\[[^\]]*\])?/g, '')
    .replace(/\\(?:[A-Za-z@]+\*?|.)(?:\s*\[[^\]]*\])?/g, '')
    .replace(/\{\s*[-+.\d\s]*(?:em|ex|pt|pc|cm|mm|in|bp)?\s*\}/g, '');
  return !/[\p{L}\p{N}]/u.test(left);
}

function tokenizeWords(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]{2,}|[\u4e00-\u9fff]+/g) ?? [];
}

/** A matched passage: UTF-16 offsets in the source file. */
export interface QuoteSpan {
  from: number;
  to: number;
}

interface WindowMatches {
  /** Exact matches of the normalized quote (case-insensitive) in the stripped window. */
  exact: QuoteSpan[];
  /**
   * Word-overlap matches, tried when there is no exact one and the quote has 3+ words: the best
   * score and its passages (none when the score is under {@link ANCHOR_CONFIDENCE_THRESHOLD}).
   */
  fuzzy?: { score: number; spans: QuoteSpan[] };
}

/** Where a normalized quote is inside `sourceText[windowFrom, windowTo)`. */
function matchQuoteInWindow(
  sourceText: string,
  windowFrom: number,
  windowTo: number,
  normalizedQuote: string,
): WindowMatches {
  const windowSlice = sourceText.slice(windowFrom, windowTo);
  const { plain, toRawOffset } = stripLatexWithOffsetMap(windowSlice);
  const { norm, normToRaw } = collapseSpacesWithMap(plain, toRawOffset);
  const quoteLower = normalizedQuote.toLowerCase();

  // 1. Exact (or case-insensitive) normalized match in window
  const letters = comparableLetters(norm, quoteLower);
  const inWindow = findAllOccurrences(letters(norm.toLowerCase()), letters(quoteLower));
  const exact = inWindow.map((startNorm) => {
    const endNorm = startNorm + quoteLower.length - 1;
    const rawFrom = windowFrom + (normToRaw[startNorm] ?? 0);
    const rawTo = Math.min(windowTo, windowFrom + (normToRaw[endNorm] ?? 0) + 1);
    return { from: rawFrom, to: Math.max(rawFrom + 1, rawTo) };
  });
  if (exact.length > 0) return { exact };

  // 2. Token-overlap fuzzy alignment over sliding word windows when LaTeX inline macros cause minor drift
  const quoteWords = tokenizeWords(normalizedQuote);
  if (quoteWords.length < 3) return { exact };
  const quoteSet = new Set(quoteWords);
  // Find word spans in `norm`
  const wordMatches: Array<{ word: string; start: number; end: number }> = [];
  const wordRe = /[a-z0-9]{2,}|[\u4e00-\u9fff]+/gi;
  let wm: RegExpExecArray | null;
  while ((wm = wordRe.exec(norm)) !== null) {
    wordMatches.push({
      word: wm[0].toLowerCase(),
      start: wm.index,
      end: wm.index + wm[0].length,
    });
  }

  const winSize = quoteWords.length;
  if (wordMatches.length < winSize) return { exact };
  let bestScore = 0;
  const bestIndices: number[] = [];
  for (let idx = 0; idx <= wordMatches.length - winSize; idx++) {
    const sliceWords = wordMatches.slice(idx, idx + winSize);
    let hits = 0;
    for (const w of sliceWords) {
      if (quoteSet.has(w.word)) hits += 1;
    }
    const score = hits / quoteWords.length;
    if (score > bestScore + 1e-9) {
      bestScore = score;
      bestIndices.length = 0;
      bestIndices.push(idx);
    } else if (Math.abs(score - bestScore) <= 1e-9 && score > 0) {
      bestIndices.push(idx);
    }
  }
  if (bestScore < ANCHOR_CONFIDENCE_THRESHOLD) {
    return { exact, fuzzy: { score: bestScore, spans: [] } };
  }

  // Cluster overlapping sliding-window hits so one passage with an unmatched edge word
  // is not falsely reported as multiple ambiguous occurrences.
  const clusters: number[][] = [];
  for (const idx of bestIndices) {
    const prevCluster = clusters[clusters.length - 1];
    if (!prevCluster || idx >= prevCluster[0]! + winSize) {
      clusters.push([idx]);
    } else {
      prevCluster.push(idx);
    }
  }
  const spans = clusters.map((cluster) => {
    const spanStart = cluster[0]!;
    const spanEnd = cluster[cluster.length - 1]! + winSize - 1;
    const matchedInCluster = wordMatches
      .slice(spanStart, spanEnd + 1)
      .filter((w) => quoteSet.has(w.word));
    const firstWord = matchedInCluster[0] ?? wordMatches[spanStart]!;
    const lastWord =
      matchedInCluster[matchedInCluster.length - 1] ?? wordMatches[spanStart + winSize - 1]!;
    const rawFrom = windowFrom + (normToRaw[firstWord.start] ?? 0);
    const rawTo = windowFrom + (normToRaw[Math.max(0, lastWord.end - 1)] ?? 0) + 1;
    return { from: rawFrom, to: Math.max(rawFrom + 1, rawTo) };
  });
  return { exact, fuzzy: { score: bestScore, spans } };
}

/** The one passage matched, or how many there are: valid, ambiguous, or nothing (null). */
function decideMatches(matches: WindowMatches): QuoteAlignmentResult | null {
  if (matches.exact.length > 1) {
    return { status: 'ambiguous', confidence: 0, candidateCount: matches.exact.length };
  }
  if (matches.exact.length === 1) {
    return { status: 'valid', ...matches.exact[0]!, confidence: 1.0, candidateCount: 1 };
  }
  const fuzzy = matches.fuzzy;
  if (fuzzy && fuzzy.spans.length > 1) {
    return { status: 'ambiguous', confidence: 0, candidateCount: fuzzy.spans.length };
  }
  if (fuzzy && fuzzy.spans.length === 1) {
    return {
      status: 'valid',
      ...fuzzy.spans[0]!,
      confidence: Number(fuzzy.score.toFixed(3)),
      candidateCount: 1,
    };
  }
  return null;
}

/**
 * Align a normalized PDF quote to a `±windowLines` source window around `centerLine`
 * (or the full file when `centerLine` is undefined), degrading explicitly to
 * `ambiguous` or `source_block` when uncertain.
 */
export function alignNormalizedQuoteToSourceWindow(
  sourceText: string,
  centerLine: number | undefined,
  rawQuote: string,
  windowLines = 10,
): QuoteAlignmentResult {
  const normalizedQuote = normalizePdfSelectionText(rawQuote);
  if (!normalizedQuote) {
    if (centerLine !== undefined) {
      const blk = findBlockAtLine(sourceText, centerLine);
      if (blk) {
        return {
          status: 'source_block',
          from: blk.from,
          to: blk.to,
          confidence: 0.5,
          candidateCount: 1,
        };
      }
    }
    return { status: 'unmapped', confidence: 0, candidateCount: 0 };
  }

  const starts = lineStartOffsets(sourceText);
  let windowFrom = 0;
  let windowTo = sourceText.length;
  if (centerLine !== undefined) {
    const sLine = Math.max(1, centerLine - windowLines);
    const eLine = Math.min(starts.length, centerLine + windowLines);
    windowFrom = starts[sLine - 1] ?? 0;
    windowTo = eLine < starts.length ? starts[eLine]! : sourceText.length;
  }

  const matches = matchQuoteInWindow(sourceText, windowFrom, windowTo, normalizedQuote);
  // Guard against duplicate passage across the wider file when SyncTeX line wasn't authoritative
  // or when quote is long enough (>= 24 chars) to check wider ambiguity.
  if (matches.exact.length === 1 && centerLine === undefined && normalizedQuote.length >= 16) {
    const fullHits = matchQuoteInWindow(sourceText, 0, sourceText.length, normalizedQuote).exact;
    if (fullHits.length > 1) {
      return { status: 'ambiguous', confidence: 0, candidateCount: fullHits.length };
    }
  }
  const decided = decideMatches(matches);
  if (decided) return decided;

  // A word-overlap search that fell short: the enclosing block, with its score.
  if (matches.fuzzy && centerLine !== undefined) {
    const blk = findBlockAtLine(sourceText, centerLine);
    if (blk) {
      return {
        status: 'source_block',
        from: blk.from,
        to: blk.to,
        confidence: Number(matches.fuzzy.score.toFixed(3)),
        candidateCount: 1,
      };
    }
  }

  // 3. Degrade to enclosing block if SyncTeX gave us a valid line
  if (centerLine !== undefined) {
    const blk = findBlockAtLine(sourceText, centerLine);
    if (blk) {
      return {
        status: 'source_block',
        from: blk.from,
        to: blk.to,
        confidence: 0.5,
        candidateCount: 1,
      };
    }
  }

  return { status: 'unmapped', confidence: 0, candidateCount: 0 };
}

/**
 * Align a PDF quote within lines `fromLine`..`toLine` (1-based, inclusive) only: the lines
 * SyncTeX names for a selection's boxes (KF D27). Valid when the quote is there once, ambiguous
 * when more than once, unmapped otherwise; never the enclosing block.
 */
export function alignQuoteWithinLines(
  sourceText: string,
  fromLine: number,
  toLine: number,
  rawQuote: string,
): QuoteAlignmentResult {
  const normalizedQuote = normalizePdfSelectionText(rawQuote);
  const starts = lineStartOffsets(sourceText);
  const first = Math.max(1, Math.min(fromLine, toLine));
  const last = Math.min(starts.length, Math.max(fromLine, toLine));
  if (!normalizedQuote || first > starts.length) {
    return { status: 'unmapped', confidence: 0, candidateCount: 0 };
  }
  const windowFrom = starts[first - 1]!;
  const windowTo = last < starts.length ? starts[last]! : sourceText.length;
  return (
    decideMatches(matchQuoteInWindow(sourceText, windowFrom, windowTo, normalizedQuote)) ?? {
      status: 'unmapped',
      confidence: 0,
      candidateCount: 0,
    }
  );
}

/**
 * Every passage of a file a PDF quote matches: its exact matches, else its word-overlap ones.
 * What a person chooses from when a comment's quote is ambiguous (KF D27).
 */
export function findQuotePassages(sourceText: string, rawQuote: string): QuoteSpan[] {
  const normalizedQuote = normalizePdfSelectionText(rawQuote);
  if (!normalizedQuote) return [];
  const matches = matchQuoteInWindow(sourceText, 0, sourceText.length, normalizedQuote);
  return matches.exact.length > 0 ? matches.exact : (matches.fuzzy?.spans ?? []);
}
