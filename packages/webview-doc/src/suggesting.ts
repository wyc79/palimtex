import type { Revision, SourceOp, SourceOpKind } from '@palimtex/core';
import { makeOp, rangesOverlap, rebaseOp } from '@palimtex/core/browser';
import type { EditorMode, ViewMode } from './protocol.js';

export interface SuggestingSessionOptions {
  relPath: string;
  source: string;
  coalesceWindowMs?: number;
  now?: () => number;
  onCommitDraft?: (draft: CommittedDraftProposal) => void;
}

export interface CommittedDraftProposal {
  batchName: string;
  explanation: string;
  sourceOps: SourceOp[];
}

interface ActiveDraft {
  origFrom: number;
  origTo: number;
  replacement: string;
  cursorAfter: number;
  startedAt: number;
  lastEditAt: number;
  kind: SourceOpKind;
}

const SIMPLE_INLINE_KINDS = new Set<SourceOpKind>(['insert', 'delete', 'replace']);

function inferOpKind(
  origFrom: number,
  origTo: number,
  replacement: string,
  explicitKind?: SourceOpKind,
): SourceOpKind {
  if (explicitKind) return explicitKind;
  if (origFrom === origTo) return 'insert';
  if (replacement.length === 0) return 'delete';
  return 'replace';
}

/**
 * Pure Suggesting-mode controller that coalesces contiguous typing/deletions
 * within a 1500 ms window into logical pending `Revision` proposals without
 * ever mutating canonical LaTeX source files.
 */
export class SuggestingController {
  readonly relPath: string;
  private source: string;
  private mode: EditorMode = 'suggesting';
  private viewMode: ViewMode = 'redline';
  private readonly coalesceWindowMs: number;
  private readonly now: () => number;
  private readonly onCommitDraft?: (draft: CommittedDraftProposal) => void;
  private activeDraft: ActiveDraft | null = null;
  private draftSeq = 0;

  constructor(opts: SuggestingSessionOptions) {
    this.relPath = opts.relPath;
    this.source = opts.source;
    this.coalesceWindowMs = opts.coalesceWindowMs ?? 1500;
    this.now = opts.now ?? (() => Date.now());
    this.onCommitDraft = opts.onCommitDraft;
  }

  getSource(): string {
    return this.source;
  }

  getMode(): EditorMode {
    return this.mode;
  }

  /**
   * Switch editing mode, flushing any open typing draft without ever accepting,
   * rejecting, or discarding pending revisions.
   */
  setMode(nextMode: EditorMode): CommittedDraftProposal | null {
    const flushed =
      this.mode === 'suggesting' && nextMode !== 'suggesting' ? this.flushDraft() : null;
    this.mode = nextMode;
    return flushed;
  }

  getViewMode(): ViewMode {
    return this.viewMode;
  }

  setViewMode(nextViewMode: ViewMode): void {
    this.viewMode = nextViewMode;
  }

  hasActiveDraft(): boolean {
    return this.activeDraft !== null;
  }

  recordEdit(
    from: number,
    to: number,
    replacement: string,
    kind?: SourceOpKind,
  ): { coalesced: boolean; flushed: CommittedDraftProposal | null } {
    if (this.mode !== 'suggesting') {
      return { coalesced: false, flushed: null };
    }

    const t = this.now();
    const inferred = inferOpKind(from, to, replacement, kind);

    if (this.activeDraft) {
      const d = this.activeDraft;
      const withinWindow = t - d.lastEditAt <= this.coalesceWindowMs;
      const bothSimple = SIMPLE_INLINE_KINDS.has(d.kind) && SIMPLE_INLINE_KINDS.has(inferred);

      if (withinWindow && bothSimple) {
        // 1. Contiguous insert at current cursor
        if (from === d.cursorAfter && to === d.cursorAfter && replacement.length > 0) {
          d.replacement += replacement;
          d.cursorAfter += replacement.length;
          d.lastEditAt = t;
          return { coalesced: true, flushed: null };
        }
        // 2. Contiguous forward delete/replace at current cursor
        if (from === d.cursorAfter && to >= d.cursorAfter) {
          const delLen = to - from;
          d.origTo += delLen;
          d.replacement += replacement;
          d.cursorAfter = d.origFrom + d.replacement.length;
          d.lastEditAt = t;
          return { coalesced: true, flushed: null };
        }
        // 3. Contiguous backspace immediately left of cursor
        if (to === d.cursorAfter && from < d.cursorAfter && replacement.length === 0) {
          const delCount = to - from;
          const insideDel = Math.min(delCount, d.replacement.length);
          d.replacement = d.replacement.slice(0, d.replacement.length - insideDel);
          const extraOrigDel = delCount - insideDel;
          d.origFrom = Math.max(0, d.origFrom - extraOrigDel);
          d.cursorAfter = d.origFrom + d.replacement.length;
          d.lastEditAt = t;
          return { coalesced: true, flushed: null };
        }
      }

      const flushed = this.flushDraft();
      this.activeDraft = {
        origFrom: from,
        origTo: to,
        replacement,
        cursorAfter: from + replacement.length,
        startedAt: t,
        lastEditAt: t,
        kind: inferred,
      };
      return { coalesced: false, flushed };
    }

    this.activeDraft = {
      origFrom: from,
      origTo: to,
      replacement,
      cursorAfter: from + replacement.length,
      startedAt: t,
      lastEditAt: t,
      kind: inferred,
    };
    return { coalesced: true, flushed: null };
  }

  flushDraft(): CommittedDraftProposal | null {
    if (!this.activeDraft) return null;
    const d = this.activeDraft;
    this.activeDraft = null;

    const origSlice = this.source.slice(d.origFrom, d.origTo);
    if (origSlice === d.replacement) {
      return null;
    }

    const resolvedKind: SourceOpKind = !SIMPLE_INLINE_KINDS.has(d.kind)
      ? d.kind
      : d.origFrom === d.origTo
        ? 'insert'
        : d.replacement.length === 0
          ? 'delete'
          : 'replace';

    const op = makeOp(this.source, this.relPath, d.origFrom, d.origTo, d.replacement, resolvedKind);
    this.draftSeq += 1;
    const proposal: CommittedDraftProposal = {
      batchName: `Suggesting edit #${this.draftSeq}`,
      explanation: `Suggested ${resolvedKind} in ${this.relPath}`,
      sourceOps: [op],
    };
    this.onCommitDraft?.(proposal);
    return proposal;
  }

  /**
   * Build an updated replacement `SourceOp` for editing an existing pending suggestion in place
   * (to be persisted via `supersedeRevision`).
   */
  buildEditInPlaceProposal(
    existingRevision: Revision,
    newReplacement: string,
    explanation?: string,
  ): CommittedDraftProposal {
    const primaryOp = existingRevision.sourceOps[0];
    if (!primaryOp) {
      throw new Error(`Revision ${existingRevision.revisionId} has no sourceOps to edit in place.`);
    }
    const updatedOp = makeOp(
      this.source,
      primaryOp.relPath,
      primaryOp.from,
      primaryOp.to,
      newReplacement,
      primaryOp.kind,
    );
    return {
      batchName: `Edited ${existingRevision.revisionId}`,
      explanation: explanation ?? `Updated suggestion ${existingRevision.revisionId} in place`,
      sourceOps: [updatedOp, ...existingRevision.sourceOps.slice(1)],
    };
  }
}

export interface EditingOverPendingResult {
  conflictingRevisionIds: string[];
  rebasedRevisions: Array<{ revisionId: string; ops: SourceOp[] }>;
}

/**
 * Reconcile direct Editing-mode ops (or external raw-source changes) against pending revisions:
 * - Overlapping pending revisions are flagged in `conflictingRevisionIds` (never silently discarded).
 * - Non-overlapping pending revisions are monotonically rebased onto `liveSource`.
 */
export function reconcileEditingOverPending(
  liveSource: string,
  directEditOps: SourceOp[],
  pendingRevisions: Revision[],
): EditingOverPendingResult {
  const conflictingRevisionIds: string[] = [];
  const rebasedRevisions: Array<{ revisionId: string; ops: SourceOp[] }> = [];

  for (const rev of pendingRevisions) {
    if (rev.status !== 'pending' && rev.status !== 'draft') continue;

    const overlapsDirect = rev.sourceOps.some((pendingOp) =>
      directEditOps.some(
        (directOp) =>
          directOp.relPath === pendingOp.relPath &&
          rangesOverlap(directOp.from, directOp.to, pendingOp.from, pendingOp.to),
      ),
    );
    if (overlapsDirect) {
      conflictingRevisionIds.push(rev.revisionId);
      continue;
    }

    const nextOps: SourceOp[] = [];
    let allClean = true;
    for (const op of rev.sourceOps) {
      const rebased = rebaseOp(liveSource, op);
      if ((rebased.status === 'valid' || rebased.status === 'rebased') && rebased.op) {
        nextOps.push(rebased.op);
      } else {
        allClean = false;
        break;
      }
    }

    if (allClean) {
      rebasedRevisions.push({ revisionId: rev.revisionId, ops: nextOps });
    } else {
      conflictingRevisionIds.push(rev.revisionId);
    }
  }

  return { conflictingRevisionIds, rebasedRevisions };
}
