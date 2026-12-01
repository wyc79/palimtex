import {
  type Comment,
  type ProjectedState,
  type Revision,
  type VerifyReport,
  checkUnsavedBuffers,
  createInitialState,
  detectOverlappingComments,
  detectRevisionConflicts,
  formatRevisionDiff,
  isHighlightComment,
  readCurrentState,
  searchHistory,
  verifyProject,
} from '@palimtex/core';
import type {
  SidebarBatchItem,
  SidebarCommentItem,
  SidebarCommentSurface,
  SidebarRevisionItem,
  SidebarSnapshot,
} from './protocol.js';

function classifyCommentSurface(comment: Comment): SidebarCommentSurface {
  if (comment.externalPdfProvenance) return 'external_pdf';
  if (comment.anchor.kind === 'pdf_only') return 'pdf_only';
  if (comment.anchor.kind === 'pdf_region' || comment.anchor.historical.pdf) return 'pdf';
  return 'doc';
}

function toSidebarComment(c: Comment): SidebarCommentItem {
  const relPath = c.anchor.current.relPath ?? c.anchor.historical.relPath;
  const from = c.anchor.current.from ?? c.anchor.historical.from;
  const to = c.anchor.current.to ?? c.anchor.historical.to;
  const page = c.anchor.current.pdf?.page ?? c.anchor.historical.pdf?.page;
  return {
    commentId: c.commentId,
    roundId: c.roundId,
    surface: classifyCommentSurface(c),
    status: c.status,
    anchorStatus: c.anchor.current.status,
    confidence: c.anchor.current.confidence,
    candidateCount: c.anchor.current.candidateCount,
    body: c.body,
    author: c.externalPdfProvenance?.externalAuthor ?? c.author.name,
    ...(relPath ? { relPath } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(c.anchor.historical.quote || c.anchor.historical.pdf?.selectedText
      ? { quote: c.anchor.historical.pdf?.selectedText ?? c.anchor.historical.quote }
      : {}),
    ...(c.externalPdfProvenance
      ? {
          externalSource: `${c.externalPdfProvenance.sourcePdfFileName} (${c.externalPdfProvenance.subtype})`,
        }
      : {}),
    replies: c.replies,
    linkedRevisionIds: c.linkedRevisionIds,
    ...(c.supersededByCommentId ? { supersededByCommentId: c.supersededByCommentId } : {}),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    canReopen: c.status === 'resolved' || c.status === 'superseded',
    canSupersede: c.status !== 'deleted' && c.status !== 'superseded',
  };
}

function toSidebarRevision(projectRoot: string, rev: Revision): SidebarRevisionItem {
  const firstOp = rev.sourceOps[0];
  let diffPreview = '';
  try {
    diffPreview = formatRevisionDiff(projectRoot, rev).slice(0, 700);
  } catch {
    diffPreview = rev.sourceOps
      .map((op) => `- ${op.expectedOriginal}\n+ ${op.replacement}`)
      .join('\n')
      .slice(0, 700);
  }
  return {
    revisionId: rev.revisionId,
    batchId: rev.batchId,
    roundId: rev.roundId,
    ...(rev.groupId ? { groupId: rev.groupId } : {}),
    status: rev.status,
    explanation: rev.explanation,
    commentIds: rev.commentIds,
    citedHistoryIds: rev.citedHistoryIds,
    verificationFindings: rev.verificationFindings,
    ...(firstOp ? { relPath: firstOp.relPath, from: firstOp.from, to: firstOp.to } : {}),
    diffPreview,
    ...(rev.assetOps.length > 0
      ? { assetFiles: rev.assetOps.map((aop) => ({ relPath: aop.targetRelPath, kind: aop.kind })) }
      : {}),
    ...(rev.decision?.reason ? { decisionReason: rev.decision.reason } : {}),
    ...(rev.decision?.actor ? { decisionActor: rev.decision.actor.name } : {}),
    updatedAt: rev.updatedAt,
  };
}

/**
 * Build a complete pure snapshot for the Unified Review Sidebar from `@palimtex/core` state.
 */
export function buildSidebarSnapshot(
  projectRoot: string,
  opts: { searchQuery?: string; includeVerify?: boolean } = {},
): SidebarSnapshot {
  let state: ProjectedState;
  try {
    state = readCurrentState(projectRoot);
  } catch {
    state = createInitialState();
  }

  const rounds = [...state.rounds.values()];
  const activeRound =
    (state.activeRoundId ? state.rounds.get(state.activeRoundId) : undefined) ?? null;

  const allComments = [...state.comments.values()].filter(
    (c) => c.status !== 'deleted' && !isHighlightComment(c),
  );
  const openComments = allComments
    .filter((c) => c.status !== 'resolved' && c.status !== 'superseded')
    .map(toSidebarComment);
  const historicalComments = allComments
    .filter((c) => c.status === 'resolved' || c.status === 'superseded')
    .map(toSidebarComment)
    .reverse();

  const activeRevStatuses = new Set(['pending', 'draft', 'conflicting']);
  const pendingBatches: SidebarBatchItem[] = [];
  for (const batch of state.batches.values()) {
    const activeRevs = batch.revisionIds
      .map((id) => state.revisions.get(id))
      .filter((r): r is Revision => Boolean(r && activeRevStatuses.has(r.status)))
      .map((r) => toSidebarRevision(projectRoot, r));
    if (activeRevs.length > 0) {
      pendingBatches.push({
        batchId: batch.batchId,
        name: batch.name,
        roundId: batch.roundId,
        origin: batch.origin,
        provenance: batch.provenance,
        status: batch.status,
        revisions: activeRevs,
      });
    }
  }

  const historicalRevisions = [...state.revisions.values()]
    .filter((r) => r.status === 'rejected' || r.status === 'superseded')
    .map((r) => toSidebarRevision(projectRoot, r))
    .reverse();

  const allRevs = [...state.revisions.values()];
  const conflicts = [
    ...detectOverlappingComments(allComments),
    ...detectRevisionConflicts(allRevs),
  ];

  const touchedFiles = [
    ...new Set(
      allRevs
        .filter((r) => activeRevStatuses.has(r.status))
        .flatMap((r) => r.sourceOps.map((o) => o.relPath)),
    ),
  ];
  const unsaved = checkUnsavedBuffers(projectRoot, touchedFiles);

  let verifyReport: VerifyReport | null = null;
  if (opts.includeVerify !== false) {
    try {
      verifyReport = verifyProject(projectRoot, {
        ...(activeRound ? { roundId: activeRound.roundId } : {}),
        shadowCompile: false,
      });
    } catch {
      verifyReport = null;
    }
  }

  const searchQuery = (opts.searchQuery ?? '').trim();
  const searchHits = searchQuery
    ? searchHistory(projectRoot, searchQuery, { includeRejected: true, limit: 30 })
    : [];

  return {
    projectRoot,
    initialized: state.initialized || rounds.length > 0 || allComments.length > 0,
    activeRound,
    rounds,
    openComments,
    pendingBatches,
    conflicts,
    unsavedDirtyPaths: unsaved.dirtyPaths,
    verifyReport,
    historicalComments,
    historicalRevisions,
    searchQuery,
    searchHits,
  };
}
