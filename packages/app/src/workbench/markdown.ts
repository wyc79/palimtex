/**
 * What an agent writes, as elements: the Markdown models use in a chat (paragraphs, lists,
 * headings, code, tables, emphasis, links) and the review's ids (C004, REV-012), which open
 * their place in the paper. Nothing in the text becomes HTML, and images are not loaded.
 * LaTeX in it stays as written.
 */
import { withShownNames } from '@palimtex/core/browser';
import { REVIEW_IDS } from '../shared/agent.js';
import { h } from './dom.js';

export type Inline =
  | { kind: 'text' | 'code'; text: string }
  | { kind: 'strong' | 'em'; children: Inline[] }
  | { kind: 'link'; href: string; children: Inline[] }
  /** A comment or suggestion of the review. */
  | { kind: 'item'; id: string };

export type Block =
  | { kind: 'paragraph' | 'heading'; children: Inline[] }
  | { kind: 'code'; text: string }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'list'; start?: number; items: Block[][] }
  | { kind: 'table'; rows: Inline[][][] };

/** How lines are recognised, here and in markdown-structure.ts. */
export const FENCE = /^\s*(`{3,}(?!.*`)|~{3,})/; // ```code``` in one line is words in code
export const ITEM = /^(\s*)(?:[-*+]|(\d{1,9})[.)])\s+(.*)$/;
export const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

export function parseMarkdown(text: string): Block[] {
  return parseBlocks(text.split(/\r\n|\n|\r/));
}

function parseBlocks(lines: readonly string[]): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const endParagraph = () => {
    const text = paragraph.join('\n').trim();
    if (text) blocks.push({ kind: 'paragraph', children: parseInline(text) });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = FENCE.exec(line)?.[1];
    if (fence) {
      endParagraph();
      const code: string[] = [];
      while (++i < lines.length && !lines[i]!.trim().startsWith(fence)) code.push(lines[i]!);
      blocks.push({ kind: 'code', text: code.join('\n') });
      continue;
    }
    if (!line.trim()) {
      endParagraph();
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*$/.exec(line);
    if (heading) {
      endParagraph();
      blocks.push({ kind: 'heading', children: parseInline(heading[1]!) });
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      endParagraph(); // a rule: the space between paragraphs says as much
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      endParagraph();
      const quoted: string[] = [];
      for (; i < lines.length && /^\s{0,3}>/.test(lines[i]!); i++)
        quoted.push(lines[i]!.replace(/^\s{0,3}>\s?/, ''));
      i--;
      blocks.push({ kind: 'quote', blocks: parseBlocks(quoted) });
      continue;
    }
    if (line.includes('|') && TABLE_RULE.test(lines[i + 1] ?? '') && lines[i + 1]!.includes('-')) {
      endParagraph();
      const rows = [cells(line)];
      for (i += 2; i < lines.length && lines[i]!.includes('|'); i++) rows.push(cells(lines[i]!));
      i--;
      blocks.push({ kind: 'table', rows });
      continue;
    }
    const item = ITEM.exec(line);
    // A number in the middle of a paragraph ("in\n1998. The") does not start a list.
    if (item && (paragraph.length === 0 || item[2] === undefined || item[2] === '1')) {
      endParagraph();
      const taken = listFrom(lines, i, item);
      blocks.push(taken.list);
      i = taken.last;
      continue;
    }
    paragraph.push(line);
  }
  endParagraph();
  return blocks;
}

/** A list and what is indented under its items. */
function listFrom(
  lines: readonly string[],
  first: number,
  opening: RegExpExecArray,
): { list: Block; last: number } {
  const indent = opening[1]!.length;
  const ordered = opening[2] !== undefined;
  const items: string[][] = [];
  let last = first;
  for (let i = first; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) {
      // A blank line belongs to the list only when the list goes on after it.
      const next = lines.slice(i).find((later) => later.trim());
      const nextIndent = next ? next.length - next.trimStart().length : -1;
      const nextItem = next ? ITEM.exec(next) : null;
      const goesOn =
        nextIndent > indent ||
        (nextItem?.[1]!.length === indent && (nextItem[2] !== undefined) === ordered);
      if (!goesOn) break;
      items.at(-1)!.push('');
      continue;
    }
    const item = ITEM.exec(line);
    if (item && item[1]!.length <= indent + 1) {
      if (item[1]!.length < indent || (item[2] !== undefined) !== ordered) break;
      items.push([item[3]!]);
    } else {
      items.at(-1)!.push(line.slice(Math.min(line.length - line.trimStart().length, indent + 2)));
    }
    last = i;
  }
  return {
    list: {
      kind: 'list',
      ...(ordered ? { start: Number(opening[2]) } : {}),
      items: items.map((item) => parseBlocks(item)),
    },
    last,
  };
}

const cells = (line: string) =>
  splitCells(line).map(({ from, to }) => parseInline(cellText(line.slice(from, to))));

/** Where each cell of a table's line is, without the space around it. */
export function splitCells(line: string): { from: number; to: number }[] {
  const start = /^\s*\|?/.exec(line)![0].length;
  const end = Math.max(start, line.length - /(?:(?<!\\)\|)?\s*$/.exec(line)![0].length);
  const found: { from: number; to: number }[] = [];
  let from = start;
  for (const part of line.slice(start, end).split(/(?<!\\)\|/)) {
    const before = part.length - part.trimStart().length;
    found.push({ from: from + before, to: from + Math.max(before, part.trimEnd().length) });
    from += part.length + 1;
  }
  return found;
}

/** A cell as it reads: `\|` is a bar in it. */
export const cellText = (cell: string) => cell.replace(/\\\|/g, '|');

/** What opens in Review when it is clicked. */
const REVIEW_ITEM = `${REVIEW_IDS.comment.source}|${REVIEW_IDS.suggestion.source}`;
const ONLY_ITEM = new RegExp(`^(?:${REVIEW_ITEM})$`);
const INLINE = new RegExp(
  [
    /(?<ticks>`+)(?<code>.+?)\k<ticks>(?!`)/.source,
    /!?\[(?<label>[^\]\n]+)\]\((?<href>https?:\/\/[^\s)]+)\)/.source,
    /(?<url>https?:\/\/[^\s<>()[\]{}"']+[^\s<>()[\]{}"'.,;:!?])/.source,
    /\*\*(?<strong>(?=\S).+?(?<=\S))\*\*/.source,
    /(?<![\w*\\])\*(?<em>(?=[^\s*]).*?(?<=[^\s*]))\*(?![\w*])/.source,
    /(?<![\w\\])_(?<under>(?=[^\s_]).*?(?<=[^\s_]))_(?!\w)/.source,
    `(?<![\\w-])(?<item>${REVIEW_ITEM})(?![\\w-])`,
  ].join('|'),
  'gs',
);

/** `notReal`: the review's ids that name nothing, as plain words (KF D113). */
export function parseInline(text: string, notReal?: ReadonlySet<string>): Inline[] {
  const parts: Inline[] = [];
  const plain = (words: string) => {
    if (words) parts.push({ kind: 'text', text: words });
  };
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    const { code, label, href, url, strong, em, under, item } = match.groups!;
    plain(text.slice(at, match.index));
    at = match.index + match[0].length;
    const emphasised = em ?? under;
    // A number alone in backticks, as models write them, is as good as one without.
    if (code !== undefined && ONLY_ITEM.test(code.trim()))
      parts.push({ kind: 'item', id: code.trim() });
    else if (code !== undefined) parts.push({ kind: 'code', text: code.trim() || code });
    else if (href) parts.push({ kind: 'link', href, children: parseInline(label!) });
    else if (url) parts.push({ kind: 'link', href: url, children: [{ kind: 'text', text: url }] });
    else if (strong) parts.push({ kind: 'strong', children: parseInline(strong) });
    else if (emphasised) parts.push({ kind: 'em', children: parseInline(emphasised) });
    else if (item) parts.push({ kind: 'item', id: item });
  }
  plain(text.slice(at));
  return notReal ? asWords(parts, notReal) : parts;
}

function asWords(parts: readonly Inline[], notReal: ReadonlySet<string>): Inline[] {
  return parts.map((part) =>
    part.kind === 'item' && notReal.has(part.id)
      ? { kind: 'text', text: part.id }
      : 'children' in part
        ? { ...part, children: asWords(part.children, notReal) }
        : part,
  );
}

function blockAsWords(block: Block, notReal: ReadonlySet<string>): Block {
  switch (block.kind) {
    case 'paragraph':
    case 'heading':
      return { ...block, children: asWords(block.children, notReal) };
    case 'quote':
      return { ...block, blocks: block.blocks.map((inner) => blockAsWords(inner, notReal)) };
    case 'list':
      return {
        ...block,
        items: block.items.map((item) => item.map((inner) => blockAsWords(inner, notReal))),
      };
    case 'table':
      return {
        ...block,
        rows: block.rows.map((row) => row.map((cell) => asWords(cell, notReal))),
      };
    case 'code':
      return block;
  }
}

// ---------------------------------------------------------------------------------------------

/** What a click on a review id does. */
export type ShowItem = (id: string) => void;

/** What things are called on screen, by number: `Ann · 12`. */
export type ShownByNumber = Readonly<Record<string, string>>;

export function renderMarkdown(
  text: string,
  showItem: ShowItem,
  shown: ShownByNumber = {},
  notReal?: ReadonlySet<string>,
): HTMLElement[] {
  return parseMarkdown(text).map((block) =>
    renderBlock(notReal ? blockAsWords(block, notReal) : block, showItem, shown),
  );
}

export function renderInline(
  parts: readonly Inline[],
  showItem: ShowItem,
  shown: ShownByNumber = {},
): (Node | string)[] {
  return parts.map((part) => {
    switch (part.kind) {
      case 'text':
        return withShownNames(part.text, shown);
      case 'code':
        // Not one that Review shows, but a PDF, a round …: `BLD-000042` alone.
        return shown[part.text] ?? h('code', {}, part.text);
      case 'strong':
        return h('strong', {}, renderInline(part.children, showItem, shown));
      case 'em':
        return h('em', {}, renderInline(part.children, showItem, shown));
      case 'link':
        // Opened in the browser (the window opens no pages of its own).
        return h(
          'a',
          { href: part.href, title: part.href, target: '_blank', rel: 'noreferrer' },
          renderInline(part.children, showItem, shown),
        );
      case 'item':
        return h(
          'button',
          {
            class: 'item-link',
            title: `Show ${shown[part.id] ?? part.id} in the paper`,
            onclick: () => showItem(part.id),
          },
          shown[part.id] ?? part.id,
        );
    }
  });
}

function renderBlock(block: Block, showItem: ShowItem, shown: ShownByNumber): HTMLElement {
  const inline = (parts: readonly Inline[]) => renderInline(parts, showItem, shown);
  switch (block.kind) {
    case 'paragraph':
      return h('p', {}, inline(block.children));
    case 'heading':
      return h('p', { class: 'prose-heading' }, inline(block.children));
    case 'code':
      return h('pre', {}, h('code', {}, block.text));
    case 'quote':
      return h(
        'blockquote',
        {},
        block.blocks.map((inner) => renderBlock(inner, showItem, shown)),
      );
    case 'list':
      return h(
        block.start === undefined ? 'ul' : 'ol',
        { ...(block.start === undefined ? {} : { start: String(block.start) }) },
        block.items.map((item) =>
          h(
            'li',
            {},
            item.map((inner) => renderBlock(inner, showItem, shown)),
          ),
        ),
      );
    case 'table':
      return h(
        'div',
        { class: 'prose-table' },
        h(
          'table',
          {},
          block.rows.map((row, index) =>
            h(
              'tr',
              {},
              row.map((cell) => h(index === 0 ? 'th' : 'td', {}, inline(cell))),
            ),
          ),
        ),
      );
  }
}
