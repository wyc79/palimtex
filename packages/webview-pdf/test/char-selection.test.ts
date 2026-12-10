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

describe('a drag over several words takes a word cut at either end whole (D38)', () => {
  // 6 pt per character, as above.
  const lines = [
    line('Timing summary for the station layouts', 100),
    line("Night shifts, by contrast, had the timer's re-checked count.", 112),
  ];
  const span = (i: number, from: number, to: number) => ({
    x: 72 + from * 6,
    y: lines[i]!.y,
    w: (to - from) * 6,
    h: 10,
  });
  /** The browser's selection of characters [from, to) of line i, as a drag leaves it. */
  const drag = (i: number, from: number, to: number) =>
    extractSelectedPdfRegion(lines, PAGE_WIDTH, [span(i, from, to)], lines[i]!.str.slice(from, to));
  const at = (i: number, word: string) => lines[i]!.str.indexOf(word);

  it('a drag that stops one letter short of the end of a word quotes the whole word (original)', () => {
    const extracted = drag(0, 0, 'Timing summar'.length);
    expect(extracted.text).toBe('Timing summary');
    expect(extracted.rects).toEqual([span(0, 0, 'Timing summary'.length)]);
  });

  it('v1: a drag that starts inside a word takes the start of that word', () => {
    const extracted = drag(0, 2, 'Timing summary'.length);
    expect(extracted.text).toBe('Timing summary');
    expect(extracted.rects).toEqual([span(0, 0, 'Timing summary'.length)]);
  });

  it('v2: a word is taken whole but not the comma after it', () => {
    const extracted = drag(1, at(1, 'shifts'), at(1, 'contrast') + 3);
    expect(extracted.text).toBe('shifts, by contrast');
    expect(extracted.rects).toEqual([span(1, at(1, 'shifts'), at(1, ', had'))]);
  });

  it('v3: a drag across lines takes the cut word at its end on the next line', () => {
    const extracted = extractSelectedPdfRegion(
      lines,
      PAGE_WIDTH,
      [span(0, at(0, 'station'), lines[0]!.str.length), span(1, 0, 'Night shi'.length)],
      'station layouts\nNight shi',
    );
    expect(extracted.text).toBe('station layouts Night shifts');
    expect(extracted.rects.at(-1)).toEqual(span(1, 0, 'Night shifts'.length));
  });

  it('v4: words with a hyphen or an apostrophe are taken whole, as handles take them (D33)', () => {
    const extracted = drag(1, at(1, 'timer') + 2, at(1, 're-checked') + 4);
    expect(extracted.text).toBe("timer's re-checked");
  });

  it('v5 (guard): part of one word stays exactly what was selected', () => {
    const extracted = drag(0, at(0, 'summary'), at(0, 'summary') + 4);
    expect(extracted.text).toBe('summ');
    expect(extracted.rects).toEqual([span(0, at(0, 'summary'), at(0, 'summary') + 4)]);
  });

  it('v6 (guard): a drag that ends at a word’s end is left as it is', () => {
    const extracted = drag(1, at(1, 'by'), at(1, ', had'));
    expect(extracted.text).toBe('by contrast');
    expect(extracted.rects).toEqual([span(1, at(1, 'by'), at(1, ', had'))]);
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
    // Whole words: a cut word at the end would be widened (D38).
    const extracted = extractSelectedPdfRegion(
      page,
      PAGE_WIDTH,
      [{ x: 0, y: left[2]!.y, w: 72 + 65, h: 10 }],
      'Other layouts',
    );
    expect(extracted.rects).toEqual([{ x: 72, y: left[2]!.y, w: 65, h: 10 }]);
  });
});

describe('KF-D51 "when I\'m only selecting two words, the whole chunk shows up" (a word hyphenated at a line’s end)', () => {
  // TeX broke "schedules" at the end of the first line: "sched-" there, "ules." on the next.
  const broken = [
    line('Each station logs its waiting times and its sched-', 200),
    line('ules. Between shifts, the crews swap stations.', 212),
  ];
  const at = (i: number, word: string) => 72 + broken[i]!.str.indexOf(word) * 6;

  it('original: a drag over the two halves selects the word, rejoined, as the source has it', () => {
    const range = computePdfTextRangeFromPoints(
      broken,
      PAGE_WIDTH,
      { x: at(0, 'sched-') + 1, y: 205 },
      { x: at(1, 'ules') + 'ules'.length * 6 - 1, y: 217 },
    );
    expect(range.text).toBe('schedules');
    expect(range.rects).toHaveLength(2);
  });

  it('v1: the browser’s own selection of the two halves gives the word too, not both lines', () => {
    const extracted = extractSelectedPdfRegion(
      broken,
      PAGE_WIDTH,
      [
        { x: at(0, 'sched-'), y: 200, w: 6 * 6, h: 10 },
        { x: 72, y: 212, w: 4 * 6, h: 10 },
      ],
      'sched-\nules',
    );
    expect(extracted.text).toBe('schedules');
  });

  it('v2: words running on to the next line are joined by a space; a hyphen inside a line stays', () => {
    const lines = [line('The well-kept workshop has four', 300), line('walls and one door.', 312)];
    const range = computePdfTextRangeFromPoints(
      lines,
      PAGE_WIDTH,
      { x: 72 + 4 * 6 + 1, y: 305 },
      { x: 72 + 'walls'.length * 6 - 1, y: 317 },
    );
    expect(range.text).toBe('well-kept workshop has four walls');
  });
});
