import type { PdfRect } from '@palimtex/core';
import {
  type PdfTextItem,
  filterLinenoMarginItems,
  normalizePdfSelectionText,
  orderColumnAwareItems,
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
  const rawJoined = ordered
    .map((it) => it.str)
    .join(' ')
    .replace(/\s+([,.;:!?])/g, '$1');
  const normalized = rawJoined
    ? normalizePdfSelectionText(rawJoined)
    : fallbackText
      ? normalizePdfSelectionText(fallbackText)
      : '';

  return {
    text: normalized,
    rects: mergeLineRects(selectionRects),
    filteredLinenoCount: filteredCount,
  };
}
