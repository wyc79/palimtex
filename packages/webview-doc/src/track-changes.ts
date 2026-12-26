import { Fragment, type Mark, type Node as PMNode, Slice } from 'prosemirror-model';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { ReplaceStep } from 'prosemirror-transform';
import type { Revision, SourceOp, SourceOpKind } from '@palimtex/core';
import {
  isChangingRevision,
  isProposedRevision,
  makeOp,
  partition,
  rangesOverlap,
  textChanges,
} from '@palimtex/core/browser';
import { resolveSourceRangeToPmRange } from './popover.js';
import {
  type LiveBlock,
  type ProjectedBlockEntry,
  type ProjectionResult,
  afterItemCommand,
  blockRuns,
  diffProjectedBlocksToSourceOps,
  givesBlock,
  inlineRuns,
  inlineTokensToPMNodes,
  liveBlocks,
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
}

/**
 * How a stored suggestion came to be not wanted any more: by ⌘Z, by other edits, or because the
 * person's own edit has another's words in it now (`taken`: that replaces it, nobody rejects it).
 */
export type SettledHow = 'undone' | 'edited' | 'taken';

export interface SuggestingSyncPlan {
  syncOps: SuggestSyncAction[];
  extractedRuns: ExtractedTrackedRun[];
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

const PAIRED = /(?<escaped>\\[\\{}])|\\(begin|end)\{(?<name>[^{}]*)\}|(?:\\[A-Za-z]+)?\{|\}/g;

/** `latex` but for each brace, with its command, and environment's end whose other half is not there. */
export function withPairs(latex: string): string {
  const open: RegExpExecArray[] = [];
  const halves: RegExpExecArray[] = [];
  for (const token of latex.matchAll(PAIRED)) {
    if (token.groups!.escaped) continue;
    if (token[0] !== '}' && !token[0].startsWith('\\end{')) open.push(token);
    else if (open.length > 0 && open.at(-1)!.groups!.name === token.groups!.name) open.pop();
    else halves.push(token);
  }
  let out = '';
  let at = 0;
  for (const { 0: half, index } of [...halves, ...open].sort((a, b) => a.index - b.index)) {
    out += latex.slice(at, index);
    at = index + half.length;
  }
  return out + latex.slice(at);
}

/** One edit of the file's text, as a suggestion makes it. */
export type SuggestedEdit = Pick<SourceOp, 'from' | 'to' | 'replacement'>;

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
  const at = resolveSourceRangeToPmRange(made, from, from + length);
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
 * Whether putting paragraphs in, or cutting one, is all a suggestion does. `after`: put in after a
 * block that is no paragraph (its place among the file's blocks, that of its caption when it has
 * one).
 */
function suggestedParagraphs(op: SourceOp, proj: ProjectionResult): { after?: number } | undefined {
  const parts = op.replacement.split(PARAGRAPH_END);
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
    return isWords(text) ? {} : undefined;
  }
  const block = proj.entries.findIndex((e) => op.from === e.contentTo && op.to === e.contentTo);
  if (block < 0 || parts[0] !== '' || !isWords(op.replacement)) return undefined;
  return { after: proj.entries[block + 1]?.command ? block + 1 : block };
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
      const added = op.replacement
        .split(PARAGRAPH_END)
        .slice(1)
        .map((words) => {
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
    const parts = op.replacement
      .split(PARAGRAPH_END)
      .map((latex) => (withoutFormats(latex) ? (putIn.shift() ?? []) : []));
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

/**
 * `doc` with the file's blocks as `edit` makes them, for one the words alone cannot show (an item
 * put in a list, two paragraphs made one): what it puts in is marked. Undefined when it cannot.
 */
export function withEditedBlocks(
  source: string,
  proj: ProjectionResult,
  doc: PMNode,
  edit: SuggestedEdit,
  revisionId: string,
): PMNode | undefined {
  const holding = (at: number) =>
    proj.entries.filter((e) => !e.command && at >= e.contentFrom && at <= e.contentTo);
  const [first, last] = [holding(edit.from)[0], holding(edit.to).at(-1)];
  if (!first || !last || first.contentFrom > last.contentFrom) return undefined;
  const text =
    source.slice(first.contentFrom, edit.from) +
    edit.replacement +
    source.slice(edit.to, last.contentTo);
  const made = projectLatexToDoc(text);
  if (made.isEmptyPlaceholder || made.entries.some((entry) => entry.command)) return undefined;
  const from = edit.from - first.contentFrom;
  const put = resolveSourceRangeToPmRange(made, from, from + edit.replacement.length);
  const { tr } = EditorState.create({ schema: palimtexSchema, doc: made.doc });
  const mark = palimtexSchema.marks.pending_insert.create({ revisionId, kind: 'insert' });
  if (put && put.to > put.from) tr.addMark(put.from, put.to, mark);
  // Paragraphs with nothing in them yet are no blocks of the file.
  const empty = (breaks: RegExp) =>
    Array.from({ length: (breaks.exec(text)?.[0].length ?? 0) / PARAGRAPH_END.length }, () =>
      palimtexSchema.nodes.paragraph.create(),
    );
  const nodes = [...empty(/^(?:\n\n)+/), ...tr.doc.content.content, ...empty(/(?:\n\n)+$/)].map(
    (node, index) => {
      const { blockId, contentFrom, contentTo } = first;
      const place =
        index === 0
          ? { blockId, sourceFrom: contentFrom, sourceTo: contentTo }
          : { blockId: '', sourceFrom: -1, sourceTo: -1 };
      return node.type.create({ ...node.attrs, ...place }, node.content);
    },
  );
  const blocks: PMNode[] = [];
  let entry: ProjectedBlockEntry | undefined;
  for (const block of liveBlocks(proj, doc)) {
    entry = block.entry ?? entry;
    const isEdited =
      entry && entry.contentFrom >= first.contentFrom && entry.contentTo <= last.contentTo;
    blocks.push(...(isEdited ? nodes.splice(0) : [block.node]));
  }
  return nodes.length === 0 ? doc.type.create(doc.attrs, blocks) : undefined;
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

  return newTr;
}

function serializeNodesWithSurroundingMarks(
  nodes: PMNode[],
  startOpenFmt: Mark[],
  endRequiredFmt: Mark[],
): string {
  let out = '';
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
    if (child.isText) {
      out += child.text ?? '';
    } else {
      out += String(child.attrs.raw ?? '');
    }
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
    const replacement = afterItemCommand(before, words) + words;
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
  source: string,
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
  const added = more.map(({ node }) => PARAGRAPH_END + serializeBlockNode(node)).join('');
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
  source: string,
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
    const runs = changesInBlock(source, relPath, parts, blockEnd);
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
  let isAll = live.every(({ entry }) => entry);
  const inFile = new Map(canonicalProj.entries.map((entry, i) => [entry, i]));
  let next = 0;
  for (let i = 0; i < live.length; i++) {
    const { entry, node } = live[i]!;
    let end = i + 1;
    while (end < live.length && live[end]!.entry === entry && live[end]!.part > 0) end += 1;
    const parts = live.slice(i, end);
    i = end - 1;
    if (!entry) {
      others.push(...parts.map((part) => part.node));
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
    const made = readBlock(source, relPath, parts, contentTo);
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
  }
  if (isAll && next === canonicalProj.entries.length) return runs;

  const rest = stripDeletedForProposedDoc(liveDoc.type.create(liveDoc.attrs, others));
  const blocks = diffProjectedBlocksToSourceOps(source, relPath, canonicalProj, rest);
  for (const whole of asOne(source, blocks)) {
    const op = asWordsGive(source, whole);
    const ids = idsAt.filter((at) => at.from <= op.to && op.from <= at.to);
    const touchedRevisionIds = [...new Set(ids.flatMap((at) => [...at.ids]))];
    runs.push({ op, touchedRevisionIds, drawnAt: [] });
  }
  return runs.sort((a, b) => a.op.from - b.op.from);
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
   * `asSuggested`: the edits suggested, for one the text gives in other LaTeX.
   */
  beside: {
    suggested?: readonly SourceOp[];
    dropped?: ReadonlyMap<string, SettledHow>;
    asSuggested?: (op: SourceOp) => readonly SourceOp[];
  } = {},
): SuggestingSyncPlan {
  const extractedRuns = [
    ...extractTrackedRuns(source, relPath, canonicalProj, liveDoc).flatMap((run) =>
      (beside.asSuggested?.(run.op) ?? [run.op]).map((op) => ({ ...run, op })),
    ),
    ...(beside.suggested ?? []).map((op) => ({ op, touchedRevisionIds: [], drawnAt: [] })),
  ];
  const ownedIds = new Set([
    ...hydratedRevisionIds,
    ...(sessionTrackedRevisionIds ?? []),
    ...(beside.dropped?.keys() ?? []),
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
  let editCounter = 0;

  const opsOf = (rev: Revision) => rev.sourceOps.filter((op) => op.relPath === relPath);
  // A stored suggestion whose edits all stand is as it was: no other edit takes its place.
  for (const rev of candidateRevs) {
    if (beside.dropped?.has(rev.revisionId)) continue;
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
    if (run.touchedRevisionIds.includes(revisionId)) return true;
    if (takenBy.has(revisionId)) return takenBy.get(revisionId) === run.op;
    // One only drawn over the text stays with a word typed at it, or in it: it is replaced by an
    // edit that has all of it.
    const isReplaced = ({ from, to }: SourceOp) =>
      ownedIds.has(revisionId)
        ? rangesTouchOrOverlap(from, to, run.op.from, run.op.to)
        : from < to && run.op.from <= from && to <= run.op.to;
    return sourceOps.some((op) => op.relPath === relPath && isReplaced(op));
  };
  const planned = new Set(
    extractedRuns.filter((run) => stored.some((op) => isSameEdit(op, run.op))),
  );
  for (const run of extractedRuns) {
    if (planned.has(run)) continue;
    planned.add(run);
    const runs = [run];
    const matches: Revision[] = [];
    for (const one of runs) {
      for (const rev of candidateRevs) {
        if (matchedRevIds.has(rev.revisionId) || !replaces(one, rev)) continue;
        matchedRevIds.add(rev.revisionId);
        matches.push(rev);
        // The other changes of a suggestion that makes several stay in it, whose they are (KF D132).
        if (rev.sourceOps.length === 1) continue;
        for (const other of extractedRuns) {
          const isOfIt = opsOf(rev).some((op) => isSameEdit(op, other.op)) || replaces(other, rev);
          if (!isOfIt || planned.has(other)) continue;
          planned.add(other);
          runs.push(other);
        }
      }
    }
    const ops = runs.map(({ op }) => op).sort((a, b) => a.from - b.from);

    editCounter += 1;
    const explanation = `Suggested ${run.op.kind} in ${relPath}`;
    if (matches.length >= 1) {
      syncOps.push({
        action: 'supersede',
        oldRevisionIds: matches.map((m) => m.revisionId),
        batchName: `Suggesting edit (${matches.map((m) => m.revisionId).join('+')})`,
        revisions: [{ sourceOps: ops, explanation }],
        reason: 'Updated in Suggesting mode',
      });
    } else {
      syncOps.push({
        action: 'propose',
        batchName: `Suggesting edit #${editCounter}`,
        revisions: [{ sourceOps: ops, explanation }],
      });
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

  return { syncOps, extractedRuns };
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
