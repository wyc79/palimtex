/**
 * Words that run on from one page of a PDF to the next. Between the two stands what a page prints
 * around its text. Only what is surely not the paper's own words may be left out of a quote: a page
 * number alone on its line, and a running head. A note, a caption or a line in small letters can be
 * the paper's own words, and is not left out: such a quote is refused.
 */
import type { PdfPage } from '../pdf/page-text.js';
import { lettersOf } from './pdf-facts.js';
import type { PageLine, ReferenceText } from './places.js';
import { findWords } from './quote.js';

/** Pages on either side that are asked for the same running head: left and right pages differ. */
const NEAR = 4;
/** Lines nearer to each other than this, in points, are at one height. */
const SAME_HEIGHT = 2;
/** What is printed around the text stands further from it than its lines do from each other. */
const APART = 1.2;
/** Letters of a quote are of one size on both pages: a note's are not the text's. */
const SAME_SIZE = 0.05;
const PAGE_NUMBER = /^[\s|–—-]*(?:page|p\.)?\s*(\d{1,5})(?:\s*(?:of|\/)\s*\d{1,5})?[\s|–—-]*$/i;

/** A page's lines, each with where it stands and how large its letters are, where the PDF says it. */
export function linesOf({ text, items }: Pick<PdfPage, 'text' | 'items'>): PageLine[] {
  const texts = text.split('\n');
  const longest = texts.map(() => ({ letters: 0, at: 0, size: 0 }));
  let from = 0;
  let line = 0;
  for (const { str, y, h } of items) {
    const found = text.indexOf(str, from);
    if (found < 0) continue;
    line += text.slice(from, found).split('\n').length - 1;
    from = found + str.length;
    const letters = str.trim().length;
    if (letters > longest[line]!.letters) longest[line] = { letters, at: y + h, size: h };
  }
  return texts.map((one, index) => {
    const { letters, at, size } = longest[index]!;
    return { text: one, ...(letters > 0 ? { at, size } : {}) };
  });
}

const inOneText = (lines: readonly PageLine[]) => lines.map(({ text }) => text).join('\n');

/** What stands highest or lowest on a page, when it stands apart from the text. */
interface Edge {
  lines: PageLine[];
  text: string;
  at: number;
}
type Side = 'top' | 'bottom';
const SIDES: readonly Side[] = ['top', 'bottom'];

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
      lines = this.text.lines(page).then((all) => all.filter(({ text }) => text.trim() !== ''));
      this.read.set(page, lines);
    }
    return lines;
  }

  private ownText(page: number): Promise<PageLine[]> {
    let own = this.own.get(page);
    if (!own) this.own.set(page, (own = this.withoutPrinted(page)));
    return own;
  }

  /** A page's lines without its number and its running head, where those are surely such. */
  private async withoutPrinted(page: number): Promise<PageLine[]> {
    const from = Math.max(1, page - NEAR);
    const to = Math.min(this.text.pageCount, page + NEAR);
    const numbers = Array.from({ length: to - from + 1 }, (_none, index) => from + index);
    const pages = await Promise.all(numbers.map((number) => this.lines(number)));
    const usual = usualDistance(pages);
    const edges = pages.map((lines) => ({
      top: edgeOf(lines, 'top', usual),
      bottom: edgeOf(lines, 'bottom', usual),
    }));
    const here = numbers.indexOf(page);
    const others = edges.flatMap((edge, index) =>
      index === here ? [] : [{ edge, further: numbers[index]! - page }],
    );
    const around = new Set<PageLine>();
    for (const side of SIDES) {
      const edge = edges[here]![side];
      if (!edge) continue;
      const isNumber = isPageNumber(edges[here]!, side, others);
      if (isNumber || isRunningHead(edge, side, others)) {
        for (const line of edge.lines) around.add(line);
      }
    }
    return pages[here]!.filter((line) => !around.has(line));
  }
}

/** The distance between a line and the next that most lines of these pages have. */
function usualDistance(pages: readonly PageLine[][]): number {
  const counts = new Map<number, number>();
  for (const lines of pages) {
    for (const [index, { at }] of lines.entries()) {
      const next = lines[index + 1]?.at;
      if (at === undefined || next === undefined || next - at <= SAME_HEIGHT) continue;
      const distance = Math.round(next - at);
      counts.set(distance, (counts.get(distance) ?? 0) + 1);
    }
  }
  return [...counts].sort(([a, m], [b, n]) => n - m || b - a)[0]?.[0] ?? Infinity;
}

/** What is at a page's very edge, when it stands apart; nothing where the PDF tells no heights. */
function edgeOf(lines: readonly PageLine[], side: Side, usual: number): Edge | undefined {
  if (lines.some(({ at }) => at === undefined)) return undefined;
  const heights = lines.map(({ at }) => at!);
  const at = side === 'top' ? Math.min(...heights) : Math.max(...heights);
  const isAtIt = (height: number) => Math.abs(height - at) <= SAME_HEIGHT;
  const toText = Math.min(
    ...heights.filter((one) => !isAtIt(one)).map((one) => Math.abs(one - at)),
  );
  if (!Number.isFinite(toText) || toText < usual * APART) return undefined;
  const its = lines.filter((line) => isAtIt(line.at!));
  return { lines: its, text: its.map(({ text }) => text).join(' '), at };
}

type Edges = Record<Side, Edge | undefined>;
type OtherPage = { edge: Edges; further: number };

const numbersIn = (text: string): number[] => (text.match(/\d+/g) ?? []).map(Number);

/** Another page's same edge, as far as it is at the same height. */
const sameEdge = ({ edge }: OtherPage, side: Side, at: number): Edge | undefined => {
  const there = edge[side];
  return there && Math.abs(there.at - at) <= SAME_HEIGHT ? there : undefined;
};

/**
 * A number alone that counts with the pages: at the same place another page has the one that is as
 * many further. A page has one: with another that counts at its other edge, neither is surely it.
 */
function isPageNumber(edges: Edges, side: Side, others: readonly OtherPage[]): boolean {
  const numberOf = (edge: Edge | undefined) => PAGE_NUMBER.exec(edge?.text ?? '')?.[1];
  const edge = edges[side]!;
  const number = numberOf(edge);
  if (number === undefined) return false;
  const beyond = side === 'top' ? 'bottom' : 'top';
  const counts = (at: Side, one: number) =>
    others.some((other) => {
      const there = sameEdge(other, at, edges[at]!.at);
      return numbersIn(there?.text ?? '').includes(one + other.further);
    });
  if (numbersIn(edges[beyond]?.text ?? '').some((one) => counts(beyond, one))) return false;
  return others.some(
    (other) => numberOf(sameEdge(other, side, edge.at)) === `${Number(number) + other.further}`,
  );
}

/**
 * The same words at the same height on two other pages at least, where any number in them is the
 * same as well, or counts with the pages.
 */
function isRunningHead(edge: Edge, side: Side, others: readonly OtherPage[]): boolean {
  const lettersIn = (text: string) => lettersOf(text).replace(/\d+/g, '');
  const letters = lettersIn(edge.text);
  if (letters.length < 3) return false;
  const numbers = numbersIn(edge.text);
  const like = others.filter((other) => {
    const there = sameEdge(other, side, edge.at);
    if (!there || lettersIn(there.text) !== letters) return false;
    const theirs = numbersIn(there.text);
    return (
      theirs.length === numbers.length &&
      theirs.every((one, index) => [0, other.further].includes(one - numbers[index]!))
    );
  });
  return like.length > 1;
}
