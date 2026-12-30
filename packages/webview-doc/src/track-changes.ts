import { Fragment, type Mark, type Node as PMNode, Slice } from 'prosemirror-model';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { ReplaceStep } from 'prosemirror-transform';
import type { Revision, SourceOp, SourceOpKind } from '@palimtex/core';
import {
  type HalfAlone,
  type SuggestedEdit,
  type TextChange,
  applyTextChanges,
  changesAfter,
  endingFormats,
  halfAlone,
  halvesLeft,
  isChangingRevision,
  isInCommand,
  isProposedRevision,
  leavesHalf,
  makeOp,
  partition,
  rangesOverlap,
  textChanges,
  withPairs,
} from '@palimtex/core/browser';
import { resolveSourceRangeToPmRange } from './popover.js';
import {
  type LiveBlock,
  type ProjectedBlockEntry,
  type ProjectionResult,
  afterCommand,
  afterItemCommand,
  blockRuns,
  diffProjectedBlocksToSourceOps,
  givesBlock,
  inlineRuns,
  inlineTokensToPMNodes,
  liveBlocks,
  missingBreaks,
  projectLatexToDoc,
  serIdxToOrigOffset,
  serializeBlockNode,
} from './projection.js';
import type { SuggestSyncAction } from './protocol.js';
import { palimtexSchema } from './schema.js';
import { isDisplayEquationLatex } from './structural-decorations.js';

export const trackChangesMetaKey = 'palimtex-track-changes-internal';

export interface ExtractedTrackedRun {
  op: SourceOp;
  touchedRevisionIds: string[];
  /** The words in the editable text that make it. */
  drawnAt: Array<{ from: number; to: number }>;
  /** Read from whole blocks (a format, an item, paragraphs joined): with all that is changed there. */
  isOfBlocks?: boolean;
}

/**
 * How a stored suggestion came to be not wanted any more: by ⌘Z, by other edits, or because the
 * person's own edit has another's words in it now (`taken`: that replaces it, nobody rejects it).
 */
export type SettledHow = 'undone' | 'edited' | 'taken';

export interface SuggestingSyncPlan {
  syncOps: SuggestSyncAction[];
  extractedRuns: ExtractedTrackedRun[];
  /** Not to be stored as they are: each leaves half of a pair without the other (KF D144). */
  held: HeldEdit[];
}

/** An edit that waits on the page, and the stored suggestions it goes on from. */
export interface HeldEdit {
  op: SourceOp;
  goesOnFrom: readonly string[];
}

const INLINE_BLOCK_TYPES = new Set(['paragraph', 'heading', 'caption_block']);
const SIMPLE_INLINE_KINDS = new Set<SourceOpKind>(['insert', 'delete', 'replace']);

function isInlineBlockType(name: string): boolean {
  return INLINE_BLOCK_TYPES.has(name);
}

function getFormatMarks(marks: readonly Mark[]): Mark[] {
  return marks.filter(
    (m) => m.type.name === 'bold' || m.type.name === 'italic' || m.type.name === 'underline',
  );
}

const isPendingMark = (mark: Mark): boolean =>
  mark.type.name === 'pending_insert' || mark.type.name === 'pending_delete';

/** The commands formatted words are written with, and their ends. */
const COMMANDS = /\\(?:textbf|emph|textit|underline)\{|(?<!\\)\}/g;
const COMMAND_FIRST = new RegExp(`^(?:${COMMANDS.source})`);
const COMMAND_LAST = new RegExp(`(?:${COMMANDS.source})$`);

/** The words of `latex`, without the commands that format them. */
export const withoutFormats = (latex: string): string => latex.replace(COMMANDS, '');

export {
  type HalfAlone,
  type SuggestedEdit,
  endingFormats,
  halfAlone,
  isInCommand,
  leavesHalf,
  withPairs,
};

/** Where a block of LaTeX ends: a blank line, or the next item of a list. */
const BLOCK_END = /(\n[ \t]*\r?\n|\n[ \t]*\\item[ \t]*)/;

/**
 * A change without the blocks it puts half of a pair in: what was typed before and after them is a
 * change without them. Undefined when nothing is left of it.
 */
function withoutHalfBlocks(
  text: string,
  { from, removed, inserted }: TextChange,
): TextChange | undefined {
  const to = from + removed.length;
  const isAtStart =
    from === 0 || /(?:\n\s*\n|\\item)\s*$/.test(text.slice(Math.max(0, from - 80), from));
  const isAtEnd = /^\s*(?:$|\n\s*\n|\n\s*\\(?:item|end)\b)/.test(text.slice(to));
  // The words of each block, and between them what ends it.
  const parts = inserted.split(BLOCK_END);
  for (;;) {
    const now = parts.join('');
    const alone = halvesLeft(text, [{ from, to, replacement: now }]);
    if (alone?.length === 0) return now === removed ? undefined : { from, removed, inserted: now };
    let start = from;
    const held = parts.flatMap((part, i) => {
      const [first, last] = [start, (start += part.length)];
      return i % 2 === 0 && alone?.some(({ index }) => first <= index && index < last) ? [i] : [];
    });
    if (held.length === 0) return undefined;
    for (const i of held.reverse()) {
      const isLast = i === parts.length - 1;
      if (i === 0 && !isAtStart) {
        // The end of a block of the paper: that stays as it is.
        if (parts[0] === removed || BLOCK_END.test(removed)) return undefined;
        parts[0] = removed;
      } else if (isLast && i > 0 && !isAtEnd) parts[i] = '';
      else parts.splice(Math.max(0, i - 1), 2);
    }
  }
}

/** The text from `from` to `to` with `edits` made in it; undefined when one is over another. */
export function redoneIn(
  source: string,
  from: number,
  to: number,
  edits: readonly SuggestedEdit[],
): string | undefined {
  let text = '';
  let at = from;
  for (const op of [...edits].sort((a, b) => a.from - b.from || a.to - b.to)) {
    if (op.from < at) return undefined;
    text += source.slice(at, op.from) + op.replacement;
    at = op.to;
  }
  return text + source.slice(at, to);
}

/**
 * An edit that leaves half of a pair, without the blocks that have it: those wait on the page for
 * the other half (KF D144). `stored`: what it goes on from, which stays in them as it was stored.
 * Undefined when nothing can be stored of it.
 */
function withoutHalves(
  source: string,
  op: SourceOp,
  stored: readonly SourceOp[],
): SourceOp | undefined {
  const from = Math.min(op.from, ...stored.map((one) => one.from));
  const to = Math.max(op.to, ...stored.map((one) => one.to));
  const was = redoneIn(source, from, to, stored);
  const now = redoneIn(source, from, to, [op]);
  if (was === undefined || now === undefined) return undefined;
  const text = source.slice(0, from) + was + source.slice(to);
  const kept = textChanges(was, now)
    .map((change) => ({ ...change, from: from + change.from }))
    .flatMap((change) => {
      const edit = { from: change.from, to: change.from + change.removed.length };
      return leavesHalf(text, [{ ...edit, replacement: change.inserted }])
        ? (withoutHalfBlocks(text, change) ?? [])
        : [change];
    });
  const made = applyTextChanges(text, kept);
  const words = made.slice(from, made.length - (source.length - to));
  const isNothing = words === source.slice(from, to);
  return isNothing ? undefined : makeOp(source, op.relPath, from, to, words, op.kind);
}

/**
 * `words` to be put in `text` at `at`: where a paragraph ends in them inside formats, those end
 * with it and begin again in the next one, as the editor writes it; a formula is not cut in two.
 */
export const isSameEdit = (a: SuggestedEdit, b: SuggestedEdit): boolean =>
  a.from === b.from && a.to === b.to && a.replacement === b.replacement;

/** Between two paragraphs, as the editor writes them. */
const PARAGRAPH_END = '\n\n';

function getPendingInsertMark(node: PMNode): Mark | undefined {
  return node.marks.find((m) => m.type.name === 'pending_insert');
}

function getPendingDeleteMark(node: PMNode): Mark | undefined {
  return node.marks.find((m) => m.type.name === 'pending_delete');
}

function openTagForFormatMark(mark: Mark): string {
  if (mark.type.name === 'bold') return '\\textbf{';
  if (mark.type.name === 'underline') return '\\underline{';
  const cmd = mark.attrs.cmd === 'textit' ? 'textit' : 'emph';
  return `\\${cmd}{`;
}

function commonMarkPrefixLength(a: readonly Mark[], b: readonly Mark[]): number {
  let common = 0;
  while (common < a.length && common < b.length && a[common]!.eq(b[common]!)) {
    common += 1;
  }
  return common;
}

/** Where words of the projection can carry inline marks: each run of words, in its block. */
function collectCanonicalInlineRanges(proj: ProjectionResult): Array<{ from: number; to: number }> {
  const result: Array<{ from: number; to: number }> = [];
  let idx = 0;
  proj.doc.forEach((child) => {
    const entry = proj.entries[idx];
    idx += 1;
    if (!entry) return;
    for (const run of inlineRuns(child)) {
      const from = serIdxToOrigOffset(entry, run.serFrom);
      result.push({ from, to: Math.max(from, serIdxToOrigOffset(entry, run.serTo)) });
    }
  });
  return result;
}

function rangesTouchOrOverlap(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  if (aFrom === aTo && bFrom === bTo) {
    return aFrom === bFrom;
  }
  return aFrom <= bTo && bFrom <= aTo;
}

/** `source` around one edit of it: a block's text once the edit is made. */
const changedText = (source: string, op: SourceOp, from: number, to: number): string =>
  source.slice(from, op.from) + op.replacement + source.slice(op.to, to);

/** The file's block of words an edit is made in. */
function blockOfWords(op: SourceOp, proj: ProjectionResult): ProjectedBlockEntry | undefined {
  return proj.entries.find(
    (entry, i) =>
      op.from >= entry.contentFrom &&
      op.to <= entry.contentTo &&
      inlineRuns(proj.doc.child(i)).length > 0,
  );
}

/**
 * The words an edit puts in, with the formats they have where they stand, paragraph by paragraph.
 * Undefined when the block is no longer words once it is made.
 */
function wordsPutIn(op: SourceOp, proj: ProjectionResult): PMNode[][] | undefined {
  const entry = blockOfWords(op, proj);
  if (!entry) return undefined;
  const text = changedText(proj.source, op, entry.contentFrom, entry.contentTo);
  const made = projectLatexToDoc(text);
  const from = op.from - entry.contentFrom;
  // The end of a paragraph has no words, and none may come after it.
  const { length } = op.replacement.replace(/(?:\n\n)+$/, '');
  // Nor has what keeps a letter apart from the command before it: that is the command's.
  const start = isInCommand(proj.source, op.from)
    ? /^(?:\{\})?/.exec(op.replacement)![0].length
    : 0;
  const at = resolveSourceRangeToPmRange(made, from + start, from + length);
  if (!at) return undefined;
  const parts: PMNode[][] = [];
  let isWords = true;
  made.doc.nodesBetween(at.from, Math.max(at.to, at.from), (node, pos) => {
    if (!node.isTextblock) {
      if (node.isLeaf) isWords = false;
      return true;
    }
    const inside = node.slice(
      Math.max(0, at.from - pos - 1),
      Math.min(node.content.size, at.to - pos - 1),
    );
    const words: PMNode[] = [];
    inside.content.forEach((child) => words.push(child));
    parts.push(words);
    return false;
  });
  return isWords && parts.length > 0 ? parts : undefined;
}

/**
 * Whether putting paragraphs in, or cutting one, is all a suggestion does: its words, paragraph by
 * paragraph. `after`: put in after a block that is no paragraph (its place among the file's blocks,
 * that of its caption when it has one).
 */
function suggestedParagraphs(
  op: SourceOp,
  proj: ProjectionResult,
): { parts: string[]; after?: number } | undefined {
  const block = proj.entries.findIndex((e) => op.from === e.contentTo && op.to === e.contentTo);
  const isAfterWords = block >= 0 && proj.doc.child(block).type.name === 'paragraph';
  // The line that keeps them apart from the text on the next one is no paragraph of theirs.
  const words = isAfterWords ? op.replacement : op.replacement.replace(/(?<=\S[ \t]*)\n$/, '');
  const parts = words.split(PARAGRAPH_END);
  if (parts.length === 1 || parts.some((part) => /[\r\n]/.test(part))) return undefined;
  const isWords = (text: string) =>
    partition(text).every(
      ({ kind, raw }) =>
        kind === 'blank' ||
        (kind === 'paragraph' && !inlineTokensToPMNodes(raw, 0, [], []).hasComment),
    );
  const isParagraph = (index: number) => proj.doc.child(index).type.name === 'paragraph';
  const around = proj.entries.find(
    (e, i) => op.from >= e.contentFrom && op.to <= e.contentTo && isParagraph(i),
  );
  if (around) {
    const text = changedText(proj.source, op, around.contentFrom, around.contentTo);
    return isWords(text) ? { parts } : undefined;
  }
  if (block < 0 || parts[0] !== '' || !isWords(words)) return undefined;
  return { parts, after: proj.entries[block + 1]?.command ? block + 1 : block };
}

export function isHydratableInlineRevision(
  rev: Revision,
  relPath: string,
  canonicalProj: ProjectionResult,
  occupiedRanges: ReadonlyArray<{ from: number; to: number }> = [],
): boolean {
  if (!isProposedRevision(rev)) return false;
  if (rev.sourceOps.length === 0) return false;

  const inlineRanges = collectCanonicalInlineRanges(canonicalProj);
  for (const op of rev.sourceOps) {
    if (op.relPath !== relPath) return false;
    const paragraphs = suggestedParagraphs(op, canonicalProj);
    if (!paragraphs) {
      if (!SIMPLE_INLINE_KINDS.has(op.kind)) return false;
      if (isDisplayEquationLatex(op.replacement)) return false;
      if (/[\r\n]/.test(op.replacement)) return false;
    }

    const fitsRange = inlineRanges.some((range) => op.from >= range.from && op.to <= range.to);
    if (!fitsRange && paragraphs?.after === undefined) return false;

    const conflicts = occupiedRanges.some(
      (occ) =>
        rangesOverlap(op.from, op.to, occ.from, occ.to) ||
        (op.from === op.to && occ.from === occ.to && op.from === occ.from),
    );
    if (conflicts) return false;
  }
  return true;
}

/**
 * Project active single-block inline `pending`/`draft` revisions directly into the editable
 * ProseMirror document using `pending_delete` and `pending_insert` marks so the cursor can move
 * natively across them and subsequent typing coalesces cleanly.
 */
export function hydrateInlineRevisionsIntoDoc(
  _source: string,
  relPath: string,
  canonicalProj: ProjectionResult,
  revisions: Revision[],
): { doc: PMNode; hydratedRevisionIds: Set<string> } {
  const hydratedRevisionIds = new Set<string>();
  const occupiedRanges: Array<{ from: number; to: number }> = [];
  const opsToApply: Array<{ rev: Revision; op: SourceOp }> = [];

  for (const rev of revisions) {
    if (!isHydratableInlineRevision(rev, relPath, canonicalProj, occupiedRanges)) {
      continue;
    }
    hydratedRevisionIds.add(rev.revisionId);
    for (const op of rev.sourceOps) {
      occupiedRanges.push({ from: op.from, to: op.to });
      opsToApply.push({ rev, op });
    }
  }

  if (opsToApply.length === 0) {
    return { doc: canonicalProj.doc, hydratedRevisionIds };
  }

  // Apply from largest canonical offset to smallest so earlier source positions do not shift.
  opsToApply.sort((a, b) => {
    if (b.op.from !== a.op.from) return b.op.from - a.op.from;
    return b.op.to - a.op.to;
  });

  let state = EditorState.create({ schema: palimtexSchema, doc: canonicalProj.doc });

  for (const { rev, op } of opsToApply) {
    const insMark = palimtexSchema.marks.pending_insert.create({
      revisionId: rev.revisionId,
      kind: 'insert',
    });
    const marked = (nodes: readonly PMNode[]) =>
      nodes.map((n) => n.mark(insMark.addToSet(n.marks)));
    const paragraphs = suggestedParagraphs(op, canonicalProj);
    if (paragraphs?.after !== undefined) {
      const block = canonicalProj.entries[paragraphs.after];
      const [last] = liveBlocks(canonicalProj, state.doc)
        .filter(({ entry }) => entry === block)
        .slice(-1);
      const added = paragraphs.parts.slice(1).map((words) => {
        const { nodes } = inlineTokensToPMNodes(words, 0, [], []);
        return palimtexSchema.nodes.paragraph.create(null, marked(nodes));
      });
      state = state.apply(state.tr.insert(last!.end, added));
      continue;
    }
    const mapped = resolveSourceRangeToPmRange(canonicalProj, op.from, op.to, state.doc);
    if (!mapped || !mapped.inline) continue;

    let tr = state.tr;
    if (mapped.to > mapped.from) {
      const delMark = palimtexSchema.marks.pending_delete.create({
        revisionId: rev.revisionId,
        kind: 'delete',
      });
      tr = tr.addMark(mapped.from, mapped.to, delMark);
    }

    let at = mapped.to;
    // A paragraph with nothing in it yet has no words where the others were read from.
    const putIn = wordsPutIn(op, canonicalProj)?.filter((words) => words.length > 0) ?? [];
    // Half of a pair typed yet: its letters, as they were typed.
    const isTyped = rev.status === 'draft' && leavesHalf(canonicalProj.source, [op]);
    const parts = op.replacement.split(PARAGRAPH_END).map((latex) => {
      if (isTyped) return latex ? [palimtexSchema.text(latex)] : [];
      return withoutFormats(latex) ? (putIn.shift() ?? []) : [];
    });
    parts.forEach((words, i) => {
      if (i > 0) {
        tr = tr.split(at);
        at += 2;
      }
      if (words.length === 0) return;
      const before = tr.doc.content.size;
      tr = tr.insert(at, marked(words));
      at += tr.doc.content.size - before;
    });

    if (tr.docChanged) {
      state = state.apply(tr);
    }
  }

  return { doc: state.doc, hydratedRevisionIds };
}

/** The file's blocks from one to another, and the edits there that are drawn as the blocks they make. */
interface EditedBlocks {
  first: number;
  last: number;
  edits: Array<{ op: SourceOp; revisionId: string }>;
}

/**
 * `doc` with the file's blocks as `rev` makes them, for one the words alone cannot show (an item
 * put in a list, two paragraphs made one): what it puts in is marked. The suggestions `doc` shows
 * already (`there`) are drawn with it in those blocks: those `inWords` in their words, any other as
 * the blocks it makes. Undefined when it cannot.
 */
export function withEditedBlocks(
  source: string,
  proj: ProjectionResult,
  doc: PMNode,
  rev: Revision,
  there: readonly Revision[],
  inWords: ReadonlySet<string>,
): PMNode | undefined {
  const holding = (at: number) =>
    proj.entries.flatMap((e, i) =>
      !e.command && at >= e.contentFrom && at <= e.contentTo ? [i] : [],
    );
  const stretches: EditedBlocks[] = [];
  const edits = [...there.filter(({ revisionId }) => !inWords.has(revisionId)), rev]
    .flatMap(({ revisionId, sourceOps }) => sourceOps.map((op) => ({ op, revisionId })))
    .sort((a, b) => a.op.from - b.op.from || a.op.to - b.op.to);
  for (const edit of edits) {
    const [first, last] = [holding(edit.op.from)[0], holding(edit.op.to).at(-1)];
    if (first === undefined || last === undefined || first > last) {
      if (edit.revisionId === rev.revisionId) return undefined;
      continue;
    }
    const before = stretches.at(-1);
    if (before && first <= before.last) {
      before.last = Math.max(before.last, last);
      before.edits.push(edit);
    } else stretches.push({ first, last, edits: [edit] });
  }
  const words = there.filter(({ revisionId }) => inWords.has(revisionId));
  return stretches
    .filter((one) => one.edits.some(({ revisionId }) => revisionId === rev.revisionId))
    .reduce<PMNode | undefined>(
      (page, one) => page && withBlocksDrawn(source, proj, page, one, words),
      doc,
    );
}

/** `doc` with some blocks as their edits make them, and the suggestions `inWords` in their words. */
function withBlocksDrawn(
  source: string,
  proj: ProjectionResult,
  doc: PMNode,
  { edits, ...blocks }: EditedBlocks,
  inWords: readonly Revision[],
): PMNode | undefined {
  const [first, last] = [proj.entries[blocks.first]!, proj.entries[blocks.last]!];
  const { blockId, contentFrom } = first;
  const ops = edits.map(({ op }) => op);
  const text = redoneIn(source, contentFrom, last.contentTo, ops);
  if (text === undefined) return undefined;
  const made = projectLatexToDoc(text);
  if (made.isEmptyPlaceholder || made.entries.some((entry) => entry.command)) return undefined;
  const changes = ops.map((op) => changeOf(op, contentFrom));
  const others = inWords.map((rev) => ({
    ...rev,
    sourceOps: rev.sourceOps
      .filter((op) => op.from >= contentFrom && op.to <= last.contentTo)
      .flatMap((op) =>
        (changesAfter([changeOf(op, contentFrom)], changes) ?? []).map(
          ({ from, removed, inserted }) =>
            makeOp(text, op.relPath, from, from + removed.length, inserted, op.kind),
        ),
      ),
  }));
  const { doc: words } = hydrateInlineRevisionsIntoDoc(text, ops[0]!.relPath, made, others);
  const drawn = withEditsMarked(proj, made, words, edits, contentFrom);
  // Paragraphs with nothing in them yet are no blocks of the file.
  const empty = (breaks: RegExp) =>
    Array.from({ length: (breaks.exec(text)?.[0].length ?? 0) / PARAGRAPH_END.length }, () =>
      palimtexSchema.nodes.paragraph.create(),
    );
  const nodes = [...empty(/^(?:\n\n)+/), ...drawn.content.content, ...empty(/(?:\n\n)+$/)].map(
    (node, index) => {
      const place =
        index === 0
          ? { blockId, sourceFrom: contentFrom, sourceTo: first.contentTo }
          : { blockId: '', sourceFrom: -1, sourceTo: -1 };
      return node.type.create({ ...node.attrs, ...place }, node.content);
    },
  );
  const page: PMNode[] = [];
  let entry: ProjectedBlockEntry | undefined;
  for (const block of liveBlocks(proj, doc)) {
    entry = block.entry ?? entry;
    const isEdited = entry && entry.contentFrom >= contentFrom && entry.contentTo <= last.contentTo;
    page.push(...(isEdited ? nodes.splice(0) : [block.node]));
  }
  return nodes.length === 0 ? doc.type.create(doc.attrs, page) : undefined;
}

/** An edit as a change of the text from `from` on. */
const changeOf = (op: SourceOp, from: number): TextChange => ({
  from: op.from - from,
  removed: op.expectedOriginal,
  inserted: op.replacement,
});

/** One letter, or a thing shown as one unit, and how it is shown; or where a paragraph ends. */
interface Place {
  at: number;
  how: string;
  letter: string;
  /** It alone; none where a paragraph ends. */
  node?: PMNode;
}

/** The words of `doc` between two places, letter by letter, but for those suggestions put in. */
function placesIn(doc: PMNode, from: number, to: number): Place[] {
  const places: Place[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    const last = places.at(-1);
    if (node.isTextblock && last) places.push({ at: last.at + 1, how: '', letter: '\n' });
    if (!node.isInline || node.marks.some(isPendingMark)) return;
    const how = JSON.stringify([node.attrs.raw, getFormatMarks(node.marks)]);
    for (let at = Math.max(from, pos); at < Math.min(to, pos + node.nodeSize); at++) {
      const letter = node.isText ? node.cut(at - pos, at - pos + 1) : node;
      places.push({ at, how, letter: letter.text ?? '\ufffc', node: letter });
    }
  });
  return places;
}

/** What is in the place of what: other words, or the same in other formats. */
interface Difference {
  was: Place[];
  now: Place[];
  /** Where it is in the text now. */
  at: number;
}

/** The places that differ between some words of the file and what an edit makes of them. */
function placesThatDiffer(
  was: readonly Place[],
  now: readonly Place[],
  start: number,
): Difference[] {
  const all: Difference[] = [];
  let [i, j] = [0, 0];
  let isInOne = false;
  const pass = (removed: number, inserted: number, isSame: boolean) => {
    if (!isSame && !isInOne) {
      const before = now[j - 1];
      all.push({ was: [], now: [], at: now[j]?.at ?? (before ? before.at + 1 : start) });
    }
    if (!isSame) {
      all.at(-1)!.was.push(...was.slice(i, i + removed));
      all.at(-1)!.now.push(...now.slice(j, j + inserted));
    }
    isInOne = !isSame;
    [i, j] = [i + removed, j + inserted];
  };
  const passUpTo = (end: number) => {
    while (i < end) pass(1, 1, was[i]!.how === now[j]!.how);
  };
  const letters = (places: readonly Place[]) => places.map(({ letter }) => letter).join('');
  for (const { from, removed, inserted } of textChanges(letters(was), letters(now))) {
    passUpTo(from);
    pass(removed.length, inserted.length, false);
  }
  passUpTo(was.length);
  return all;
}

/**
 * `doc`, the blocks `edits` of the file's text from `start` on made, with what they put in marked
 * and what they take out struck, as typing gives it. The file's own words in them are neither.
 */
function withEditsMarked(
  proj: ProjectionResult,
  made: ProjectionResult,
  doc: PMNode,
  edits: EditedBlocks['edits'],
  start: number,
): PMNode {
  const { tr } = EditorState.create({ schema: palimtexSchema, doc });
  const struck: Array<{ at: number; words: PMNode[] }> = [];
  let grown = 0;
  for (const { op, revisionId } of edits) {
    const from = op.from - start + grown;
    grown += op.replacement.length - op.expectedOriginal.length;
    const old = resolveSourceRangeToPmRange(proj, op.from, op.to);
    const put = resolveSourceRangeToPmRange(made, from, from + op.replacement.length, doc);
    if (!old || !put) continue;
    const putIn = palimtexSchema.marks.pending_insert.create({ revisionId, kind: 'insert' });
    const takenOut = palimtexSchema.marks.pending_delete.create({ revisionId, kind: 'delete' });
    const was = placesIn(proj.doc, old.from, old.to);
    const now = placesIn(doc, put.from, put.to);
    // Where paragraphs end is no word: it counts only where more words are the same by it.
    const isWord = ({ node }: Place) => node !== undefined;
    const byWords = placesThatDiffer(was.filter(isWord), now.filter(isWord), put.from);
    const byParagraphs = placesThatDiffer(was, now, put.from);
    const size = (all: readonly Difference[]) =>
      all.flatMap((one) => [...one.was, ...one.now]).filter(isWord).length;
    for (const one of size(byWords) <= size(byParagraphs) ? byWords : byParagraphs) {
      const runs: Array<{ from: number; to: number }> = [];
      for (const { at } of one.now.filter(isWord)) {
        const last = runs.at(-1);
        if (last?.to === at) last.to += 1;
        else runs.push({ from: at, to: at + 1 });
      }
      for (const { from, to } of runs) tr.addMark(from, to, putIn);
      const words = one.was.flatMap(({ node }) => node?.mark(takenOut.addToSet(node.marks)) ?? []);
      if (words.length > 0 && doc.resolve(one.at).parent.inlineContent)
        struck.push({ at: one.at, words });
    }
  }
  for (const { at, words } of struck.reverse()) tr.insert(at, words);
  return tr.doc;
}

export function findAdjacentRevisionId(doc: PMNode, from: number, to: number): string {
  const $from = doc.resolve(from);
  const before = $from.nodeBefore;
  if (before) {
    const rev =
      getPendingInsertMark(before)?.attrs.revisionId ??
      getPendingDeleteMark(before)?.attrs.revisionId;
    if (typeof rev === 'string' && rev.length > 0) return rev;
  }
  const $to = doc.resolve(to);
  const after = $to.nodeAfter;
  if (after) {
    const rev =
      getPendingInsertMark(after)?.attrs.revisionId ??
      getPendingDeleteMark(after)?.attrs.revisionId;
    if (typeof rev === 'string' && rev.length > 0) return rev;
  }
  if (to > from) {
    let found = '';
    doc.nodesBetween(from, to, (node) => {
      if (found) return false;
      if (node.isInline) {
        const rev =
          getPendingInsertMark(node)?.attrs.revisionId ??
          getPendingDeleteMark(node)?.attrs.revisionId;
        if (typeof rev === 'string' && rev.length > 0) {
          found = rev;
          return false;
        }
      }
      return undefined;
    });
    if (found) return found;
  }
  return '';
}

function normalizeContiguousPendingInsertMarks(
  tr: Transaction,
  touchFrom: number,
  touchTo: number,
  preferredRevId: string,
): void {
  const doc = tr.doc;
  const $from = doc.resolve(Math.max(0, Math.min(touchFrom, doc.content.size)));
  const parent = $from.parent;
  if (!isInlineBlockType(parent.type.name)) return;

  const blockStart = $from.start($from.depth);
  const relFrom = Math.max(0, touchFrom - blockStart);
  const relTo = Math.min(parent.content.size, Math.max(relFrom, touchTo - blockStart));

  const children: Array<{ from: number; to: number; node: PMNode; insRevId: string | null }> = [];
  let offset = 0;
  parent.forEach((child) => {
    const end = offset + child.nodeSize;
    const ins = getPendingInsertMark(child);
    children.push({
      from: blockStart + offset,
      to: blockStart + end,
      node: child,
      insRevId: ins ? String(ins.attrs.revisionId ?? '') : null,
    });
    offset = end;
  });

  // Find index range of children overlapping [blockStart + relFrom, blockStart + relTo]
  let firstIdx = -1;
  let lastIdx = -1;
  for (let i = 0; i < children.length; i++) {
    const c = children[i]!;
    if (c.to > blockStart + relFrom && c.from < blockStart + relTo) {
      if (firstIdx === -1) firstIdx = i;
      lastIdx = i;
    }
  }
  if (firstIdx === -1) return;

  while (firstIdx > 0 && children[firstIdx - 1]!.insRevId !== null) {
    firstIdx -= 1;
  }
  while (lastIdx + 1 < children.length && children[lastIdx + 1]!.insRevId !== null) {
    lastIdx += 1;
  }

  let unifiedRevId = preferredRevId;
  if (!unifiedRevId) {
    for (let i = firstIdx; i <= lastIdx; i++) {
      if (children[i]!.insRevId) {
        unifiedRevId = children[i]!.insRevId!;
        break;
      }
    }
  }

  const targetMark = palimtexSchema.marks.pending_insert.create({
    revisionId: unifiedRevId,
    kind: 'insert',
  });
  for (let i = firstIdx; i <= lastIdx; i++) {
    const c = children[i]!;
    if (c.insRevId === null) continue;
    const existing = getPendingInsertMark(c.node);
    if (!existing || !existing.eq(targetMark)) {
      tr.addMark(c.from, c.to, targetMark);
    }
  }
}

function stripPendingDelete(node: PMNode): PMNode {
  const delMark = getPendingDeleteMark(node);
  return delMark ? node.mark(delMark.removeFromSet(node.marks)) : node;
}

/** Paragraphs pasted: put in after the words they replace, which are struck. */
function suggestPastedParagraphs(state: EditorState, tr: Transaction): Transaction | null {
  const [step] = tr.steps;
  if (tr.steps.length !== 1 || !(step instanceof ReplaceStep)) return null;
  const { from, to, slice } = step;
  const $from = state.doc.resolve(from);
  if ($from.depth !== 1 || !$from.sameParent(state.doc.resolve(to))) return null;
  const { paragraph } = palimtexSchema.nodes;
  if ($from.parent.type !== paragraph || slice.content.childCount === 0) return null;
  const mark = palimtexSchema.marks.pending_insert.create({ revisionId: '', kind: 'insert' });
  const pasted: PMNode[] = [];
  slice.content.forEach((node) => {
    if (node.type !== paragraph) return;
    const words = wordsOf(node, 0).map((word) => word.node.mark(mark.addToSet(word.node.marks)));
    pasted.push(paragraph.create(null, words));
  });
  if (pasted.length < slice.content.childCount) return null;
  const struck =
    to > from ? rewriteSuggestingTransaction(state, state.tr.delete(from, to)) : state.tr;
  const at = struck.mapping.map(to);
  struck.replace(at, at, new Slice(Fragment.from(pasted), slice.openStart, slice.openEnd));
  const end = struck.mapping.slice(struck.steps.length - 1).map(at);
  return struck
    .setMeta(trackChangesMetaKey, true)
    .setSelection(TextSelection.near(struck.doc.resolve(end), -1));
}

/**
 * Intercept a Suggesting-mode inline `Transaction` and rewrite edits so:
 * - Newly typed text/atoms receive `pending_insert`.
 * - Deleting canonical text keeps it visible with `pending_delete` instead of removing it.
 * - Deleting/backspacing an unaccepted `pending_insert` removes only the inserted nodes.
 * - Backspace/Delete over already-`pending_delete` characters moves the cursor smoothly across them.
 */
export function rewriteSuggestingTransaction(oldState: EditorState, tr: Transaction): Transaction {
  if (!tr.docChanged || tr.getMeta(trackChangesMetaKey) || tr.getMeta('history$')) {
    return tr;
  }

  const pasted = suggestPastedParagraphs(oldState, tr);
  if (pasted) return pasted;

  const replaceSteps: ReplaceStep[] = [];
  for (const step of tr.steps) {
    if (!(step instanceof ReplaceStep)) {
      return tr;
    }
    if (step.slice.openStart !== 0 || step.slice.openEnd !== 0) {
      return tr;
    }
    let allInline = true;
    step.slice.content.forEach((n) => {
      if (!n.isInline) allInline = false;
    });
    if (!allInline) {
      return tr;
    }
    replaceSteps.push(step);
  }

  if (replaceSteps.length === 0) return tr;

  // Validate single-block inline edits against a running doc simulation.
  let simDoc = oldState.doc;
  for (const step of replaceSteps) {
    const $from = simDoc.resolve(step.from);
    const $to = simDoc.resolve(step.to);
    if (!$from.sameParent($to) || !isInlineBlockType($from.parent.type.name)) {
      return tr;
    }
    const res = step.apply(simDoc);
    if (res.failed || !res.doc) return tr;
    simDoc = res.doc;
  }

  // Special case: single-character Backspace/Delete across already-deleted canonical chars moves cursor cleanly.
  if (replaceSteps.length === 1 && oldState.selection.empty) {
    const step = replaceSteps[0]!;
    if (step.slice.size === 0 && step.to - step.from === 1) {
      let coversOnlyDeletedCanonical = true;
      let sawInline = false;
      oldState.doc.nodesBetween(step.from, step.to, (node) => {
        if (!node.isInline) return undefined;
        sawInline = true;
        if (!getPendingDeleteMark(node) || getPendingInsertMark(node)) {
          coversOnlyDeletedCanonical = false;
          return false;
        }
        return undefined;
      });
      if (sawInline && coversOnlyDeletedCanonical) {
        const navTr = oldState.tr.setMeta(trackChangesMetaKey, true);
        if (oldState.selection.from === step.to) {
          navTr.setSelection(TextSelection.create(navTr.doc, step.from));
          return navTr;
        }
        if (oldState.selection.from === step.from) {
          navTr.setSelection(TextSelection.create(navTr.doc, step.to));
          return navTr;
        }
      }
    }
  }

  const newTr = oldState.tr.setMeta(trackChangesMetaKey, true);

  // Track mapping from input `tr`'s intermediate doc positions to `newTr.doc` positions.
  // Since prior ReplaceSteps might map identically when rewritten incrementally, map original steps step-by-step
  // only cleanly when length === 1, or compute cumulative offset shifts for multi-step input rules.
  for (let idx = 0; idx < replaceSteps.length; idx++) {
    const step = replaceSteps[idx]!;
    const curDoc = newTr.doc;
    // Remap step.from/to through the delta between `oldState` up to `idx` vs `newTr`:
    // For single-step edits (99% of edits) from === step.from and to === step.to.
    // For multi-step edits (InputRules = insert '}' + replaceWith), step 1 maps cleanly via tr.steps[0].getMap() vs newTr.steps[0].getMap().
    let from = step.from;
    let to = step.to;
    if (idx > 0) {
      // Undo intermediate steps back to step 0 baseline, then forward-map through newTr!
      let origPosFrom = from;
      let origPosTo = to;
      for (let prev = idx - 1; prev >= 0; prev--) {
        const inv = replaceSteps[prev]!.getMap().invert();
        origPosFrom = inv.map(origPosFrom, -1);
        origPosTo = inv.map(origPosTo, 1);
      }
      from = newTr.mapping.map(origPosFrom, -1);
      to = newTr.mapping.map(origPosTo, 1);
    }

    const revId = findAdjacentRevisionId(curDoc, from, to);
    const delMark = palimtexSchema.marks.pending_delete.create({
      revisionId: revId,
      kind: 'delete',
    });
    const insMark = palimtexSchema.marks.pending_insert.create({
      revisionId: revId,
      kind: 'insert',
    });

    const sliceStartStepIdx = newTr.steps.length;

    if (to > from) {
      const segments: Array<{ from: number; to: number; isInserted: boolean }> = [];
      curDoc.nodesBetween(from, to, (node, pos) => {
        if (!node.isInline) return undefined;
        const segFrom = Math.max(from, pos);
        const segTo = Math.min(to, pos + node.nodeSize);
        if (segTo <= segFrom) return undefined;
        segments.push({
          from: segFrom,
          to: segTo,
          isInserted: Boolean(getPendingInsertMark(node)),
        });
        return false;
      });

      // Apply segments right-to-left so earlier positions in `curDoc` stay valid.
      for (let s = segments.length - 1; s >= 0; s--) {
        const seg = segments[s]!;
        if (seg.isInserted) {
          newTr.delete(seg.from, seg.to);
        } else {
          newTr.addMark(seg.from, seg.to, delMark);
        }
      }
    }

    const sliceMapping = newTr.mapping.slice(sliceStartStepIdx);
    const mappedFrom = sliceMapping.map(from, -1);
    const mappedTo = Math.max(mappedFrom, sliceMapping.map(to, -1));

    if (step.slice.size > 0) {
      const insertedNodes: PMNode[] = [];
      step.slice.content.forEach((child) => {
        const clean = stripPendingDelete(child);
        insertedNodes.push(clean.mark(insMark.addToSet(clean.marks)));
      });
      let insertedSize = 0;
      for (const n of insertedNodes) insertedSize += n.nodeSize;
      newTr.insert(mappedTo, insertedNodes);
      normalizeContiguousPendingInsertMarks(newTr, mappedTo, mappedTo + insertedSize, revId);
      newTr.setSelection(TextSelection.create(newTr.doc, mappedTo + insertedSize));
    } else {
      const isForwardDelete =
        replaceSteps.length === 1 &&
        oldState.selection.empty &&
        oldState.selection.from === step.from;
      const caretPos = isForwardDelete ? mappedTo : mappedFrom;
      newTr.setSelection(TextSelection.create(newTr.doc, caretPos));
    }
  }

  if (tr.storedMarksSet && tr.storedMarks) {
    const clean = tr.storedMarks.some((m) => m.type.name === 'pending_delete')
      ? tr.storedMarks.filter((m) => m.type.name !== 'pending_delete')
      : tr.storedMarks;
    newTr.setStoredMarks(clean);
  }
  return newTr;
}

function serializeNodesWithSurroundingMarks(
  nodes: PMNode[],
  startOpenFmt: Mark[],
  endRequiredFmt: Mark[],
): string {
  let out = '';
  let last: PMNode | undefined;
  const openFmt: Mark[] = [...startOpenFmt];

  const closeTo = (depth: number) => {
    while (openFmt.length > depth) {
      openFmt.pop();
      out += '}';
    }
  };

  for (const child of nodes) {
    const childFmt = getFormatMarks(child.marks);
    const common = commonMarkPrefixLength(openFmt, childFmt);
    closeTo(common);
    while (openFmt.length < childFmt.length) {
      const m = childFmt[openFmt.length]!;
      openFmt.push(m);
      out += openTagForFormatMark(m);
    }
    const words = child.isText ? (child.text ?? '') : String(child.attrs.raw ?? '');
    out += afterCommand(last, words, out) + words;
    last = child;
  }

  const endCommon = commonMarkPrefixLength(openFmt, endRequiredFmt);
  closeTo(endCommon);
  while (openFmt.length < endRequiredFmt.length) {
    const m = endRequiredFmt[openFmt.length]!;
    openFmt.push(m);
    out += openTagForFormatMark(m);
  }

  return out;
}

/**
 * Strip Track Changes marks back to canonical inline nodes (drops `pending_insert` nodes and removes
 * `pending_delete` marks). Used to detect whether canonical text/structure itself was modified.
 */
function stripTrackChangesToCanonicalBlock(node: PMNode): PMNode {
  return mapInlineBlocks(node, (container) => {
    const kept: PMNode[] = [];
    container.forEach((child) => {
      if (getPendingInsertMark(child)) return;
      kept.push(stripPendingDelete(child));
    });
    return container.type.create(container.attrs, kept, container.marks);
  });
}

/** A block with `change` applied to each paragraph, heading or caption in it (a list's items too). */
function mapInlineBlocks(node: PMNode, change: (container: PMNode) => PMNode): PMNode {
  if (isInlineBlockType(node.type.name)) return change(node);
  if (node.isAtom || node.childCount === 0) return node;
  const children: PMNode[] = [];
  node.forEach((child) => children.push(mapInlineBlocks(child, change)));
  return node.type.create(node.attrs, children, node.marks);
}

/**
 * Produce the clean proposed document by dropping `pending_delete` nodes and stripping `pending_insert` marks.
 */
function stripDeletedForProposedDoc(doc: PMNode): PMNode {
  const cleanInline = (container: PMNode): PMNode => {
    const kept: PMNode[] = [];
    container.forEach((child) => {
      if (getPendingDeleteMark(child) && !getPendingInsertMark(child)) return;
      const ins = getPendingInsertMark(child);
      const del = getPendingDeleteMark(child);
      let cleaned = child;
      if (ins) cleaned = cleaned.mark(ins.removeFromSet(cleaned.marks));
      if (del) cleaned = cleaned.mark(del.removeFromSet(cleaned.marks));
      kept.push(cleaned);
    });
    return container.type.create(container.attrs, kept, container.marks);
  };

  return mapInlineBlocks(doc, cleanInline);
}

function collectTouchedRevisionIdsFromNode(node: PMNode, out: Set<string>): void {
  if (node.isInline) {
    const insId = getPendingInsertMark(node)?.attrs.revisionId;
    const delId = getPendingDeleteMark(node)?.attrs.revisionId;
    if (typeof insId === 'string' && insId) out.add(insId);
    if (typeof delId === 'string' && delId) out.add(delId);
    return;
  }
  node.forEach((child) => collectTouchedRevisionIdsFromNode(child, out));
}

function hasPendingWords(node: PMNode): boolean {
  if (node.isInline) return node.marks.some(isPendingMark);
  return node.children.some(hasPendingWords);
}

function inlineNodeRawLength(child: PMNode): number {
  return child.isText ? (child.text?.length ?? 0) : String(child.attrs.raw ?? '').length;
}

/** Words of the editable text and where they are; none for a paragraph's end. */
interface LiveWords {
  node: PMNode;
  at?: number;
}

/** How much of two texts is the same formatting commands, at their start and at their end. */
function sameCommands(a: string, b: string): [number, number] {
  const same = (at: RegExp, x: string, y: string) => {
    const command = at.exec(x)?.[0];
    return command !== undefined && command === at.exec(y)?.[0] ? command.length : 0;
  };
  let [start, end] = [0, 0];
  const rest = (text: string) => text.slice(start, text.length - end);
  for (let n; (n = same(COMMAND_FIRST, rest(a), rest(b)));) start += n;
  for (let n; (n = same(COMMAND_LAST, rest(a), rest(b)));) end += n;
  return [start, end];
}

function extractInlineRuns(
  source: string,
  relPath: string,
  entry: ProjectedBlockEntry,
  words: readonly LiveWords[],
  serFrom: number,
): ExtractedTrackedRun[] {
  const runs: ExtractedTrackedRun[] = [];
  let canonSerIdx = serFrom;
  const openCanonFmt: Mark[] = [];

  let inRun = false;
  let runSerFrom = 0;
  let runSerTo = 0;
  let openCanonAtRunStart: Mark[] = [];
  let minPreservedDepth = 0;
  let insertedChildren: PMNode[] = [];
  let touchedIds = new Set<string>();
  let drawnAt: ExtractedTrackedRun['drawnAt'] = [];
  /** The last words before the run that stay. */
  let lastKept: PMNode | undefined;

  const flushRun = (nextUnchangedFmt: Mark[]) => {
    if (!inRun) return;

    // Close canonical marks down to common prefix with nextUnchangedFmt.
    const commonWithNext = commonMarkPrefixLength(openCanonFmt, nextUnchangedFmt);
    while (openCanonFmt.length > commonWithNext) {
      const closingMark = openCanonFmt[openCanonFmt.length - 1]!;
      const openedInsideRun = openCanonFmt.length > minPreservedDepth;
      const droppedByReplacement =
        insertedChildren.length > 0 &&
        insertedChildren.some((c) => !getFormatMarks(c.marks).some((m) => m.eq(closingMark)));
      if (openedInsideRun || droppedByReplacement) {
        openCanonFmt.pop();
        canonSerIdx += 1;
        runSerTo = canonSerIdx;
        if (openCanonFmt.length < minPreservedDepth) {
          minPreservedDepth = openCanonFmt.length;
        }
      } else {
        break;
      }
    }

    const written = serializeNodesWithSurroundingMarks(
      insertedChildren,
      openCanonAtRunStart,
      openCanonFmt,
    );
    const start = serIdxToOrigOffset(entry, runSerFrom);
    const end = Math.max(start, serIdxToOrigOffset(entry, runSerTo));
    const [atStart, atEnd] = sameCommands(source.slice(start, end), written);
    const [origFrom, origTo] = [start + atStart, end - atEnd];
    const words = written.slice(atStart, written.length - atEnd);
    const before = source.slice(Math.max(0, origFrom - 40), origFrom);
    const after = source.slice(origTo, origTo + 1);
    const apart = afterItemCommand(before, words) || afterCommand(lastKept, words || after, before);
    const put = apart + words;
    const replacement = put + (words && afterCommand(insertedChildren.at(-1), after, put));
    if (source.slice(origFrom, origTo) !== replacement) {
      const kind: SourceOpKind =
        origFrom !== origTo
          ? replacement.length === 0
            ? 'delete'
            : 'replace'
          : replacement.replaceAll(PARAGRAPH_END, '').length === 0
            ? 'paragraph_split'
            : 'insert';
      runs.push({
        op: makeOp(source, relPath, origFrom, origTo, replacement, kind),
        touchedRevisionIds: [...touchedIds],
        drawnAt,
      });
    }

    // Advance any remaining canonical closes needed before nextUnchangedFmt (these stay outside run).
    while (openCanonFmt.length > commonWithNext) {
      openCanonFmt.pop();
      canonSerIdx += 1;
    }

    inRun = false;
    insertedChildren = [];
    touchedIds = new Set<string>();
    drawnAt = [];
  };

  for (const { node: child, at } of words) {
    const insMark = getPendingInsertMark(child);
    const delMark = getPendingDeleteMark(child);

    if (insMark) {
      if (!inRun) {
        inRun = true;
        runSerFrom = canonSerIdx;
        runSerTo = canonSerIdx;
        openCanonAtRunStart = [...openCanonFmt];
        minPreservedDepth = openCanonAtRunStart.length;
      }
      const rid = insMark.attrs.revisionId;
      if (typeof rid === 'string' && rid) touchedIds.add(rid);
      insertedChildren.push(child);
      if (at !== undefined) drawnAt.push({ from: at, to: at + child.nodeSize });
      continue;
    }

    if (delMark) {
      const childFmt = getFormatMarks(child.marks);
      const common = commonMarkPrefixLength(openCanonFmt, childFmt);

      if (!inRun) {
        // Close tags that ended before this deleted child first (they stay canonical).
        while (openCanonFmt.length > common) {
          openCanonFmt.pop();
          canonSerIdx += 1;
        }
        inRun = true;
        runSerFrom = canonSerIdx;
        runSerTo = canonSerIdx;
        openCanonAtRunStart = [...openCanonFmt];
        minPreservedDepth = openCanonAtRunStart.length;
      } else {
        while (openCanonFmt.length > common) {
          openCanonFmt.pop();
          canonSerIdx += 1;
          if (openCanonFmt.length < minPreservedDepth) {
            minPreservedDepth = openCanonFmt.length;
          }
        }
      }

      while (openCanonFmt.length < childFmt.length) {
        const m = childFmt[openCanonFmt.length]!;
        openCanonFmt.push(m);
        canonSerIdx += openTagForFormatMark(m).length;
      }

      const rid = delMark.attrs.revisionId;
      if (typeof rid === 'string' && rid) touchedIds.add(rid);
      canonSerIdx += inlineNodeRawLength(child);
      runSerTo = canonSerIdx;
      if (at !== undefined) drawnAt.push({ from: at, to: at + child.nodeSize });
      continue;
    }

    // Unchanged canonical child
    const childFmt = getFormatMarks(child.marks);
    if (inRun) {
      flushRun(childFmt);
    } else {
      const common = commonMarkPrefixLength(openCanonFmt, childFmt);
      while (openCanonFmt.length > common) {
        openCanonFmt.pop();
        canonSerIdx += 1;
      }
    }

    while (openCanonFmt.length < childFmt.length) {
      const m = childFmt[openCanonFmt.length]!;
      openCanonFmt.push(m);
      canonSerIdx += openTagForFormatMark(m).length;
    }
    canonSerIdx += inlineNodeRawLength(child);
    lastKept = child;
  }

  if (inRun) {
    flushRun([]);
  }

  return runs;
}

const wordsOf = (node: PMNode, at: number): LiveWords[] => {
  const words: LiveWords[] = [];
  node.forEach((child, offset) => words.push({ node: child, at: at + offset }));
  return words;
};

const isAllInserted = (node: PMNode): boolean =>
  wordsOf(node, 0).every((words) => getPendingInsertMark(words.node));

/**
 * The changes in one block of the file, each by itself: its words, the place where a paragraph
 * was cut in two, and paragraphs put in after it. Null when it was changed in another way (its
 * formatting, two paragraphs made one).
 */
function changesInBlock(
  { source, blocks }: ProjectionResult,
  relPath: string,
  parts: readonly LiveBlock[],
  /** Where the block ends in the file, with all of a caption's figure. */
  blockEnd: number,
): ExtractedTrackedRun[] | null {
  const [first, ...more] = parts as [LiveBlock, ...LiveBlock[]];
  const entry = first.entry!;
  const isWhole = (node: PMNode) =>
    JSON.stringify(stripTrackChangesToCanonicalBlock(node).toJSON()) === entry.initialJson;
  const given = (runs: ExtractedTrackedRun[], shown: string) =>
    givesBlock(
      source,
      entry,
      runs.map((run) => run.op),
      shown,
    );

  if (more.length > 0 && parts.every(({ node }) => node.type.name === 'paragraph')) {
    const end = palimtexSchema.text(PARAGRAPH_END, [
      palimtexSchema.marks.pending_insert.create({ revisionId: '', kind: 'insert' }),
    ]);
    const words = parts.flatMap(({ node, pos }, i) => [
      ...(i > 0 ? [{ node: end }] : []),
      ...wordsOf(node, pos + 1),
    ]);
    const { attrs, marks, type } = first.node;
    const joined = type.create(
      attrs,
      words.map(({ node }) => node),
      marks,
    );
    if (!isWhole(joined)) return null;
    const runs = extractInlineRuns(source, relPath, entry, words, 0);
    const shown = parts.map(({ node }) => serializeBlockNode(stripDeletedForProposedDoc(node)));
    return given(runs, shown.join(PARAGRAPH_END)) ? runs : null;
  }

  if (!more.every(({ node }) => isAllInserted(node)) || !isWhole(first.node)) return null;
  const words = blockRuns(first);
  // Not a block of words, and the same as in the file: only what was put in after it.
  if (words.length === 0 && JSON.stringify(first.node.toJSON()) !== entry.initialJson) return null;
  const runs = words.flatMap((run) =>
    extractInlineRuns(source, relPath, entry, wordsOf(run.node, first.pos + run.at), run.serFrom),
  );
  if (!given(runs, serializeBlockNode(stripDeletedForProposedDoc(first.node)))) return null;
  if (more.length === 0) return runs;
  // The text on the next line, as under a heading, would take the last paragraph's words in.
  const last = more.at(-1)!.node;
  const isOpen = last.type.name === 'paragraph' && serializeBlockNode(last).trim() !== '';
  const { after = '' } = (isOpen && missingBreaks(source, blocks, blockEnd)) || {};
  const added = more.map(({ node }) => PARAGRAPH_END + serializeBlockNode(node)).join('') + after;
  const kind = added.trim().length > 0 ? 'insert' : 'paragraph_split';
  const ids = new Set<string>();
  more.forEach(({ node }) => collectTouchedRevisionIdsFromNode(node, ids));
  runs.push({
    op: makeOp(source, relPath, blockEnd, blockEnd, added, kind),
    touchedRevisionIds: [...ids],
    drawnAt: more.flatMap(({ node, pos }) =>
      wordsOf(node, pos + 1).map(({ node: child, at }) => ({
        from: at!,
        to: at! + child.nodeSize,
      })),
    ),
  });
  return runs;
}

/** Edits right after one another as one: blocks put in and taken out come one by one. */
function asOne(source: string, ops: readonly SourceOp[]): SourceOp[] {
  const all: SourceOp[] = [];
  for (const op of ops) {
    const last = all.at(-1);
    if (last && op.from === last.to) {
      const words = last.replacement + op.replacement;
      const kind = words ? 'paragraph_split' : 'delete';
      all[all.length - 1] = makeOp(source, op.relPath, last.from, op.to, words, kind);
    } else all.push(op);
  }
  return all;
}

/** What can stand between a block taken out and its words put in elsewhere: no words. */
const NO_WORDS = /^(?:[}\s]|\\(?:begin|end)\{[^{}]*\}|\\item\b)*$/;

/**
 * Whether a change of whole blocks comes right after another, but for what a block ends with: the
 * end of a word, or a full stop, can be what the words before and after have in common.
 */
export const isNextTo = (source: string, last: SourceOp, op: SourceOp): boolean =>
  NO_WORDS.test(source.slice(last.to, Math.max(last.to, op.from)).replace(/^\S+/, ''));

/**
 * A block taken out, and what is put in right beside it, as one change: a paragraph made a list,
 * joined to its heading or to an empty one, an item taken out of its list. The suggestions in its
 * words go on in it (KF D143). None when the words are where they were. `hasSuggestions`: whether a
 * stretch of the file has some; without, two are one only where one is put in inside what the other
 * takes out, which could not stand beside each other.
 */
export function movedAsOne(
  source: string,
  ops: readonly SourceOp[],
  hasSuggestions: (from: number, to: number) => boolean = () => true,
): SourceOp[] {
  const all: SourceOp[] = [];
  for (const op of [...ops].sort((a, b) => a.from - b.from || a.to - b.to)) {
    const last = all.at(-1);
    const isGone = (one: SourceOp) => one.from < one.to && !one.replacement;
    const isMoved = last && isGone(last) !== isGone(op);
    const between = last && source.slice(last.to, Math.max(last.to, op.from));
    if (
      !isMoved ||
      !isNextTo(source, last, op) ||
      (op.from >= last.to && !hasSuggestions(last.from, op.to))
    ) {
      all.push(op);
      continue;
    }
    // A block put in before one that is taken out with the blank lines before it.
    const words =
      op.from < last.to
        ? source.slice(last.from, op.from) + op.replacement.replace(/\n\n$/, '')
        : last.replacement + between + op.replacement;
    const [from, to] = [last.from, Math.max(last.to, op.to)];
    all[all.length - 1] = asWordsGive(
      source,
      makeOp(source, op.relPath, from, to, words, 'paragraph_split'),
    );
  }
  return all.filter((op) => op.expectedOriginal !== op.replacement);
}

/**
 * An edit read from whole blocks, as one read from the words is: only the part that changes (a
 * paragraph cut or joined comes as all of its words), no command cut in two, and without the
 * commands that are there both before and after.
 */
function asWordsGive(source: string, op: SourceOp): SourceOp {
  let { from, to, replacement: put } = op;
  if (op.kind === 'paragraph_split' || op.kind === 'paragraph_merge') {
    const changes = textChanges(op.expectedOriginal, put);
    const [first, last] = [changes[0], changes.at(-1)];
    if (!first || !last) return op;
    const same = op.expectedOriginal.length - last.from - last.removed.length;
    [from, to] = [op.from + first.from, op.to - same];
    put = put.slice(first.from, put.length - same);
  }
  const command = /\\[A-Za-z]*$/.exec(source.slice(0, from))?.[0] ?? '';
  if (command && /^[A-Za-z]/.test(source.slice(from, to) || put)) {
    from -= command.length;
    put = command + put;
  }
  const [atStart, atEnd] = sameCommands(source.slice(from, to), put);
  [from, to] = [from + atStart, to - atEnd];
  put = put.slice(atStart, put.length - atEnd);
  const kind = from === to ? (put.trim() ? 'insert' : op.kind) : op.kind;
  return makeOp(
    source,
    op.relPath,
    from,
    to,
    put,
    kind === 'insert' && from < to ? 'replace' : kind,
  );
}

/** What was read from a block's parts on the page, which are the same nodes until it is changed. */
const readBefore = new WeakMap<
  PMNode,
  {
    entry: ProjectedBlockEntry;
    parts: readonly LiveBlock[];
    runs: ExtractedTrackedRun[] | null;
  }
>();

/** The changes in one block of the file, read anew only when it or the file was changed. */
function readBlock(
  proj: ProjectionResult,
  relPath: string,
  parts: readonly LiveBlock[],
  blockEnd: number,
): ExtractedTrackedRun[] | null {
  const [first] = parts as [LiveBlock];
  const entry = first.entry!;
  const before = readBefore.get(first.node);
  const isSame =
    before?.entry === entry &&
    before.parts.length === parts.length &&
    before.parts.every(({ node }, i) => node === parts[i]!.node);
  if (!isSame) {
    const runs = changesInBlock(proj, relPath, parts, blockEnd);
    readBefore.set(first.node, { entry, parts, runs });
    return runs;
  }
  const by = first.pos - before.parts[0]!.pos;
  if (by === 0 || !before.runs) return before.runs;
  return before.runs.map((run) => ({
    ...run,
    drawnAt: run.drawnAt.map(({ from, to }) => ({ from: from + by, to: to + by })),
  }));
}

/**
 * Extract contiguous canonical-anchored revision runs from the current editable ProseMirror document
 * containing inline `pending_insert` and `pending_delete` marks.
 */
export function extractTrackedRuns(
  source: string,
  relPath: string,
  canonicalProj: ProjectionResult,
  liveDoc: PMNode,
): ExtractedTrackedRun[] {
  if (canonicalProj.isEmptyPlaceholder) {
    const proposed = stripDeletedForProposedDoc(liveDoc);
    const ops = diffProjectedBlocksToSourceOps(source, relPath, canonicalProj, proposed);
    const ids = new Set<string>();
    collectTouchedRevisionIdsFromNode(liveDoc, ids);
    return ops.map((op) => ({ op, touchedRevisionIds: [...ids], drawnAt: [] }));
  }

  const live = liveBlocks(canonicalProj, liveDoc);
  const runs: ExtractedTrackedRun[] = [];
  /** The blocks as they are in the file, but for those changed in ways the words do not tell. */
  const others: PMNode[] = [];
  const idsAt: Array<{ from: number; to: number; ids: Set<string> }> = [];
  /** Where the changed blocks are that have something suggested in their words. */
  const suggestedAt: Array<{ from: number; to: number }> = [];
  let isAll = live.every(({ entry }) => entry);
  const inFile = new Map(canonicalProj.entries.map((entry, i) => [entry, i]));
  let next = 0;
  for (let i = 0; i < live.length; i++) {
    const { entry, node } = live[i]!;
    let end = i + 1;
    while (end < live.length && live[end]!.entry === entry && live[end]!.part > 0) end += 1;
    const parts = live.slice(i, end);
    i = end - 1;
    const isSuggestedIn = parts.some((part) => hasPendingWords(part.node));
    if (!entry) {
      others.push(...parts.map((part) => part.node));
      // Between the blocks of the file around it.
      const from = canonicalProj.entries[next - 1]?.contentTo ?? 0;
      const after = live.slice(end).find((block) => block.entry)?.entry;
      if (isSuggestedIn) suggestedAt.push({ from, to: after?.contentFrom ?? source.length });
      continue;
    }
    const index = inFile.get(entry)!;
    if (index !== next) isAll = false;
    next = index + 1;
    const original = canonicalProj.doc.child(index);
    if (parts.length === 1 && node.eq(original)) {
      others.push(original);
      continue;
    }
    const { contentTo } = entry.command ? canonicalProj.entries[index - 1]! : entry;
    const made = readBlock(canonicalProj, relPath, parts, contentTo);
    if (made) {
      runs.push(...made);
      others.push(original);
      continue;
    }
    isAll = false;
    others.push(...parts.map((part) => part.node));
    const ids = new Set<string>();
    for (const part of parts) collectTouchedRevisionIdsFromNode(part.node, ids);
    idsAt.push({ from: entry.contentFrom, to: entry.contentTo, ids });
    if (isSuggestedIn) suggestedAt.push({ from: entry.contentFrom, to: entry.contentTo });
  }
  if (isAll && next === canonicalProj.entries.length) return runs;

  const rest = stripDeletedForProposedDoc(liveDoc.type.create(liveDoc.attrs, others));
  const blocks = diffProjectedBlocksToSourceOps(source, relPath, canonicalProj, rest);
  const wholes = asOne(source, blocks).map((op) => asWordsGive(source, op));
  const hasSuggestions = (from: number, to: number) =>
    suggestedAt.some((at) => at.from <= to && from <= at.to);
  for (const op of movedAsOne(source, wholes, hasSuggestions)) {
    const ids = idsAt.filter((at) => at.from <= op.to && op.from <= at.to);
    const touchedRevisionIds = [...new Set(ids.flatMap((at) => [...at.ids]))];
    runs.push({ op, touchedRevisionIds, drawnAt: [], isOfBlocks: true });
  }
  return runs.sort((a, b) => a.op.from - b.op.from);
}

const idOfPending = (node: PMNode): string =>
  String((getPendingInsertMark(node) ?? getPendingDeleteMark(node))?.attrs.revisionId ?? '');

/** The words the page shows put in and those it shows struck, each stretch by itself. */
export function marksIn(doc: PMNode): { put: string[]; struck: string[] } {
  const marks = { put: [] as string[], struck: [] as string[] };
  let last: { end: number; kind: 'put' | 'struck' } | undefined;
  doc.descendants((node, pos) => {
    if (!node.isInline) return;
    const isPut = getPendingInsertMark(node) !== undefined;
    if (!isPut && !getPendingDeleteMark(node)) return;
    const kind = isPut ? 'put' : 'struck';
    const words = node.isText ? node.text! : String(node.attrs.raw ?? '');
    const all = marks[kind];
    if (last?.end === pos && last.kind === kind) all.push(all.pop()! + words);
    else all.push(words);
    last = { end: pos + node.nodeSize, kind };
  });
  return marks;
}

/**
 * Words only put in, or only struck, between two that begin or end alike, where the page has them
 * marked: a space and a word, or the word and the space after it, make the same text.
 */
export function asMarked(
  source: string,
  op: SourceOp,
  { put, struck }: { put: readonly string[]; struck: readonly string[] },
): SourceOp {
  if (op.from < op.to && op.replacement) return op;
  const marked = op.replacement ? put : struck;
  const places = [-1, 1].flatMap((by) => {
    let { from, to } = op;
    let words = op.replacement || op.expectedOriginal;
    const all = [{ from, to, words }];
    for (;;) {
      const passed = by < 0 ? source[from - 1] : source[to];
      if (!passed || passed !== (by < 0 ? words.at(-1) : words[0]) || all.length > words.length)
        return all;
      words = by < 0 ? passed + words.slice(0, -1) : words.slice(1) + passed;
      [from, to] = [from + by, to + by];
      all.push({ from, to, words });
    }
  });
  const place = places.find(({ words }) => marked.includes(words));
  if (!place || place.from === op.from) return op;
  return makeOp(source, op.relPath, place.from, place.to, op.replacement && place.words, op.kind);
}

/** The words `doc` marks as each suggestion's, struck or put in, with their formats, as they stand. */
function wordsMarked(doc: PMNode): Map<string, string> {
  const marked = new Map<string, { words: string; end: number; how: string }>();
  doc.descendants((node, pos) => {
    const id = node.isInline ? idOfPending(node) : '';
    if (!id) return;
    const key = `${getPendingInsertMark(node) ? 'put' : 'struck'} ${id}`;
    const how = getFormatMarks(node.marks)
      .map((mark) => JSON.stringify(mark))
      .join(' ');
    const last = marked.get(key);
    let words = last?.words ?? '';
    if (last?.end !== pos) words += '\n\n';
    if (last?.end !== pos || last.how !== how) words += `\n${how}\n`;
    words += node.isText ? node.text : String(node.attrs.raw ?? '');
    marked.set(key, { words, end: pos + node.nodeSize, how });
  });
  return new Map([...marked].map(([key, { words }]) => [key, words]));
}

/**
 * Whether the words of one of `revisions` are on the page as they were drawn there: those it strikes
 * and those it puts in, where it has both.
 */
export function untouchedOn(
  proj: ProjectionResult,
  relPath: string,
  doc: PMNode,
  revisions: Revision[],
): (rev: Revision) => boolean {
  const drawn = hydrateInlineRevisionsIntoDoc(proj.source, relPath, proj, revisions);
  const [before, now] = [wordsMarked(drawn.doc), wordsMarked(doc)];
  return ({ revisionId, sourceOps }) => {
    const keys = [
      ...(sourceOps.some((op) => op.from < op.to) ? [`struck ${revisionId}`] : []),
      ...(sourceOps.some((op) => op.replacement) ? [`put ${revisionId}`] : []),
    ];
    // One that only cuts a paragraph has no words to tell it by.
    return (
      keys.some((key) => before.has(key)) && keys.every((key) => before.get(key) === now.get(key))
    );
  };
}

/** `doc` without the words some suggestions `put` in it, and with those some others `struck` whole. */
export function withoutSuggestions(
  doc: PMNode,
  put: ReadonlySet<string>,
  struck: ReadonlySet<string>,
): PMNode {
  const isGone = (node: PMNode) => getPendingInsertMark(node) && put.has(idOfPending(node));
  const blocks: PMNode[] = [];
  doc.forEach((block) => {
    const words = wordsOf(block, 0);
    // Paragraphs it puts in.
    if (block.isTextblock && words.length > 0 && words.every(({ node }) => isGone(node))) return;
    const inIt = new Set<string>();
    collectTouchedRevisionIdsFromNode(block, inIt);
    if (![...inIt].some((id) => put.has(id) || struck.has(id))) {
      blocks.push(block);
      return;
    }
    blocks.push(
      mapInlineBlocks(block, (container) => {
        const kept: PMNode[] = [];
        container.forEach((child) => {
          if (isGone(child)) return;
          kept.push(struck.has(idOfPending(child)) ? stripPendingDelete(child) : child);
        });
        return container.type.create(container.attrs, kept, container.marks);
      }),
    );
  });
  return doc.type.create(doc.attrs, blocks);
}

export const isBeside = (a: SuggestedEdit, b: SuggestedEdit): boolean =>
  a.from <= b.to && b.from <= a.to;

/**
 * Words put in, or taken out, right beside another edit, where they can as well be said to stand
 * further from it: an item after another is `\item` and its words, or its words and the next `\item`.
 */
export function awayFrom(
  source: string,
  op: SourceOp,
  others: readonly SourceOp[],
  /** How far it can go: to the changes on both sides of it. */
  [first, last]: readonly [number, number] = [0, source.length],
): SourceOp {
  const cutsSign = (at: number) =>
    source.startsWith('\r\n', at - 1) || /[\uDC00-\uDFFF]/.test(source[at] ?? '');
  const isFree = (edit: SuggestedEdit) =>
    !cutsSign(edit.from) && !cutsSign(edit.to) && !others.some((other) => isBeside(edit, other));
  if (isFree(op)) return op;
  const made = ({ from, to, replacement }: SuggestedEdit) =>
    makeOp(source, op.relPath, from, to, replacement, op.kind);
  // Only what differs.
  let { from, to, replacement: put } = op;
  while (to > from && put && source[to - 1] === put.at(-1)) [to, put] = [to - 1, put.slice(0, -1)];
  while (to > from && put && source[from] === put[0]) [from, put] = [from + 1, put.slice(1)];
  const least = { from, to, replacement: put };
  if (isFree(least)) return made(least);
  if (from < to && put) return op;
  const slide = (by: -1 | 1): SuggestedEdit | undefined => {
    let free: SuggestedEdit | undefined;
    let [start, end] = [from, to];
    let words = put || source.slice(from, to);
    for (;;) {
      if (by < 0 ? start <= first : end >= last) return free;
      const passed = by < 0 ? source[start - 1]! : source[end]!;
      if (passed !== (by < 0 ? words.at(-1) : words[0])) return free;
      words = by < 0 ? passed + words.slice(0, -1) : words.slice(1) + passed;
      [start, end] = [start + by, end + by];
      const edit = { from: start, to: end, replacement: put && words };
      if (isFree(edit)) free = edit;
      else if (free) return free;
    }
  };
  const edit = slide(-1) ?? slide(1);
  return edit ? made(edit) : op;
}

/**
 * What `whole` changes, place by place: the words of `others`, which it leaves as they are, are the
 * same words in both texts, where they are there once.
 */
function changesAround(whole: SourceOp, others: readonly SourceOp[]): TextChange[] {
  const { expectedOriginal: removed, replacement: put } = whole;
  const changes: TextChange[] = [];
  let [at, putAt] = [0, 0];
  const upTo = (end: number, putEnd: number) => {
    for (const change of textChanges(removed.slice(at, end), put.slice(putAt, putEnd)))
      changes.push({ ...change, from: at + change.from });
  };
  const isOnce = (text: string, words: string) =>
    text.includes(words) && text.indexOf(words) === text.lastIndexOf(words);
  for (const { from, expectedOriginal: words } of [...others].sort((a, b) => a.from - b.from)) {
    const [start, putStart] = [from - whole.from, put.indexOf(words)];
    if (!words.trim() || start < at || putStart < putAt || start + words.length > removed.length)
      continue;
    if (!isOnce(removed, words) || !isOnce(put, words)) continue;
    upTo(start, putStart);
    [at, putAt] = [start + words.length, putStart + words.length];
  }
  upTo(removed.length, put.length);
  return changes;
}

/**
 * An edit that goes over `stored`, a change of blocks that stands: that one, and one edit on each
 * side of it with what else is changed there. The edit as it is where it changes something of that
 * one, cuts what that one joined, or puts something around it.
 */
export function besideStored(source: string, edit: SourceOp, stored: SourceOp): SourceOp[] {
  // Of two put in at one place it could not be told which is first.
  const isPutIn = stored.from === stored.to;
  if (isPutIn || stored.from < edit.from || edit.to < stored.to) return [edit];
  const was = redoneIn(source, edit.from, edit.to, [stored])!;
  const back = {
    from: stored.from - edit.from,
    removed: stored.replacement,
    inserted: stored.expectedOriginal,
  };
  const others = changesAfter(textChanges(was, edit.replacement), [back]);
  if (!others || others.some(({ inserted }) => inserted.includes('\n'))) return [edit];
  const isBefore = ({ from, removed }: TextChange) => from + removed.length <= back.from;
  const sides = [others.filter(isBefore), others.filter((one) => !isBefore(one))]
    .filter((side) => side.length > 0)
    .map((side) =>
      onlyPutIn(source, asWordsGive(source, editOf(source, edit.relPath, edit.from, side))),
    );
  if (sides.some((side) => leavesHalf(source, [side]))) return [edit];
  return [stored, ...sides].sort((a, b) => a.from - b.from || a.to - b.to);
}

/**
 * `edits` of the file, read from a page that shows it with `stored` made already: each of those, as
 * it is or with what is changed in its words or right beside them, and every other change by itself.
 * A join strikes words in one place and puts them in in another, so such a page is compared with the
 * text the join makes, not with the file (KF D202). Undefined when that does not tell them apart.
 */
export function besideMade(
  source: string,
  edits: readonly SourceOp[],
  stored: readonly SourceOp[],
): SourceOp[] | undefined {
  const all = [...edits, ...stored];
  const from = Math.min(...all.map((op) => op.from));
  const to = Math.max(...all.map((op) => op.to));
  const was = redoneIn(source, from, to, stored);
  const now = redoneIn(source, from, to, edits);
  if (was === undefined || now === undefined) return undefined;
  // Where `was` has the words of each stored one, and how much further on the file is around them.
  let after = from;
  const made = [...stored]
    .sort((a, b) => a.from - b.from || a.to - b.to)
    .map((op) => {
      const [start, before] = [op.from - after, after];
      after += op.to - op.from - op.replacement.length;
      return { op, start, end: start + op.replacement.length, before, after };
    });
  type Made = (typeof made)[number];
  const groups: { changes: TextChange[]; its: Made[] }[] = [];
  for (const change of textChanges(was, now)) {
    const end = change.from + change.removed.length;
    const its = made.filter((one) => one.start <= end && change.from <= one.end);
    const last = groups.at(-1);
    if (last && its.some((one) => last.its.includes(one))) {
      last.changes.push(change);
      last.its.push(...its.filter((one) => !last.its.includes(one)));
    } else groups.push({ changes: [change], its });
  }
  const furtherAt = (at: number) => made.filter((one) => one.end <= at).at(-1)?.after ?? from;
  const opOf = ({ changes, its }: (typeof groups)[number]): SourceOp => {
    const [first, last] = [changes[0]!, changes.at(-1)!];
    const start = Math.min(first.from, ...its.map((one) => one.start));
    const end = Math.max(last.from + last.removed.length, ...its.map((one) => one.end));
    const words = applyTextChanges(
      was.slice(start, end),
      changes.map((change) => ({ ...change, from: change.from - start })),
    );
    const [begin, stop] = [
      start + (its[0]?.before ?? furtherAt(first.from)),
      end + (its.at(-1)?.after ?? furtherAt(first.from)),
    ];
    const kind = begin === stop ? 'insert' : words ? 'replace' : 'delete';
    return makeOp(source, all[0]!.relPath, begin, stop, words, kind);
  };
  // Half of a pair goes with the other half: bold is put before some words and after them.
  for (let i = 0; i < groups.length;) {
    if (!leavesHalf(source, [opOf(groups[i]!)])) {
      i += 1;
      continue;
    }
    const next = groups[i + 1];
    const isBeside = next && groups[i]!.its.length === 0 && next.its.length === 0;
    if (!isBeside || furtherAt(groups[i]!.changes[0]!.from) !== furtherAt(next.changes[0]!.from))
      return undefined;
    groups[i]!.changes.push(...next.changes);
    groups.splice(i + 1, 1);
  }
  const touched = groups.flatMap(({ its }) => its);
  return [...made.filter((one) => !touched.includes(one)).map(({ op }) => op), ...groups.map(opOf)]
    .filter((op) => op.expectedOriginal !== op.replacement)
    .sort((a, b) => a.from - b.from || a.to - b.to);
}

/** An edit that leaves the words it is on and puts others in before or after them, as those alone. */
function onlyPutIn(source: string, op: SourceOp): SourceOp {
  const { expectedOriginal: was, replacement: put, from, to, relPath } = op;
  if (!was || !put) return op;
  if (put.endsWith(was))
    return makeOp(source, relPath, from, from, put.slice(0, -was.length), 'insert');
  if (put.startsWith(was)) return makeOp(source, relPath, to, to, put.slice(was.length), 'insert');
  return op;
}

/**
 * `edits` with what is put in right at a change of blocks (a space where two paragraphs were
 * joined) in that one. For core the two are on the same text: once one is accepted, it refuses the
 * other.
 */
export function withPutInAt(
  source: string,
  edits: readonly SourceOp[],
  ofBlocks: readonly SourceOp[],
): SourceOp[] {
  return ofBlocks.reduce<SourceOp[]>(
    (all, one) => {
      const isPutIn = (op: SourceOp) =>
        op.from === op.to && (op.from === one.from || op.from === one.to) && one.from < one.to;
      if (!all.some(isPutIn) || !all.some((op) => isSameEdit(op, one))) return all;
      const words = redoneIn(source, one.from, one.to, [one, ...all.filter(isPutIn)])!;
      const both = makeOp(source, one.relPath, one.from, one.to, words, 'replace');
      return all.flatMap((op) => (isSameEdit(op, one) ? [both] : isPutIn(op) ? [] : [op]));
    },
    [...edits],
  );
}

/** `changes` of the text from `from` on, with what is between them, as one edit. */
function editOf(
  source: string,
  relPath: string,
  from: number,
  changes: readonly TextChange[],
): SourceOp {
  const { from: start } = changes[0]!;
  const end = changes.at(-1)!.from + changes.at(-1)!.removed.length;
  const removed = source.slice(from + start, from + end);
  const put = applyTextChanges(
    removed,
    changes.map((change) => ({ ...change, from: change.from - start })),
  );
  const kind = start === end ? 'insert' : put ? 'replace' : 'delete';
  return makeOp(source, relPath, from + start, from + end, put, kind);
}

/**
 * What `ops` change, taken together, by what stands between `others`: one edit on each side of each
 * of those (`sides`), and those they change something of, or right beside (`touched`).
 */
export function apartFrom(
  source: string,
  ops: readonly SourceOp[],
  others: readonly SourceOp[],
): { sides: SourceOp[]; touched: SourceOp[] } {
  const [first, last] = [ops[0], ops.at(-1)];
  if (!first || !last) return { sides: [], touched: [] };
  const whole = editOf(
    source,
    first.relPath,
    0,
    ops.map((op) => changeOf(op, 0)),
  );
  const changes = changesAround(whole, others)
    .map((change) => editOf(source, first.relPath, whole.from, [change]))
    .map((change, i, all) =>
      awayFrom(source, change, others, [all[i - 1]?.to ?? 0, all[i + 1]?.from ?? source.length]),
    );
  const touched = others.filter((other) => changes.some((change) => isBeside(change, other)));
  const between = new Map<number, SourceOp[]>();
  for (const change of changes) {
    const after = others.filter((other) => other.from < change.from).length;
    between.set(after, [...(between.get(after) ?? []), change]);
  }
  const sides = [...between.values()].map((some) =>
    asWordsGive(
      source,
      editOf(
        source,
        first.relPath,
        0,
        some.map((op) => changeOf(op, 0)),
      ),
    ),
  );
  return { sides, touched };
}

/**
 * Reconcile extracted live runs against currently persisted pending revisions, coalescing
 * adjacent/merged edits via `supersede`, proposing brand new runs via `propose`, and rejecting
 * hydrated revisions whose changes were completely reverted in the editor.
 */
export function planSuggestingSync(
  source: string,
  relPath: string,
  canonicalProj: ProjectionResult,
  liveDoc: PMNode,
  currentRevisions: Revision[],
  hydratedRevisionIds: ReadonlySet<string>,
  sessionTrackedRevisionIds?: ReadonlySet<string>,
  /**
   * Not in the text: what is suggested beside it, and stored suggestions not wanted any more.
   * `runs`: the changes in the text, when they are read already.
   */
  beside: {
    suggested?: readonly SourceOp[];
    dropped?: ReadonlyMap<string, SettledHow>;
    /** What those not wanted any more took the place of: there again, it is as it was, whose it was. */
    earlier?: ReadonlyMap<string, readonly (readonly SourceOp[])[]>;
    /** Those this view had stored; when it is not said, all are. */
    own?: ReadonlySet<string>;
    runs?: readonly ExtractedTrackedRun[];
    /** Words moved: each the edits that strike them and put them in, which are one suggestion. */
    moved?: readonly (readonly SuggestedEdit[])[];
  } = {},
): SuggestingSyncPlan {
  const extractedRuns = [
    ...(beside.runs ?? extractTrackedRuns(source, relPath, canonicalProj, liveDoc)),
    ...(beside.suggested ?? []).map((op) => ({ op, touchedRevisionIds: [], drawnAt: [] })),
  ];
  /** Whether this view had a suggestion stored. */
  const isOwn = (id: string) => beside.own?.has(id) ?? true;
  const opsOf = (rev: Revision) => rev.sourceOps.filter((op) => op.relPath === relPath);
  /** Whether a suggestion only strikes, or only puts in, what is moved: the cut, stored before. */
  const isHalfMoved = (rev: Revision) =>
    (beside.moved ?? []).some((edits) => {
      const its = edits.filter((edit) => opsOf(rev).some((op) => isSameEdit(op, edit)));
      return its.length > 0 && its.length < edits.length;
    });
  const ownedIds = new Set([
    ...hydratedRevisionIds,
    ...(sessionTrackedRevisionIds ?? []),
    ...(beside.dropped?.keys() ?? []),
    ...currentRevisions.filter(isHalfMoved).map((rev) => rev.revisionId),
  ]);
  // Already in the file (KF D25): no mark to match, and not rejected for having none.
  const candidateRevs = currentRevisions.filter((r) => {
    if (!isChangingRevision(r)) return false;
    if (ownedIds.has(r.revisionId)) return true;
    if (r.sourceOps.length !== 1 || r.sourceOps[0]!.relPath !== relPath) {
      return false;
    }
    const op = r.sourceOps[0]!;
    return (
      (SIMPLE_INLINE_KINDS.has(op.kind) && !/[\r\n]/.test(op.replacement)) ||
      op.kind === 'paragraph_split' ||
      op.kind === 'paragraph_merge' ||
      op.kind === 'format'
    );
  });

  const syncOps: SuggestSyncAction[] = [];
  const matchedRevIds = new Set<string>();

  // A stored suggestion whose edits all stand is as it was: no other edit takes its place.
  for (const rev of candidateRevs) {
    if (beside.dropped?.has(rev.revisionId) || isHalfMoved(rev)) continue;
    const stands = (op: SourceOp) => extractedRuns.some((run) => isSameEdit(run.op, op));
    if (opsOf(rev).length > 0 && opsOf(rev).every(stands)) matchedRevIds.add(rev.revisionId);
  }
  const stored = candidateRevs.filter((rev) => matchedRevIds.has(rev.revisionId)).flatMap(opsOf);
  /** The edit that has the words of another's suggestion in it: the nearest one. */
  const takenBy = new Map<string, SourceOp>();
  for (const rev of candidateRevs) {
    const [op] = opsOf(rev);
    if (!op || beside.dropped?.get(rev.revisionId) !== 'taken') continue;
    const away = (by: SourceOp) => Math.max(by.from - op.to, op.from - by.to);
    const [nearest] = extractedRuns
      .map((run) => run.op)
      .filter((by) => !stored.some((other) => isSameEdit(other, by)))
      .sort((a, b) => away(a) - away(b));
    if (nearest) takenBy.set(rev.revisionId, nearest);
  }

  /** Whether an edit takes the place of a suggestion, or of one of its changes. */
  const replaces = (run: ExtractedTrackedRun, { revisionId, sourceOps }: Revision): boolean => {
    if (
      beside.earlier
        ?.get(revisionId)
        ?.flat()
        .some((op) => isSameEdit(op, run.op))
    )
      return true;
    if (run.touchedRevisionIds.includes(revisionId)) {
      // Of several with its words, the one that is made where it is: whose they are goes on there.
      const isWhereItIs = ({ op: { from, to } }: ExtractedTrackedRun) =>
        sourceOps.some(
          (op) => op.relPath === relPath && rangesTouchOrOverlap(op.from, op.to, from, to),
        );
      return isWhereItIs(run) || !extractedRuns.some(isWhereItIs);
    }
    // Of one that makes several changes, each goes on where it is.
    if (takenBy.has(revisionId))
      return (
        takenBy.get(revisionId) === run.op ||
        (sourceOps.length > 1 &&
          sourceOps.some(
            (op) =>
              op.relPath === relPath &&
              rangesTouchOrOverlap(op.from, op.to, run.op.from, run.op.to),
          ))
      );
    // One only drawn over the text stays with a word typed at it, or in it. It is replaced by an
    // edit that changes all of it; another's only when that has its words too.
    const isReplaced = ({ from, to, replacement }: SourceOp) => {
      const isBesideText = beside.suggested?.includes(run.op) ?? false;
      const isChanged = beside.dropped?.has(revisionId) ?? false;
      if (ownedIds.has(revisionId) && (isOwn(revisionId) || isChanged || !isBesideText))
        return rangesTouchOrOverlap(from, to, run.op.from, run.op.to);
      if (from === to || from < run.op.from || run.op.to < to) return false;
      if (!isOwn(revisionId)) return run.op.replacement.includes(replacement.trim());
      return textChanges(run.op.expectedOriginal, run.op.replacement).some(
        (change) =>
          run.op.from + change.from < to &&
          from < run.op.from + change.from + change.removed.length,
      );
    };
    return sourceOps.some((op) => op.relPath === relPath && isReplaced(op));
  };
  const planned = new Set(
    extractedRuns.filter((run) => stored.some((op) => isSameEdit(op, run.op))),
  );
  /** Suggestions to store together, by their changes, in the place of those they are made of. */
  interface ToStore {
    suggestions: ExtractedTrackedRun[][];
    matches: Revision[];
  }
  let toStore: ToStore[] = [];
  for (const run of extractedRuns) {
    if (planned.has(run)) continue;
    planned.add(run);
    const suggestions = [[run]];
    const matches: Revision[] = [];
    for (const runs of suggestions)
      for (const one of runs) {
        for (const rev of candidateRevs) {
          if (matchedRevIds.has(rev.revisionId) || !replaces(one, rev)) continue;
          matchedRevIds.add(rev.revisionId);
          matches.push(rev);
          for (const other of extractedRuns) {
            const isOfIt =
              opsOf(rev).some((op) => isSameEdit(op, other.op)) || replaces(other, rev);
            if (!isOfIt || planned.has(other)) continue;
            planned.add(other);
            // The other changes of a suggestion that makes several stay in it, whose they are (KF
            // D132); what one change comes apart in are several, each whose it is (KF D143).
            if (rev.sourceOps.length > 1) runs.push(other);
            else suggestions.push([other]);
          }
        }
      }
    // Those that are all of an earlier suggestion again are that one, not one with others.
    for (const ops of matches.flatMap((rev) => beside.earlier?.get(rev.revisionId) ?? []))
      for (const runs of suggestions) {
        const its = runs.filter((one) => ops.some((op) => isSameEdit(op, one.op)));
        if (its.length !== ops.length || its.length === runs.length) continue;
        runs.splice(0, runs.length, ...runs.filter((one) => !its.includes(one)));
        suggestions.push(its);
        break;
      }
    toStore.push({ suggestions, matches });
  }
  // Words moved are struck and put in by one suggestion: either half alone would lose them, or have
  // them twice (KF D202).
  for (const edits of beside.moved ?? []) {
    const isOfIt = (run: ExtractedTrackedRun) => edits.some((edit) => isSameEdit(edit, run.op));
    const its = toStore.filter(({ suggestions }) => suggestions.flat().some(isOfIt));
    const [first, ...others] = its;
    if (!first) continue;
    const all = its.flatMap(({ suggestions }) => suggestions);
    first.suggestions = [
      all.filter((runs) => runs.some(isOfIt)).flat(),
      ...all.filter((runs) => !runs.some(isOfIt)),
    ];
    first.matches.push(...others.flatMap(({ matches }) => matches));
    toStore = toStore.filter((one) => !others.includes(one));
  }
  const isMoved = (runs: readonly ExtractedTrackedRun[]) =>
    beside.moved?.some((edits) =>
      edits.every((edit) => runs.some((run) => isSameEdit(run.op, edit))),
    ) ?? false;
  // One that leaves half of a pair goes with those that take out, or put in, the other half. What
  // has none is stored without the blocks the half is in, which stay as they were stored.
  const opsIn = (some: readonly ExtractedTrackedRun[][]) => some.flat().map(({ op }) => op);
  const halfOf = ({ suggestions }: ToStore) =>
    suggestions.find((runs) => leavesHalf(source, opsIn([runs])));
  const halves = toStore.filter(halfOf);
  const held: HeldEdit[] = [];
  /** `one` without its blocks with half of a pair; undefined when there is nothing new to store. */
  const withoutHeld = ({ suggestions, matches }: ToStore): ToStore | undefined => {
    const before = matches.flatMap(opsOf);
    const left = suggestions
      // Nor is a move without the words it puts in.
      .filter((runs) => !isMoved(runs) || !runs.some((run) => leavesHalf(source, [run.op])))
      .map((runs) =>
        runs.flatMap((run) => {
          if (!leavesHalf(source, [run.op])) return [run];
          const its = before.filter((op) =>
            rangesTouchOrOverlap(op.from, op.to, run.op.from, run.op.to),
          );
          const op = withoutHalves(source, run.op, its);
          return op ? [{ ...run, op }] : [];
        }),
      )
      .filter((runs) => runs.length > 0);
    const isStored = (rev: Revision) =>
      left.some(
        (runs) =>
          runs.length === opsOf(rev).length &&
          opsOf(rev).every((op) => runs.some((run) => isSameEdit(run.op, op))),
      );
    const isAsBefore = left.length === matches.length && matches.every(isStored);
    if (isAsBefore || left.length === 0 || leavesHalf(source, opsIn(left))) return undefined;
    return { suggestions: left, matches };
  };
  while (halves.length > 0) {
    const first = halves.shift()!;
    const half = halfOf(first)!;
    const others: ToStore[] = [];
    const parts = [half];
    for (const other of halves) {
      others.push(other);
      parts.push(halfOf(other)!);
      if (!leavesHalf(source, opsIn(parts))) break;
    }
    if (leavesHalf(source, opsIn(parts))) {
      const ids = first.matches.map((rev) => rev.revisionId);
      held.push(...opsIn(first.suggestions).map((op) => ({ op, goesOnFrom: ids })));
      const without = withoutHeld(first);
      toStore = toStore.flatMap((one) => (one === first ? (without ?? []) : [one]));
      continue;
    }
    first.suggestions = [...first.suggestions, ...others.flatMap((one) => one.suggestions)].filter(
      (runs) => !parts.includes(runs),
    );
    first.suggestions.unshift(parts.flat());
    first.matches.push(...others.flatMap(({ matches }) => matches));
    halves.splice(0, others.length);
    toStore = toStore.filter((one) => !others.includes(one));
  }

  for (const [i, { suggestions, matches }] of toStore.entries()) {
    const revisions = suggestions.map((runs) => ({
      sourceOps: runs.map(({ op }) => op).sort((a, b) => a.from - b.from),
      explanation: `Suggested ${isMoved(runs) ? 'move' : runs[0]!.op.kind} in ${relPath}`,
    }));
    if (matches.length >= 1) {
      syncOps.push({
        action: 'supersede',
        oldRevisionIds: matches.map((m) => m.revisionId),
        batchName: `Suggesting edit (${matches.map((m) => m.revisionId).join('+')})`,
        revisions,
        reason: 'Updated in Suggesting mode',
      });
    } else {
      syncOps.push({ action: 'propose', batchName: `Suggesting edit #${i + 1}`, revisions });
    }
  }

  for (const revId of ownedIds) {
    if (matchedRevIds.has(revId) || beside.dropped?.get(revId) === 'taken') continue;
    const rev = currentRevisions.find((r) => r.revisionId === revId);
    if (rev && isChangingRevision(rev)) {
      syncOps.push({
        action: 'reject',
        revisionId: revId,
        reason: 'Reverted in Suggesting mode',
        ...(beside.dropped?.get(revId) === 'undone' ? { takenBack: true } : {}),
      });
    }
  }

  return { syncOps, extractedRuns, held };
}

/**
 * Update `revisionId` attributes on live `pending_insert`/`pending_delete` marks to match newly
 * persisted backend revisions without resetting the ProseMirror document or losing cursor/selection.
 */
export function patchRevisionIdsOnMarks(
  state: EditorState,
  canonicalProj: ProjectionResult,
  relPath: string,
  revisions: Revision[],
): Transaction | null {
  const open = revisions.filter(isChangingRevision);
  const opsOf = (rev: Revision) => rev.sourceOps.filter((op) => op.relPath === relPath);
  const { source } = canonicalProj;
  const updates: Array<{ from: number; to: number; nextMarks: Mark[] }> = [];
  for (const { op, drawnAt } of extractTrackedRuns(source, relPath, canonicalProj, state.doc)) {
    const revision =
      open.find((rev) => opsOf(rev).some((stored) => isSameEdit(stored, op))) ??
      open.find((rev) =>
        opsOf(rev).some((stored) => rangesTouchOrOverlap(stored.from, stored.to, op.from, op.to)),
      );
    if (!revision) continue;
    for (const { from, to } of drawnAt) {
      const { marks } = state.doc.nodeAt(from)!;
      let changed = false;
      const nextMarks = marks.map((m) => {
        if (!isPendingMark(m) || m.attrs.revisionId === revision.revisionId) return m;
        changed = true;
        return m.type.create({ ...m.attrs, revisionId: revision.revisionId });
      });
      if (changed) updates.push({ from, to, nextMarks });
    }
  }

  if (updates.length === 0) return null;
  let tr = state.tr.setMeta(trackChangesMetaKey, true).setMeta('addToHistory', false);
  for (let i = updates.length - 1; i >= 0; i--) {
    const u = updates[i]!;
    for (const oldM of tr.doc.nodeAt(u.from)?.marks ?? []) {
      if (oldM.type.name === 'pending_insert' || oldM.type.name === 'pending_delete') {
        tr = tr.removeMark(u.from, u.to, oldM);
      }
    }
    for (const nextM of u.nextMarks) {
      if (nextM.type.name === 'pending_insert' || nextM.type.name === 'pending_delete') {
        tr = tr.addMark(u.from, u.to, nextM);
      }
    }
  }
  return tr;
}
