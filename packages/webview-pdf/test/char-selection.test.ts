import { describe, expect, it } from 'vitest';
import type { PdfTextItem } from '@palimtex/core/browser';
import { computePdfTextRangeFromPoints, extractSelectedPdfRegion } from '@palimtex/webview-pdf';

const PAGE_WIDTH = 612;
// Each line is one PDF text item, as pdflatex usually emits; 6 pt per character.
const line = (str: string, y: number): PdfTextItem => ({ str, x: 72, y, w: str.length * 6, h: 10 });
const items = [
  line('Each layout was timed over one week of regular shifts.', 100),
  line('The second layout shortened the slowest station by a third.', 112),
  line('Other layouts stayed within a few seconds of each other.', 124),
];
const xOf = (lineIndex: number, word: string) => 72 + items[lineIndex]!.str.indexOf(word) * 6;

describe('PDF selections that start or end mid-line (#5)', () => {
  it('keeps the selected words, not the whole line, when the selection starts mid-line', () => {
    const domRect = {
      x: xOf(1, 'shortened'),
      y: 112,
      w: 'shortened the slowest'.length * 6,
      h: 10,
    };
    const extracted = extractSelectedPdfRegion(
      items,
      PAGE_WIDTH,
      [domRect],
      'shortened the slowest',
    );
    expect(extracted.text).toBe('shortened the slowest');
  });

  it('keeps a selection that wraps across lines exact at both ends', () => {
    const rects = [
      { x: xOf(1, 'station'), y: 112, w: 120, h: 10 },
      { x: 72, y: 124, w: 'Other layouts'.length * 6, h: 10 },
    ];
    const extracted = extractSelectedPdfRegion(
      items,
      PAGE_WIDTH,
      rects,
      'station by a third.\nOther layouts',
    );
    expect(extracted.text).toBe('station by a third. Other layouts');
  });

  it('falls back to whole items when the browser text does not match (e.g. line numbers)', () => {
    const extracted = extractSelectedPdfRegion(
      items,
      PAGE_WIDTH,
      [{ x: 72, y: 112, w: 50, h: 10 }],
      '',
    );
    expect(extracted.text).toBe('The second layout shortened the slowest station by a third.');
  });

  it('moves selection handles by character, not to the start of the line', () => {
    const range = computePdfTextRangeFromPoints(
      items,
      PAGE_WIDTH,
      { x: xOf(1, 'shortened') + 1, y: 117 },
      { x: xOf(1, 'station') + 'station'.length * 6 - 1, y: 117 },
    );
    expect(range.text).toBe('shortened the slowest station');
    expect(range.rects).toHaveLength(1);
    expect(range.rects[0]!.x).toBeCloseTo(xOf(1, 'shortened'), 0);
  });

  it('handles that cross lines cover the end of the first line and the start of the next', () => {
    const range = computePdfTextRangeFromPoints(
      items,
      PAGE_WIDTH,
      { x: xOf(1, 'third') + 1, y: 117 },
      { x: xOf(2, 'stayed') - 1, y: 129 },
    );
    expect(range.text).toBe('third. Other layouts');
    expect(range.rects.map((r) => r.y)).toEqual([112, 124]);
  });
});
