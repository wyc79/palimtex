/**
 * Words that run on from one page of a PDF to the next. Between the two stands what a page prints
 * around its text: running heads, page numbers, notes, and a figure or table at its edge with its
 * caption. That may be left out of a quote, and nothing else: a line counts as such when it is a
 * page number, when other pages have it at their edges too, or the page number that comes after or
 * before the one in it, or when its letters are smaller.
 */
import type { PdfPage } from '../pdf/page-text.js';
import { lettersOf } from './pdf-facts.js';
import type { PageLine, ReferenceText } from './places.js';
import { findWords } from './quote.js';

/** Lines at the start and the end of a page among which running heads are looked for. */
const EDGE = 3;
/** Pages on either side they are looked for on: left and right pages have others. */
const NEAR = 2;
/** Of the size most of the text has: a smaller letter is a note's or a caption's. */
const SMALLER = 0.95;
const PAGE_NUMBER = /^[\s|–—-]*(?:page|p\.)?\s*\d{1,5}(?:\s*(?:of|\/)\s*\d{1,5})?[\s|–—-]*$/i;

/** A page's lines, each with the size most of its letters have, where the PDF says it. */
export function linesOf({ text, items }: Pick<PdfPage, 'text' | 'items'>): PageLine[] {
  const texts = text.split('\n');
  const sizes = texts.map(() => new Map<number, number>());
  let at = 0;
  let line = 0;
  for (const { str, h } of items) {
    const found = text.indexOf(str, at);
    if (found < 0) continue;
    line += text.slice(at, found).split('\n').length - 1;
    at = found + str.length;
    count(sizes[line]!, Math.round(h * 10) / 10, str.trim().length);
  }
  return texts.map((one, index) => {
    const size = mostOf(sizes[index]!);
    return { text: one, ...(size === undefined ? {} : { size }) };
  });
}

const count = (counts: Map<number, number>, value: number, by: number) =>
  counts.set(value, (counts.get(value) ?? 0) + by);

const mostOf = (counts: ReadonlyMap<number, number>): number | undefined =>
  [...counts].sort(([, a], [, b]) => b - a)[0]?.[0];

const inOneText = (lines: readonly PageLine[]) => lines.map(({ text }) => text).join('\n');

/**
 * What tells a running head: its letters, which other pages have too, and how far the number it
 * begins or ends with is from the page's place in the PDF, which is the same on every page.
 */
function tellingOf({ text }: PageLine, page: number): string[] {
  const letters = lettersOf(text).replace(/\d+/g, '');
  const numbers = [/^\W*(\d{1,5})\b/, /\b(\d{1,5})\W*$/].flatMap((at) => at.exec(text)?.[1] ?? []);
  return [
    ...(letters.length > 2 ? [letters] : []),
    ...numbers.map((number) => `${Number(number) - page}`),
  ];
}

/** The places where one page of a PDF ends and the next begins. */
export class PageBreaks {
  private readonly read = new Map<number, Promise<PageLine[]>>();

  constructor(private readonly text: Pick<ReferenceText, 'pageCount' | 'lines'>) {}

  /** Whether words begin on the page `first` and go on at the start of the next. */
  async have(words: string, first: number): Promise<boolean> {
    if (first < 1 || first >= this.text.pageCount) return false;
    const [before, after] = await Promise.all([this.lines(first), this.lines(first + 1)]);
    // On one of the two alone, they run over nothing.
    if ([before, after].some((lines) => findWords(inOneText(lines), words))) return false;
    const isAround = await this.aroundTheText(first);
    const ends = cuts([...before].reverse(), (line) => isAround(line, first));
    const starts = cuts(after, (line) => isAround(line, first + 1));
    return ends.some((end) =>
      starts.some((start) => {
        const lines = [...before.slice(0, before.length - end), ...after.slice(start)];
        return findWords(inOneText(lines), words);
      }),
    );
  }

  private lines(page: number): Promise<PageLine[]> {
    let lines = this.read.get(page);
    if (!lines) {
      lines = this.text.lines(page).then((all) => all.filter(({ text }) => text.trim() !== ''));
      this.read.set(page, lines);
    }
    return lines;
  }

  /** Tells what is printed around the text of the pages at a break. */
  private async aroundTheText(first: number): Promise<(line: PageLine, on: number) => boolean> {
    const from = Math.max(1, first - NEAR);
    const to = Math.min(this.text.pageCount, first + 1 + NEAR);
    const numbers = Array.from({ length: to - from + 1 }, (_none, index) => from + index);
    const pages = await Promise.all(numbers.map((page) => this.lines(page)));
    const sizes = new Map<number, number>();
    for (const { text, size } of pages.flat()) if (size) count(sizes, size, text.length);
    const usual = mostOf(sizes) ?? 0;
    const heads = pages.map((lines, index) => {
      const atEdges = [...lines.slice(0, EDGE), ...lines.slice(-EDGE)];
      return new Set(atEdges.flatMap((line) => tellingOf(line, numbers[index]!)));
    });
    const isHead = (line: PageLine, on: number) =>
      tellingOf(line, on).some((telling) =>
        heads.some((ofPage, index) => numbers[index] !== on && ofPage.has(telling)),
      );
    return (line, on) =>
      PAGE_NUMBER.test(line.text) ||
      (line.size !== undefined && line.size < usual * SMALLER) ||
      isHead(line, on);
  }
}

/**
 * How many lines at a page's edge may be left out: none, up to three, or all that are not of the
 * text. Not all alone: the text's own last line can look like one, such as a year.
 */
function cuts(lines: readonly PageLine[], isAround: (line: PageLine) => boolean): number[] {
  const text = lines.findIndex((line) => !isAround(line));
  const most = text < 0 ? lines.length : text;
  return [...new Set([0, 1, 2, 3, most])].filter((some) => some <= most);
}
