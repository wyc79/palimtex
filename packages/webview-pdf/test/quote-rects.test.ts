import { describe, expect, it } from 'vitest';
import type { PdfTextItem } from '@palimtex/core/browser';
import { findQuoteOnPage, narrowRectsToQuote } from '@palimtex/webview-pdf';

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

// KF D58: the same marks on lines as LaTeX sets them: hyphenated words, citations, formulas.
describe('words LaTeX breaks or numbers (KF D58)', () => {
  const lines = (...texts: string[]) =>
    texts.map((str, i) => ({ str, x: 72, y: 100 + i * 12, w: str.length * 5, h: 10 }));
  const narrow = (page: PdfTextItem[], quote: string) =>
    narrowRectsToQuote(page, PAGE_WIDTH, page, quote);

  it('finds words hyphenated at a line end, and stops where the words stop', () => {
    const page = lines(
      'Shared drafting of manuals requires rec-',
      'onciling two habits with one another',
      'before the first version. We then time it.',
    );
    const rects = narrow(page, 'requires reconciling two habits');
    expect(rects?.map((r) => r.y)).toEqual([100, 112]);
    expect(rects![0]!.x).toBeGreaterThan(72 + 100);
    expect(rects![1]!.x).toBe(72);
    expect(rects![1]!.x + rects![1]!.w).toBeLessThanOrEqual(72 + 'onciling two habits '.length * 5);
  });

  it('keeps a hyphen the word has of its own', () => {
    const page = lines('our lossless block-', 'partitioned form of the text');
    expect(narrow(page, 'block-partitioned form')?.map((r) => r.y)).toEqual([100, 112]);
  });

  it('spans a citation the page shows as a number', () => {
    const page = lines('Editors fall into two groups [4, 6]. The first', 'kind drops macros.');
    const rects = narrow(page, 'two groups \\cite{inv2019,inv2020}. The first kind drops');
    expect(rects?.map((r) => r.y)).toEqual([100, 112]);
    expect(rects![0]!.x).toBeGreaterThan(72 + 80);
    expect(rects![1]!.w).toBeLessThan('kind drops macros.'.length * 5);
  });

  it('takes the passage closest in length when several start the same', () => {
    const page = lines(
      'two kinds: full-text converters and raw overlays [4, 6].',
      'Some full-text converters strip macros; others alter spacing.',
    );
    // The commented words are from before the change the page shows.
    const rects = narrow(page, 'Full-text converters often strip macros or alter spacing');
    expect(rects?.map((r) => r.y)).toEqual([112]);
    expect(rects![0]!.x).toBeGreaterThan(72);
  });

  it('ends the mark where the last letter ends, though letters and spaces differ in width', () => {
    // Widths of the words as a justified 10 pt line sets them: narrow letters first, wide spaces.
    const str = 'still till it filled a wide mammoth room';
    const page = [{ str, x: 72, y: 100, w: 208, h: 10 }];
    // "still till it filled" is 20 of 40 characters but well under half the line.
    const [r] = narrow(page, 'still till it filled')!;
    expect(r!.x).toBe(72);
    expect(r!.w).toBeGreaterThan(80);
    expect(r!.w).toBeLessThan(98);
    const [end] = narrow(page, 'mammoth room')!;
    expect(end!.x + end!.w).toBeCloseTo(72 + 208, 1);
  });

  it('finds words away from their boxes only when they stand once on the page', () => {
    // SyncTeX gives a caption the place its table was put from, not the caption's own.
    const page = lines(
      'The second layout was timed as well.',
      'Table 1: Seconds per station on the second lay-',
      'out, for 24 shifts.',
    );
    expect(narrowRectsToQuote(page, PAGE_WIDTH, page.slice(0, 1), 'for 24 shifts')).toBeNull();
    const rects = findQuoteOnPage(
      page,
      PAGE_WIDTH,
      'Seconds per station on the second layout, for 24 shifts',
    );
    expect(rects?.map((r) => r.y)).toEqual([112, 124]);
    expect(rects![0]!.x).toBeGreaterThan(72 + 30);
    // Twice on the page, or too few letters to be sure of: the boxes stay.
    expect(findQuoteOnPage(page, PAGE_WIDTH, 'the second layout')).toBeNull();
    expect(findQuoteOnPage(page, PAGE_WIDTH, 'timed')).toBeNull();
    expect(findQuoteOnPage(page, PAGE_WIDTH, 'Minutes per station on the old layout')).toBeNull();
  });

  it('gives up when the passage only starts the same, or is far longer on the page', () => {
    const page = lines('The first station was timed for a week.', 'The second station was moved.');
    expect(narrow(page, 'The first station was painted over by the night shift')).toBeNull();
  });
});
