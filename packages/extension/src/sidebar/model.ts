import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type Comment,
  type PdfRect,
  type ProjectRootConfig,
  type ProjectedState,
  type Revision,
  type VerifyReport,
  TODO_TYPES,
  TODO_TYPE_LABELS,
  anchorSpan,
  checkUnsavedBuffers,
  describeAnchorLocation,
  findRootTexForFile,
  fromProjectRel,
  isDoneTodo,
  isOpenTodo,
  isTodoComment,
  listProjectRoots,
  offsetToLineCol,
  suggestedTodoTypeOf,
  todoTypeLabel,
  createInitialState,
  detectOverlappingComments,
  detectRevisionConflicts,
  formatRevisionDiff,
  isActiveRevision,
  isClosedComment,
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

function readRoots(projectRoot: string): ProjectRootConfig[] {
  try {
    return listProjectRoots(projectRoot);
  } catch {
    return []; // A project without readable roots names documents by file.
  }
}

/** What the sidebar calls each document: Main or Supplement when only one has that role. */
function documentLabels(
  roots: readonly ProjectRootConfig[],
): (document: string | undefined) => string | undefined {
  const roleCount = (role: string) => roots.filter((root) => root.role === role).length;
  return (document) => {
    if (!document) return undefined;
    const root = roots.find((candidate) => candidate.path === document);
    if (
      root &&
      (root.role === 'main' || root.role === 'supplement') &&
      roleCount(root.role) === 1
    ) {
      return root.role === 'main' ? 'Main' : 'Supplement';
    }
    return path.posix.basename(document).replace(/\.tex$/i, '');
  };
}

/**
 * Where a card is from, from core's location of its anchor: `Supplement · file.pdf · p.3` for a
 * PDF comment (`Unknown PDF · p.14` when neither is known), `Main · file.tex · line 12` for a
 * source comment.
 */
function originLabeller(projectRoot: string, roots: readonly ProjectRootConfig[]) {
  const labelOf = documentLabels(roots);
  const texts = new Map<string, string | undefined>();
  /** Each file's root document, looked up once per snapshot. */
  const documents = new Map<string, string | undefined>();
  const textOf = (relPath: string) => {
    if (!texts.has(relPath)) {
      try {
        texts.set(relPath, fs.readFileSync(fromProjectRel(projectRoot, relPath), 'utf8'));
      } catch {
        texts.set(relPath, undefined);
      }
    }
    return texts.get(relPath);
  };
  return (c: Comment, surface: SidebarCommentSurface): string => {
    const location = describeAnchorLocation(c.anchor);
    if (surface !== 'doc' && location.pdf) {
      const pdf = location.pdf;
      const parts = [
        labelOf(pdf.document),
        pdf.relPath ? path.posix.basename(pdf.relPath.replace(/\\/g, '/')) : undefined,
      ].filter(Boolean);
      return [...(parts.length > 0 ? parts : ['Unknown PDF']), `p.${pdf.page}`].join(' · ');
    }
    const source = location.source;
    if (!source) return 'Unknown location';
    if (!documents.has(source.relPath)) {
      let document: string | undefined;
      try {
        document = findRootTexForFile(
          projectRoot,
          fromProjectRel(projectRoot, source.relPath),
        )?.relPath;
      } catch {
        document = undefined;
      }
      documents.set(source.relPath, document);
    }
    const document = documents.get(source.relPath);
    const text = source.from !== undefined ? textOf(source.relPath) : undefined;
    const line =
      text !== undefined ? `line ${offsetToLineCol(text, source.from!).line + 1}` : undefined;
    return [labelOf(document), source.relPath, line].filter(Boolean).join(' · ');
  };
}

function toSidebarComment(
  c: Comment,
  originOf: (c: Comment, surface: SidebarCommentSurface) => string,
  documents: ReadonlySet<string>,
): SidebarCommentItem {
  const { relPath, from, to } = anchorSpan(c.anchor);
  const page = c.anchor.current.pdf?.page ?? c.anchor.historical.pdf?.page;
  const surface = classifyCommentSurface(c);
  const location = describeAnchorLocation(c.anchor);
  const suggestedTodoType = suggestedTodoTypeOf(c);
  return {
    commentId: c.commentId,
    roundId: c.roundId,
    surface,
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
    canReopen: isClosedComment(c),
    canSupersede: c.status !== 'deleted' && c.status !== 'superseded',
    origin: originOf(c, surface),
    // As the PDF View lists them apart: a PDF comment whose PDF is no known document's.
    fromOtherPdf:
      Boolean(location.pdf) && !location.source && !documents.has(location.pdf?.document ?? ''),
    isTodo: isTodoComment(c),
    ...(isTodoComment(c)
      ? {
          done: isDoneTodo(c),
          ...(c.todoType ? { todoType: c.todoType } : {}),
          todoLabel: todoTypeLabel(c.todoType),
        }
      : {}),
    ...(suggestedTodoType ? { suggestedTodoType } : {}),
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

/** Where clicking a card goes: Document View at a source span, or PDF View at a page. */
export type CommentLocateTarget =
  | { view: 'doc'; relPath: string; from?: number; to?: number }
  | {
      view: 'pdf';
      /** The PDF the comment was made on, absolute (it may since have been removed). */
      pdfPath?: string;
      page: number;
      rects: PdfRect[];
      /** Its source span, to find it on the project's PDF when its own PDF is gone. */
      relPath?: string;
      from?: number;
    };

/**
 * Where a comment is shown: a comment made on a PDF opens that PDF at its page and box; a
 * comment made in the source opens Document View at its words.
 */
export function commentLocateTarget(
  projectRoot: string,
  comment: Comment,
): CommentLocateTarget | undefined {
  const location = describeAnchorLocation(comment.anchor);
  const source = location.source;
  if (classifyCommentSurface(comment) !== 'doc' && location.pdf) {
    const pdf = location.pdf;
    return {
      view: 'pdf',
      ...(pdf.relPath ? { pdfPath: path.resolve(projectRoot, pdf.relPath) } : {}),
      page: pdf.page,
      rects: pdf.rects,
      ...(source ? { relPath: source.relPath, from: source.from } : {}),
    };
  }
  if (source) {
    return { view: 'doc', relPath: source.relPath, from: source.from, to: source.to };
  }
  return undefined;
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
  const roots = readRoots(projectRoot);
  const originOf = originLabeller(projectRoot, roots);
  const documents = new Set(roots.map((root) => root.path));
  const toItem = (c: Comment) => toSidebarComment(c, originOf, documents);
  const openComments = allComments.filter((c) => !isClosedComment(c)).map(toItem);
  const historicalComments = allComments.filter(isClosedComment).map(toItem).reverse();

  const pendingBatches: SidebarBatchItem[] = [];
  for (const batch of state.batches.values()) {
    const activeRevs = batch.revisionIds
      .map((id) => state.revisions.get(id))
      .filter((r): r is Revision => isActiveRevision(r))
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
    ...new Set(allRevs.filter(isActiveRevision).flatMap((r) => r.sourceOps.map((o) => o.relPath))),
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
    todoCounts: {
      open: allComments.filter(isOpenTodo).length,
      done: allComments.filter(isDoneTodo).length,
    },
    todoTypes: TODO_TYPES.map((id) => ({ id, label: TODO_TYPE_LABELS[id] })),
  };
}
