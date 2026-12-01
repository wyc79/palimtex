/**
 * Reading position as "page N, this far down it", so a reload or zoom keeps the reader on the
 * same spot even when page heights or the page count change (P4).
 */
export interface ScrollAnchor {
  page: number;
  fraction: number;
  left: number;
}

export interface PageBox {
  top: number;
  height: number;
}

export function captureScrollAnchor(
  pages: readonly PageBox[],
  scrollTop: number,
  scrollLeft: number,
): ScrollAnchor | null {
  if (pages.length === 0) return null;
  const index = pages.findIndex((page) => page.top + page.height > scrollTop);
  const i = index < 0 ? pages.length - 1 : index;
  const page = pages[i]!;
  const fraction = page.height > 0 ? (scrollTop - page.top) / page.height : 0;
  return { page: i + 1, fraction: Math.min(1, Math.max(0, fraction)), left: scrollLeft };
}

export function scrollTopForAnchor(pages: readonly PageBox[], anchor: ScrollAnchor): number {
  if (pages.length === 0) return 0;
  const page = pages[Math.min(anchor.page, pages.length) - 1]!;
  const fraction = anchor.page > pages.length ? 1 : anchor.fraction;
  return Math.max(0, Math.round(page.top + fraction * page.height));
}
