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

describe('handles snap to whole words, never across the punctuation beside them (D33)', () => {
  // 6 pt per character, as above.
  const lines = [
    line('Night shifts, by contrast, had fewer stops.', 100),
    line("The timer's re-checked count (weekly) held.", 112),
  ];
  const at = (i: number, index: number) => ({ x: 72 + index * 6, y: 105 + i * 12 });
  const end = (i: number, word: string) => lines[i]!.str.indexOf(word) + word.length;
  const start = (i: number, word: string) => lines[i]!.str.indexOf(word);

  it('an end handle at the end of a word stops before the comma after it', () => {
    const range = computePdfTextRangeFromPoints(
      lines,
      PAGE_WIDTH,
      at(0, start(0, 'shifts')),
      at(0, end(0, 'shifts')),
    );
    expect(range.text).toBe('shifts');
    expect(range.rects[0]!.w).toBeCloseTo('shifts'.length * 6, 1);
  });

  it('a start handle at the start of a word stays after the bracket before it', () => {
    const range = computePdfTextRangeFromPoints(
      lines,
      PAGE_WIDTH,
      at(1, start(1, 'weekly')),
      at(1, end(1, 'weekly')),
    );
    expect(range.text).toBe('weekly');
  });

  it('a handle inside a word still takes the whole word, up to its punctuation', () => {
    const range = computePdfTextRangeFromPoints(
      lines,
      PAGE_WIDTH,
      at(0, start(0, 'by') + 1),
      at(0, start(0, 'contrast') + 3),
    );
    expect(range.text).toBe('by contrast');
  });

  it('a handle across the comma takes it: the person moved past it', () => {
    const range = computePdfTextRangeFromPoints(
      lines,
      PAGE_WIDTH,
      at(0, start(0, 'shifts')),
      at(0, end(0, 'shifts') + 1),
    );
    expect(range.text).toBe('shifts,');
  });

  it('words with an apostrophe or a hyphen stay whole (guard)', () => {
    const range = computePdfTextRangeFromPoints(
      lines,
      PAGE_WIDTH,
      at(1, start(1, "timer's") + 2),
      at(1, start(1, 're-checked') + 1),
    );
    expect(range.text).toBe("timer's re-checked");
  });
});

describe('selection boxes start and end at the selected words, not at line numbers (D11)', () => {
  // A two-column page with `lineno` numbers in both outer margins, 10 pt from the text.
  const leftLines = [
    'Each layout was timed over one week.',
    'The second layout shortened the wait.',
    'Other layouts stayed close together.',
  ];
  const rightLines = [
    'Error rates by shift are in the tables.',
    'Night shifts saw the fewest stoppages.',
  ];
  const at = (str: string, x: number, y: number): PdfTextItem => ({
    str,
    x,
    y,
    w: str.length * 5,
    h: 10,
  });
  const left = leftLines.map((str, i) => at(str, 72, 100 + i * 12));
  const right = rightLines.map((str, i) => at(str, 340, 100 + i * 12));
  // Numbers sit in the outer margins, about 10 pt from the columns' text.
  const leftNumbers = leftLines.map((_, i) => at(String(i + 1), 57, 100 + i * 12));
  const rightNumbers = rightLines.map((_, i) => at(String(i + 4), 550, 100 + i * 12));
  const page = [...left, ...leftNumbers, ...right, ...rightNumbers];
  const box = (it: PdfTextItem, fromChar = 0, toChar = it.str.length) => ({
    x: it.x + fromChar * 5,
    y: it.y,
    w: (toChar - fromChar) * 5,
    h: it.h,
  });
  const startX = (rects: Array<{ x: number }>) => Math.min(...rects.map((r) => r.x));

  it('a selection from the first word of a line leaves the line number out of the first box', () => {
    // The browser's range began in the number before the first word, and holds the next
    // line's number too (the text layer lists each number next to its line).
    const second = left[1]!.str.indexOf('shortened');
    const extracted = extractSelectedPdfRegion(
      page,
      PAGE_WIDTH,
      [box(leftNumbers[0]!), box(left[0]!), box(leftNumbers[1]!), box(left[1]!, 0, second)],
      `1 ${left[0]!.str}\n2 The second layout`,
    );
    expect(extracted.text).toBe('Each layout was timed over one week. The second layout');
    expect(extracted.rects).toHaveLength(2);
    expect(extracted.rects[0]!.x).toBe(72);
    expect(startX(extracted.rects)).toBe(72);
  });

  it('a single-line selection from mid-line keeps its start; the next number is left out', () => {
    const from = left[1]!.str.indexOf('layout');
    const mid = extractSelectedPdfRegion(
      page,
      PAGE_WIDTH,
      [box(left[1]!, from), box(leftNumbers[2]!)],
      'layout shortened the wait.',
    );
    expect(mid.rects).toEqual([box(left[1]!, from)]);
  });

  it('on the right, a number after the line is left out of the box (the end handle stays put)', () => {
    const extracted = extractSelectedPdfRegion(
      page,
      PAGE_WIDTH,
      [box(right[0]!, 6), box(rightNumbers[0]!), box(right[1]!, 0, 11), box(rightNumbers[1]!)],
      'rates by shift are in the tables.\n4 Night shifts',
    );
    const ends = extracted.rects.map((r) => r.x + r.w);
    expect(Math.max(...ends)).toBe(right[0]!.x + right[0]!.w);
    expect(extracted.rects.at(-1)!.x + extracted.rects.at(-1)!.w).toBe(right[1]!.x + 55);
  });

  it('a box from the row’s left edge is cut to the first selected character', () => {
    const extracted = extractSelectedPdfRegion(
      page,
      PAGE_WIDTH,
      [{ x: 0, y: left[2]!.y, w: 72 + 40, h: 10 }],
      'Other lay',
    );
    expect(extracted.rects).toEqual([{ x: 72, y: left[2]!.y, w: 40, h: 10 }]);
  });
});
