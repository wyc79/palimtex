import type { PdfRect } from '@palimtex/core';
import type { PdfTextItem } from '@palimtex/core/browser';
import type { CommentDraft, SameAnchor } from '@palimtex/webview-doc';
import { narrowRectsToQuote } from './selection.js';

/**
 * Comment drafts in PDF View (KF D21): where a half-typed comment is on the PDF (the selection
 * its box was opened on), when another selection is the same place, and where it is in a new
 * build of the document. Pure; the list helpers are the comment boxes' shared ones.
 */

/** The selection a comment box was opened on: page, boxes, and its words or the words near. */
export interface PdfDraftAnchor {
  page: number;
  rects: PdfRect[];
  selectedText?: string;
  nearbyText?: string;
  isRegionSelection: boolean;
  isPointSelection?: boolean;
  point?: { x: number; y: number };
}

export type PdfCommentDraft = CommentDraft<PdfDraftAnchor>;

/** Points within this distance are the same place (a selection made again by hand). */
const SAME_PLACE_PT = 6;

const near = (a: number, b: number) => Math.abs(a - b) <= SAME_PLACE_PT;
const words = (text?: string) => (text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Only a selection's own fields (a pending selection also carries request state). */
export function pdfDraftAnchor(sel: PdfDraftAnchor): PdfDraftAnchor {
  return {
    page: sel.page,
    rects: sel.rects.map(({ x, y, w, h }) => ({ x, y, w, h })),
    ...(sel.selectedText ? { selectedText: sel.selectedText } : {}),
    ...(sel.nearbyText ? { nearbyText: sel.nearbyText } : {}),
    isRegionSelection: sel.isRegionSelection,
    ...(sel.isPointSelection ? { isPointSelection: true } : {}),
    ...(sel.point ? { point: { x: sel.point.x, y: sel.point.y } } : {}),
  };
}

/**
 * The same place: the same page and kind; a point where the other was; the same words starting
 * where they did; or a box over the same area.
 */
export const samePdfDraftAnchor: SameAnchor<PdfDraftAnchor> = (a, b) => {
  if (a.page !== b.page || Boolean(a.isPointSelection) !== Boolean(b.isPointSelection)) {
    return false;
  }
  if (a.isPointSelection) {
    return Boolean(a.point && b.point && near(a.point.x, b.point.x) && near(a.point.y, b.point.y));
  }
  const ra = a.rects[0];
  const rb = b.rects[0];
  if (!ra || !rb || !near(ra.x, rb.x) || !near(ra.y, rb.y)) return false;
  if (a.isRegionSelection || b.isRegionSelection) {
    return a.isRegionSelection === b.isRegionSelection && near(ra.w, rb.w) && near(ra.h, rb.h);
  }
  return words(a.selectedText) === words(b.selectedText);
};

const isRect = (r: unknown): r is PdfRect =>
  Boolean(r) &&
  typeof r === 'object' &&
  ['x', 'y', 'w', 'h'].every((k) => Number.isFinite((r as Record<string, unknown>)[k]));

/** A stored anchor read back, or undefined when malformed. */
export function parsePdfDraftAnchor(raw: unknown): PdfDraftAnchor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const a = raw as Record<string, unknown>;
  if (!Number.isInteger(a.page) || (a.page as number) < 1) return undefined;
  if (!Array.isArray(a.rects) || a.rects.length === 0 || !a.rects.every(isRect)) return undefined;
  const point = a.point as { x?: unknown; y?: unknown } | undefined;
  const hasPoint = Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y));
  if (a.isPointSelection === true && !hasPoint) return undefined;
  return pdfDraftAnchor({
    page: a.page as number,
    rects: a.rects as PdfRect[],
    ...(typeof a.selectedText === 'string' ? { selectedText: a.selectedText } : {}),
    ...(typeof a.nearbyText === 'string' ? { nearbyText: a.nearbyText } : {}),
    isRegionSelection: a.isRegionSelection === true,
    ...(a.isPointSelection === true ? { isPointSelection: true } : {}),
    ...(hasPoint ? { point: { x: point!.x as number, y: point!.y as number } } : {}),
  });
}

/** A page of a PDF on screen: its text and size in points. */
export interface PdfDraftPage {
  items: readonly PdfTextItem[];
  width: number;
  height: number;
}

/** How far around its old place a draft's words are looked for first. */
const NEAR_OLD_PLACE_PT = 60;

/**
 * Where a draft is in another build of its document: its words looked for near where they were,
 * then on its page, then on the pages nearest it. A box or point (no words) keeps its place, and
 * so do words still where they were or found nowhere.
 */
export function relocatePdfDraftAnchor(
  anchor: PdfDraftAnchor,
  pages: ReadonlyMap<number, PdfDraftPage>,
): PdfDraftAnchor {
  const quote = anchor.isRegionSelection || anchor.isPointSelection ? '' : anchor.selectedText;
  if (!quote) return anchor;
  const xs = anchor.rects.map((r) => r.x);
  const ys = anchor.rects.map((r) => r.y);
  const around = {
    x: Math.min(...xs) - NEAR_OLD_PLACE_PT,
    y: Math.min(...ys) - NEAR_OLD_PLACE_PT,
    w: Math.max(...anchor.rects.map((r) => r.x + r.w)) - Math.min(...xs) + 2 * NEAR_OLD_PLACE_PT,
    h: Math.max(...anchor.rects.map((r) => r.y + r.h)) - Math.min(...ys) + 2 * NEAR_OLD_PLACE_PT,
  };
  const order = [...pages.keys()].sort(
    (a, b) => Math.abs(a - anchor.page) - Math.abs(b - anchor.page) || a - b,
  );
  for (const pageNo of order) {
    const page = pages.get(pageNo)!;
    const whole = { x: 0, y: 0, w: page.width, h: page.height };
    const areas = pageNo === anchor.page ? [around, whole] : [whole];
    for (const area of areas) {
      const rects = narrowRectsToQuote(page.items, page.width, [area], quote);
      if (!rects || rects.length === 0) continue;
      // Still where it was: the selection as made is kept (it matches the same words again).
      const still =
        pageNo === anchor.page && near(rects[0]!.x, xs[0]!) && near(rects[0]!.y, ys[0]!);
      return still ? anchor : { ...anchor, page: pageNo, rects };
    }
  }
  return anchor;
}
