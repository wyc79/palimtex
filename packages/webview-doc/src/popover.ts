import type {
  BatchConflict,
  BatchOrigin,
  BatchProvenance,
  CommentPicture,
  Revision,
  RevisionBatch,
  SourceOp,
  SourceOpKind,
} from '@palimtex/core';
import { isChangingRevision, makeOp } from '@palimtex/core/browser';
import { Mark, type Node as PMNode } from 'prosemirror-model';
import {
  type InlineRun,
  type LiveBlock,
  type ProjectedBlockEntry,
  type ProjectionResult,
  afterCommand,
  blockRuns,
  liveBlocks,
  serIdxToOrigOffset,
} from './projection.js';
import type { EditorMode, WebviewToHostMessage } from './protocol.js';

export interface ResolvedSelectionRange {
  relPath: string;
  from: number;
  to: number;
  exactText: string;
  blockId: string;
}

export interface CommentPopoverAction {
  autoInvokeAgent: false;
  message: Extract<WebviewToHostMessage, { type: 'comment.create' }>;
}

export interface ReplacePopoverAction {
  kind: 'direct' | 'suggest' | 'readonly';
  op: SourceOp;
  message:
    | Extract<WebviewToHostMessage, { type: 'edit.applyOps' }>
    | Extract<WebviewToHostMessage, { type: 'suggest.propose' }>
    | null;
}

export interface RevisionCardModel {
  cardId: string;
  kind: 'single' | 'group';
  batchId: string;
  batchName: string;
  origin: BatchOrigin;
  provenance: BatchProvenance;
  status: 'active' | 'conflicting';
  groupId?: string;
  revisionIds: string[];
  revisions: Revision[];
  explanation: string;
  citedHistoryIds: string[];
  verificationFindings: string[];
  conflictReasons: string[];
  canAcceptSingle: boolean;
  canAcceptGroup: boolean;
  canAcceptBatch: boolean;
  batchPendingRevisionIds: string[];
}

function formatMarksOf(marks: readonly Mark[]): Mark[] {
  return marks.filter(
    (m) => m.type.name === 'bold' || m.type.name === 'italic' || m.type.name === 'underline',
  );
}

function hasPendingInsertMark(node: PMNode): boolean {
  return node.marks.some((m) => m.type.name === 'pending_insert');
}

function openTagForMark(mark: Mark): string {
  if (mark.type.name === 'bold') return '\\textbf{';
  if (mark.type.name === 'underline') return '\\underline{';
  const cmd = mark.attrs.cmd === 'textit' ? 'textit' : 'emph';
  return `\\${cmd}{`;
}

/** What is written between two that stand beside each other in the same formats. */
function apartFrom(last: PMNode | undefined, next: PMNode): string {
  const isSame = last && Mark.sameSet(formatMarksOf(last.marks), formatMarksOf(next.marks));
  return isSame && next.isText ? afterCommand(last, next.text!) : '';
}

/**
 * Resolve a `(from, to)` ProseMirror offset pair inside an inline-container node
 * (`paragraph` or `heading`) into serialized LaTeX string indices.
 */
function resolveInlinePairToSerializedIndices(
  container: PMNode,
  prefixLen: number,
  relFrom: number,
  relTo: number,
): [number, number] {
  const clampedFrom = Math.max(0, Math.min(relFrom, container.content.size));
  const clampedTo = Math.max(clampedFrom, Math.min(relTo, container.content.size));

  let serLen = prefixLen;
  let pmOffset = 0;
  const openMarks: Mark[] = [];
  let last: PMNode | undefined;
  let outFrom: number | null = null;
  let outTo: number | null = null;
  let marksDepthAtFrom = 0;

  if (clampedFrom === 0) {
    outFrom = serLen;
    marksDepthAtFrom = 0;
  }
  if (clampedTo === 0) {
    outTo = serLen;
  }

  container.forEach((child) => {
    const childStart = pmOffset;
    const childEnd = childStart + child.nodeSize;
    if (hasPendingInsertMark(child)) {
      if (outFrom === null && clampedFrom >= childStart && clampedFrom < childEnd) {
        outFrom = serLen;
        marksDepthAtFrom = openMarks.length;
      }
      if (outTo === null && clampedTo >= childStart && clampedTo <= childEnd) {
        outTo = serLen;
      }
      pmOffset = childEnd;
      return;
    }

    const childFmt = formatMarksOf(child.marks);

    let common = 0;
    while (
      common < openMarks.length &&
      common < childFmt.length &&
      openMarks[common]!.eq(childFmt[common]!)
    ) {
      common += 1;
    }

    // If selection ended right at childStart, capture before closing/opening next child's marks
    if (outTo === null && clampedTo === childStart) {
      while (openMarks.length > Math.min(common, marksDepthAtFrom)) {
        openMarks.pop();
        serLen += 1;
      }
      outTo = serLen;
    }

    while (openMarks.length > common) {
      openMarks.pop();
      serLen += 1;
    }

    // Check if selection started right at childStart:
    // - For formatted text runs when the entire selection stays inside the mark, skip `\textbf{`.
    // - For inline atoms (`nodeSize === 1`), stay outside the atom's raw wrapper.
    if (outFrom === null && clampedFrom === childStart && !child.isText) {
      outFrom = serLen;
      marksDepthAtFrom = openMarks.length;
    }

    while (openMarks.length < childFmt.length) {
      const m = childFmt[openMarks.length]!;
      openMarks.push(m);
      serLen += openTagForMark(m).length;
    }

    serLen += apartFrom(last, child).length;
    last = child;

    if (outFrom === null && clampedFrom === childStart && child.isText) {
      outFrom = serLen;
      marksDepthAtFrom = openMarks.length;
    }

    if (child.isText) {
      const textLen = child.text?.length ?? 0;
      if (outFrom === null && clampedFrom >= childStart && clampedFrom < childEnd) {
        outFrom = serLen + (clampedFrom - childStart);
        marksDepthAtFrom = openMarks.length;
      }
      if (outTo === null && clampedTo >= childStart && clampedTo <= childEnd) {
        outTo = serLen + (clampedTo - childStart);
      }
      serLen += textLen;
    } else {
      const rawLen = String(child.attrs.raw ?? '').length;
      if (outFrom === null && clampedFrom === childStart) {
        outFrom = serLen;
        marksDepthAtFrom = openMarks.length;
      }
      serLen += rawLen;
      if (outTo === null && clampedTo === childEnd) {
        outTo = serLen;
      }
    }

    pmOffset = childEnd;
  });

  if (outFrom === null) {
    outFrom = serLen;
  }
  if (outTo === null) {
    while (openMarks.length > marksDepthAtFrom) {
      openMarks.pop();
      serLen += 1;
    }
    outTo = serLen;
  }

  return [outFrom, Math.max(outFrom, outTo)];
}

type ProjectedBlockInfo = LiveBlock & { entry: ProjectedBlockEntry };

function collectBlockInfos(proj: ProjectionResult, liveDoc?: PMNode): ProjectedBlockInfo[] {
  const blocks = liveBlocks(proj, liveDoc ?? proj.doc);
  const isCard = (block: LiveBlock) => block.part === 0 && blockRuns(block).length === 0;
  const cards = new Set(blocks.filter(isCard).map(({ entry }) => entry));
  return blocks.flatMap((block, idx) => {
    // A paragraph put in after a card is no part of that, and has no place in the file yet (D145).
    if (block.part > 0 && cards.has(block.entry)) return [];
    const entry = block.entry ?? proj.entries[idx];
    return entry ? [{ ...block, entry }] : [];
  });
}

/** The run of words holding `rel` (a position counted from the block's own), else the nearest. */
function runAt(runs: InlineRun[], rel: number): InlineRun {
  return runs.find((run) => rel <= run.at + run.node.content.size) ?? runs[runs.length - 1]!;
}

function mapPmPosInBlock(block: ProjectedBlockInfo, pmPos: number, isEnd: boolean): number {
  const { entry, end } = block;
  const runs = blockRuns(block);
  if (runs.length > 0) {
    const run = runAt(runs, pmPos - block.pos);
    const rel = pmPos - block.pos - run.at;
    const [sIdx] = resolveInlinePairToSerializedIndices(run.node, run.serFrom, rel, rel);
    return serIdxToOrigOffset(entry, sIdx);
  }
  return isEnd && pmPos >= end ? entry.contentTo : entry.contentFrom;
}

/**
 * Map a single ProseMirror position in the projected Document View back to its
 * canonical source offset (for handle dragging and caret mapping).
 */
export function resolvePmPosToSourceOffset(
  proj: ProjectionResult,
  pmPos: number,
  liveDoc?: PMNode,
): number | null {
  if (proj.isEmptyPlaceholder || proj.entries.length === 0) {
    return null;
  }
  const blockInfos = collectBlockInfos(proj, liveDoc);
  if (blockInfos.length === 0) return null;

  const target =
    blockInfos.find((b) => pmPos >= b.pos && pmPos <= b.end) ??
    (pmPos < blockInfos[0]!.pos ? blockInfos[0]! : blockInfos[blockInfos.length - 1]!);
  return mapPmPosInBlock(target, pmPos, pmPos >= target.end - 1);
}

/**
 * Map a ProseMirror `(selFrom, selTo)` range in the projected Document View back
 * to exact canonical byte/UTF-16 offsets in `source`.
 */
export function resolveSelectionToSourceRange(
  proj: ProjectionResult,
  source: string,
  relPath: string,
  selFrom: number,
  selTo: number,
  liveDoc?: PMNode,
): ResolvedSelectionRange | null {
  if (proj.isEmptyPlaceholder || proj.entries.length === 0) {
    return null;
  }

  const normFrom = Math.max(0, Math.min(selFrom, selTo));
  const normTo = Math.max(normFrom, Math.max(selFrom, selTo));

  const blockInfos = collectBlockInfos(proj, liveDoc);
  if (blockInfos.length === 0) return null;

  const startBlock =
    blockInfos.find((b) => normFrom >= b.pos && normFrom < b.end) ??
    blockInfos.find((b) => b.end >= normFrom) ??
    blockInfos[0]!;
  const endBlock =
    blockInfos.find((b) => normTo > b.pos && normTo <= b.end) ??
    blockInfos.find((b) => b.pos <= normTo && b.end >= normTo) ??
    startBlock;

  if (startBlock === endBlock) {
    const { entry, pos } = startBlock;
    const runs = blockRuns(startBlock);
    let from = entry.contentFrom;
    let to = entry.contentTo;
    if (runs.length > 0) {
      const run = runAt(runs, normFrom - pos);
      const last = runAt(runs, normTo - pos);
      if (run === last) {
        const relFrom = normFrom - pos - run.at;
        const [sFrom, sTo] = resolveInlinePairToSerializedIndices(
          run.node,
          run.serFrom,
          relFrom,
          normTo - pos - run.at,
        );
        from = serIdxToOrigOffset(entry, sFrom);
        to = Math.max(from, serIdxToOrigOffset(entry, sTo));
      } else {
        from = mapPmPosInBlock(startBlock, normFrom, false);
        to = Math.max(from, mapPmPosInBlock(startBlock, normTo, true));
      }
    }
    return {
      relPath,
      from,
      to,
      exactText: source.slice(from, to),
      blockId: entry.blockId,
    };
  }

  const from = mapPmPosInBlock(startBlock, normFrom, false);
  const to = Math.max(from, mapPmPosInBlock(endBlock, normTo, true));
  return {
    relPath,
    from,
    to,
    exactText: source.slice(from, to),
    blockId: startBlock.entry.blockId,
  };
}

function origOffsetToSerIdx(
  entry: ProjectedBlockEntry,
  origOffset: number,
  prefixLen: number,
): number {
  if (origOffset <= entry.contentFrom) {
    return Math.min(prefixLen, entry.offsetMap.length);
  }
  if (origOffset >= entry.contentTo) {
    return entry.offsetMap.length;
  }
  for (let i = 0; i < entry.offsetMap.length; i++) {
    if (entry.offsetMap[i]! >= origOffset) {
      return i;
    }
  }
  return entry.offsetMap.length;
}

function resolveSerializedIndexToInlinePmOffset(
  container: PMNode,
  prefixLen: number,
  targetSerIdx: number,
  isEnd: boolean,
): number {
  if (targetSerIdx <= prefixLen) {
    return 0;
  }

  let serLen = prefixLen;
  let pmOffset = 0;
  const openMarks: Mark[] = [];
  let last: PMNode | undefined;

  let resolved: number | null = null;
  container.forEach((child) => {
    if (resolved !== null) return;
    if (hasPendingInsertMark(child)) {
      pmOffset += child.nodeSize;
      return;
    }

    const childFmt = formatMarksOf(child.marks);
    let common = 0;
    while (
      common < openMarks.length &&
      common < childFmt.length &&
      openMarks[common]!.eq(childFmt[common]!)
    ) {
      common += 1;
    }
    while (openMarks.length > common) {
      openMarks.pop();
      serLen += 1;
    }
    if (targetSerIdx <= serLen) {
      resolved = pmOffset;
      return;
    }

    while (openMarks.length < childFmt.length) {
      const m = childFmt[openMarks.length]!;
      openMarks.push(m);
      serLen += openTagForMark(m).length;
    }
    serLen += apartFrom(last, child).length;
    last = child;
    if (targetSerIdx <= serLen) {
      resolved = pmOffset;
      return;
    }

    if (child.isText) {
      const textLen = child.text?.length ?? 0;
      const textEndSer = serLen + textLen;
      if (targetSerIdx <= textEndSer) {
        const delta = Math.max(0, Math.min(targetSerIdx - serLen, textLen));
        resolved = pmOffset + delta;
        return;
      }
      serLen = textEndSer;
    } else {
      const rawLen = String(child.attrs.raw ?? '').length;
      const atomEndSer = serLen + rawLen;
      if (targetSerIdx <= serLen) {
        resolved = pmOffset;
        return;
      }
      if (targetSerIdx < atomEndSer) {
        resolved = isEnd ? pmOffset + child.nodeSize : pmOffset;
        return;
      }
      serLen = atomEndSer;
    }

    pmOffset += child.nodeSize;
  });

  return resolved ?? container.content.size;
}

export interface ResolvedPmRange {
  from: number;
  to: number;
  inline: boolean;
}

/**
 * Inverse of `resolveSelectionToSourceRange`: maps canonical `[sourceFrom, sourceTo]`
 * back into exact ProseMirror document positions (`{ from, to, inline }`) so Track Changes
 * inline redlines and cursor preservation stay anchored to the exact word/character.
 */
export function resolveSourceRangeToPmRange(
  proj: ProjectionResult,
  sourceFrom: number,
  sourceTo: number,
  liveDoc?: PMNode,
): ResolvedPmRange | null {
  if (proj.isEmptyPlaceholder || proj.entries.length === 0) {
    return null;
  }

  const normFrom = Math.max(0, Math.min(sourceFrom, sourceTo));
  const normTo = Math.max(normFrom, Math.max(sourceFrom, sourceTo));

  const blockInfos = collectBlockInfos(proj, liveDoc);

  if (blockInfos.length === 0) return null;

  /** Of a paragraph cut in parts, the one that holds the offset. */
  const partHolding = (block: ProjectedBlockInfo, offset: number, isEnd: boolean) => {
    const parts = blockInfos.filter((b) => b.entry === block.entry);
    if (parts.length === 1) return block;
    const serIdx = origOffsetToSerIdx(block.entry, offset, blockRuns(parts[0]!)[0]?.serFrom ?? 0);
    const endOf = (part: ProjectedBlockInfo) => blockRuns(part).at(-1)?.serTo ?? 0;
    return (
      parts.find((part) => (isEnd ? serIdx <= endOf(part) : serIdx < endOf(part))) ?? parts.at(-1)!
    );
  };

  const startOf =
    blockInfos.find(
      (b) =>
        b.node.type.name === 'caption_block' &&
        normFrom >= b.entry.contentFrom &&
        normFrom <= b.entry.contentTo,
    ) ??
    // Words that start where a block ends are the next block's (a heading under \clearpage).
    blockInfos.find(
      (b) => normTo > normFrom && normFrom >= b.entry.block.from && normFrom < b.entry.block.to,
    ) ??
    blockInfos.find((b) => normFrom >= b.entry.block.from && normFrom <= b.entry.block.to) ??
    blockInfos.find((b) => normFrom < b.entry.block.from) ??
    blockInfos[blockInfos.length - 1]!;
  const startBlock = partHolding(startOf, normFrom, normFrom === normTo);
  const endOf =
    blockInfos.find(
      (b) =>
        b.node.type.name === 'caption_block' &&
        normTo >= b.entry.contentFrom &&
        normTo <= b.entry.contentTo,
    ) ??
    blockInfos.find((b) => normTo >= b.entry.block.from && normTo <= b.entry.block.to) ??
    startBlock;
  const endBlock = partHolding(endOf, normTo, true);

  const mapOffsetInBlock = (
    block: (typeof blockInfos)[number],
    offset: number,
    isEnd: boolean,
  ): number => {
    const { entry, pos, end } = block;
    const runs = blockRuns(block);
    if (runs.length > 0) {
      const serIdx = origOffsetToSerIdx(entry, offset, runs[0]!.serFrom);
      const run = runs.find((r) => serIdx <= r.serTo) ?? runs[runs.length - 1]!;
      const rel = resolveSerializedIndexToInlinePmOffset(run.node, run.serFrom, serIdx, isEnd);
      return Math.max(pos + 1, Math.min(pos + run.at + rel, end - 1));
    }
    return isEnd && offset >= entry.contentTo ? end : pos;
  };

  if (startBlock === endBlock && blockRuns(startBlock).length > 0) {
    const pmFrom = mapOffsetInBlock(startBlock, normFrom, false);
    const pmTo = Math.max(pmFrom, mapOffsetInBlock(startBlock, normTo, true));
    const doc = liveDoc ?? proj.doc;
    return { from: pmFrom, to: pmTo, inline: doc.resolve(pmFrom).sameParent(doc.resolve(pmTo)) };
  }

  const pmFrom = mapOffsetInBlock(startBlock, normFrom, false);
  const pmTo = Math.max(pmFrom, mapOffsetInBlock(endBlock, normTo, true));
  return { from: pmFrom, to: pmTo, inline: false };
}

/**
 * Build a comment-creation popover action. Explicitly guarantees `autoInvokeAgent: false`
 * so creating a comment never triggers an autonomous agent run.
 */
export function buildCommentAction(
  selection: ResolvedSelectionRange,
  body: string,
  /** Save it as a to-do (the comment box's To-do switch); a typed to-do may have no words. */
  todo?: { type?: string },
  /** With one, the words may be left out. */
  pictures: readonly CommentPicture[] = [],
): CommentPopoverAction {
  const trimmed = body.trim();
  if (trimmed.length === 0 && !todo?.type && pictures.length === 0) {
    throw new Error('Comment body must be non-empty.');
  }
  return {
    autoInvokeAgent: false,
    message: {
      type: 'comment.create',
      relPath: selection.relPath,
      from: selection.from,
      to: selection.to,
      body: trimmed,
      ...(todo ? { todo } : {}),
      ...(pictures.length > 0 ? { pictures } : {}),
    },
  };
}

/**
 * Build a deterministic single-selection Replace action respecting the current editor mode:
 * - `editing` -> `edit.applyOps`
 * - `suggesting` -> `suggest.propose`
 * - `reviewing` -> `readonly` (`message: null`)
 */
export function buildDeterministicReplaceAction(
  source: string,
  selection: ResolvedSelectionRange,
  replacement: string,
  mode: EditorMode,
): ReplacePopoverAction {
  const kind: SourceOpKind =
    selection.from === selection.to ? 'insert' : replacement.length === 0 ? 'delete' : 'replace';
  const op = makeOp(source, selection.relPath, selection.from, selection.to, replacement, kind);

  if (mode === 'editing') {
    return {
      kind: 'direct',
      op,
      message: { type: 'edit.applyOps', ops: [op] },
    };
  }
  if (mode === 'suggesting') {
    return {
      kind: 'suggest',
      op,
      message: {
        type: 'suggest.propose',
        batchName: `Replace in ${selection.relPath}`,
        revisions: [
          {
            sourceOps: [op],
            explanation: `Replace "${selection.exactText.slice(0, 40)}"`,
          },
        ],
      },
    };
  }
  return {
    kind: 'readonly',
    op,
    message: null,
  };
}

function toposortComponent(component: Revision[]): Revision[] {
  const byId = new Map(component.map((r) => [r.revisionId, r]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: Revision[] = [];

  const visit = (rev: Revision) => {
    if (visited.has(rev.revisionId)) return;
    if (visiting.has(rev.revisionId)) {
      visited.add(rev.revisionId);
      ordered.push(rev);
      return;
    }
    visiting.add(rev.revisionId);
    for (const depId of rev.dependsOnRevisionIds) {
      const dep = byId.get(depId);
      if (dep) visit(dep);
    }
    visiting.delete(rev.revisionId);
    if (!visited.has(rev.revisionId)) {
      visited.add(rev.revisionId);
      ordered.push(rev);
    }
  };

  for (const rev of component) {
    visit(rev);
  }
  return ordered;
}

/**
 * Group active (`draft`, `pending`, `conflicting`) revisions into UI cards:
 * - Standalone revisions -> single-acceptance card
 * - Revisions sharing `groupId` or `dependsOnRevisionIds` -> dependency group card
 *   (cannot accept member individually if `canAcceptSingle === false`)
 * - Preserves batch metadata, cited history IDs, verification findings, and conflict badges.
 */
export function buildRevisionCards(
  revisions: Revision[],
  batches: RevisionBatch[],
  conflicts: BatchConflict[],
  relPath?: string,
): RevisionCardModel[] {
  // One already in the file has no mark to card (KF D25); the sidebar lists it to close.
  const active = revisions.filter(isChangingRevision);
  if (active.length === 0) return [];

  const activeById = new Map(active.map((r) => [r.revisionId, r]));
  const batchById = new Map(batches.map((b) => [b.batchId, b]));
  const adj = new Map<string, Set<string>>();
  for (const rev of active) {
    adj.set(rev.revisionId, new Set());
  }

  // Group by explicit groupId
  const byGroup = new Map<string, Revision[]>();
  for (const rev of active) {
    if (rev.groupId) {
      const list = byGroup.get(rev.groupId) ?? [];
      list.push(rev);
      byGroup.set(rev.groupId, list);
    }
    for (const depId of rev.dependsOnRevisionIds) {
      if (activeById.has(depId)) {
        adj.get(rev.revisionId)!.add(depId);
        adj.get(depId)!.add(rev.revisionId);
      }
    }
  }
  for (const list of byGroup.values()) {
    for (let i = 1; i < list.length; i++) {
      const a = list[0]!.revisionId;
      const b = list[i]!.revisionId;
      adj.get(a)!.add(b);
      adj.get(b)!.add(a);
    }
  }

  // Pending revisions per batch
  const activeByBatch = new Map<string, string[]>();
  for (const rev of active) {
    const arr = activeByBatch.get(rev.batchId) ?? [];
    arr.push(rev.revisionId);
    activeByBatch.set(rev.batchId, arr);
  }

  const seen = new Set<string>();
  const cards: RevisionCardModel[] = [];

  for (const seed of active) {
    if (seen.has(seed.revisionId)) continue;
    const queue = [seed.revisionId];
    const component: Revision[] = [];
    seen.add(seed.revisionId);

    while (queue.length > 0) {
      const id = queue.shift()!;
      const rev = activeById.get(id)!;
      component.push(rev);
      for (const nxt of adj.get(id) ?? []) {
        if (!seen.has(nxt)) {
          seen.add(nxt);
          queue.push(nxt);
        }
      }
    }

    const ordered = toposortComponent(component);
    if (relPath) {
      const touchesFile = ordered.some(
        (r) => r.sourceOps.length === 0 || r.sourceOps.some((op) => op.relPath === relPath),
      );
      if (!touchesFile) continue;
    }

    const revisionIds = ordered.map((r) => r.revisionId);
    const revSet = new Set(revisionIds);
    const primary = ordered[0]!;
    const batch = batchById.get(primary.batchId);
    const groupId = ordered.find((r) => r.groupId)?.groupId;
    const hasDependencies = ordered.some((r) => r.dependsOnRevisionIds.length > 0);
    const isGroup = ordered.length > 1 || Boolean(groupId) || hasDependencies;

    const citedHistoryIds = [...new Set(ordered.flatMap((r) => r.citedHistoryIds))];
    const verificationFindings = [...new Set(ordered.flatMap((r) => r.verificationFindings))];
    // Each said once, however many others there are.
    const reasons = new Set(
      conflicts.filter((c) => c.revisionIds.some((id) => revSet.has(id))).map((c) => c.message),
    );
    const conflictReasons = [...reasons];
    for (const r of ordered) {
      if (r.status === 'conflicting') {
        conflictReasons.push(
          r.conflictReason ?? 'Conflicts with direct/external edits in source file.',
        );
      }
    }

    const batchPendingRevisionIds = activeByBatch.get(primary.batchId) ?? revisionIds;

    cards.push({
      cardId: isGroup ? `group:${groupId ?? revisionIds.join('+')}` : `rev:${primary.revisionId}`,
      kind: isGroup ? 'group' : 'single',
      batchId: primary.batchId,
      batchName: batch?.name ?? primary.batchId,
      origin: batch?.origin ?? 'manual_suggesting',
      provenance: batch?.provenance ?? {
        author: 'unknown',
        createdAt: primary.createdAt,
      },
      status: conflictReasons.length > 0 ? 'conflicting' : 'active',
      ...(groupId ? { groupId } : {}),
      revisionIds,
      revisions: ordered,
      explanation: [...new Set(ordered.map((r) => r.explanation).filter(Boolean))].join(' · '),
      citedHistoryIds,
      verificationFindings,
      conflictReasons,
      canAcceptSingle: !isGroup,
      canAcceptGroup: isGroup,
      canAcceptBatch: batchPendingRevisionIds.length > 1,
      batchPendingRevisionIds,
    });
  }

  return cards;
}
