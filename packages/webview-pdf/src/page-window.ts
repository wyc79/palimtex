/**
 * Which pages of a PDF are drawn (KF D100). Every page has its place, its words and its marks;
 * the picture of one is a few megabytes, so only those near the view have it.
 */
import type { PageBox } from './scroll-anchor.js';

/** How far from the view a page is drawn, and how far off it is given up, in views. */
const DRAWN_AHEAD = 1;
const KEPT = 1.5;

/** Pages one under the other, as the view lays them out. */
export function laidOutPages(
  heights: readonly number[],
  { top, gap }: { top: number; gap: number },
): PageBox[] {
  let next = top;
  return heights.map((height) => {
    const box = { top: next, height };
    next += height + gap;
    return box;
  });
}

/** How far each page is from the view: 0 for one that shows. */
const distances = (pages: readonly PageBox[], view: PageBox) =>
  pages.map(({ top, height }) =>
    Math.max(0, top - (view.top + view.height), view.top - (top + height)),
  );

/** The pages that show, as page numbers. */
export const pagesInView = (pages: readonly PageBox[], view: PageBox): number[] =>
  distances(pages, view).flatMap((distance, i) => (distance === 0 ? [i + 1] : []));

/** What to draw now, nearest to the view first, and what to give up, as page numbers. */
export function pageWindow(
  pages: readonly PageBox[],
  view: PageBox,
  isDrawn: (page: number) => boolean,
): { draw: number[]; drop: number[] } {
  const far = distances(pages, view).map((distance, i) => ({ page: i + 1, distance }));
  return {
    draw: far
      .filter(({ page, distance }) => distance <= view.height * DRAWN_AHEAD && !isDrawn(page))
      .sort((a, b) => a.distance - b.distance)
      .map(({ page }) => page),
    drop: far
      .filter(({ page, distance }) => distance > view.height * KEPT && isDrawn(page))
      .map(({ page }) => page),
  };
}
