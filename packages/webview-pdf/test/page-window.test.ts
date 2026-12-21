import { describe, expect, it } from 'vitest';
import { laidOutPages, pagesInView, pageWindow } from '@palimtex/webview-pdf';

/** Forty pages of 1000 px, 20 px apart, 20 px from the top. */
const pages = laidOutPages(
  Array.from({ length: 40 }, () => 1000),
  { top: 20, gap: 20 },
);
const drawn =
  (...numbers: number[]) =>
  (page: number) =>
    numbers.includes(page);
const at = (top: number, height = 800) => ({ top, height });

describe('KF-D100 "keep only the nearby pages in the PDF view": which pages are drawn', () => {
  it('original: those in view first, then those up to one view away, the nearest first', () => {
    // Page 10 starts at 9200: its end and the start of page 11 are in view.
    expect(pageWindow(pages, at(9900), drawn())).toEqual({ draw: [10, 11, 12, 9], drop: [] });
    expect(pageWindow(pages, at(0), drawn())).toEqual({ draw: [1, 2], drop: [] });
    expect(pageWindow(pages, at(9900), drawn(10, 11)).draw).toEqual([12, 9]);
  });

  it('v1: what is far away is given up; what is only just out of reach is kept', () => {
    const few = drawn(1, 8, 9, 10, 11, 12, 13, 30);
    expect(pageWindow(pages, at(9900), few)).toEqual({ draw: [], drop: [1, 8, 13, 30] });
    // A little further down nothing is drawn and given up in turn.
    for (let top = 9200; top <= 10220; top += 20) {
      const { draw } = pageWindow(pages, at(top), drawn());
      expect(pageWindow(pages, at(top + 100), drawn(...draw)).drop).toEqual([]);
    }
  });

  it('v2: never more than a handful, wherever the reader is', () => {
    for (let top = 0; top < 40 * 1020; top += 130) {
      expect(pageWindow(pages, at(top), drawn()).draw.length).toBeLessThanOrEqual(4);
    }
  });

  it('v3: those that show, for a new build to have ready before it is swapped in', () => {
    expect(pagesInView(pages, at(9900))).toEqual([10, 11]);
    expect(pagesInView(pages, at(0))).toEqual([1]);
    expect(pagesInView([], at(0))).toEqual([]);
  });

  it('v4: pages smaller than the view (zoomed out, slides) and none at all', () => {
    const small = laidOutPages([200, 200, 200, 200, 200, 200], { top: 10, gap: 10 });
    expect(pageWindow(small, at(0, 420), drawn()).draw).toEqual([1, 2, 3, 4]);
    expect(pageWindow([], at(0), drawn())).toEqual({ draw: [], drop: [] });
  });

  it('v5: at the end, the last page and the one before it', () => {
    expect(pageWindow(pages, at(40 * 1020 - 700), drawn()).draw).toEqual([40, 39]);
  });

  it('pages are laid out one under the other', () => {
    expect(laidOutPages([100, 50], { top: 16, gap: 8 })).toEqual([
      { top: 16, height: 100 },
      { top: 124, height: 50 },
    ]);
  });
});
