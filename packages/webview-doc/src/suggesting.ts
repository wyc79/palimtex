import type { Revision, SourceOp, SourceOpKind } from '@palimtex/core';
import { isActiveRevision, makeOp } from '@palimtex/core/browser';
import type { EditorMode, SuggestSyncReply, ViewMode } from './protocol.js';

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

/**
 * Document View's suggestion syncs with the extension host (known failure D9). One sync is in
 * flight at a time, and only the host's reply to it ends it: a state update sent for another
 * reason, or queued before the host read the sync, must not, or the next sync is planned
 * against suggestions that do not have this typing yet and proposes it a second time. Typing
 * meanwhile is synced once the reply is in. A reply's effects are kept over any state older
 * than it that arrives later (the host answering out of order).
 */
export class SuggestSyncTracker {
  private seq = 0;
  private inFlightId: string | null = null;
  /** The document was reloaded while the sync was in flight: it no longer shows that typing. */
  private inFlightOrphaned = false;
  private resyncWanted = false;
  private readonly created = new Map<string, Revision>();
  private readonly settled = new Map<string, 'superseded' | 'rejected'>();
  /** Suggestions this view's syncs created while it shows them: reverting one rejects it. */
  readonly sessionTrackedIds = new Set<string>();

  constructor(private readonly idPrefix = `sync-${Date.now().toString(36)}`) {}

  /** A sync is waiting for its reply. */
  get busy(): boolean {
    return this.inFlightId !== null;
  }

  /** Start a sync and return its id (call only when not busy). */
  begin(): string {
    if (this.inFlightId) throw new Error('A suggestion sync is already waiting for its reply.');
    this.seq += 1;
    this.inFlightId = `${this.idPrefix}-${this.seq}`;
    this.inFlightOrphaned = false;
    return this.inFlightId;
  }

  /** Typing arrived while a sync was in flight: sync again after its reply. */
  requestResync(): void {
    this.resyncWanted = true;
  }

  /** Whether to sync again now (and forget that it was wanted). */
  takeResync(): boolean {
    const wanted = this.resyncWanted;
    this.resyncWanted = false;
    return wanted;
  }

  /** The host's reply: true when it answers the sync in flight (its effects are then kept). */
  acknowledge(reply: SuggestSyncReply): boolean {
    if (!this.inFlightId || reply.syncId !== this.inFlightId) return false;
    this.inFlightId = null;
    for (const rev of reply.created) {
      this.created.set(rev.revisionId, rev);
      if (!this.inFlightOrphaned) this.sessionTrackedIds.add(rev.revisionId);
    }
    for (const { revisionId, status } of reply.settled) {
      this.settled.set(revisionId, status);
      this.sessionTrackedIds.delete(revisionId);
    }
    return true;
  }

  /**
   * The suggestions to plan against: a state older than a reply already in (it lacks a
   * suggestion the reply created, or shows one it settled as still open) gets the reply's
   * effects. Suggestions never leave the review state and settled ones never reopen, so such
   * a state can only be older.
   */
  overlay(revisions: readonly Revision[]): Revision[] {
    const seen = new Set<string>();
    const out = revisions.map((rev) => {
      seen.add(rev.revisionId);
      const status = this.settled.get(rev.revisionId);
      return status && isActiveRevision(rev) ? { ...rev, status } : rev;
    });
    for (const [id, rev] of this.created) {
      if (seen.has(id)) continue;
      const status = this.settled.get(id);
      out.push(status ? { ...rev, status } : rev);
    }
    return out;
  }

  /** Forget tracked suggestions no longer open (settled elsewhere); true when one was. */
  pruneTracked(revisions: readonly Revision[]): boolean {
    let pruned = false;
    for (const id of [...this.sessionTrackedIds]) {
      if (!revisions.some((rev) => rev.revisionId === id && isActiveRevision(rev))) {
        this.sessionTrackedIds.delete(id);
        pruned = true;
      }
    }
    return pruned;
  }

  /**
   * The document was loaded again (its text changed): typing not yet synced is gone, and what
   * a sync in flight creates is shown from the store, not as typed here.
   */
  documentReloaded(): void {
    this.sessionTrackedIds.clear();
    this.resyncWanted = false;
    if (this.inFlightId) this.inFlightOrphaned = true;
  }

  /** Switching mode: nothing typed in this session is tracked any more. */
  forgetTracked(): void {
    this.sessionTrackedIds.clear();
  }
}
