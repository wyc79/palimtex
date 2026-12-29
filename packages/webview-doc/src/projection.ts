import type { Mark, Node as PMNode } from 'prosemirror-model';
import {
  type Block,
  type InlineToken,
  type SourceOp,
  type SourceOpKind,
  findBalanced,
  findIncludeGraphics,
  makeOp,
  partition,
  tokenizeInline,
} from '@palimtex/core/browser';
import { extractBalancedCommandArg, extractBalancedCommandArgSpan } from './preview.js';
import { palimtexSchema } from './schema.js';

export interface ProjectedBlockEntry {
  blockId: string;
  block: Block;
  contentFrom: number;
  contentTo: number;
  trailingEol: string;
  initialJson: string;
  initialSerialized: string;
  offsetMap: number[];
  /**
   * Whether `initialSerialized` is the source itself. Nested or neighbouring formatting the
   * editor holds in its own order is not: an edit there is checked before it is sent (KF-D77).
   */
  exact: boolean;
  /** A caption's whole `\caption{…}` in the source; its content is the words in it. */
  command?: { from: number; to: number };
  /** Shown as a person wrote it, not as the file reads (`KeptBlock`). */
  isKept?: true;
}

/**
 * A block of the page kept as a person wrote it where the file, read anew, would not show it so: a
 * paragraph with no words yet, or words that are LaTeX only half written (KF-D137).
 */
export interface KeptBlock {
  /** Its place in the source, which has its words there; all of a blank one's, or none. */
  at: number;
  to: number;
  node: PMNode;
}

/** The caption block drawn under a figure or table, when its words can be (no comment in them). */
export const captionBlockId = (blockId: string): string => `${blockId}-cap`;

export interface ProjectionResult {
  source: string;
  doc: PMNode;
  blocks: Block[];
  entries: ProjectedBlockEntry[];
  entryById: Map<string, ProjectedBlockEntry>;
  isEmptyPlaceholder: boolean;
}

const MATH_ENVS = new Set([
  'equation',
  'equation*',
  'align',
  'align*',
  'gather',
  'gather*',
  'multline',
  'multline*',
  'displaymath',
]);

export const TABLE_ENVS = new Set([
  'table',
  'table*',
  'sidewaystable',
  'tabular',
  'tabular*',
  'tabularx',
  'tabulary',
  'longtable',
]);

const FIGURE_RAW_ENVS = new Set(['figure', 'figure*', 'wrapfigure']);

function trimTrailingEol(text: string): { content: string; eol: string } {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) {
    end -= 1;
  }
  return {
    content: text.slice(0, end),
    eol: text.slice(end),
  };
}

/**
 * Normalize soft line breaks inside a plain text run into single spaces while recording
 * the exact mapping from normalized-string indices back to original-string offsets.
 */
function normalizePlainTextWithMap(text: string, origBase: number, offsetMap: number[]): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\r' && text[i + 1] === '\n') {
      offsetMap.push(origBase + i);
      out += ' ';
      i += 2;
      continue;
    }
    if (text[i] === '\n' || text[i] === '\r') {
      offsetMap.push(origBase + i);
      out += ' ';
      i += 1;
      continue;
    }
    offsetMap.push(origBase + i);
    out += text[i]!;
    i += 1;
  }
  return out;
}

function appendVerbatimWithMap(raw: string, origBase: number, offsetMap: number[]): void {
  for (let i = 0; i < raw.length; i++) {
    offsetMap.push(origBase + i);
  }
}

export function inlineTokensToPMNodes(
  text: string,
  origBase: number,
  activeMarks: readonly Mark[],
  offsetMap: number[],
  /** The offsets of the words alone, without the formatting commands around them. */
  wordMap: number[] = [],
): { nodes: PMNode[]; hasComment: boolean } {
  const tokens: InlineToken[] = tokenizeInline(text, 0);
  const nodes: PMNode[] = [];
  let hasComment = false;

  for (const tok of tokens) {
    if (tok.kind === 'comment') {
      hasComment = true;
      continue;
    }
    if (tok.kind === 'text') {
      // A LaTeX tie (~) becomes an atom that renders as a non-breaking space and
      // serializes back to `~`, so the source stays lossless.
      const pushText = (segment: string, segFrom: number) => {
        const at = offsetMap.length;
        const normalized = normalizePlainTextWithMap(segment, origBase + segFrom, offsetMap);
        wordMap.push(...offsetMap.slice(at));
        if (normalized.length > 0) {
          nodes.push(palimtexSchema.text(normalized, activeMarks));
        }
      };
      let start = 0;
      for (let i = 0; i < tok.raw.length; i++) {
        if (tok.raw[i] !== '~') continue;
        if (i > start) pushText(tok.raw.slice(start, i), tok.from + start);
        appendVerbatimWithMap('~', origBase + tok.from + i, offsetMap);
        wordMap.push(origBase + tok.from + i);
        nodes.push(palimtexSchema.nodes.escape_char.create({ raw: '~' }, undefined, activeMarks));
        start = i + 1;
      }
      if (start < tok.raw.length) pushText(tok.raw.slice(start), tok.from + start);
      continue;
    }
    if (tok.kind === 'format') {
      const cmd = tok.meta?.command ?? 'emph';
      const innerFrom = tok.meta?.innerFrom;
      const innerTo = tok.meta?.innerTo;
      if (innerFrom === undefined || innerTo === undefined) {
        appendVerbatimWithMap(tok.raw, origBase + tok.from, offsetMap);
        appendVerbatimWithMap(tok.raw, origBase + tok.from, wordMap);
        nodes.push(
          palimtexSchema.nodes.protected_macro.create(
            { raw: tok.raw, command: cmd },
            undefined,
            activeMarks,
          ),
        );
        continue;
      }
      const mark =
        cmd === 'textbf'
          ? palimtexSchema.marks.bold.create()
          : cmd === 'underline'
            ? palimtexSchema.marks.underline.create()
            : palimtexSchema.marks.italic.create({ cmd });
      const nextMarks = mark.addToSet(activeMarks);

      // Map prefix `\textbf{` and suffix `}` lengths around inner offsets
      const openLen = innerFrom - tok.from;
      const closeLen = tok.to - innerTo;
      for (let k = 0; k < openLen; k++) {
        // Wrapper chars occupy serialized positions in serializeInlineNodes; track start anchor.
        offsetMap.push(origBase + tok.from + k);
      }
      const innerText = text.slice(innerFrom, innerTo);
      const innerRes = inlineTokensToPMNodes(
        innerText,
        origBase + innerFrom,
        nextMarks,
        offsetMap,
        wordMap,
      );
      if (innerRes.hasComment) hasComment = true;
      for (let k = 0; k < closeLen; k++) {
        offsetMap.push(origBase + innerTo + k);
      }
      nodes.push(...innerRes.nodes);
      continue;
    }

    appendVerbatimWithMap(tok.raw, origBase + tok.from, offsetMap);
    appendVerbatimWithMap(tok.raw, origBase + tok.from, wordMap);

    if (tok.kind === 'math') {
      nodes.push(palimtexSchema.nodes.inline_math.create({ raw: tok.raw }, undefined, activeMarks));
    } else if (tok.kind === 'cite') {
      nodes.push(
        palimtexSchema.nodes.citation_chip.create(
          { raw: tok.raw, keys: tok.meta?.keys ?? [] },
          undefined,
          activeMarks,
        ),
      );
    } else if (tok.kind === 'ref') {
      nodes.push(
        palimtexSchema.nodes.ref_chip.create(
          { raw: tok.raw, target: tok.meta?.target ?? '' },
          undefined,
          activeMarks,
        ),
      );
    } else if (tok.kind === 'label') {
      nodes.push(
        palimtexSchema.nodes.label_chip.create(
          { raw: tok.raw, target: tok.meta?.target ?? '' },
          undefined,
          activeMarks,
        ),
      );
    } else if (tok.kind === 'escape') {
      nodes.push(palimtexSchema.nodes.escape_char.create({ raw: tok.raw }, undefined, activeMarks));
    } else {
      nodes.push(
        palimtexSchema.nodes.protected_macro.create(
          { raw: tok.raw, command: tok.meta?.command ?? '' },
          undefined,
          activeMarks,
        ),
      );
    }
  }

  return { nodes, hasComment };
}

interface ProjectedWords {
  nodes: PMNode[];
  /** The source offset of every character of the words as the editor writes them back. */
  offsetMap: number[];
  exact: boolean;
}

/** The words of a paragraph, heading, caption or list item; null when they hold a comment. */
function projectWords(text: string, origBase: number): ProjectedWords | null {
  const offsetMap: number[] = [];
  const wordMap: number[] = [];
  const { nodes, hasComment } = inlineTokensToPMNodes(text, origBase, [], offsetMap, wordMap);
  if (hasComment) return null;
  const written = palimtexSchema.nodes.paragraph.create(null, nodes);
  if (serializeInlineNodes(written) === text.replace(/\r\n|\n|\r/g, ' ')) {
    return { nodes, offsetMap, exact: true };
  }
  // Formatting commands written in another order than the source's stand where the words before
  // them end; a command that opens stands after the braces that close there.
  const aligned: number[] = [];
  let word = 0;
  let end = origBase;
  let closed = 0;
  serializeInlineNodes(written, (chunk, kind) => {
    if (kind === 'word') {
      for (let i = 0; i < chunk.length; i++) aligned.push(wordMap[word + i]!);
      word += chunk.length;
      const last = wordMap[word - 1]!;
      end = last + (text.startsWith('\r\n', last - origBase) ? 2 : 1);
      closed = 0;
      return;
    }
    if (kind === 'close') closed += 1;
    let at = end;
    if (kind === 'open') {
      for (let i = 0; i < closed && text[at - origBase] === '}'; i++) at += 1;
    }
    for (let i = 0; i < chunk.length; i++) aligned.push(at);
  });
  return { nodes, offsetMap: aligned, exact: false };
}

interface ProjectedBlock {
  node: PMNode;
  offsetMap: number[];
  exact: boolean;
}

function projectHeading(block: Block, blockId: string): ProjectedBlock | null {
  if (block.meta.malformed) return null;
  const { content } = trimTrailingEol(block.raw);
  const m = content.match(
    /^\s*\\(part|chapter|section|subsection|subsubsection|paragraph)(\*)?\s*\{/,
  );
  if (!m) return null;
  const openBraceIdx = content.indexOf('{', m[0].length - 1);
  const closeBraceIdx = findBalanced(content, openBraceIdx, '{', '}');
  if (closeBraceIdx === -1) return null;
  // A label on the heading's own line stays in the source, not in the words (KF-D57).
  const tail = content.slice(closeBraceIdx + 1);
  if (!/^(?:\s*\\label\s*\{[^{}%]*\})?$/.test(tail)) return null;

  const inner = content.slice(openBraceIdx + 1, closeBraceIdx);
  // Written back without the spaces a heading may have before its command or its brace.
  const offsetMap: number[] = [];
  const spaces = openBraceIdx + 1 - `\\${m[1]}${m[2] ?? ''}{`.length;
  appendVerbatimWithMap(content.slice(spaces, openBraceIdx + 1), block.from + spaces, offsetMap);
  const words = projectWords(inner, block.from + openBraceIdx + 1);
  if (!words) return null;
  offsetMap.push(...words.offsetMap);
  appendVerbatimWithMap(content.slice(closeBraceIdx), block.from + closeBraceIdx, offsetMap);

  const node = palimtexSchema.nodes.heading.create(
    {
      level: block.meta.level ?? 1,
      latexCmd: block.meta.latexCmd ?? 'section',
      starred: Boolean(block.meta.starred),
      tail,
      blockId,
      sourceFrom: block.from,
      sourceTo: block.from + content.length,
    },
    words.nodes,
  );
  return { node, offsetMap, exact: words.exact && spaces === 0 };
}

/** Spacing and size commands that may stand between `\begin{itemize}` and the first item. */
const LIST_SETUP_RE =
  /^\s*(?:\\(?:setlength|addtolength)\s*(?:\{\s*\\[A-Za-z]+\s*\}|\\[A-Za-z]+)\s*\{[^{}]*\}|\\(?:itemsep|parskip|parsep|topsep)\s*=?\s*-?[\d.]+\s*[a-z]{2}|\\(?:small|footnotesize|raggedright)(?![A-Za-z]))/;

/** Where each `\item` of a list body starts, or null when one sits inside a group. */
function itemOffsets(body: string): number[] | null {
  const starts: number[] = [];
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    else if (ch === '\\') {
      if (/^\\item(?![A-Za-z])/.test(body.slice(i, i + 6))) {
        if (depth !== 0) return null;
        starts.push(i);
      }
      i += 1;
    }
  }
  return starts;
}

/**
 * A list as its items, each with the source before its words (`lead`: the line break, the
 * indentation, `\item` and its label), so that writing the node back gives the same source
 * and every character typed lands where it was typed (KF-D77).
 */
function projectList(block: Block, blockId: string): ProjectedBlock | null {
  if (block.meta.malformed) return null;
  const envName = block.meta.envName;
  if (envName !== 'itemize' && envName !== 'enumerate' && envName !== 'description') return null;

  const { content } = trimTrailingEol(block.raw);
  const beginMatch = content.match(new RegExp(`^\\s*\\\\begin\\s*\\{${envName}\\}`));
  const endMatch = content.match(new RegExp(`\\s*\\\\end\\s*\\{${envName}\\}\\s*$`));
  if (!beginMatch || !endMatch) return null;

  let openEnd = beginMatch[0].length;
  const optionsAt = /^\s*\[/.exec(content.slice(openEnd));
  if (optionsAt) {
    const close = findBalanced(content, openEnd + optionsAt[0].length - 1, '[', ']');
    if (close === -1) return null;
    openEnd = close + 1;
  }
  for (;;) {
    const setup = LIST_SETUP_RE.exec(content.slice(openEnd));
    if (!setup) break;
    openEnd += setup[0].length;
  }

  const bodyEnd = content.length - endMatch[0].length;
  if (bodyEnd < openEnd) return null;
  const body = content.slice(openEnd, bodyEnd);
  if (/\\begin\s*\{/.test(body)) return null;
  const starts = itemOffsets(body);
  if (!starts || starts.length === 0 || body.slice(0, starts[0]).trim().length > 0) return null;

  const offsetMap: number[] = [];
  appendVerbatimWithMap(content.slice(0, openEnd), block.from, offsetMap);
  const listItems: PMNode[] = [];
  let exact = true;
  let leadFrom = 0;
  for (let i = 0; i < starts.length; i++) {
    const itemEnd = starts[i + 1] ?? body.length;
    let textFrom = starts[i]! + '\\item'.length;
    let label: string | null = null;
    const labelAt = /^\s*\[/.exec(body.slice(textFrom, itemEnd));
    if (labelAt) {
      const open = textFrom + labelAt[0].length - 1;
      const close = findBalanced(body, open, '[', ']');
      if (close === -1 || close >= itemEnd) return null;
      label = body.slice(open + 1, close);
      textFrom = close + 1;
    }
    const rest = body.slice(textFrom, itemEnd);
    const text = rest.trim();
    // An empty item keeps the space after it for the item that follows.
    if (text.length > 0) textFrom += rest.length - rest.trimStart().length;

    const lead = body.slice(leadFrom, textFrom);
    appendVerbatimWithMap(lead, block.from + openEnd + leadFrom, offsetMap);
    const words = projectWords(text, block.from + openEnd + textFrom);
    if (!words) return null;
    offsetMap.push(...words.offsetMap);
    exact = exact && words.exact;
    leadFrom = textFrom + text.length;
    listItems.push(
      palimtexSchema.nodes.list_item.create({ lead, label }, [
        palimtexSchema.nodes.paragraph.create({ blockId: `${blockId}-li-${i}` }, words.nodes),
      ]),
    );
  }
  const closeFrom = openEnd + leadFrom;
  appendVerbatimWithMap(content.slice(closeFrom), block.from + closeFrom, offsetMap);

  const listType =
    envName === 'enumerate' ? palimtexSchema.nodes.ordered_list : palimtexSchema.nodes.bullet_list;
  const node = listType.create(
    {
      blockId,
      env: envName,
      open: content.slice(0, openEnd),
      close: content.slice(closeFrom),
      sourceFrom: block.from,
      sourceTo: block.from + content.length,
    },
    listItems,
  );
  return { node, offsetMap, exact };
}

function projectFigure(block: Block, blockId: string): PMNode | null {
  if (
    block.meta.malformed ||
    (block.meta.envName !== 'figure' && block.meta.envName !== 'figure*')
  ) {
    return null;
  }
  const { content } = trimTrailingEol(block.raw);
  // One image the card can rewrite: a starred (clipping) image stays raw LaTeX.
  const graphics = findIncludeGraphics(content);
  if (graphics.length !== 1 || graphics[0]!.starred) return null;

  const gfx = graphics[0]!;
  const placementMatch = content.match(/\\begin\{figure\*?\}\s*\[([^\]]*)\]/);
  const placement = placementMatch?.[1]?.trim() ?? 't';
  const widthMatch = (gfx.options ?? '').match(/width\s*=\s*([^,\]]+)/);
  const width = widthMatch?.[1]?.trim() ?? '\\linewidth';
  const imageRelPath = gfx.path;

  const caption = extractBalancedCommandArg(content, 'caption') ?? '';
  const label = extractBalancedCommandArg(content, 'label') ?? '';

  return palimtexSchema.nodes.figure_block.create({
    blockId,
    imageRelPath,
    stagedAssetId: null,
    width,
    placement,
    caption,
    label,
    rawLatex: content,
    sourceFrom: block.from,
    sourceTo: block.from + content.length,
  });
}

function rawPreviewKind(block: Block): 'math' | 'table' | 'figure' | 'raw' {
  const env = block.meta.envName;
  if (env && MATH_ENVS.has(env)) return 'math';
  if (env && TABLE_ENVS.has(env)) return 'table';
  if (env && FIGURE_RAW_ENVS.has(env)) return 'figure';
  return 'raw';
}

function makeRawNode(block: Block, blockId: string): PMNode {
  const { content } = trimTrailingEol(block.raw);
  return palimtexSchema.nodes.raw_latex_block.create({
    blockId,
    blockKind: block.kind,
    envName: block.meta.envName ?? null,
    latexCmd: block.meta.latexCmd ?? null,
    previewKind: rawPreviewKind(block),
    rawLatex: content,
    malformed: Boolean(block.meta.malformed),
    sourceFrom: block.from,
    sourceTo: block.from + content.length,
  });
}

/**
 * What keeps words after a command apart from its name, which a letter would go on: `\LaTeX{}x`
 * (KF D170). `last`: what stands before them; `before`: the LaTeX up to there, when it is known.
 */
export function afterCommand(last: PMNode | undefined, words: string, before?: string): string {
  const command = last?.isText === false ? String(last.attrs.raw) : '';
  if (!/^\\[A-Za-z]+$/.test(command) || !/^[A-Za-z]/.test(words)) return '';
  return before === undefined || before.endsWith(command) ? '{}' : '';
}

type Piece = 'word' | 'open' | 'close' | 'apart';

/** The LaTeX of a run of words; `each` hears every piece: a word's, or a command's. */
function serializeInlineNodes(node: PMNode, each?: (chunk: string, kind: Piece) => void): string {
  let out = '';
  let last: PMNode | undefined;
  let openFormatMarks: Mark[] = [];
  const write = (chunk: string, kind: Piece) => {
    out += chunk;
    each?.(chunk, kind);
  };

  const closeMarksTo = (targetCount: number) => {
    while (openFormatMarks.length > targetCount) {
      openFormatMarks.pop();
      write('}', 'close');
    }
  };

  const formatMarksOf = (marks: readonly Mark[]) =>
    marks.filter(
      (m) => m.type.name === 'bold' || m.type.name === 'italic' || m.type.name === 'underline',
    );

  node.forEach((child) => {
    const childFmt = formatMarksOf(child.marks);

    // Close marks not matching common prefix
    let common = 0;
    while (
      common < openFormatMarks.length &&
      common < childFmt.length &&
      openFormatMarks[common]!.eq(childFmt[common]!)
    ) {
      common += 1;
    }
    closeMarksTo(common);

    while (openFormatMarks.length < childFmt.length) {
      const m = childFmt[openFormatMarks.length]!;
      openFormatMarks.push(m);
      if (m.type.name === 'bold') {
        write('\\textbf{', 'open');
      } else if (m.type.name === 'underline') {
        write('\\underline{', 'open');
      } else {
        const cmd = m.attrs.cmd === 'textit' ? 'textit' : 'emph';
        write(`\\${cmd}{`, 'open');
      }
    }

    const words = child.isText ? (child.text ?? '') : String(child.attrs.raw ?? '');
    const apart = afterCommand(last, words, out);
    if (apart) write(apart, 'apart');
    write(words, 'word');
    last = child;
  });

  closeMarksTo(0);
  openFormatMarks = [];
  return out;
}

function listEnv(list: PMNode): string {
  const fallback = list.type.name === 'ordered_list' ? 'enumerate' : 'itemize';
  return String(list.attrs.env || fallback);
}

function listOpen(list: PMNode): string {
  return String(list.attrs.open ?? `\\begin{${listEnv(list)}}`);
}

function itemWords(item: PMNode): string {
  const parts: string[] = [];
  item.forEach((p) => parts.push(serializeInlineNodes(p)));
  return parts.join(' ');
}

/**
 * What keeps words typed at the start of an item apart from the `\item` before them, which
 * would swallow a letter as part of its name or a bracket as its label.
 */
export function afterItemCommand(before: string, words: string): string {
  if (words.startsWith('[') && /\\item\s*$/.test(before)) return '{}';
  return /^[A-Za-z]/.test(words) && before.endsWith('\\item') ? ' ' : '';
}

function itemLead(item: PMNode, words: string): string {
  const lead = String(item.attrs.lead);
  return lead + afterItemCommand(lead, words);
}

/** One run of words in a block: the block's own, or one per paragraph of a list's items. */
export interface InlineRun {
  node: PMNode;
  /** Where its words start, counted from the block's position in the document. */
  at: number;
  /** Where its words start and end in the block's serialized source. */
  serFrom: number;
  serTo: number;
}

/**
 * The runs of words of a block, with their places in the source it came from: text a pending
 * suggestion adds is not counted. Empty for blocks without words of their own.
 */
export function inlineRuns(block: PMNode): InlineRun[] {
  switch (block.type.name) {
    case 'paragraph':
    case 'caption_block':
    case 'heading': {
      const serFrom = block.type.name === 'heading' ? headingPrefixLen(block) : 0;
      return [{ node: block, at: 1, serFrom, serTo: serFrom + originalWords(block).length }];
    }
    case 'bullet_list':
    case 'ordered_list': {
      const runs: InlineRun[] = [];
      let ser = listOpen(block).length;
      block.forEach((item, itemAt) => {
        ser += String(item.attrs.lead).length;
        item.forEach((node, at, index) => {
          if (index > 0) ser += 1;
          const serTo = ser + originalWords(node).length;
          runs.push({ node, at: 1 + itemAt + 1 + at + 1, serFrom: ser, serTo });
          ser = serTo;
        });
      });
      return runs;
    }
    default:
      return [];
  }
}

/** A run's source without the text pending suggestions add. */
function originalWords(node: PMNode): string {
  const kept: PMNode[] = [];
  let added = false;
  node.forEach((child) => {
    if (child.marks.some((m) => m.type.name === 'pending_insert')) added = true;
    else kept.push(child);
  });
  return serializeInlineNodes(added ? node.type.create(node.attrs, kept) : node);
}

/** A document as a text with one character for every place in it. */
export function placesOf(node: PMNode): string {
  let out = '';
  node.forEach((child) => {
    out += child.isText ? child.text! : child.isLeaf ? '\ufffc' : `\ufffa${placesOf(child)}\ufffb`;
  });
  return out;
}

/** A block of the editable text, and the block of the file it came from. */
export interface LiveBlock {
  node: PMNode;
  pos: number;
  end: number;
  /** None for a block put in here. */
  entry: ProjectedBlockEntry | undefined;
  /** 0, or which part of a block cut in parts with Enter; what is typed after it is one too. */
  part: number;
  /** Where the block's words go on in this part, in its serialized source. */
  serFrom: number;
}

export function liveBlocks(proj: ProjectionResult, doc: PMNode): LiveBlock[] {
  const blocks: LiveBlock[] = [];
  const seen = new Set<string>();
  doc.forEach((node, pos) => {
    const id = String(node.attrs.blockId ?? '');
    const entry = proj.entryById.get(id);
    const last = blocks.at(-1);
    const at = { node, pos, end: pos + node.nodeSize };
    const isPart = node.type.name === 'paragraph' || node.type.name === 'heading';
    if (last?.entry && isPart && (id === '' || entry === last.entry)) {
      const serFrom = blockRuns(last).at(-1)?.serTo ?? 0;
      blocks.push({ ...at, entry: last.entry, part: last.part + 1, serFrom });
    } else {
      blocks.push({ ...at, entry: seen.has(id) ? undefined : entry, part: 0, serFrom: 0 });
    }
    seen.add(id);
  });
  return blocks;
}

/** `next` with the blocks of `shown` in place of its own for each of the file's blocks `keeps` says. */
export function withBlocksOf(
  shown: PMNode,
  next: PMNode,
  proj: ProjectionResult,
  keeps: (entry: ProjectedBlockEntry) => boolean,
): PMNode {
  const blocksOf = (doc: PMNode) => {
    const byEntry = new Map<ProjectedBlockEntry | undefined, PMNode[]>();
    let last: ProjectedBlockEntry | undefined;
    for (const { node, entry } of liveBlocks(proj, doc)) {
      last = entry ?? last;
      byEntry.set(last, [...(byEntry.get(last) ?? []), node]);
    }
    return byEntry;
  };
  const [theirs, own] = [blocksOf(shown), blocksOf(next)];
  const [first] = proj.entries;
  // What is put in before the first block of the file is drawn with that one.
  const before = (first && keeps(first) ? theirs : own).get(undefined) ?? [];
  const blocks = [
    ...before,
    ...proj.entries.flatMap((entry) => (keeps(entry) ? theirs : own).get(entry) ?? []),
  ];
  return blocks.length > 0 ? next.type.create(next.attrs, blocks) : next;
}

/** The runs of words of a live block, with their places in the source of the block it is of. */
export function blockRuns({ node, part, serFrom }: LiveBlock): InlineRun[] {
  if (part === 0) return inlineRuns(node);
  return [{ node, at: 1, serFrom, serTo: serFrom + originalWords(node).length }];
}

/**
 * Serialize a single ProseMirror block node back into canonical LaTeX source (without trailing EOL).
 */
export function serializeBlockNode(node: PMNode): string {
  switch (node.type.name) {
    case 'heading': {
      const cmd = String(node.attrs.latexCmd || 'section');
      const star = node.attrs.starred ? '*' : '';
      return `\\${cmd}${star}{${serializeInlineNodes(node)}}${String(node.attrs.tail ?? '')}`;
    }
    case 'paragraph':
    case 'caption_block':
      return serializeInlineNodes(node);
    case 'bullet_list':
    case 'ordered_list': {
      let out = listOpen(node);
      node.forEach((li) => {
        const words = itemWords(li);
        out += itemLead(li, words) + words;
      });
      return out + String(node.attrs.close ?? `\n\\end{${listEnv(node)}}`);
    }
    case 'figure_block': {
      const raw = String(node.attrs.rawLatex ?? '');
      if (raw.length > 0) {
        // Check whether editable fields match rawLatex; if unchanged, return verbatim rawLatex.
        const image = findIncludeGraphics(raw)[0];
        const capVal = extractBalancedCommandArg(raw, 'caption') ?? '';
        const lblVal = extractBalancedCommandArg(raw, 'label') ?? '';
        const plcMatch = raw.match(/\\begin\{figure\*?\}\s*\[([^\]]*)\]/);
        const curWidthMatch = image?.options?.match(/width\s*=\s*([^,\]]+)/);
        const same =
          (image?.path ?? '') === String(node.attrs.imageRelPath ?? '') &&
          capVal === String(node.attrs.caption ?? '') &&
          lblVal === String(node.attrs.label ?? '') &&
          (plcMatch?.[1]?.trim() ?? 't') === String(node.attrs.placement ?? 't') &&
          (curWidthMatch?.[1]?.trim() ?? '\\linewidth') ===
            String(node.attrs.width ?? '\\linewidth');
        if (same) return raw;
      }
      const placement = String(node.attrs.placement || 't');
      const width = String(node.attrs.width || '\\linewidth');
      const imagePath = String(node.attrs.imageRelPath || '');
      const caption = String(node.attrs.caption || '');
      const label = String(node.attrs.label || '');
      const lines = [
        `\\begin{figure}[${placement}]`,
        '\\centering',
        `\\includegraphics[width=${width}]{${imagePath}}`,
      ];
      if (caption) lines.push(`\\caption{${caption}}`);
      if (label) lines.push(`\\label{${label}}`);
      lines.push('\\end{figure}');
      return lines.join('\n');
    }
    case 'raw_latex_block':
      return String(node.attrs.rawLatex ?? '');
    default:
      return '';
  }
}

/** Whether a paragraph has no words, only spaces at most. */
export const isBlankParagraph = (node: PMNode): boolean =>
  node.type.name === 'paragraph' && /^\s*$/.test(node.textBetween(0, node.content.size, '', '*'));

const lineBreaks = (text: string): number => text.match(/\n/g)?.length ?? 0;

/**
 * The line breaks missing before and after a place between two blocks for words put there to be a
 * paragraph of their own; undefined inside a block.
 */
export function missingBreaks(
  source: string,
  blocks: readonly Block[],
  at: number,
): { before: string; after: string } | undefined {
  const words = blocks.filter((block) => block.kind !== 'blank');
  const previous = words.filter((block) => block.from < at).at(-1);
  const next = words.find((block) => block.from >= at);
  const end = previous ? previous.from + trimTrailingEol(previous.raw).content.length : 0;
  if (previous && at < end) return undefined;
  // Only another paragraph would take the words in as its own.
  const missing = (beside: Block | undefined, there: string) => {
    if (!beside) return '';
    return '\n'.repeat(Math.max(0, (beside.kind === 'paragraph' ? 2 : 1) - lineBreaks(there)));
  };
  return {
    before: missing(previous, source.slice(end, at)),
    after: missing(next, source.slice(at, next?.from)),
  };
}

/** A kept block as an entry of the projection, with the ID it has there. */
function keptEntry(
  source: string,
  { at, to, node }: KeptBlock,
  block: Block,
  blockId: string,
): { node: PMNode; entry: ProjectedBlockEntry } {
  const offsetMap: number[] = [];
  const attrs = { ...node.attrs, blockId, sourceFrom: at, sourceTo: to };
  // A paragraph taken into a list has the ID of another block by now: an item's is its list's.
  const items = node.children.map((item, i) =>
    item.type.name === 'list_item'
      ? item.type.create(
          item.attrs,
          item.children.map((words) =>
            words.type.create({ ...words.attrs, blockId: `${blockId}-li-${i}` }, words.content),
          ),
        )
      : item,
  );
  const placed = node.type.create(attrs, items);
  const initialSerialized = serializeBlockNode(node);
  for (let i = at; offsetMap.length < initialSerialized.length; i++) {
    offsetMap.push(i);
    // One line break is one character of the words, also where the file writes it as two.
    const isKept = initialSerialized.startsWith('\r\n', offsetMap.length - 1);
    if (!isKept && source.startsWith('\r\n', i)) i += 1;
  }
  const entry: ProjectedBlockEntry = {
    blockId,
    block,
    contentFrom: at,
    contentTo: to,
    trailingEol: block.raw.slice(to - at),
    initialJson: JSON.stringify(placed.toJSON()),
    initialSerialized,
    offsetMap,
    exact: true,
    isKept: true,
  };
  return { node: placed, entry };
}

/**
 * A source to be read with some of its blocks kept as text: what is half written in one (a brace, a
 * comment sign, `\begin`) is blanked with letters, so that it ends there and takes in nothing
 * after it.
 */
export function readAround(source: string, kept: readonly KeptBlock[]): string {
  let read = source;
  for (const { at, to, node } of kept) {
    const words = 'x'.repeat(to - at);
    const isAlone = node.type.name === 'heading' || node.type.name.endsWith('_list');
    const blanked = isAlone ? `\\part{${words.slice('\\part{}'.length)}}` : words;
    read = read.slice(0, at) + blanked + read.slice(to);
  }
  return read;
}

/**
 * Losslessly project a `.tex` source string into a ProseMirror `doc` backed by `@palimtex/core`'s
 * `partition`. `kept`, in the order of their places, are shown as they are.
 */
export function projectLatexToDoc(
  source: string,
  kept: readonly KeptBlock[] = [],
): ProjectionResult {
  const written = kept.filter(({ node }) => !isBlankParagraph(node));
  const read = readAround(source, written);
  const blocks = partition(read).map((block) =>
    written.length === 0 ? block : { ...block, raw: source.slice(block.from, block.to) },
  );
  const nodes: PMNode[] = [];
  const entries: ProjectedBlockEntry[] = [];
  const entryById = new Map<string, ProjectedBlockEntry>();
  const show = (block: KeptBlock, inFile: Block, blockId: string): ProjectedBlockEntry => {
    const { node, entry } = keptEntry(source, block, inFile, blockId);
    nodes.push(node);
    entries.push(entry);
    entryById.set(blockId, entry);
    return entry;
  };

  const blank = kept.filter(
    ({ at, node }) => isBlankParagraph(node) && missingBreaks(source, blocks, at),
  );
  let shown = 0;
  const showBlankUpTo = (offset: number) => {
    for (; shown < blank.length && blank[shown]!.at <= offset; shown += 1) {
      const { at: from, to } = blank[shown]!;
      const line: Block = { kind: 'blank', from, to, raw: source.slice(from, to), meta: {} };
      show(blank[shown]!, line, `blank-${shown + 1}`);
    }
  };

  let blockCounter = 0;
  for (const block of blocks) {
    if (block.kind === 'blank') {
      continue;
    }
    showBlankUpTo(block.from);

    blockCounter += 1;
    const blockId = `blk-${blockCounter}`;
    const asWritten = written.find(({ at }) => at === block.from);
    if (asWritten) {
      show(asWritten, block, blockId);
      continue;
    }
    const { content, eol } = trimTrailingEol(block.raw);
    const contentFrom = block.from;
    const contentTo = block.from + content.length;
    let node: PMNode | null = null;
    let offsetMap: number[] = [];
    let exact = true;

    if (block.kind === 'heading' || block.kind === 'list') {
      const projected =
        block.kind === 'heading' ? projectHeading(block, blockId) : projectList(block, blockId);
      if (projected) ({ node, offsetMap, exact } = projected);
    } else if (block.kind === 'paragraph' && !block.meta.malformed) {
      const words = projectWords(content, block.from);
      if (words) {
        ({ offsetMap, exact } = words);
        node = palimtexSchema.nodes.paragraph.create(
          {
            blockId,
            sourceFrom: contentFrom,
            sourceTo: contentTo,
          },
          words.nodes,
        );
      }
    } else if (block.kind === 'figure') {
      node = projectFigure(block, blockId);
    }

    if (!node) {
      node = makeRawNode(block, blockId);
      offsetMap = [];
      for (let i = 0; i < content.length; i++) {
        offsetMap.push(contentFrom + i);
      }
    }

    const serialized = serializeBlockNode(node);
    if (offsetMap.length !== serialized.length) {
      offsetMap = [];
      for (let i = 0; i < serialized.length; i++) {
        offsetMap.push(Math.min(contentTo, contentFrom + i));
      }
      exact = false;
    }

    const entry: ProjectedBlockEntry = {
      blockId,
      block,
      contentFrom,
      contentTo,
      trailingEol: eol,
      initialJson: JSON.stringify(node.toJSON()),
      initialSerialized: serialized,
      offsetMap,
      exact,
    };

    nodes.push(node);
    entries.push(entry);
    entryById.set(blockId, entry);

    const hasCaptionParent =
      node.type.name === 'figure_block' ||
      (node.type.name === 'raw_latex_block' &&
        (node.attrs.previewKind === 'table' || node.attrs.previewKind === 'figure'));
    if (hasCaptionParent) {
      const capSpan = extractBalancedCommandArgSpan(read.slice(contentFrom, contentTo), 'caption');
      if (capSpan) {
        const capAbsFrom = contentFrom + capSpan.innerFrom;
        const capAbsTo = contentFrom + capSpan.innerTo;
        const command = { from: contentFrom + capSpan.start, to: contentFrom + capSpan.end };
        const captionWritten = written.find(({ at }) => at === capAbsFrom);
        if (captionWritten) {
          const words = { ...block, from: capAbsFrom, to: capAbsTo };
          show(captionWritten, words, captionBlockId(blockId)).command = command;
          continue;
        }
        const capInner = content.slice(capSpan.innerFrom, capSpan.innerTo);
        const capWords = projectWords(capInner, capAbsFrom);
        if (capWords) {
          const parentKind =
            node.type.name === 'figure_block' || node.attrs.previewKind === 'figure'
              ? 'figure'
              : 'table';
          const parentLabel = String(
            node.attrs.label || extractBalancedCommandArg(content, 'label') || '',
          );
          const capBlockId = captionBlockId(blockId);
          const capNode = palimtexSchema.nodes.caption_block.create(
            {
              blockId: capBlockId,
              parentKind,
              parentLabel,
              sourceFrom: capAbsFrom,
              sourceTo: capAbsTo,
            },
            capWords.nodes,
          );
          const capEntry: ProjectedBlockEntry = {
            blockId: capBlockId,
            block: {
              ...block,
              from: capAbsFrom,
              to: capAbsTo,
            },
            contentFrom: capAbsFrom,
            contentTo: capAbsTo,
            trailingEol: '',
            initialJson: JSON.stringify(capNode.toJSON()),
            initialSerialized: serializeBlockNode(capNode),
            offsetMap: capWords.offsetMap,
            exact: capWords.exact,
            command,
          };
          nodes.push(capNode);
          entries.push(capEntry);
          entryById.set(capBlockId, capEntry);
        }
      }
    }
  }

  showBlankUpTo(source.length);

  let isEmptyPlaceholder = false;
  if (nodes.length === 0) {
    isEmptyPlaceholder = true;
    const emptyPara = palimtexSchema.nodes.paragraph.create({
      blockId: 'blk-empty',
      sourceFrom: 0,
      sourceTo: 0,
    });
    nodes.push(emptyPara);
  }

  const doc = palimtexSchema.nodes.doc.create(null, nodes);
  return {
    source,
    doc,
    blocks,
    entries,
    entryById,
    isEmptyPlaceholder,
  };
}

/** What is written for `words` in the place of a blank paragraph, apart from what is around it. */
function asOwnParagraph(
  source: string,
  blocks: readonly Block[],
  entry: ProjectedBlockEntry,
  words: string,
): string {
  const missing = missingBreaks(source, blocks, entry.contentFrom);
  return missing ? missing.before + words + missing.after : words;
}

function buildMinimalBlockOp(
  originalSource: string,
  relPath: string,
  blocks: readonly Block[],
  entry: ProjectedBlockEntry,
  nextNode: PMNode,
  kind: SourceOpKind = 'replace',
): SourceOp | null {
  const prevSer = entry.initialSerialized;
  const nextSer = serializeBlockNode(nextNode);
  if (prevSer === nextSer) return null;
  if (entry.block.kind === 'blank') {
    const words = asOwnParagraph(originalSource, blocks, entry, nextSer);
    const { contentFrom, contentTo } = entry;
    const isInsert = contentFrom === contentTo;
    return makeOp(
      originalSource,
      relPath,
      contentFrom,
      contentTo,
      words,
      isInsert ? 'insert' : 'replace',
    );
  }

  let prefixLen = 0;
  const minLen = Math.min(prevSer.length, nextSer.length);
  while (prefixLen < minLen && prevSer[prefixLen] === nextSer[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    prevSer[prevSer.length - 1 - suffixLen] === nextSer[nextSer.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const origFrom =
    prefixLen < entry.offsetMap.length ? entry.offsetMap[prefixLen]! : entry.contentTo;
  const prevEndIdx = prevSer.length - suffixLen;
  const origTo =
    prevEndIdx <= prefixLen
      ? origFrom
      : prevEndIdx < entry.offsetMap.length
        ? entry.offsetMap[prevEndIdx]!
        : entry.contentTo;

  const replacement = nextSer.slice(prefixLen, nextSer.length - suffixLen);
  const opKind: SourceOpKind =
    kind !== 'replace'
      ? kind
      : origFrom === origTo
        ? 'insert'
        : replacement.length === 0
          ? 'delete'
          : 'replace';

  const op = makeOp(originalSource, relPath, origFrom, origTo, replacement, opKind);
  if (entry.exact || givesBlock(originalSource, entry, [op], nextSer)) return op;
  return makeOp(originalSource, relPath, entry.contentFrom, entry.contentTo, nextSer, opKind);
}

/**
 * Whether `ops` on a block whose formatting the editor holds in its own order give the block
 * as it stands in the editor. When they do not, the block is written anew as a whole.
 */
export function givesBlock(
  source: string,
  entry: ProjectedBlockEntry,
  ops: readonly SourceOp[],
  shown: string,
): boolean {
  let text = source.slice(entry.contentFrom, entry.contentTo);
  for (const op of [...ops].sort((a, b) => b.from - a.from)) {
    const from = op.from - entry.contentFrom;
    text = text.slice(0, from) + op.replacement + text.slice(op.to - entry.contentFrom);
  }
  return sameWords(text, shown);
}

/** Whether two LaTeX snippets show the same words in the same formatting. */
export function sameWords(a: string, b: string): boolean {
  const written = (latex: string) =>
    projectLatexToDoc(latex)
      .entries.map((entry) => entry.initialSerialized)
      .join('\n\n');
  return written(a) === written(b);
}

/** The later half of a split heading: its label stays with the first. */
function withoutTail(node: PMNode): PMNode {
  return node.attrs.tail ? node.type.create({ ...node.attrs, tail: '' }, node.content) : node;
}

/** The kinds of block that Backspace and Delete make one of: paragraphs, blank ones too. */
const JOINED_KINDS: ReadonlySet<Block['kind']> = new Set(['paragraph', 'blank']);

/**
 * Diff a previous projection against a new ProseMirror `doc` into minimal validated `SourceOp`s.
 * Unchanged blocks emit 0 ops.
 */
export function diffProjectedBlocksToSourceOps(
  originalSource: string,
  relPath: string,
  prevResult: ProjectionResult,
  nextDoc: PMNode,
): SourceOp[] {
  const nextNodes: PMNode[] = [];
  nextDoc.forEach((child) => {
    nextNodes.push(child);
  });

  if (prevResult.isEmptyPlaceholder) {
    const joined = nextNodes.map((n) => serializeBlockNode(n)).join('\n\n');
    if (joined.length === 0) return [];
    return [makeOp(originalSource, relPath, 0, originalSource.length, joined, 'insert')];
  }

  // Fast path: identical block sequence and identical node JSONs -> 0 ops
  if (nextNodes.length === prevResult.entries.length) {
    let allEqual = true;
    for (let i = 0; i < nextNodes.length; i++) {
      if (JSON.stringify(nextNodes[i]!.toJSON()) !== prevResult.entries[i]!.initialJson) {
        allEqual = false;
        break;
      }
    }
    if (allEqual) return [];
  }

  const ops: SourceOp[] = [];
  /** A blank paragraph the file has no line for: gone from the page, there is nothing to take out. */
  const isOnPageOnly = ({ block, contentFrom }: ProjectedBlockEntry) => {
    if (block.kind !== 'blank') return false;
    const missing = missingBreaks(originalSource, prevResult.blocks, contentFrom);
    return Boolean(missing?.before || missing?.after);
  };
  /** Where a block ends, for what comes after it: a caption's figure or table goes on after it. */
  const endInFile = (entry: ProjectedBlockEntry) =>
    entry.command
      ? prevResult.entryById.get(entry.blockId.slice(0, -captionBlockId('').length))!.contentTo
      : entry.contentTo;
  const deletedRanges: Array<[number, number]> = [];
  const coveredByDeletedRange = (from: number, to: number) =>
    deletedRanges.some(([df, dt]) => from >= df && to <= dt);
  let prevIdx = 0;
  let nextIdx = 0;

  while (prevIdx < prevResult.entries.length || nextIdx < nextNodes.length) {
    const prevEntry = prevResult.entries[prevIdx];
    const nextNode = nextNodes[nextIdx];

    if (prevEntry && nextNode) {
      const nextIdAttr = String(nextNode.attrs.blockId ?? '');

      // Check paragraph split: ProseMirror splitBlock gives both halves the same blockId (or nextIdAttr === '')
      const afterNext = nextNodes[nextIdx + 1];
      if (
        nextIdAttr === prevEntry.blockId &&
        // A paragraph after a caption is after its figure, not a part of the words in it.
        !prevEntry.command &&
        afterNext &&
        afterNext.type.name !== 'figure_block' &&
        (String(afterNext.attrs.blockId ?? '') === prevEntry.blockId ||
          String(afterNext.attrs.blockId ?? '') === '') &&
        (prevResult.entries[prevIdx + 1]?.blockId ?? '') !== String(afterNext.attrs.blockId ?? '')
      ) {
        let splitEnd = nextIdx + 2;
        while (splitEnd < nextNodes.length) {
          const cand = nextNodes[splitEnd]!;
          const candId = String(cand.attrs.blockId ?? '');
          if (
            cand.type.name !== 'figure_block' &&
            (candId === prevEntry.blockId || candId === '') &&
            (prevResult.entries[prevIdx + 1]?.blockId ?? '') !== candId
          ) {
            splitEnd += 1;
          } else {
            break;
          }
        }
        const combined = nextNodes
          .slice(nextIdx, splitEnd)
          .map((n, half) => serializeBlockNode(half > 0 ? withoutTail(n) : n))
          .join('\n\n');
        // The text on the next line, as under a heading, would take a new paragraph's words in; the
        // second half of a heading stays apart from it as the whole was.
        const { after = '' } =
          (nextNodes[splitEnd - 1]!.type.name === 'paragraph' &&
            missingBreaks(originalSource, prevResult.blocks, prevEntry.contentTo)) ||
          {};
        ops.push(
          makeOp(
            originalSource,
            relPath,
            prevEntry.contentFrom,
            prevEntry.contentTo,
            prevEntry.block.kind === 'blank'
              ? asOwnParagraph(originalSource, prevResult.blocks, prevEntry, combined)
              : combined + after,
            'paragraph_split',
          ),
        );
        prevIdx += 1;
        nextIdx = splitEnd;
        continue;
      }

      // Check paragraph merge: prevEntry + prevNext merged into one node with prevEntry.blockId
      const prevNext = prevResult.entries[prevIdx + 1];
      const afterMerged = nextNodes[nextIdx + 1];
      if (
        nextIdAttr === prevEntry.blockId &&
        prevNext &&
        JOINED_KINDS.has(prevEntry.block.kind) &&
        JOINED_KINDS.has(prevNext.block.kind) &&
        !prevEntry.blockId.endsWith('-cap') &&
        !prevNext.blockId.endsWith('-cap') &&
        (!afterMerged || String(afterMerged.attrs.blockId ?? '') !== prevNext.blockId)
      ) {
        // Paragraphs joined to it one after another are one change: each alone would lose words.
        const following = prevResult.entries.slice(prevIdx + 2);
        const stays = following.findIndex(
          ({ block, blockId }) =>
            block.kind !== 'paragraph' ||
            blockId.endsWith('-cap') ||
            nextNodes.some((node) => node.attrs.blockId === blockId),
        );
        const joined = stays < 0 ? following.length : stays;
        const last = following[joined - 1] ?? prevNext;
        const words = serializeBlockNode(nextNode);
        // A blank one the file has no line for leaves its neighbours apart as they were.
        const breaksAt = (entry: ProjectedBlockEntry, at: number) =>
          entry.block.kind === 'blank'
            ? missingBreaks(originalSource, prevResult.blocks, at)
            : undefined;
        const before = breaksAt(prevEntry, prevEntry.contentFrom)?.before ?? '';
        const after = breaksAt(last, last.contentTo)?.after ?? '';
        ops.push(
          makeOp(
            originalSource,
            relPath,
            prevEntry.contentFrom,
            last.contentTo,
            before + words + after,
            'paragraph_merge',
          ),
        );
        prevIdx += 2 + joined;
        nextIdx += 1;
        continue;
      }

      // 1-to-1 aligned block
      if (nextIdAttr === prevEntry.blockId) {
        if (JSON.stringify(nextNode.toJSON()) !== prevEntry.initialJson) {
          const op = buildMinimalBlockOp(
            originalSource,
            relPath,
            prevResult.blocks,
            prevEntry,
            nextNode,
          );
          if (op) ops.push(op);
        }
        prevIdx += 1;
        nextIdx += 1;
        continue;
      }

      // Insertion before prevEntry (nextNode's blockId is new or matches nothing upcoming)
      const isUpcomingPrev =
        nextIdAttr.length > 0 &&
        prevResult.entries.slice(prevIdx + 1).some((e) => e.blockId === nextIdAttr);
      if (!isUpcomingPrev) {
        const insertPos = prevEntry.contentFrom;
        // A paragraph has a blank line before it, too, where the file goes on in the next line.
        const isFirst = ops.at(-1)?.from !== insertPos;
        const above = originalSource.slice(0, insertPos);
        const missing = 2 - lineBreaks(above.slice(above.trimEnd().length));
        const before =
          isFirst && nextNode.type.name === 'paragraph' && above.trim() && missing > 0
            ? '\n'.repeat(missing)
            : '';
        const snippet = `${before}${serializeBlockNode(nextNode)}\n\n`;
        const kind: SourceOpKind =
          nextNode.type.name === 'figure_block' ? 'figure_insert' : 'insert';
        ops.push(makeOp(originalSource, relPath, insertPos, insertPos, snippet, kind));
        nextIdx += 1;
        continue;
      }

      // Deletion of prevEntry
      if (
        isOnPageOnly(prevEntry) ||
        (prevEntry.blockId.endsWith('-cap') &&
          coveredByDeletedRange(prevEntry.contentFrom, prevEntry.contentTo))
      ) {
        prevIdx += 1;
        continue;
      }
      const delEnd =
        prevNext && !prevNext.blockId.endsWith('-cap') ? prevNext.contentFrom : prevEntry.block.to;
      deletedRanges.push([prevEntry.contentFrom, delEnd]);
      ops.push(makeOp(originalSource, relPath, prevEntry.contentFrom, delEnd, '', 'delete'));
      prevIdx += 1;
      continue;
    }

    if (!prevEntry && nextNode) {
      // Trailing insertion
      const lastPrev = prevResult.entries[prevResult.entries.length - 1];
      const insertPos = lastPrev ? endInFile(lastPrev) : originalSource.length;
      const prefixSep = insertPos > 0 ? '\n\n' : '';
      const kind: SourceOpKind = nextNode.type.name === 'figure_block' ? 'figure_insert' : 'insert';
      ops.push(
        makeOp(
          originalSource,
          relPath,
          insertPos,
          insertPos,
          `${prefixSep}${serializeBlockNode(nextNode)}`,
          kind,
        ),
      );
      nextIdx += 1;
      continue;
    }

    if (prevEntry && !nextNode) {
      if (
        isOnPageOnly(prevEntry) ||
        (prevEntry.blockId.endsWith('-cap') &&
          coveredByDeletedRange(prevEntry.contentFrom, prevEntry.contentTo))
      ) {
        prevIdx += 1;
        continue;
      }
      const prevBefore = prevResult.entries[prevIdx - 1];
      const last = ops.at(-1);
      const isBeside = last?.to === prevEntry.contentFrom;
      if (isBeside && last?.from === last?.to) {
        // A block just put in before it stays, and is the last one now: no blank line comes after.
        const { from, replacement, kind } = last!;
        const words = replacement.replace(/\n\n$/, '');
        ops[ops.length - 1] = makeOp(originalSource, relPath, from, from, words, kind);
      }
      const delFrom = prevBefore && !isBeside ? endInFile(prevBefore) : prevEntry.contentFrom;
      deletedRanges.push([delFrom, prevEntry.contentTo]);
      ops.push(makeOp(originalSource, relPath, delFrom, prevEntry.contentTo, '', 'delete'));
      prevIdx += 1;
    }
  }

  return ops;
}

/** The source offset of serialized index `serIdx` in a projected block. */
export function serIdxToOrigOffset(entry: ProjectedBlockEntry, serIdx: number): number {
  if (entry.offsetMap.length === 0) {
    return serIdx <= 0 ? entry.contentFrom : entry.contentTo;
  }
  if (serIdx <= 0) {
    return entry.offsetMap[0] ?? entry.contentFrom;
  }
  if (serIdx >= entry.offsetMap.length) {
    return entry.contentTo;
  }
  return entry.offsetMap[serIdx]!;
}

/** Length of a heading's source prefix (`\\section{`, `\\subsection*{`, ...). */
export function headingPrefixLen(node: PMNode): number {
  const cmd = String(node.attrs.latexCmd || 'section');
  const star = node.attrs.starred ? '*' : '';
  return `\\${cmd}${star}{`.length;
}
