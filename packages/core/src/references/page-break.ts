/**
 * Words that run on from one page of a PDF to the next. Between the two stands what a page prints
 * around its text, and only a page number may be left out of a quote: no line with a word in it is.
 * Nothing tells a running head, "Harbour Clocks 4", from the paper's own heading, "Case 4". So a
 * quote with a running head, a note or a caption between its two parts is refused.
 */
import type { PdfPage } from '../pdf/page-text.js';
import type { PageLine, ReferenceText } from './places.js';
import { findWords } from './quote.js';

/** Things nearer to each other than this, in points, are at one height. */
const SAME_HEIGHT = 2;
/** A number's middle moves as it gets longer: from 9 to 10, from vii to viii. */
const SAME_PLACE = 8;
/** A page number stands further from the text than the text's lines do from each other. */
const APART = 1.2;
/** Letters of a quote are of one size on both pages: a note's are not the text's. */
const SAME_SIZE = 0.05;
/** Nothing but a number, maybe between two of the same marks: 12, – 12 –, xii. */
const NUMBER_ALONE = /^([-–—|·•~]?)\s*(\d{1,5}|[ivxlcdm]+|[IVXLCDM]+)\s*\1$/;

/** A page's lines, each with where it stands and how large its letters are, where the PDF says it. */
export function linesOf({
  text,
  items,
  width,
}: Pick<PdfPage, 'text' | 'items' | 'width'>): PageLine[] {
  const texts = text.split('\n');
  const found = texts.map(() => ({ letters: 0, at: 0, size: 0, left: Infinity, right: -Infinity }));
  let from = 0;
  let index = 0;
  for (const { str, x, y, w, h } of items) {
    const start = text.indexOf(str, from);
    if (start < 0) continue;
    index += text.slice(from, start).split('\n').length - 1;
    from = start + str.length;
    const letters = str.trim().length;
    if (letters === 0) continue;
    const line = found[index]!;
    if (letters > line.letters) Object.assign(line, { letters, at: y + h, size: h });
    line.left = Math.min(line.left, x);
    line.right = Math.max(line.right, x + w);
  }
  return texts.map((one, i) => {
    const { letters, at, size, left, right } = found[i]!;
    const fromMiddle = (left + right - width) / 2;
    return { text: one, ...(letters > 0 ? { at, size, fromMiddle } : {}) };
  });
}

const inOneText = (lines: readonly PageLine[]) => lines.map(({ text }) => text).join('\n');

/** The places where one page of a PDF ends and the next begins. */
export class PageBreaks {
  private readonly read = new Map<number, Promise<PageLine[]>>();
  private readonly own = new Map<number, Promise<PageLine[]>>();

  constructor(private readonly text: Pick<ReferenceText, 'pageCount' | 'lines'>) {}

  /** Whether words begin on the page `first` and go on at the start of the next. */
  async have(words: string, first: number): Promise<boolean> {
    if (first < 1 || first >= this.text.pageCount) return false;
    const whole = await Promise.all([this.lines(first), this.lines(first + 1)]);
    const [before, after] = await Promise.all([this.ownText(first), this.ownText(first + 1)]);
    // On one of the two alone, they run over nothing.
    if ([...whole, before, after].some((lines) => findWords(inOneText(lines), words))) return false;
    const [last, next] = [before.at(-1)?.size, after[0]?.size];
    if (last && next && Math.abs(last - next) > last * SAME_SIZE) return false;
    return findWords(inOneText([...before, ...after]), words);
  }

  /**
   * Whether words begin on the page `first` and end on the next, whatever stands between: of a
   * quote that is refused, where it is. A word parted by the page's end may be on neither.
   */
  async areOn(words: string, first: number): Promise<boolean> {
    if (first < 1 || first >= this.text.pageCount) return false;
    const [before, after] = (await Promise.all([this.lines(first), this.lines(first + 1)])).map(
      inOneText,
    ) as [string, string];
    const each = words.split(/\s+/).filter(Boolean);
    let [most, tooMany] = [0, each.length];
    while (tooMany - most > 1) {
      const some = Math.floor((most + tooMany) / 2);
      if (findWords(before, each.slice(0, some).join(' '))) most = some;
      else tooMany = some;
    }
    return (
      most > 1 &&
      [most, most + 1].some((from) => {
        const rest = each.slice(from);
        return rest.length > 1 && findWords(after, rest.join(' '));
      })
    );
  }

  private lines(page: number): Promise<PageLine[]> {
    let lines = this.read.get(page);
    if (!lines) {
      const none = page < 1 || page > this.text.pageCount;
      lines = (none ? Promise.resolve([]) : this.text.lines(page)).then((all) =>
        all.filter(({ text }) => text.trim() !== ''),
      );
      this.read.set(page, lines);
    }
    return lines;
  }

  private ownText(page: number): Promise<PageLine[]> {
    let own = this.own.get(page);
    if (!own) this.own.set(page, (own = this.withoutNumber(page)));
    return own;
  }

  /**
   * A page's lines without its number: one alone and apart from the text at the page's top or
   * bottom, which counts on by one from the same place on the page before, or to that on the next.
   */
  private async withoutNumber(page: number): Promise<PageLine[]> {
    const near = await Promise.all([page - 1, page, page + 1].map((one) => this.lines(one)));
    const [before, here, after] = near.map((lines) => numbersAtEdges(lines, near)) as [
      Edges,
      Edges,
      Edges,
    ];
    const counts = (side: Side): boolean =>
      followsOn(before[side], here[side]) || followsOn(here[side], after[side]);
    const sides = SIDES.filter(counts);
    // A page has one number. Of two that count neither is surely it.
    const number = sides.length === 1 ? here[sides[0]!]!.line : undefined;
    return near[1]!.filter((line) => line !== number);
  }
}

type Side = 'top' | 'bottom';
const SIDES: readonly Side[] = ['top', 'bottom'];

interface NumberAlone {
  line: PageLine;
  value: number;
  /** How it is written: the page before `iv` is not 3. */
  isRoman: boolean;
}
type Edges = Record<Side, NumberAlone | undefined>;

/** The number that stands highest and the one that stands lowest, each alone and apart. */
function numbersAtEdges(lines: readonly PageLine[], near: readonly PageLine[][]): Edges {
  const apart = Math.max(usualDistance([lines]) ?? 0, usualDistance(near) ?? Infinity) * APART;
  const at = (side: Side): NumberAlone | undefined => {
    const heights = lines.map(({ at: height }) => height);
    if (heights.some((height) => height === undefined)) return undefined;
    const edge = (side === 'top' ? Math.min : Math.max)(...(heights as number[]));
    const its = lines.filter((line) => Math.abs(line.at! - edge) <= SAME_HEIGHT);
    const others = lines.filter((line) => !its.includes(line));
    if (its.length !== 1 || others.length === 0) return undefined;
    if (Math.min(...others.map((line) => Math.abs(line.at! - edge))) < apart) return undefined;
    const written = NUMBER_ALONE.exec(its[0]!.text.trim())?.[2];
    if (written === undefined) return undefined;
    const isRoman = !/\d/.test(written);
    const value = isRoman ? fromRoman(written) : Number(written);
    return value === undefined ? undefined : { line: its[0]!, value, isRoman };
  };
  return { top: at('top'), bottom: at('bottom') };
}

/** Whether a number is one more than that on the page before, at its place, or across the page. */
function followsOn(before: NumberAlone | undefined, after: NumberAlone | undefined): boolean {
  if (!before || !after || before.isRoman !== after.isRoman) return false;
  if (after.value !== before.value + 1) return false;
  if (Math.abs(before.line.at! - after.line.at!) > SAME_HEIGHT) return false;
  const [there, here] = [before.line.fromMiddle ?? NaN, after.line.fromMiddle ?? NaN];
  return Math.abs(there - here) <= SAME_PLACE || Math.abs(there + here) <= SAME_PLACE;
}

/** The distance between a line and the next that most lines of these pages have. */
function usualDistance(pages: ReadonlyArray<readonly PageLine[]>): number | undefined {
  const counts = new Map<number, number>();
  for (const lines of pages) {
    for (const [index, { at }] of lines.entries()) {
      const next = lines[index + 1]?.at;
      if (at === undefined || next === undefined || next - at <= SAME_HEIGHT) continue;
      const distance = Math.round(next - at);
      counts.set(distance, (counts.get(distance) ?? 0) + 1);
    }
  }
  return [...counts].sort(([a, m], [b, n]) => n - m || b - a)[0]?.[0];
}

const ROMAN = Object.entries({
  ...{ m: 1000, cm: 900, d: 500, cd: 400, c: 100, xc: 90 },
  ...{ l: 50, xl: 40, x: 10, ix: 9, v: 5, iv: 4, i: 1 },
});

/** The value of a roman number written the one way it is written; undefined for other letters. */
function fromRoman(written: string): number | undefined {
  let rest = written.toLowerCase();
  let value = 0;
  for (const [letters, worth] of ROMAN) {
    while (rest.startsWith(letters)) {
      value += worth;
      rest = rest.slice(letters.length);
    }
  }
  const again = ROMAN.reduce<[string, number]>(
    ([text, left], [letters, worth]) => [
      text + letters.repeat(Math.floor(left / worth)),
      left % worth,
    ],
    ['', value],
  )[0];
  return rest === '' && again === written.toLowerCase() ? value : undefined;
}
