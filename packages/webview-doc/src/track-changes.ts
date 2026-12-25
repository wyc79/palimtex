import { redo, undo } from 'prosemirror-history';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { RemoveMarkStep, ReplaceStep, Step } from 'prosemirror-transform';
import type { Revision, SourceOp, SourceOpKind } from '@palimtex/core';
import {
  isChangingRevision,
  isProposedRevision,
  makeOp,
  rangesOverlap,
} from '@palimtex/core/browser';
import { resolveSourceRangeToPmRange } from './popover.js';
import {
  type ProjectedBlockEntry,
  type ProjectionResult,
  afterItemCommand,
  diffProjectedBlocksToSourceOps,
  givesBlock,
  inlineRuns,
  inlineTokensToPMNodes,
  serIdxToOrigOffset,
  serializeBlockNode,
} from './projection.js';
import { TAKEN_OUT_REASON, type SuggestSyncAction } from './protocol.js';
import { palimtexSchema } from './schema.js';
import { isDisplayEquationLatex } from './structural-decorations.js';

export const trackChangesMetaKey = 'palimtex-track-changes-internal';
export const trackChangesPatchMetaKey = 'palimtex-track-changes-patch';

export interface ExtractedTrackedRun {
  op: SourceOp;
  touchedRevisionIds: string[];
}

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
    if (!SIMPLE_INLINE_KINDS.has(op.kind)) return false;
    if (isDisplayEquationLatex(op.replacement)) return false;
    if (/[\r\n]/.test(op.replacement)) return false;

    const fitsRange = inlineRanges.some((range) => op.from >= range.from && op.to <= range.to);
    if (!fitsRange) return false;

    const conflicts = occupiedRanges.some(
      (occ) =>
        rangesOverlap(op.from, op.to, occ.from, occ.to) ||
        (op.from === op.to && occ.from === occ.to && op.from === occ.from),
    );
    if (conflicts) return false;
  }
  return true;
}

function collectCommonEnclosingFormatMarks(doc: PMNode, pos: number): Mark[] {
  const $pos = doc.resolve(pos);
  const before = $pos.nodeBefore;
  const after = $pos.nodeAfter;
  if (before && after) {
    const bFmt = getFormatMarks(before.marks);
    const aFmt = getFormatMarks(after.marks);
    return bFmt.filter((bm) => aFmt.some((am) => am.eq(bm)));
  }
  if (before) {
    const bNonDel = getFormatMarks(before.marks);
    if (
      $pos.parentOffset === $pos.parent.content.size &&
      bNonDel.length > 0 &&
      getPendingInsertMark(before)
    ) {
      return bNonDel;
    }
  }
  return [];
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

    if (op.replacement.length > 0) {
      const baseFmt = collectCommonEnclosingFormatMarks(tr.doc, mapped.to);
      const parsed = inlineTokensToPMNodes(op.replacement, 0, baseFmt, []);
      if (parsed.nodes.length > 0) {
        const insMark = palimtexSchema.marks.pending_insert.create({
          revisionId: rev.revisionId,
          kind: 'insert',
        });
        const markedNodes = parsed.nodes.map((n) => n.mark(insMark.addToSet(n.marks)));
        tr = tr.insert(mapped.to, markedNodes);
      }
    }

    if (tr.docChanged) {
      state = state.apply(tr);
    }
  }

  return { doc: state.doc, hydratedRevisionIds };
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

/**
 * Mark `[from, to]` as a live `pending_insert` range (e.g. after IME/dictation compositionend),
 * inheriting the adjacent `revisionId` and unifying contiguous `pending_insert` marks so
 * ProseMirror coalesces them into a single text span.
 */
export function applyPendingInsertRange(
  state: EditorState,
  from: number,
  to: number,
): Transaction | null {
  if (to <= from) return null;
  const revId = findAdjacentRevisionId(state.doc, from, to);
  const insMark = palimtexSchema.marks.pending_insert.create({
    revisionId: revId,
    kind: 'insert',
  });
  const tr = state.tr.addMark(from, to, insMark).setMeta(trackChangesMetaKey, true);
  normalizeContiguousPendingInsertMarks(tr, from, to, revId);
  tr.setSelection(TextSelection.create(tr.doc, to));
  return tr;
}

function stripPendingDelete(node: PMNode): PMNode {
  const delMark = getPendingDeleteMark(node);
  return delMark ? node.mark(delMark.removeFromSet(node.marks)) : node;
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

function extractInlineRuns(
  source: string,
  relPath: string,
  entry: ProjectedBlockEntry,
  liveNode: PMNode,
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

    const startFmtForSerialization = openCanonAtRunStart.slice(0, minPreservedDepth);
    const endFmtForSerialization = openCanonFmt;
    const words = serializeNodesWithSurroundingMarks(
      insertedChildren,
      startFmtForSerialization,
      endFmtForSerialization,
    );

    const origFrom = serIdxToOrigOffset(entry, runSerFrom);
    const before = source.slice(Math.max(0, origFrom - 40), origFrom);
    const replacement = afterItemCommand(before, words) + words;
    const origTo = Math.max(origFrom, serIdxToOrigOffset(entry, runSerTo));
    const origSlice = source.slice(origFrom, origTo);
    if (origSlice !== replacement) {
      const kind: SourceOpKind =
        origFrom === origTo ? 'insert' : replacement.length === 0 ? 'delete' : 'replace';
      runs.push({
        op: makeOp(source, relPath, origFrom, origTo, replacement, kind),
        touchedRevisionIds: [...touchedIds],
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
  };

  liveNode.forEach((child) => {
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
      return;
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
      return;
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
  });

  if (inRun) {
    flushRun([]);
  }

  return runs;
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
    return ops.map((op) => ({ op, touchedRevisionIds: [...ids] }));
  }

  const liveBlocks: PMNode[] = [];
  liveDoc.forEach((child) => liveBlocks.push(child));

  const structureMatches =
    liveBlocks.length === canonicalProj.entries.length &&
    liveBlocks.every(
      (b, idx) => String(b.attrs.blockId ?? '') === canonicalProj.entries[idx]!.blockId,
    );

  if (!structureMatches) {
    const proposed = stripDeletedForProposedDoc(liveDoc);
    const ops = diffProjectedBlocksToSourceOps(source, relPath, canonicalProj, proposed);
    const ids = new Set<string>();
    collectTouchedRevisionIdsFromNode(liveDoc, ids);
    return ops.map((op) => ({ op, touchedRevisionIds: [...ids] }));
  }

  const runs: ExtractedTrackedRun[] = [];
  for (let i = 0; i < canonicalProj.entries.length; i++) {
    const entry = canonicalProj.entries[i]!;
    const liveNode = liveBlocks[i]!;
    if (JSON.stringify(liveNode.toJSON()) === entry.initialJson) {
      continue;
    }

    const words = inlineRuns(liveNode);
    if (words.length > 0) {
      const strippedCanon = stripTrackChangesToCanonicalBlock(liveNode);
      if (JSON.stringify(strippedCanon.toJSON()) === entry.initialJson) {
        const made = words.flatMap((run) =>
          extractInlineRuns(source, relPath, entry, run.node, run.serFrom),
        );
        const ops = made.map((run) => run.op);
        const shown = () => serializeBlockNode(stripDeletedForProposedDoc(liveNode));
        if (entry.exact || givesBlock(source, entry, ops, shown())) {
          runs.push(...made);
          continue;
        }
      }
    }

    // Fallback: block had structural/formatting mark change (e.g., Mod-b) or raw edit
    const proposedDoc = stripDeletedForProposedDoc(liveDoc);
    const ops = diffProjectedBlocksToSourceOps(source, relPath, canonicalProj, proposedDoc);
    const ids = new Set<string>();
    collectTouchedRevisionIdsFromNode(liveNode, ids);
    return ops.map((op) => ({ op, touchedRevisionIds: [...ids] }));
  }

  return runs;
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
): SuggestingSyncPlan {
  const extractedRuns = extractTrackedRuns(source, relPath, canonicalProj, liveDoc);
  // Already in the file (KF D25): no mark to match, and not rejected for having none.
  const candidateRevs = currentRevisions.filter((r) => {
    if (!isChangingRevision(r)) return false;
    if (hydratedRevisionIds.has(r.revisionId) || sessionTrackedRevisionIds?.has(r.revisionId)) {
      return true;
    }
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

  for (const run of extractedRuns) {
    const matches = candidateRevs.filter((rev) => {
      if (run.touchedRevisionIds.includes(rev.revisionId)) return true;
      return rev.sourceOps.some(
        (opA) =>
          opA.relPath === relPath && rangesTouchOrOverlap(opA.from, opA.to, run.op.from, run.op.to),
      );
    });

    for (const m of matches) {
      matchedRevIds.add(m.revisionId);
    }

    if (matches.length === 1 && matches[0]!.sourceOps.length === 1) {
      const prevOp = matches[0]!.sourceOps[0]!;
      if (
        prevOp.from === run.op.from &&
        prevOp.to === run.op.to &&
        prevOp.replacement === run.op.replacement &&
        prevOp.kind === run.op.kind
      ) {
        continue;
      }
    }

    editCounter += 1;
    if (matches.length >= 1) {
      syncOps.push({
        action: 'supersede',
        oldRevisionIds: matches.map((m) => m.revisionId),
        batchName: `Suggesting edit (${matches.map((m) => m.revisionId).join('+')})`,
        revisions: [
          {
            sourceOps: [run.op],
            explanation: `Suggested ${run.op.kind} in ${relPath}`,
          },
        ],
        reason: 'Updated in Suggesting mode',
      });
    } else {
      syncOps.push({
        action: 'propose',
        batchName: `Suggesting edit #${editCounter}`,
        revisions: [
          {
            sourceOps: [run.op],
            explanation: `Suggested ${run.op.kind} in ${relPath}`,
          },
        ],
      });
    }
  }

  const revertableIds = new Set<string>([
    ...hydratedRevisionIds,
    ...(sessionTrackedRevisionIds ?? []),
  ]);
  for (const revId of revertableIds) {
    if (matchedRevIds.has(revId)) continue;
    const rev = currentRevisions.find((r) => r.revisionId === revId);
    if (rev && isChangingRevision(rev)) {
      syncOps.push({
        action: 'reject',
        revisionId: revId,
        reason: TAKEN_OUT_REASON,
      });
    }
  }

  return { syncOps, extractedRuns };
}

/**
 * Detect whether the live ProseMirror document still contains stale `pending_insert` /
 * `pending_delete` marks or leftover structural edits whose backend revisions are no longer active.
 */
export function hasStaleTrackChangesInDoc(
  liveDoc: PMNode,
  canonicalProj: ProjectionResult,
  activeRelPathRevisionIds: ReadonlySet<string>,
): boolean {
  let hasStaleMark = false;
  liveDoc.descendants((node) => {
    if (hasStaleMark) return false;
    if (!node.isInline) return undefined;
    for (const mark of node.marks) {
      if (mark.type.name !== 'pending_insert' && mark.type.name !== 'pending_delete') {
        continue;
      }
      const rid = String(mark.attrs.revisionId ?? '');
      if (rid && !rid.startsWith('DRAFT-') && !activeRelPathRevisionIds.has(rid)) {
        hasStaleMark = true;
        return false;
      }
      if ((!rid || rid.startsWith('DRAFT-')) && activeRelPathRevisionIds.size === 0) {
        hasStaleMark = true;
        return false;
      }
    }
    return undefined;
  });
  if (hasStaleMark) return true;

  if (activeRelPathRevisionIds.size === 0 && !canonicalProj.isEmptyPlaceholder) {
    return JSON.stringify(liveDoc.toJSON()) !== JSON.stringify(canonicalProj.doc.toJSON());
  }
  return false;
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
  const activeRevs = revisions.filter(
    (r) => isChangingRevision(r) && r.sourceOps.some((op) => op.relPath === relPath),
  );
  if (activeRevs.length === 0) return null;

  const findRevForPos = (pmPos: number): string | null => {
    const $pos = state.doc.resolve(pmPos);
    if ($pos.depth === 0) return null;
    const topBlock = $pos.node(1);
    const blockId = String(topBlock.attrs.blockId ?? '');
    const entry = blockId ? canonicalProj.entryById.get(blockId) : undefined;
    const run = inlineRuns(topBlock).find((r) => r.node === $pos.parent);
    if (!entry || !run) return null;

    // Map position inside block using run-aware canonical scan: count canonical chars before `parentOffset`.
    const block = run.node;
    const relTarget = $pos.parentOffset;
    let curRel = 0;
    let canonSerIdx = run.serFrom;
    const openCanonFmt: Mark[] = [];

    for (let i = 0; i < block.childCount; i++) {
      const child = block.child(i)!;
      const endRel = curRel + child.nodeSize;
      const inChild = relTarget >= curRel && relTarget < endRel;
      if (getPendingInsertMark(child)) {
        if (inChild) break;
        curRel = endRel;
        continue;
      }
      const childFmt = getFormatMarks(child.marks);
      const common = commonMarkPrefixLength(openCanonFmt, childFmt);
      while (openCanonFmt.length > common) {
        openCanonFmt.pop();
        canonSerIdx += 1;
      }
      while (openCanonFmt.length < childFmt.length) {
        const m = childFmt[openCanonFmt.length]!;
        openCanonFmt.push(m);
        canonSerIdx += openTagForFormatMark(m).length;
      }
      if (inChild) {
        if (child.isText) {
          canonSerIdx += relTarget - curRel;
        }
        break;
      }
      canonSerIdx += inlineNodeRawLength(child);
      curRel = endRel;
    }

    const origOffset = serIdxToOrigOffset(entry, canonSerIdx);
    const matching = activeRevs.find((rev) =>
      rev.sourceOps.some(
        (op) => op.relPath === relPath && origOffset >= op.from && origOffset <= op.to,
      ),
    );
    return matching?.revisionId ?? null;
  };

  const updates: Array<{ from: number; to: number; nextMarks: Mark[] }> = [];
  state.doc.descendants((node, pos) => {
    if (!node.isInline) return undefined;
    const ins = getPendingInsertMark(node);
    const del = getPendingDeleteMark(node);
    if (!ins && !del) return undefined;

    const resolvedRevId = findRevForPos(pos);
    if (!resolvedRevId) return undefined;

    let changed = false;
    const nextMarks = node.marks.map((m) => {
      if (m.type.name === 'pending_insert' || m.type.name === 'pending_delete') {
        const expectedKind = m.type.name === 'pending_insert' ? 'insert' : 'delete';
        if (m.attrs.revisionId !== resolvedRevId || m.attrs.kind !== expectedKind) {
          changed = true;
          return m.type.create({ revisionId: resolvedRevId, kind: expectedKind });
        }
      }
      return m;
    });
    if (changed) {
      updates.push({ from: pos, to: pos + node.nodeSize, nextMarks });
    }
    return undefined;
  });

  if (updates.length === 0) return null;
  let tr = state.tr
    .setMeta(trackChangesMetaKey, true)
    .setMeta(trackChangesPatchMetaKey, true)
    .setMeta('addToHistory', false);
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

const isPendingMark = (mark: Mark): boolean =>
  mark.type.name === 'pending_insert' || mark.type.name === 'pending_delete';

/** A step's own steps: ProseMirror keeps the inverse of some mark changes as a set of them. */
function singleSteps(step: Step): Step[] {
  const { steps } = step.toJSON() as { steps?: unknown[] };
  return steps ? steps.map((one) => Step.fromJSON(palimtexSchema, one)) : [step];
}

/**
 * Marks an undo or redo was to take off and did not know any more: words struck (or put in) get
 * their suggestion's number once it is stored, which the recorded step does not have.
 */
function marksLeft(recorded: Transaction): Array<{ from: number; to: number; mark: Mark }> {
  const left: Array<{ from: number; to: number; mark: Mark }> = [];
  recorded.steps.forEach((recordedStep, i) => {
    const after = recorded.mapping.slice(i + 1);
    for (const step of singleSteps(recordedStep)) {
      if (!(step instanceof RemoveMarkStep) || !isPendingMark(step.mark)) continue;
      recorded.docs[i]!.nodesBetween(step.from, step.to, (node, pos) => {
        const mark = node.isInline ? step.mark.type.isInSet(node.marks) : undefined;
        if (!mark || mark.eq(step.mark)) return;
        const from = after.map(Math.max(step.from, pos), 1);
        const to = after.map(Math.min(step.to, pos + node.nodeSize), -1);
        if (from < to) left.push({ from, to, mark });
      });
    }
  });
  return left;
}

/**
 * Undo or redo in Suggesting (KF D133): one change that shows. One that is gone already (its
 * suggestion was settled elsewhere) is passed over.
 */
export function runHistory(
  step: 'undo' | 'redo',
  getState: () => EditorState,
  dispatch: (tr: Transaction) => void,
): void {
  const command = step === 'undo' ? undo : redo;
  for (;;) {
    const { doc } = getState();
    const done = command(getState(), (recorded) => {
      dispatch(recorded);
      const left = marksLeft(recorded);
      if (left.length === 0) return;
      // Part of the same undo, for the history too.
      const { tr } = getState();
      for (const { from, to, mark } of left) tr.removeMark(from, to, mark);
      dispatch(tr.setMeta('appendedTransaction', recorded).setMeta(trackChangesMetaKey, true));
    });
    if (!done || !getState().doc.eq(doc)) return;
  }
}

/**
 * The step from the text as it stands to `doc`, the same file drawn again (a suggestion came in,
 * or was settled in the review list), outside undo's history and without losing it: only what
 * differs is replaced, so changes made elsewhere in the text can still be taken back. Null when
 * that cannot give exactly `doc`.
 */
export function redrawKeepingHistory(state: EditorState, doc: PMNode): Transaction | null {
  const old = state.doc;
  const tr = state.tr.setMeta('addToHistory', false).setMeta(trackChangesMetaKey, true);
  const shorter = Math.min(old.childCount, doc.childCount);
  let start = 0;
  while (start < shorter && old.child(start).eq(doc.child(start))) start += 1;
  let end = 0;
  while (
    end < shorter - start &&
    old.child(old.childCount - 1 - end).eq(doc.child(doc.childCount - 1 - end))
  )
    end += 1;
  const from = blockStart(old, start);
  const paired = old.childCount === doc.childCount;
  if (!paired) {
    const blocks: PMNode[] = [];
    for (let i = start; i < doc.childCount - end; i++) blocks.push(doc.child(i));
    tr.replaceWith(from, blockStart(old, old.childCount - end), blocks);
  } else {
    // From the last block back, so the places before stay as they are.
    for (let i = old.childCount - end - 1, pos = blockStart(old, i); i >= start; i--) {
      redrawBlock(tr, pos, old.child(i), doc.child(i));
      if (i > start) pos -= old.child(i - 1).nodeSize;
    }
  }
  return tr.doc.eq(doc) ? tr : null;
}

const blockStart = (doc: PMNode, index: number): number => {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
};

function redrawBlock(tr: Transaction, pos: number, old: PMNode, next: PMNode): void {
  if (old.eq(next)) return;
  const from =
    old.sameMarkup(next) && old.isTextblock ? old.content.findDiffStart(next.content) : null;
  if (from === null) {
    tr.replaceWith(pos, pos + old.nodeSize, next);
    return;
  }
  const ends = old.content.findDiffEnd(next.content)!;
  // Words repeated at the change can make the ends pass its start.
  const past = Math.max(0, from - Math.min(ends.a, ends.b));
  // Taken out, then put in: what was typed there and is drawn otherwise now is not undone.
  tr.delete(pos + 1 + from, pos + 1 + ends.a + past);
  tr.insert(pos + 1 + from, next.content.cut(from, ends.b + past));
}
