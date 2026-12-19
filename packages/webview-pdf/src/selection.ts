import type { PdfRect } from '@palimtex/core';
import {
  type PdfTextItem,
  expandLigatures,
  filterLinenoMarginItems,
  normalizePdfSelectionText,
  orderColumnAwareItems,
  stripLatexWithOffsetMap,
} from '@palimtex/core/browser';

export interface SelectionExtractionResult {
  text: string;
  rects: PdfRect[];
  filteredLinenoCount: number;
}

function rectsIntersect(a: PdfRect, b: PdfRect, pad = 1.5): boolean {
  return (
    a.x - pad < b.x + b.w && a.x + a.w + pad > b.x && a.y - pad < b.y + b.h && a.y + a.h + pad > b.y
  );
}

/**
 * Clamp a rectangular PDF point selection within page bounds and reject tiny accidental clicks.
 */
export function clampRegionRect(
  raw: PdfRect,
  pageWidth: number,
  pageHeight: number,
  minSizePt = 6,
): PdfRect | null {
  const x0 = Math.max(0, Math.min(raw.x, pageWidth));
  const y0 = Math.max(0, Math.min(raw.y, pageHeight));
  const x1 = Math.max(x0, Math.min(raw.x + raw.w, pageWidth));
  const y1 = Math.max(y0, Math.min(raw.y + raw.h, pageHeight));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < minSizePt || h < minSizePt) return null;
  return {
    x: Number(x0.toFixed(2)),
    y: Number(y0.toFixed(2)),
    w: Number(w.toFixed(2)),
    h: Number(h.toFixed(2)),
  };
}

/**
 * Convert top-left PDF point coordinates to viewport pixel coordinates at `scale`.
 */
export function pdfPtRectToViewportPx(rect: PdfRect, scale: number): PdfRect {
  return {
    x: rect.x * scale,
    y: rect.y * scale,
    w: rect.w * scale,
    h: rect.h * scale,
  };
}

/**
 * Convert viewport pixel coordinates at `scale` back to top-left PDF point coordinates.
 */
export function viewportPxRectToPdfPt(rect: PdfRect, scale: number): PdfRect {
  const safeScale = scale > 0 ? scale : 1;
  return {
    x: Number((rect.x / safeScale).toFixed(2)),
    y: Number((rect.y / safeScale).toFixed(2)),
    w: Number((rect.w / safeScale).toFixed(2)),
    h: Number((rect.h / safeScale).toFixed(2)),
  };
}

/**
 * Merge adjacent line-fragment rectangles on the same horizontal band into cleaner highlight boxes.
 */
export function mergeLineRects(rects: readonly PdfRect[]): PdfRect[] {
  if (rects.length <= 1) return [...rects];
  const sorted = [...rects].sort((a, b) => a.y - b.y || a.x - b.x);
  const merged: PdfRect[] = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.y - r.y) <= 3 &&
      Math.abs(prev.h - r.h) <= 4 &&
      r.x <= prev.x + prev.w + 18
    ) {
      const x1 = Math.min(prev.x, r.x);
      const y1 = Math.min(prev.y, r.y);
      const x2 = Math.max(prev.x + prev.w, r.x + r.w);
      const y2 = Math.max(prev.y + prev.h, r.y + r.h);
      prev.x = Number(x1.toFixed(2));
      prev.y = Number(y1.toFixed(2));
      prev.w = Number((x2 - x1).toFixed(2));
      prev.h = Number((y2 - y1).toFixed(2));
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/**
 * Cut the browser's selection boxes to the page text they cover (D11): a box over a `lineno`
 * number alone (the text layer lists each number next to its line, so a range from the first
 * word of a line holds one) is dropped, and a box reaching into the margin or past the line's
 * end is cut to its first and last characters. Otherwise mergeLineRects joins the number to
 * its line, and the highlight and its start handle begin at the number.
 */
function clipRectsToText(
  selectionRects: readonly PdfRect[],
  pageItems: readonly PdfTextItem[],
  pageWidth: number,
): PdfRect[] {
  const { items: text } = filterLinenoMarginItems(
    pageItems.filter((it) => it.str.trim().length > 0),
    pageWidth,
  );
  if (text.length === 0) return [...selectionRects];
  const clipped: PdfRect[] = [];
  for (const rect of selectionRects) {
    const covered = text.filter((it) =>
      rectsIntersect(rect, { x: it.x, y: it.y, w: Math.max(1, it.w), h: Math.max(1, it.h) }, 0),
    );
    if (covered.length === 0) continue;
    const x0 = Math.max(rect.x, Math.min(...covered.map((it) => it.x)));
    const x1 = Math.min(rect.x + rect.w, Math.max(...covered.map((it) => it.x + it.w)));
    if (x1 - x0 < 1) continue;
    clipped.push({ ...rect, x: Number(x0.toFixed(2)), w: Number((x1 - x0).toFixed(2)) });
  }
  return clipped;
}

/** Whether two text items sit on one line (their middles within half a line of each other). */
function sameLine(a: PdfTextItem, b: PdfTextItem): boolean {
  return Math.abs(a.y + a.h / 2 - (b.y + b.h / 2)) < Math.min(a.h, b.h) / 2;
}

/**
 * Pieces of text items in reading order joined as they read: a space between pieces on one line,
 * a line break between lines, so a word hyphenated at a line's end is rejoined when normalized
 * (`sched-` and `ules` read `schedules`, KF D51).
 */
function joinItemText(pieces: ReadonlyArray<{ str: string; item: PdfTextItem }>): string {
  return pieces
    .map(({ str, item }, i) => {
      const before = pieces[i - 1];
      return i === 0 ? str : `${before && sameLine(before.item, item) ? ' ' : '\n'}${str}`;
    })
    .join('')
    .replace(/\s+([,.;:!?])/g, '$1');
}

/**
 * The browser's own selection text is exact to the character; whole text items run from the
 * start of the line (#5). Prefer the browser text when it is part of the items' text (with
 * or without leading line numbers), else keep the items' text.
 */
function exactSelectionText(itemsText: string, browserText?: string): string {
  if (!browserText || !itemsText) return itemsText;
  const candidates = [
    browserText,
    browserText
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*\d{1,4}\s+/, ''))
      .join('\n'),
  ];
  for (const candidate of candidates) {
    const text = normalizePdfSelectionText(candidate);
    if (text && itemsText.includes(text)) return text;
  }
  return itemsText;
}

/**
 * Extract normalized, column-ordered, `lineno`-filtered selection text & bounding rects
 * from positioned PDF page text items intersecting `selectionRects`.
 */
export function extractSelectedPdfRegion(
  pageItems: readonly PdfTextItem[],
  pageWidth: number,
  selectionRects: readonly PdfRect[],
  fallbackText?: string,
): SelectionExtractionResult {
  if (selectionRects.length === 0) {
    return {
      text: fallbackText ? normalizePdfSelectionText(fallbackText) : '',
      rects: [],
      filteredLinenoCount: 0,
    };
  }

  const intersecting = pageItems.filter((it) => {
    const box: PdfRect = { x: it.x, y: it.y, w: Math.max(1, it.w), h: Math.max(1, it.h) };
    return selectionRects.some((sel) => rectsIntersect(sel, box));
  });

  const { items: withoutLineno, filteredCount } = filterLinenoMarginItems(intersecting, pageWidth);
  const ordered = orderColumnAwareItems(withoutLineno, pageWidth);
  const rawJoined = joinItemText(ordered.map((item) => ({ str: item.str, item })));
  const normalized = rawJoined
    ? normalizePdfSelectionText(rawJoined)
    : fallbackText
      ? normalizePdfSelectionText(fallbackText)
      : '';
  const whole = wholeWordsAtEnds(normalized, exactSelectionText(normalized, fallbackText));

  return {
    text: whole.text,
    rects: mergeLineRects(
      clipRectsToText(widenEnds(selectionRects, pageItems, whole), pageItems, pageWidth),
    ),
    filteredLinenoCount: filteredCount,
  };
}

/**
 * A drag over more than one word that starts or ends inside a word takes that word whole, as
 * word processors do (KF D38): a drag let go a letter short of a title's last word left that
 * word without its last letter, which a comment then quoted. Part of one word stays as it was
 * selected. `before` and `after` count the characters added at each end.
 */
function wholeWordsAtEnds(
  itemsText: string,
  text: string,
): { text: string; before: number; after: number } {
  const at = /\s/.test(text) ? itemsText.indexOf(text) : -1;
  if (at < 0) return { text, before: 0, after: 0 };
  let start = at;
  let end = at + text.length;
  while (start > 0 && insideWord(itemsText, start)) start--;
  while (end < itemsText.length && insideWord(itemsText, end)) end++;
  return {
    text: itemsText.slice(start, end),
    before: at - start,
    after: end - at - text.length,
  };
}

/**
 * Widen the selection's first box to the left and its last to the right by the characters
 * `wholeWordsAtEnds` added, each at the width of a character of the text item under that edge.
 */
function widenEnds(
  selectionRects: readonly PdfRect[],
  pageItems: readonly PdfTextItem[],
  added: { before: number; after: number },
): PdfRect[] {
  const rects = selectionRects.map((r) => ({ ...r }));
  const itemAt = (rect: PdfRect, x: number) =>
    pageItems.find(
      (it) =>
        it.str.length > 0 &&
        x >= it.x - 0.5 &&
        x <= it.x + it.w + 0.5 &&
        rect.y < it.y + Math.max(1, it.h) &&
        it.y < rect.y + rect.h,
    );
  const first = rects[0];
  const startItem = first && added.before > 0 ? itemAt(first, first.x + 0.5) : undefined;
  if (first && startItem) {
    const x = Math.max(startItem.x, first.x - (added.before * startItem.w) / startItem.str.length);
    first.w = Number((first.x + first.w - x).toFixed(2));
    first.x = Number(x.toFixed(2));
  }
  const last = rects[rects.length - 1];
  const endItem = last && added.after > 0 ? itemAt(last, last.x + last.w - 0.5) : undefined;
  if (last && endItem) {
    const right = Math.min(
      endItem.x + endItem.w,
      last.x + last.w + (added.after * endItem.w) / endItem.str.length,
    );
    last.w = Number((right - last.x).toFixed(2));
  }
  return rects;
}

function findNearestItemIndex(items: readonly PdfTextItem[], pt: { x: number; y: number }): number {
  let bestIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const cx = Math.max(it.x, Math.min(pt.x, it.x + Math.max(1, it.w)));
    const cy = Math.max(it.y, Math.min(pt.y, it.y + Math.max(1, it.h)));
    const dx = pt.x - cx;
    const dy = pt.y - cy;
    // Weight vertical distance higher so same-line items stay preferred.
    const dist = dy * dy * 4 + dx * dx;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
const WORD_JOINER = /['\u2019\u2010-]/;

/** A letter, digit or mark, or a hyphen or apostrophe between two of them ("re-checked"). */
function isWordChar(str: string, i: number): boolean {
  const ch = str[i];
  if (ch === undefined) return false;
  if (WORD_CHAR.test(ch)) return true;
  return (
    WORD_JOINER.test(ch) && WORD_CHAR.test(str[i - 1] ?? '') && WORD_CHAR.test(str[i + 1] ?? '')
  );
}

/**
 * Whether the position before character `i` falls inside a word: a handle there extends to the
 * whole word, but never across the comma, stop or bracket beside it (KF D33).
 */
function insideWord(str: string, i: number): boolean {
  return isWordChar(str, i - 1) && isWordChar(str, i);
}

/**
 * Recompute a column-aware text selection between two PDF-point handle positions.
 */
export function computePdfTextRangeFromPoints(
  pageItems: readonly PdfTextItem[],
  pageWidth: number,
  startPt: { x: number; y: number },
  endPt: { x: number; y: number },
): SelectionExtractionResult {
  const { items: withoutLineno, filteredCount } = filterLinenoMarginItems(pageItems, pageWidth);
  const nonEmpty = withoutLineno.filter((it) => it.str.trim().length > 0);
  if (nonEmpty.length === 0) {
    return { text: '', rects: [], filteredLinenoCount: filteredCount };
  }
  const ordered = orderColumnAwareItems(nonEmpty, pageWidth);
  // Character positions inside the nearest items (#5): handles move by character, and a
  // position inside a word extends to the whole word.
  const charAt = (it: PdfTextItem, x: number) =>
    Math.max(
      0,
      Math.min(it.str.length, Math.round(((x - it.x) / Math.max(1, it.w)) * it.str.length)),
    );
  let a = { item: findNearestItemIndex(ordered, startPt), char: 0 };
  let b = { item: findNearestItemIndex(ordered, endPt), char: 0 };
  a.char = charAt(ordered[a.item]!, startPt.x);
  b.char = charAt(ordered[b.item]!, endPt.x);
  if (a.item > b.item || (a.item === b.item && a.char > b.char)) [a, b] = [b, a];
  const startStr = ordered[a.item]!.str;
  while (a.char > 0 && insideWord(startStr, a.char)) a.char -= 1;
  const endStr = ordered[b.item]!.str;
  while (b.char < endStr.length && insideWord(endStr, b.char)) b.char += 1;

  const pieces: Array<{ str: string; item: PdfTextItem }> = [];
  const itemRects: PdfRect[] = [];
  for (let i = a.item; i <= b.item; i++) {
    const it = ordered[i]!;
    const len = Math.max(1, it.str.length);
    const from = i === a.item ? a.char : 0;
    const to = i === b.item ? b.char : it.str.length;
    if (to <= from) continue;
    pieces.push({ str: it.str.slice(from, to), item: it });
    const x0 = it.x + (it.w * from) / len;
    const x1 = it.x + (it.w * to) / len;
    itemRects.push({
      x: Number(x0.toFixed(2)),
      y: Number(it.y.toFixed(2)),
      w: Number(Math.max(2, x1 - x0).toFixed(2)),
      h: Number(Math.max(2, it.h).toFixed(2)),
    });
  }
  const rawJoined = joinItemText(pieces);
  return {
    text: normalizePdfSelectionText(rawJoined),
    rects: mergeLineRects(itemRects),
    filteredLinenoCount: filteredCount,
  };
}

/**
 * Resize a rectangular region selection when dragging its `'start'` (top-left) or `'end'` (bottom-right) handle.
 */
export function resizeRegionRectFromHandle(
  origRect: PdfRect,
  handleSide: 'start' | 'end',
  pointerPt: { x: number; y: number },
  pageWidth: number,
  pageHeight: number,
): PdfRect | null {
  const fixedX = handleSide === 'start' ? origRect.x + origRect.w : origRect.x;
  const fixedY = handleSide === 'start' ? origRect.y + origRect.h : origRect.y;
  const x = Math.min(fixedX, pointerPt.x);
  const y = Math.min(fixedY, pointerPt.y);
  const w = Math.abs(pointerPt.x - fixedX);
  const h = Math.abs(pointerPt.y - fixedY);
  return clampRegionRect({ x, y, w, h }, pageWidth, pageHeight, 6);
}

/**
 * Convert a viewport pixel point inside a rendered PDF page into clamped top-left PDF points.
 */
export function viewportPxPointToPdfPt(
  pt: { x: number; y: number },
  scale: number,
  pageWidthPt: number,
  pageHeightPt: number,
): { x: number; y: number } {
  const safeScale = scale > 0 ? scale : 1;
  const x = Math.max(0, Math.min(pageWidthPt, pt.x / safeScale));
  const y = Math.max(0, Math.min(pageHeightPt, pt.y / safeScale));
  return {
    x: Number(x.toFixed(2)),
    y: Number(y.toFixed(2)),
  };
}

/**
 * Convert a top-left PDF point coordinate into viewport pixel coordinates at `scale`.
 */
export function pdfPtPointToViewportPx(
  pt: { x: number; y: number },
  scale: number,
): { x: number; y: number } {
  return {
    x: pt.x * scale,
    y: pt.y * scale,
  };
}

/**
 * Build a small square bounding rect in PDF point coordinates centered around a clicked point.
 */
export function makePointAnchorRect(
  pt: { x: number; y: number },
  pageWidthPt: number,
  pageHeightPt: number,
  halfSizePt = 6,
): PdfRect {
  const size = halfSizePt * 2;
  const x = Math.max(0, Math.min(Math.max(0, pageWidthPt - size), pt.x - halfSizePt));
  const y = Math.max(0, Math.min(Math.max(0, pageHeightPt - size), pt.y - halfSizePt));
  return {
    x: Number(x.toFixed(2)),
    y: Number(y.toFixed(2)),
    w: Number(Math.min(size, pageWidthPt).toFixed(2)),
    h: Number(Math.min(size, pageHeightPt).toFixed(2)),
  };
}

/**
 * Return `true` when `pt` falls inside or within `pad` units of any rectangle in `rects`.
 */
export function isPointNearRects(
  pt: { x: number; y: number },
  rects: readonly PdfRect[],
  pad = 8,
): boolean {
  return rects.some(
    (r) =>
      pt.x >= r.x - pad && pt.x <= r.x + r.w + pad && pt.y >= r.y - pad && pt.y <= r.y + r.h + pad,
  );
}

/**
 * Text inside and around `target` (a clicked point's box or a drawn region), so a comment
 * on a figure keeps its legend or caption. Falls back to the closest line on the page.
 */
export function findNearbyPdfText(
  pageItems: readonly PdfTextItem[],
  pageWidth: number,
  target: PdfRect,
  opts: { padPt?: number; maxChars?: number } = {},
): string {
  const pad = opts.padPt ?? 36;
  const maxChars = opts.maxChars ?? 200;
  const { items } = filterLinenoMarginItems(
    pageItems.filter((it) => it.str.trim().length > 0),
    pageWidth,
  );
  if (items.length === 0) return '';
  const area: PdfRect = {
    x: target.x - pad,
    y: target.y - pad,
    w: target.w + pad * 2,
    h: target.h + pad * 2,
  };
  const boxOf = (it: PdfTextItem): PdfRect => ({
    x: it.x,
    y: it.y,
    w: Math.max(1, it.w),
    h: Math.max(1, it.h),
  });
  let picked = items.filter((it) => rectsIntersect(area, boxOf(it), 0));
  if (picked.length === 0) {
    const cy = target.y + target.h / 2;
    const distance = (it: PdfTextItem) => Math.abs(it.y + it.h / 2 - cy);
    const closest = Math.min(...items.map(distance));
    picked = items.filter((it) => Math.abs(distance(it) - closest) <= 3);
  }
  const text = normalizePdfSelectionText(
    orderColumnAwareItems(picked, pageWidth)
      .map((it) => it.str)
      .join(' '),
  );
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxChars / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * Decide what a right-click comments on when no text is selected: the last selection or
 * drawn box when the click falls inside it (the popover's focus clears the browser
 * selection), else nothing, and the caller falls back to a point.
 */
export function pickRightClickSelection<T extends { page: number; rects: readonly PdfRect[] }>(
  input: { page: number; point: { x: number; y: number }; last?: T | null },
  pad = 6,
): T | null {
  const last = input.last;
  if (!last || last.page !== input.page) return null;
  return isPointNearRects(input.point, last.rects, pad) ? last : null;
}

/** Letter widths of a book face, in parts of its size (Computer Modern's; others are close). */
const LETTER_WIDTHS: ReadonlyArray<readonly [string, number]> = [
  ["il.,;:!'’|[]", 0.28],
  ['fj', 0.31],
  [' -rt()"“”/', 0.38],
  ['ceszS', 0.44],
  ['m', 0.83],
  ['w', 0.72],
  ['MW', 0.95],
];
const WIDTH_OF = new Map(
  LETTER_WIDTHS.flatMap(([letters, width]) => [...letters].map((ch) => [ch, width] as const)),
);
const widthOf = (ch: string) => WIDTH_OF.get(ch) ?? (/\p{Lu}/u.test(ch) ? 0.72 : 0.52);

/**
 * How far into a piece of page text its character `index` starts. PDF.js gives the whole piece's
 * width only: each letter takes its usual width and the spaces what a justified line adds (KF
 * D58; with every character the same width, marks ended in the middle of a letter).
 */
function widthBefore(it: PdfTextItem, index: number): number {
  const widths = [...it.str].length === it.str.length ? [...it.str].map(widthOf) : [];
  if (widths.length === 0) return (it.w * index) / Math.max(1, it.str.length);
  const sum = (to: number) => widths.slice(0, to).reduce((total, width) => total + width, 0);
  const spacesIn = (to: number) => it.str.slice(0, to).split(' ').length - 1;
  const size = it.h > 0 ? it.h : it.w / sum(widths.length);
  const stretch = it.w - sum(widths.length) * size;
  const spaces = spacesIn(it.str.length);
  if (stretch > 0 && spaces > 0) return sum(index) * size + (stretch * spacesIn(index)) / spaces;
  return (it.w * sum(index)) / sum(widths.length);
}

/** A passage is also found by this many letters at each end, whatever stands between them. */
const PASSAGE_ENDS = [16, 8];

interface TextSpan {
  from: number;
  to: number;
}

/** Both texts by letters and digits alone, and a span of the page's back in `text`. */
function lettersOf(text: string, wanted: string) {
  const places = [...text.matchAll(/[\p{L}\p{N}]/gu)].flatMap((match) =>
    [...match[0]].length === match[0].length ? [match.index] : [match.index, match.index + 1],
  );
  return {
    page: places.map((at) => text[at]!).join(''),
    words: wanted.replace(/[^\p{L}\p{N}]/gu, ''),
    span: (from: number, to: number): TextSpan => ({
      from: places[from]!,
      to: places[to - 1]! + 1,
    }),
  };
}

/** Fewer letters than this stand on a page by chance. */
const ENOUGH_LETTERS = 12;

/** Where `wanted` is in `text`, by its letters and digits, when that is in one place only. */
function findWordsOnce(text: string, wanted: string): TextSpan | null {
  const { page, words, span } = lettersOf(text, wanted);
  const at = page.indexOf(words);
  if (words.length < ENOUGH_LETTERS || at < 0 || page.includes(words, at + 1)) return null;
  return span(at, at + words.length);
}

/**
 * Where `wanted` is in the page's `text`: as written; else by letters and digits alone, since
 * LaTeX hyphenates words at line ends and sets dashes and quotes its own way; else by its first
 * and last letters, for a passage holding a citation, a reference or a formula, which the page
 * shows otherwise (KF D58).
 */
function findWords(text: string, wanted: string): TextSpan | null {
  const exact = text.indexOf(wanted);
  if (exact >= 0) return { from: exact, to: exact + wanted.length };
  const { page, words, span } = lettersOf(text, wanted);
  if (words.length < 3) return null;
  const at = page.indexOf(words);
  if (at >= 0) return span(at, at + words.length);
  for (const letters of PASSAGE_ENDS) {
    if (words.length < letters * 2) continue;
    const head = words.slice(0, letters);
    const tail = words.slice(-letters);
    // Several passages may start the same: the one as long as the words are.
    let best: { from: number; to: number; off: number } | undefined;
    for (let from = page.indexOf(head); from >= 0; from = page.indexOf(head, from + 1)) {
      const last = page.indexOf(tail, from + letters);
      if (last < 0) break;
      const length = last + letters - from;
      if (length < words.length * 0.6 || length > words.length * 1.5 + 40) continue;
      const off = Math.abs(length - words.length);
      if (!best || off < best.off) best = { from, to: last + letters, off };
    }
    if (best) return span(best.from, best.to);
  }
  return null;
}

/**
 * Clip whole-line boxes (what SyncTeX gives for a source line) to the words of `quote` on
 * those lines, so a comment on part of a sentence does not light up the whole paragraph
 * (#6). `quote` may be LaTeX source. Returns null when the words are not found, and the
 * caller keeps the line boxes.
 */
export function narrowRectsToQuote(
  pageItems: readonly PdfTextItem[],
  pageWidth: number,
  lineRects: readonly PdfRect[],
  quote: string,
): PdfRect[] | null {
  const onLines = pageItems.filter((it) =>
    lineRects.some((r) =>
      rectsIntersect(r, { x: it.x, y: it.y, w: Math.max(1, it.w), h: Math.max(1, it.h) }, 2),
    ),
  );
  return quoteRects(onLines, pageWidth, quote, findWords);
}

/**
 * The words of `quote` anywhere on the page, when they stand there exactly once: for a passage
 * SyncTeX places elsewhere, as it does a caption (where its float was put from, KF D58). Null
 * when they are not there, there twice, or too short to tell.
 */
export function findQuoteOnPage(
  pageItems: readonly PdfTextItem[],
  pageWidth: number,
  quote: string,
): PdfRect[] | null {
  return quoteRects(pageItems, pageWidth, quote, findWordsOnce);
}

function quoteRects(
  among: readonly PdfTextItem[],
  pageWidth: number,
  quote: string,
  find: typeof findWords,
): PdfRect[] | null {
  const wanted = stripLatexWithOffsetMap(quote)
    .plain.replace(/~/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (wanted.length < 3) return null;
  const { items } = filterLinenoMarginItems(
    among.filter((it) => it.str.trim().length > 0),
    pageWidth,
  );
  const ordered = orderColumnAwareItems(items, pageWidth);

  // Lower-cased page text with single spaces, mapped back to (item, character).
  let text = '';
  const map: Array<{ item: number; char: number }> = [];
  ordered.forEach((it, itemIndex) => {
    if (text.length > 0 && !text.endsWith(' ')) {
      text += ' ';
      map.push({ item: itemIndex, char: -1 });
    }
    for (let c = 0; c < it.str.length; c++) {
      const ch = it.str[c]!;
      if (/\s/.test(ch)) {
        if (text.endsWith(' ')) continue;
        text += ' ';
        map.push({ item: itemIndex, char: c });
        continue;
      }
      for (const out of expandLigatures(ch).toLowerCase()) {
        text += out;
        map.push({ item: itemIndex, char: c });
      }
    }
  });

  const found = find(text, wanted);
  if (!found) return null;
  const spans = new Map<number, [number, number]>();
  for (let i = found.from; i < found.to; i++) {
    const hit = map[i]!;
    if (hit.char < 0) continue;
    const span = spans.get(hit.item);
    spans.set(hit.item, span ? [span[0], hit.char] : [hit.char, hit.char]);
  }
  const rects = [...spans].map(([itemIndex, [first, last]]) => {
    const it = ordered[itemIndex]!;
    const x0 = it.x + widthBefore(it, first);
    const x1 = it.x + widthBefore(it, last + 1);
    return {
      x: Number(x0.toFixed(2)),
      y: Number(it.y.toFixed(2)),
      w: Number((x1 - x0).toFixed(2)),
      h: Number(it.h.toFixed(2)),
    };
  });
  return rects.length > 0 ? mergeLineRects(rects) : null;
}
