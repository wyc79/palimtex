import { describe, expect, it } from 'vitest';
import type { PdfTextItem } from '@palimtex/core/browser';
import { narrowRectsToQuote } from '@palimtex/webview-pdf';

const PAGE_WIDTH = 612;
// One paragraph typeset as three lines; the comment covers part of the middle sentence.
const items: PdfTextItem[] = [
  {
    str: 'Each layout was timed over one week of regular shifts. The second',
    x: 72,
    y: 100,
    w: 400,
    h: 10,
  },
  {
    str: 'layout shortened the slowest station by a third, while the',
    x: 72,
    y: 112,
    w: 360,
    h: 10,
  },
  { str: 'other layouts stayed within a few seconds of each other.', x: 72, y: 124, w: 340, h: 10 },
];
const paragraphLines = items.map((it) => ({ x: it.x, y: it.y, w: it.w, h: it.h }));

describe('PDF highlight for part of a sentence (#6)', () => {
  it("clips the paragraph's line boxes to the commented words on one line", () => {
    const rects = narrowRectsToQuote(
      items,
      PAGE_WIDTH,
      paragraphLines,
      'shortened the slowest station',
    );
    expect(rects).not.toBeNull();
    expect(rects).toHaveLength(1);
    const [r] = rects!;
    expect(r!.y).toBe(112);
    expect(r!.x).toBeGreaterThan(72 + 30);
    expect(r!.x + r!.w).toBeLessThan(72 + 360 - 50);
  });

  it('spans lines when the words wrap, without covering the rest of the paragraph', () => {
    const rects = narrowRectsToQuote(
      items,
      PAGE_WIDTH,
      paragraphLines,
      'The second layout shortened',
    );
    expect(rects?.map((r) => r.y)).toEqual([100, 112]);
    expect(rects![0]!.x).toBeGreaterThan(72 + 300);
    expect(rects![1]!.x).toBe(72);
    expect(rects![1]!.w).toBeLessThan(150);
  });

  it('matches LaTeX source text (ties, commands, braces) against typeset text', () => {
    const rects = narrowRectsToQuote(
      items,
      PAGE_WIDTH,
      paragraphLines,
      'the \\emph{slowest}~station',
    );
    expect(rects).toHaveLength(1);
  });

  it('gives up (null) when the words are not on these lines, so the line boxes stay', () => {
    expect(
      narrowRectsToQuote(items, PAGE_WIDTH, paragraphLines, 'a sentence that is elsewhere'),
    ).toBeNull();
    expect(narrowRectsToQuote(items, PAGE_WIDTH, paragraphLines, '')).toBeNull();
  });
});
