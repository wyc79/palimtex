import type { Node as PMNode } from 'prosemirror-model';
import { Decoration } from 'prosemirror-view';
import { blankCommentsInText } from '@palimtex/core/browser';
import { resolveSourceRangeToPmRange } from './popover.js';
import { tableInBlock } from './preview.js';
import {
  type ProjectedBlockEntry,
  type ProjectionResult,
  captionBlockId,
  inlineRuns,
} from './projection.js';
import type { LitPlace } from './protocol.js';

interface Span {
  from: number;
  to: number;
}

const LIT = { class: 'palimtex-lit' };
const blank = (text: string) => ' '.repeat(text.length);

/** Where some of a span of the source is on the page: words of a block, or a whole block. */
export interface DrawnPlace extends Span {
  node: PMNode;
  isWords: boolean;
}

/** The part of a span in a block's words; undefined when the span is on none of them. */
function wordsDrawn(
  doc: PMNode,
  proj: ProjectionResult,
  entry: ProjectedBlockEntry,
  span: Span,
): Span | undefined {
  const within = (at: number) => Math.min(Math.max(at, entry.contentFrom), entry.contentTo);
  const mapped = resolveSourceRangeToPmRange(proj, within(span.from), within(span.to), doc);
  if (!mapped) return undefined;
  let shown = false;
  doc.nodesBetween(mapped.from, mapped.to, (node) => {
    shown ||= node.isInline;
  });
  if (shown) return mapped;
  // Only on a command that is not drawn: the words it opens (`\emph{`, `\item`, `\section{`), or
  // those a brace closes.
  const { nodeAfter } = doc.resolve(mapped.to);
  const { nodeBefore } = doc.resolve(mapped.from);
  const after = nodeAfter && { from: mapped.to, to: mapped.to + nodeAfter.nodeSize };
  const before = nodeBefore && { from: mapped.from - nodeBefore.nodeSize, to: mapped.from };
  return (startsAtBrace(proj, span.from) ? (before ?? after) : (after ?? before)) ?? undefined;
}

/** Whether the source has a closing brace at `at`. */
function startsAtBrace(proj: ProjectionResult, at: number): boolean {
  const block = proj.blocks.find(({ from, to }) => at >= from && at < to);
  return block?.raw[at - block.from] === '}';
}

/**
 * The source of a block without words of its own, blank where nothing of it is drawn from there:
 * comments, labels, and the caption that has a block of its own.
 */
function drawnSource(node: PMNode, entry: ProjectedBlockEntry, caption: Span | undefined): string {
  const { raw } = entry.block;
  if (node.attrs.blockKind === 'comment') return raw;
  const source = blankCommentsInText(raw).replace(/\\label\s*\{[^}]*\}/g, blank);
  if (!caption) return source;
  const [from, to] = [caption.from - entry.contentFrom, caption.to - entry.contentFrom];
  return source.slice(0, from) + blank(source.slice(from, to)) + source.slice(to);
}

/** Where the cells are that a block draws, counted from it: the view lights those one by one. */
export function cellsDrawnIn(node: PMNode): Span[] {
  const table = tableInBlock(node);
  return [...(table?.headerRows ?? []), ...(table?.bodyRows ?? [])]
    .flat()
    .map((cell) =>
      cell.contentTo > cell.contentFrom
        ? { from: cell.contentFrom, to: cell.contentTo }
        : { from: cell.rawFrom, to: cell.rawTo },
    );
}

const overlap = (a: Span, b: Span) => a.from < b.to && b.from < a.to;

/**
 * Where a span of the source is on the page, block by block: the words of it in a block that has
 * words, else the block, and its caption and the rest of a figure or table each for itself. The
 * cells of a table are the view's to find (`cells`), so a span on some of them is on no block. What
 * is not drawn (a comment, a label) is on its block only when the span is on nothing else, so every
 * span of a block is somewhere.
 */
export function placesDrawn(
  doc: PMNode,
  proj: ProjectionResult,
  span: Span,
): { places: DrawnPlace[]; cells: boolean } {
  const drawn: DrawnPlace[] = [];
  const undrawn: DrawnPlace[] = [];
  let cells = false;
  doc.forEach((node, pos) => {
    const id = String(node.attrs.blockId ?? '');
    const entry = proj.entryById.get(id);
    if (!entry || entry.block.kind === 'blank') return;
    const { from, to } = entry.command ?? { from: entry.contentFrom, to: entry.contentTo };
    if (to <= span.from || from >= span.to) return;
    const whole = { node, from: pos, to: pos + node.nodeSize, isWords: false };
    const allOfIt = from >= span.from - 1 && to <= span.to + 2;
    if (inlineRuns(node).length > 0) {
      const onWords = span.from < entry.contentTo && span.to > entry.contentFrom;
      const asBlock = entry.command && (allOfIt || !onWords);
      const words = asBlock ? undefined : wordsDrawn(doc, proj, entry, span);
      drawn.push(words ? { node, from: words.from, to: words.to, isWords: true } : whole);
      return;
    }
    const inBlock = { from: Math.max(0, span.from - from), to: span.to - from };
    const source = drawnSource(node, entry, proj.entryById.get(captionBlockId(id))?.command);
    if (!source.slice(inBlock.from, inBlock.to).trim()) undrawn.push(whole);
    else if (!allOfIt && cellsDrawnIn(node).some((cell) => overlap(cell, inBlock))) cells = true;
    else drawn.push(whole);
  });
  return { places: cells || drawn.length > 0 ? drawn : undrawn, cells };
}

/** Lights spans of the source (KF D127) where they are on the page (`placesDrawn`). */
export function litDecorations(
  doc: PMNode,
  proj: ProjectionResult,
  spans: readonly Span[],
): Decoration[] {
  return spans.flatMap((span) =>
    placesDrawn(doc, proj, span).places.map(({ from, to, isWords }) =>
      isWords ? Decoration.inline(from, to, LIT) : Decoration.node(from, to, LIT),
    ),
  );
}

/**
 * The item a view had chosen (its strong mark, a comment's handles) once other places are lit
 * (KF D127). One thing is chosen at a time: a card opened after it takes its place, though the
 * item was shown without a card (Review Threads, Cmd/Ctrl+click), and a card folded takes its own
 * along. The same cards said again, their words moved, leave it.
 */
export function chosenAfter(
  chosen: string | null,
  before: readonly LitPlace[],
  now: readonly LitPlace[],
): string | null {
  const has = (places: readonly LitPlace[], id: string) => places.some((place) => place.id === id);
  if (chosen === null || has(now, chosen)) return chosen;
  const opened = now.some((place) => !has(before, place.id));
  return opened || has(before, chosen) ? null : chosen;
}
