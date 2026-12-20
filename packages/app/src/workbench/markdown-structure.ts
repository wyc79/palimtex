/**
 * Where everything in a Markdown note is (no DOM), for showing it formatted while it stays the
 * text of the file (KF D75): each line's kind, the marks that can be hidden, and what is drawn
 * as a picture, a table or a checkbox. Every position is an offset in the note, so the editor
 * changes nothing but how the characters look. An agent's words in the chat are drawn by
 * markdown.ts, which keeps no positions; the two share how lines are recognised.
 */
import { FENCE, ITEM, TABLE_RULE, splitCells } from './markdown.js';

export interface Span {
  from: number;
  to: number;
}

/** What a line is, for its look; `item-more` is a line an item goes on in. */
export type LineKind =
  'heading' | 'code' | 'code-first' | 'code-last' | 'front-matter' | 'quote' | 'item' | 'item-more';

export interface Line {
  /** Where the line starts. */
  at: number;
  kind: LineKind;
  /** A heading's level, how deep an item is (0 is the outermost), or a quote's depth. */
  level: number;
}

export type Style = 'strong' | 'em' | 'strike' | 'code' | 'link' | 'math' | 'number';

/** Characters in a look of their own. */
export interface Styled extends Span {
  style: Style;
  /** Where a link goes, as written. */
  href?: string;
}

/** Characters that only make the look: hidden unless the cursor is in `within`. */
export interface Mark extends Span {
  within: Span;
}

export interface Bullet extends Span {
  /** Set on a to-do item: whether it is done, and where its `x` or space is. */
  task?: { done: boolean; at: number };
}

export interface Picture extends Span {
  src: string;
  alt: string;
  /** Nothing else is on its line. */
  alone: boolean;
}

export interface TableCell extends Span {
  text: string;
}

export interface Table extends Span {
  rows: TableCell[][];
  align: ('left' | 'center' | 'right' | undefined)[];
}

export interface CodeBlock extends Span {
  language: string;
}

export interface MarkdownStructure {
  lines: Line[];
  styled: Styled[];
  marks: Mark[];
  bullets: Bullet[];
  pictures: Picture[];
  tables: Table[];
  codeBlocks: CodeBlock[];
  /** Lines that are a rule across the page. */
  rules: Span[];
}

interface SourceLine extends Span {
  text: string;
}

const HEADING = /^( {0,3}#{1,6})(?:[ \t]+|$)/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
const TASK = /^\[([ xX])\](?=\s|$)/;

export function markdownStructure(text: string): MarkdownStructure {
  const found: MarkdownStructure = {
    lines: [],
    styled: [],
    marks: [],
    bullets: [],
    pictures: [],
    tables: [],
    codeBlocks: [],
    rules: [],
  };
  const lines = linesOf(text);
  const first = frontMatter(lines, found);
  new Reader(text, lines, found).read(first);
  return found;
}

function linesOf(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let from = 0;
  for (const line of text.split('\n')) {
    lines.push({ from, to: from + line.length, text: line });
    from += line.length + 1;
  }
  return lines;
}

/** A `---` block at the very start (title, date, tags): shown as written. */
function frontMatter(lines: readonly SourceLine[], found: MarkdownStructure): number {
  if (lines[0]?.text.trimEnd() !== '---') return 0;
  const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(line.text));
  // Without a key in it, it is a rule and the text after it.
  if (end < 1 || !lines.slice(1, end).some((line) => /^[\w-]+\s*:/.test(line.text))) return 0;
  for (const line of lines.slice(0, end + 1))
    found.lines.push({ at: line.from, kind: 'front-matter', level: 0 });
  return end + 1;
}

class Reader {
  /** How far each list item around the line is indented, outermost first. */
  private readonly items: number[] = [];

  constructor(
    private readonly text: string,
    private readonly lines: readonly SourceLine[],
    private readonly found: MarkdownStructure,
  ) {}

  read(first: number): void {
    // The paragraph being read; emphasis may go on over its line ends.
    let paragraph: Span | undefined;
    const endParagraph = () => {
      if (paragraph) this.inline(paragraph);
      paragraph = undefined;
    };
    for (let i = first; i < this.lines.length; i++) {
      const line = this.lines[i]!;
      if (!line.text.trim()) {
        endParagraph();
        continue;
      }
      let at = this.quoted(line);
      const isQuoted = at > 0;
      let rest = line.text.slice(at);
      const item = ITEM.exec(rest);
      const isRule = RULE.test(rest);
      if (item && !isRule && this.startsItem(item, paragraph !== undefined)) {
        endParagraph();
        at = this.item(line, at, item);
        rest = line.text.slice(at);
      } else if (this.items.length > 0) {
        const space = /^\s*/.exec(rest)![0];
        // A line that goes on with an item's paragraph belongs to it without an indent too.
        if (!paragraph) this.leaveItems(widthOf(space) - 1);
        if (this.items.length > 0) {
          this.found.lines.push({ at: line.from, kind: 'item-more', level: this.items.length - 1 });
          this.hideStart(line.from + at, line.from + at + space.length);
          at += space.length;
          rest = rest.trimStart();
        }
      }
      const fence = FENCE.exec(rest)?.[1];
      if (fence) {
        endParagraph();
        i = this.code(i, at, fence, isQuoted);
        continue;
      }
      const heading = HEADING.exec(rest);
      if (heading) {
        endParagraph();
        this.heading(line, at, heading);
        continue;
      }
      const under = paragraph && UNDERLINE.exec(rest);
      if (under && paragraph && this.lines[i - 1]!.from === paragraph.from) {
        // A line of = or - under one line of text makes that line a heading.
        const level = under[1]!.startsWith('=') ? 1 : 2;
        const title = this.lines[i - 1]!;
        this.found.lines.push({ at: title.from, kind: 'heading', level });
        this.found.lines.push({ at: line.from, kind: 'heading', level });
        this.found.marks.push({ ...spanOf(line), within: { from: title.from, to: line.to } });
        endParagraph();
        continue;
      }
      if (isRule) {
        endParagraph();
        this.found.rules.push(spanOf(line));
        continue;
      }
      if (!isQuoted && rest.includes('|') && this.isTable(i)) {
        endParagraph();
        i = this.table(i);
        continue;
      }
      const from = line.from + at;
      if (paragraph) paragraph.to = line.to;
      else paragraph = { from, to: line.to };
    }
    endParagraph();
  }

  /** The `>` marks a line starts with; where what is quoted starts. */
  private quoted(line: SourceLine): number {
    let at = 0;
    let depth = 0;
    for (let mark = QUOTE.exec(line.text); mark; mark = QUOTE.exec(line.text.slice(at))) {
      at += mark[0].length;
      depth++;
    }
    if (depth === 0) return 0;
    this.found.lines.push({ at: line.from, kind: 'quote', level: depth });
    this.hideStart(line.from, line.from + at);
    return at;
  }

  /** Back to the items a line indented this far can be in (as markdown.ts: two columns on). */
  private leaveItems(indent: number): void {
    while (this.items.length > 0 && indent <= this.items.at(-1)!) this.items.pop();
  }

  private startsItem(item: RegExpExecArray, inParagraph: boolean): boolean {
    // "in\n1998. The" goes on with the sentence, as in markdown.ts.
    if (inParagraph && item[2] !== undefined && item[2] !== '1' && this.items.length === 0)
      return false;
    // Four spaces and more without a list around it is code in Markdown, not an item.
    return widthOf(item[1]!) < 4 || this.items.length > 0;
  }

  /** A list item's mark; where its text starts. */
  private item(line: SourceLine, start: number, item: RegExpExecArray): number {
    const space = item[1]!;
    const content = item[0].length - item[3]!.length;
    this.leaveItems(widthOf(space) - 1);
    this.items.push(widthOf(space));
    this.found.lines.push({ at: line.from, kind: 'item', level: this.items.length - 1 });
    const from = line.from + start;
    const mark = { from: from + space.length, to: from + content };
    this.hideStart(from, mark.from);
    if (item[2] !== undefined) {
      this.found.styled.push({ ...mark, style: 'number' });
      return start + content;
    }
    const task = TASK.exec(item[3]!);
    if (!task) {
      this.found.bullets.push(mark);
      return start + content;
    }
    const to = Math.min(mark.to + task[0].length + 1, line.to);
    this.found.bullets.push({
      from: mark.from,
      to,
      task: { done: task[1] !== ' ', at: mark.to + 1 },
    });
    return to - line.from;
  }

  private heading(line: SourceLine, at: number, heading: RegExpExecArray): void {
    const level = heading[1]!.trim().length;
    this.found.lines.push({ at: line.from, kind: 'heading', level });
    const from = line.from + at + heading[0].length;
    this.hideStart(line.from + at, from);
    const closing = /[ \t]+#+[ \t]*$/.exec(line.text.slice(from - line.from));
    const to = closing ? from + closing.index : line.to;
    if (closing)
      this.found.marks.push({ from: to, to: line.to, within: { from: to + 1, to: line.to } });
    this.inline({ from, to });
  }

  /** A fenced block from its first line (its text from `at`); the index of its last line. */
  private code(first: number, at: number, fence: string, isQuoted: boolean): number {
    const opening = this.lines[first]!;
    let last = first;
    let closed = false;
    while (!closed && last + 1 < this.lines.length) {
      const next = this.lines[last + 1]!;
      // A quoted block ends with its quote.
      if (isQuoted && !QUOTE.test(next.text)) break;
      const start = isQuoted ? this.quoted(next) : 0;
      last++;
      const code = next.text.slice(start).trim();
      closed = code.startsWith(fence) && /^(`+|~+)$/.test(code);
    }
    for (let i = first; i <= last; i++) {
      const kind = i === first ? 'code-first' : i === last ? 'code-last' : 'code';
      this.found.lines.push({ at: this.lines[i]!.from, kind, level: 0 });
    }
    const block = { from: opening.from, to: this.lines[last]!.to };
    const words = opening.text.slice(at).trim().slice(fence.length).trim();
    this.found.codeBlocks.push({ ...block, language: words.split(/\s/)[0] ?? '' });
    this.found.marks.push({ from: opening.from + at, to: opening.to, within: block });
    if (closed) this.found.marks.push({ ...spanOf(this.lines[last]!), within: block });
    return last;
  }

  private isTable(index: number): boolean {
    const under = this.lines[index + 1]?.text ?? '';
    return under.includes('-') && TABLE_RULE.test(under);
  }

  private table(first: number): number {
    const row = (line: SourceLine): TableCell[] =>
      splitCells(line.text).map(({ from, to }) => ({
        from: line.from + from,
        to: line.from + to,
        text: line.text.slice(from, to),
      }));
    const header = this.lines[first]!;
    const rows = [row(header)];
    const align = splitCells(this.lines[first + 1]!.text).map(({ from, to }) => {
      const rule = this.lines[first + 1]!.text.slice(from, to);
      const [left, right] = [rule.startsWith(':'), rule.endsWith(':')];
      return left && right ? 'center' : right ? 'right' : left ? 'left' : undefined;
    });
    let last = first + 1;
    while (this.lines[last + 1]?.text.includes('|')) rows.push(row(this.lines[++last]!));
    this.found.tables.push({ from: header.from, to: this.lines[last]!.to, rows, align });
    return last;
  }

  /** Marks at a line's start stay hidden while its text is typed, until the cursor goes in them. */
  private hideStart(from: number, to: number): void {
    if (to > from) this.found.marks.push({ from, to, within: { from, to: to - 1 } });
  }

  private inline(span: Span): void {
    readInline(this.text.slice(span.from, span.to), span.from, this.found);
  }
}

/** How wide a line's leading space is, with tabs at every fourth column. */
const widthOf = (space: string) =>
  [...space].reduce((width, c) => (c === '\t' ? width + 4 - (width % 4) : width + 1), 0);
const spanOf = ({ from, to }: Span): Span => ({ from, to });

/** What can stand in a line, in the order it is tried at each place. */
const INLINE = new RegExp(
  [
    /\\[\\`*_{}[\]()#+\-.!~|>$]/.source, // an escaped character is only itself
    /(?<ticks>`+)(?<code>[^`]|[^`].*?[^`])\k<ticks>(?!`)/.source,
    /(?<math>\$\$[^$]+\$\$|(?<![\\$\w])\$(?=\S)[^$\n]*?(?<=\S)\$(?![\w$]))/.source,
    /!\[(?<alt>[^\]\n]*)\]\((?<src><[^>\n]+>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+"[^"\n]*")?\)/
      .source,
    /\[(?<label>[^\]\n]+)\]\((?<href><[^>\n]+>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+"[^"\n]*")?\)/
      .source,
    /<(?<auto>https?:\/\/[^\s<>]+)>/.source,
    /(?<url>https?:\/\/[^\s<>()[\]{}"']+[^\s<>()[\]{}"'.,;:!?*_~])/.source,
    /\*\*(?<strong>(?=\S)(?:[^*]|\*(?!\*))+?(?<=\S))\*\*(?!\*)/.source,
    /(?<![\w\\])__(?<strongUnder>(?=\S).+?(?<=\S))__(?!\w)/.source,
    /~~(?<strike>(?=\S).+?(?<=\S))~~/.source,
    /(?<![\w*\\])\*(?<em>(?=[^\s*]).*?(?<=[^\s*]))\*(?![\w*])/.source,
    /(?<![\w\\])_(?<under>(?=[^\s_]).*?(?<=[^\s_]))_(?!\w)/.source,
  ].join('|'),
  'gs',
);

function readInline(text: string, offset: number, found: MarkdownStructure): void {
  for (const match of text.matchAll(INLINE)) {
    const groups = match.groups!;
    const from = offset + match.index;
    const to = from + match[0].length;
    const within = { from, to };
    /** Style what is between two marks, and hide them. */
    const between = (style: Style, open: number, close: number, href?: string) => {
      found.styled.push({ from: from + open, to: to - close, style, ...(href ? { href } : {}) });
      if (open > 0) found.marks.push({ from, to: from + open, within });
      if (close > 0) found.marks.push({ from: to - close, to, within });
    };
    if (groups.code !== undefined) between('code', groups.ticks!.length, groups.ticks!.length);
    else if (groups.math !== undefined) between('math', 0, 0);
    else if (groups.src !== undefined) {
      const before = text.lastIndexOf('\n', match.index - 1) + 1;
      const after = text.indexOf('\n', match.index + match[0].length);
      const line = text.slice(before, after < 0 ? undefined : after);
      found.pictures.push({
        from,
        to,
        src: bare(groups.src),
        alt: groups.alt ?? '',
        alone: line.trim() === match[0],
      });
    } else if (groups.label !== undefined) {
      between('link', 1, match[0].length - 1 - groups.label.length, bare(groups.href!));
      readInline(groups.label, from + 1, found);
    } else if (groups.auto !== undefined) between('link', 1, 1, groups.auto);
    else if (groups.url !== undefined) between('link', 0, 0, groups.url);
    else {
      const strong = groups.strong ?? groups.strongUnder;
      const em = groups.em ?? groups.under;
      const inner = strong ?? groups.strike ?? em;
      if (inner === undefined) continue;
      const open = em === undefined ? 2 : 1;
      between(strong ? 'strong' : groups.strike ? 'strike' : 'em', open, open);
      readInline(inner, from + open, found);
    }
  }
}

const bare = (target: string) => target.replace(/^<|>$/g, '');

// ---------------------------------------------------------------------------------------------
// Where links go

export type LinkTarget =
  | { kind: 'web'; url: string }
  /** A file of the paper's folder, relative to it. */
  | { kind: 'file'; path: string; heading?: string }
  /** A heading of the note itself. */
  | { kind: 'heading'; heading: string };

/** Where a link of a note (its path in the folder) goes; undefined outside the folder. */
export function linkTarget(note: string, href: string): LinkTarget | undefined {
  if (/^https?:\/\//i.test(href)) return { kind: 'web', url: href };
  if (/^[a-z][a-z\d+.-]*:/i.test(href)) return undefined;
  const [target = '', heading] = decoded(href).split('#');
  if (!target) return heading ? { kind: 'heading', heading } : undefined;
  const parts = target.startsWith('/') ? [] : note.split('/').slice(0, -1);
  for (const part of target.split('/')) {
    if (part === '..') {
      if (parts.pop() === undefined) return undefined;
    } else if (part && part !== '.') parts.push(part);
  }
  if (parts.length === 0) return undefined;
  return { kind: 'file', path: parts.join('/'), ...(heading ? { heading } : {}) };
}

function decoded(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

/** A heading's name in a link, as GitHub and Typora write it. */
export function headingSlug(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}
