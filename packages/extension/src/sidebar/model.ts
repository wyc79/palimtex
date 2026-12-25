import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type AnchorCandidate,
  type AnchorCurrent,
  type Comment,
  type PalimtexEvent,
  type PdfRect,
  type ProjectRootConfig,
  type ProjectedState,
  type Revision,
  type ThreadEntry,
  type VerifyReport,
  TODO_TYPES,
  TODO_TYPE_LABELS,
  picturesNamedIn,
  anchorSpan,
  buildCommentThreads,
  buildTexGraph,
  canRestoreSimply,
  changesToCheck,
  correctedWords,
  checkUnsavedBuffers,
  describeAnchorLocation,
  documentContents,
  findRootTexForFile,
  followsRejected,
  fromProjectRel,
  groupByContents,
  isDoneTodo,
  isOpenTodo,
  isTodoComment,
  listCommentAnchorCandidates,
  listProjectRoots,
  needsAnchorChoice,
  offsetToLineCol,
  placeComments,
  projectState,
  readEvents,
  restoreOf,
  revisionChanges,
  suggestedTodoTypeOf,
  todoTypeLabel,
  createInitialState,
  FileNotReadYet,
  detectOverlappingComments,
  detectRevisionConflicts,
  documentReadsFile,
  describeDecision,
  formatRevisionDiff,
  isActiveRevision,
  isAlreadyApplied,
  isChangingRevision,
  isClosedComment,
  isHighlightComment,
  isSettledRevision,
  searchHistory,
  selectCommentsForPdf,
  unsentAgentItems,
  verifyProject,
  whereChangeIs,
  whereNow,
} from '@palimtex/core';
import {
  type RevisionCardModel,
  TAKEN_OUT_REASON,
  buildRevisionCards,
} from '@palimtex/webview-doc';
import type {
  SidebarBatchItem,
  SidebarCheck,
  SidebarCommentItem,
  SidebarCommentSurface,
  SidebarHistoryItem,
  SidebarPdfNotes,
  SidebarRevisionItem,
  SidebarSection,
  SidebarSnapshot,
} from './protocol.js';
import {
  agentSaidOn,
  sendStateOf,
  sidebarChangeSummaries,
  sidebarThread,
  sidebarUnsentItems,
} from './threads.js';

/** Reads a project file as text. */
type ReadText = (absFile: string) => string;

/** The pictures a webview can draw; a figure that is a PDF is named instead. */
const DRAWN_PICTURE = /\.(png|jpe?g|gif|svg|webp)$/i;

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
function originLabeller(
  projectRoot: string,
  roots: readonly ProjectRootConfig[],
  readText: ReadText | undefined,
) {
  const labelOf = documentLabels(roots);
  const texts = new Map<string, string | undefined>();
  /** Each file's root document, looked up once per snapshot. */
  const documents = new Map<string, string | undefined>();
  const textOf = (relPath: string) => {
    if (!texts.has(relPath)) {
      try {
        const file = fromProjectRel(projectRoot, relPath);
        texts.set(relPath, readText ? readText(file) : fs.readFileSync(file, 'utf8'));
      } catch (error) {
        if (error instanceof FileNotReadYet) throw error;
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
          readText,
        )?.relPath;
      } catch (error) {
        if (error instanceof FileNotReadYet) throw error;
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

/** How a card is placed: where it is from, which documents list it, whether it is "from another PDF". */
interface CardPlacement {
  originOf: (c: Comment, surface: SidebarCommentSurface) => string;
  documentsOf: (c: Comment) => string[];
  isFromOtherPdf: (c: Comment) => boolean;
  /** The passages an undecided comment's quote matches, for the person to choose (KF D27). */
  candidatesOf?: (c: Comment) => AnchorCandidate[];
  /** Its thread and whether it has gone to an agent (none for a reader-mode PDF's notes). */
  threadOf?: (
    c: Comment,
  ) => Pick<SidebarCommentItem, 'thread' | 'unsentCount' | 'sendState' | 'lastRequestId'>;
}

/**
 * The passages each open PDF comment whose source place is undecided (ambiguous, or PDF-only
 * with candidates) matches, as the CLI's `comments anchor` lists them; none for the others.
 */
function anchorCandidatesOf(
  projectRoot: string,
  readText: ReadText | undefined,
): (c: Comment) => AnchorCandidate[] {
  return (c) => {
    if (isClosedComment(c) || !needsAnchorChoice(c)) return [];
    try {
      return listCommentAnchorCandidates(projectRoot, c, readText ? { readText } : {});
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      return [];
    }
  };
}

/**
 * How well a comment is anchored to its text, as PDF View's cards said it: a label and what it
 * means. None for a box on a PDF page (its card says PDF-only already).
 */
function anchorBadge(
  current: AnchorCurrent,
): Pick<SidebarCommentItem, 'anchorLabel' | 'anchorDetail'> {
  const pct = Math.round(current.confidence * 100);
  switch (current.status) {
    case 'pdf_only':
      return {};
    case 'ambiguous':
      return {
        anchorLabel: `Ambiguous (${current.candidateCount ?? 2}+ matches)`,
        anchorDetail: 'Multiple matching passages exist; refine the selection or review manually.',
      };
    case 'orphaned':
      return {
        anchorLabel: 'Orphaned',
        anchorDetail: 'Its text is no longer in the file; reanchor it or resolve it.',
      };
    case 'deleted':
      return { anchorLabel: 'Deleted', anchorDetail: 'The text it was on was deleted.' };
    default: {
      const label = current.status === 'rebased' ? 'Rebased' : 'Anchored';
      return {
        anchorLabel: current.confidence < 1 ? `${label} (${pct}%)` : label,
        anchorDetail: `SyncTeX + normalized text alignment confidence (${pct}%). Values between 85%–99% happen when inline macros (e.g. \\method{}), \\cite{}/\\ref{}, or line-wrap hyphens differ slightly between PDF text and raw LaTeX.`,
      };
    }
  }
}

function toSidebarComment(c: Comment, placement: CardPlacement): SidebarCommentItem {
  const { relPath, from, to } = anchorSpan(c.anchor);
  const quote = c.anchor.historical.pdf?.selectedText ?? c.anchor.historical.quote;
  const pictures = picturesNamedIn(quote ?? '').map((file) => path.posix.basename(file));
  const nearbyText = c.anchor.historical.pdf?.nearbyText;
  const page = c.anchor.current.pdf?.page ?? c.anchor.historical.pdf?.page;
  const surface = classifyCommentSurface(c);
  const suggestedTodoType = suggestedTodoTypeOf(c);
  const anchorCandidates = placement.candidatesOf?.(c) ?? [];
  return {
    commentId: c.commentId,
    roundId: c.roundId,
    surface,
    status: c.status,
    anchorStatus: c.anchor.current.status,
    confidence: c.anchor.current.confidence,
    candidateCount: c.anchor.current.candidateCount,
    ...anchorBadge(c.anchor.current),
    ...(anchorCandidates.length > 0 ? { anchorCandidates } : {}),
    body: c.body,
    author: c.externalPdfProvenance?.externalAuthor ?? c.author.name,
    ...(c.author.kind === 'human' ? {} : { byAgent: true }),
    ...(relPath ? { relPath } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(pictures.length > 0 ? { pictures } : quote ? { quote } : nearbyText ? { nearbyText } : {}),
    ...(c.externalPdfProvenance
      ? {
          externalSource: `${c.externalPdfProvenance.sourcePdfFileName} (${c.externalPdfProvenance.subtype})`,
        }
      : {}),
    replies: c.replies,
    linkedRevisionIds: c.linkedRevisionIds,
    ...(c.supersededByCommentId ? { supersededByCommentId: c.supersededByCommentId } : {}),
    ...(c.follows?.commentIds.length ? { follows: c.follows.commentIds } : {}),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    canReopen: isClosedComment(c),
    canSupersede: c.status !== 'deleted' && c.status !== 'superseded',
    origin: placement.originOf(c, surface),
    fromOtherPdf: placement.isFromOtherPdf(c),
    documents: placement.documentsOf(c),
    ...(isHighlightComment(c) ? { isHighlight: true } : {}),
    isTodo: isTodoComment(c),
    ...(isTodoComment(c)
      ? {
          done: isDoneTodo(c),
          ...(c.todoType ? { todoType: c.todoType } : {}),
          todoLabel: todoTypeLabel(c.todoType),
        }
      : {}),
    ...(suggestedTodoType ? { suggestedTodoType } : {}),
    ...placement.threadOf?.(c),
  };
}

/**
 * A suggestion's card: `card` is the card Document View's rail gave a pending one (the
 * suggestions linked to it, and why they conflict). A settled one (the Resolved group, KF D10)
 * shows its change as stored, without reading the file, and an accepted one is located where
 * its text now is.
 */
function toSidebarRevision(
  projectRoot: string,
  rev: Revision,
  documentsOf: (rev: Revision) => string[],
  readText: ReadText | undefined,
  card?: RevisionCardModel,
): SidebarRevisionItem {
  // Accepted, or typed in by hand: its new words are in the file, each moved by those before it.
  const inText =
    rev.status === 'accepted' || rev.status === 'closed_as_applied' || isAlreadyApplied(rev);
  const places = rev.sourceOps.map((op) => {
    const from = inText ? whereNow(op, rev.sourceOps) : op.from;
    return { relPath: op.relPath, from, to: inText ? from + op.replacement.length : op.to };
  });
  const opsPreview = () =>
    rev.sourceOps
      .map((op) => `- ${op.expectedOriginal}\n+ ${op.replacement}`)
      .join('\n')
      .slice(0, 700);
  let diffPreview = '';
  // Settled, or already in the file (KF D25): its change as stored, the file not read.
  if (!isChangingRevision(rev)) {
    diffPreview = opsPreview();
  } else {
    try {
      diffPreview = formatRevisionDiff(projectRoot, rev, readText).slice(0, 700);
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      diffPreview = opsPreview();
    }
  }
  // Only while it waits: afterwards the paper has the picture, or the person did not want it.
  const waits = rev.status === 'pending' || rev.status === 'conflicting';
  const newPictures = (waits ? rev.assetOps : []).flatMap((aop) =>
    aop.stagedRelPath && DRAWN_PICTURE.test(aop.targetRelPath)
      ? [
          {
            relPath: aop.targetRelPath,
            staged: aop.stagedRelPath,
            replaces: aop.kind === 'replace_asset',
          },
        ]
      : [],
  );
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
    ...places[0],
    ...(places.length > 1 ? { places } : {}),
    diffPreview,
    changes: revisionChanges(rev),
    ...(rev.assetOps.length > 0
      ? { assetFiles: rev.assetOps.map((aop) => ({ relPath: aop.targetRelPath, kind: aop.kind })) }
      : {}),
    ...(newPictures.length > 0 ? { newPictures } : {}),
    ...(rev.decision?.reason ? { decisionReason: rev.decision.reason } : {}),
    ...(rev.decision?.actor ? { decisionActor: rev.decision.actor.name } : {}),
    ...(rev.decision ? { decided: describeDecision(rev.decision) } : {}),
    ...(rev.appliedReason ? { appliedReason: rev.appliedReason } : {}),
    updatedAt: rev.updatedAt,
    ...(card?.conflictReasons.length ? { conflictReasons: card.conflictReasons } : {}),
    ...(card && card.revisionIds.length > 1 ? { group: card.revisionIds } : {}),
    ...(card && rev.sourceOps.length === 1 ? { editableText: rev.sourceOps[0]!.replacement } : {}),
    documents: documentsOf(rev),
  };
}

/**
 * Which documents list each suggestion: those that read a file it changes (core's
 * `documentReadsFile`, the rule for source comments too); every document for one changing no
 * file (a figure file only).
 */
function documentsByRevision(
  projectRoot: string,
  roots: readonly ProjectRootConfig[],
  readText: ReadText | undefined,
): (rev: Revision) => string[] {
  const readers = roots.map((root) => ({
    document: root.path,
    reads: documentReadsFile(projectRoot, root.path, roots, readText),
  }));
  return (rev) => {
    const files = rev.sourceOps.map((op) => op.relPath);
    if (files.length === 0) return readers.map((r) => r.document);
    return readers.filter((r) => files.some((file) => r.reads(file))).map((r) => r.document);
  };
}

/**
 * The view in front when a card is clicked (KF D30): VS Code's active editor, the one in the
 * editor group focused last (a click in the sidebar leaves it so).
 */
export type FrontView = 'pdf' | 'doc' | 'text';

/** Where clicking a card goes: Document View or the text editor at a source span, or PDF View at a page. */
export type CommentLocateTarget =
  | { view: 'doc'; relPath: string; from?: number; to?: number }
  | { view: 'text'; relPath: string; from?: number; to?: number }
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
 * Where a comment is shown (KF D30): with Document View or the text editor in front, there at
 * its words, wherever it was made. Otherwise (PDF View in front with no pin for it, or no editor
 * in front) where it was made: a comment made on a PDF opens that PDF at its page and box; a
 * comment made in the source opens Document View at its words. A comment without source text
 * always opens its PDF. PDF View in front showing its pin is the caller's first try.
 */
export function commentLocateTarget(
  projectRoot: string,
  comment: Comment,
  front?: FrontView,
): CommentLocateTarget | undefined {
  const location = describeAnchorLocation(comment.anchor);
  const source = location.source;
  if (source && (front === 'doc' || front === 'text')) {
    return { view: front, relPath: source.relPath, from: source.from, to: source.to };
  }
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
 * Which documents list each comment: those whose PDF View would show it (core's
 * `selectCommentsForPdf`, the one rule for a document's comments; a shared file's in both).
 */
function documentsByComment(
  projectRoot: string,
  roots: readonly ProjectRootConfig[],
  comments: readonly Comment[],
  readText: ReadText | undefined,
): (c: Comment) => string[] {
  const listed = new Map<string, string[]>();
  for (const root of roots) {
    const shown = selectCommentsForPdf(projectRoot, comments, { document: root.path }, readText);
    for (const c of shown.shown) {
      listed.set(c.commentId, [...(listed.get(c.commentId) ?? []), root.path]);
    }
  }
  return (c) => listed.get(c.commentId) ?? [];
}

/** The `.tex` files a document reads, in the order it reads them (its root first). */
function filesReadBy(projectRoot: string, document: string, readText: ReadText | undefined) {
  try {
    return buildTexGraph(projectRoot, document, readText).files.map((file) => file.relPath);
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    return [document];
  }
}

/**
 * The sections with something in them, in reading order, each item once (a shared file's in the
 * first document reading it). What is in no document's text (a point on a PDF page, a `.bib`
 * entry) is in none: the list puts it after them.
 */
function sectionsWith(
  projectRoot: string,
  roots: readonly ProjectRootConfig[],
  places: ReadonlyArray<{ id: string; relPath: string; at: number }>,
  readText: ReadText | undefined,
): SidebarSection[] {
  let left = places;
  return roots.flatMap((root) => {
    if (left.length === 0) return [];
    let entries: ReturnType<typeof documentContents>;
    try {
      entries = documentContents(projectRoot, root.path, readText);
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      return []; // A document that cannot be read has no sections.
    }
    const groups = groupByContents(entries, left);
    const placed = new Set(groups.flat());
    left = left.filter((place) => !placed.has(place));
    return groups
      .filter((inEntry) => inEntry.length > 0)
      .map((inEntry) => ({ ids: inEntry.map((place) => place.id) }));
  });
}

/** A reader-mode PDF's own notes as cards: where each is in that PDF, in no document. */
function toPdfNotes(pdfNotes: { fileName: string; comments: readonly Comment[] }): SidebarPdfNotes {
  const placement: CardPlacement = {
    originOf: (c) => {
      const page = c.anchor.current.pdf?.page ?? c.anchor.historical.pdf?.page;
      return page ? `${pdfNotes.fileName} · p.${page}` : pdfNotes.fileName;
    },
    documentsOf: () => [],
    isFromOtherPdf: () => false,
  };
  return {
    fileName: pdfNotes.fileName,
    notes: pdfNotes.comments.map((c) => toSidebarComment(c, placement)),
  };
}

/**
 * Build a complete pure snapshot for the Unified Review Sidebar from `@palimtex/core` state.
 * `pdfNotes`: the notes of the reader-mode PDF on screen, listed as their own group. `state`:
 * the review state when the caller has read it; `events`: the event log it was projected from
 * (read here when not given: each comment's thread and what no agent has had come from it, KF
 * D31, D35); `readText`: how project files are read (VS Code passes the project's kept reader,
 * so each document's inputs are worked out once while no file changes); `verifyReport`: a
 * verify report kept from before, used when `includeVerify` is false; `readingOrder`: also each
 * document's files in reading order.
 */
/**
 * Where each change of the person's own stands with its check, and the agent's corrections of
 * them, with what the person had written (KF D116). Only the person's own sends count.
 */
/**
 * A suggestion the person typed and took back in the text itself (⌘Z, or its words deleted): as
 * if it had never been made (KF D133). Its record stays; no list shows it. One that began as
 * another's, or on another's words, was turned down.
 */
function takenBack(state: ProjectedState, rev: Revision): boolean {
  const authorOf = (one: Revision) => state.batches.get(one.batchId)?.provenance.author;
  const me = rev.decision?.actor.name;
  if (rev.status !== 'rejected' || rev.decision?.reason !== TAKEN_OUT_REASON) return false;
  // Typing on replaces the suggestion so far with a longer one, made at the same moment.
  const all = [...state.revisions.values()];
  const began = [rev];
  for (const one of began) {
    if (authorOf(one) !== me) return false;
    began.push(
      ...all.filter(
        (earlier) =>
          earlier.status === 'superseded' &&
          earlier.decision?.at === one.createdAt &&
          !began.includes(earlier),
      ),
    );
  }
  return true;
}

/**
 * What the paper took and turned down, newest first (the History page, KF D118): each change with
 * who suggested and decided it, where it is now, whether bringing it back is as simple as typing
 * it, and how far that has got once asked for.
 */
export function historyOf(projectRoot: string, state: ProjectedState): SidebarHistoryItem[] {
  const items: SidebarHistoryItem[] = [];
  for (const rev of state.revisions.values()) {
    const outcome =
      rev.status === 'rejected'
        ? 'rejected'
        : rev.status === 'accepted' || rev.status === 'closed_as_applied'
          ? 'accepted'
          : undefined;
    if (!outcome || !rev.decision || takenBack(state, rev)) continue;
    const batch = state.batches.get(rev.batchId);
    const restored = restoreOf(state, rev.revisionId);
    const place = whereChangeIs(projectRoot, rev);
    items.push({
      revisionId: rev.revisionId,
      outcome,
      at: rev.decision.at,
      suggestedBy: {
        name: batch?.provenance.author ?? '',
        agent: batch?.origin.startsWith('agent_') ?? false,
      },
      decidedBy: { name: rev.decision.actor.name, agent: rev.decision.actor.kind === 'agent' },
      changes: revisionChanges(rev),
      files: rev.assetOps.map((asset) => asset.targetRelPath),
      ...(place ? { place } : {}),
      ...(rev.restores ? { restores: { kind: rev.restores.kind } } : {}),
      simple: !restored && canRestoreSimply(projectRoot, rev),
      ...(restored ? { restored: { kind: restored.kind, state: restored.state } } : {}),
    });
  }
  return items.sort((a, b) => b.at.localeCompare(a.at));
}

function checksOf(state: ProjectedState, me: string | undefined): Map<string, SidebarCheck> {
  const checks = new Map<string, SidebarCheck>();
  if (!me) return checks;
  for (const id of changesToCheck(state, me)) checks.set(id, { state: 'toSend' });
  const words = correctedWords(state);
  for (const request of state.agentRequests.values()) {
    if (request.requestedBy.name !== me) continue;
    for (const id of request.checks ?? []) {
      const answer = request.checked?.find((checked) => checked.revisionId === id);
      if (!answer) {
        if (!request.answeredAt) checks.set(id, { state: 'sent' });
        continue;
      }
      const note = answer.note ? { note: answer.note } : {};
      if (answer.outcome === 'right') {
        checks.set(id, { state: 'right', ...note });
        continue;
      }
      const was = state.revisions.get(id);
      for (const by of answer.correctedBy ?? []) {
        const under = words.get(by);
        const yours = state.revisions.get(by)?.sourceOps.map((op) => under?.get(op.opId) ?? null);
        checks.set(by, {
          state: 'corrected',
          ...note,
          was: was ? revisionChanges(was) : [],
          ...(under && yours ? { yours } : {}),
        });
      }
    }
  }
  return checks;
}

export function buildSidebarSnapshot(
  projectRoot: string,
  opts: {
    searchQuery?: string;
    includeVerify?: boolean;
    verifyReport?: VerifyReport | null;
    pdfNotes?: { fileName: string; comments: readonly Comment[] };
    state?: ProjectedState;
    events?: PalimtexEvent[];
    readText?: ReadText;
    /** List the files each document reads, in order (for the Review Threads page). */
    readingOrder?: boolean;
    /** Also the sections with something in them (the calm list): a pass over the documents. */
    sections?: boolean;
    /** The name of whoever is looking. */
    me?: string;
    /** What the paper took and turned down (the History page, KF D118): reads the files. */
    history?: boolean;
  } = {},
): SidebarSnapshot {
  let events: PalimtexEvent[] = [];
  try {
    events = opts.events ?? readEvents(projectRoot).events;
  } catch {
    events = []; // An unreadable log: no threads.
  }
  let state: ProjectedState;
  try {
    state = opts.state ?? projectState(events);
  } catch {
    state = createInitialState();
  }
  const threads = buildCommentThreads(events, state);
  const unsent = unsentAgentItems(state, threads);
  const unsentCount = new Map<string, number>();
  for (const item of unsent) {
    unsentCount.set(item.commentId, (unsentCount.get(item.commentId) ?? 0) + 1);
  }
  const threadOf = (c: Comment) => {
    const entries: readonly ThreadEntry[] = threads.get(c.commentId) ?? [];
    const count = unsentCount.get(c.commentId) ?? 0;
    const said = count === 0 ? agentSaidOn(c, entries, state) : undefined;
    const thread = sidebarThread(c, entries, state);
    if (said?.kind === 'waits' && said.ifApproved) {
      const last = thread.find((entry) => entry.entryId === said.entryId);
      if (last) last.ifApproved = said.ifApproved;
    }
    return {
      thread,
      unsentCount: count,
      ...sendStateOf(entries, count),
      ...(said ? { agentSaid: said } : {}),
    };
  };

  const rounds = [...state.rounds.values()];
  const activeRound =
    (state.activeRoundId ? state.rounds.get(state.activeRoundId) : undefined) ?? null;

  // Each on its words as its file is now, resolved ones too (KF D120).
  const liveComments = placeComments(
    projectRoot,
    [...state.comments.values()].filter((c) => c.status !== 'deleted'),
    opts.readText ? { readText: opts.readText } : {},
  );
  const allComments = liveComments.filter((c) => !isHighlightComment(c));
  const roots = readRoots(projectRoot);
  const labelOf = documentLabels(roots);
  const knownDocuments = new Set(roots.map((root) => root.path));
  const placement: CardPlacement = {
    originOf: originLabeller(projectRoot, roots, opts.readText),
    documentsOf: documentsByComment(projectRoot, roots, liveComments, opts.readText),
    // A PDF comment whose PDF is no known document's (the From another PDF filter).
    isFromOtherPdf: (comment) => {
      const location = describeAnchorLocation(comment.anchor);
      return (
        Boolean(location.pdf) &&
        !location.source &&
        !knownDocuments.has(location.pdf?.document ?? '')
      );
    },
    candidatesOf: anchorCandidatesOf(projectRoot, opts.readText),
    threadOf,
  };
  const toItem = (c: Comment) => {
    const { follows, ...item } = toSidebarComment(c, placement);
    return follows && !followsRejected(state, c) ? { ...item, follows } : item;
  };
  const openComments = allComments.filter((c) => !isClosedComment(c)).map(toItem);
  const historicalComments = allComments.filter(isClosedComment).map(toItem).reverse();
  const highlights = liveComments
    .filter((c) => isHighlightComment(c) && !isClosedComment(c))
    .map(toItem);

  const allRevs = [...state.revisions.values()];
  const conflicts = [
    ...detectOverlappingComments(allComments),
    ...detectRevisionConflicts(allRevs),
  ];
  // The cards Document View's rail drew: suggestions linked by group or dependency share one.
  // A suggestion answering the same comment saved twice (KF D13), or a comment an agent's
  // follow-up is about (KF D28), does not conflict.
  const cardOf = new Map(
    buildRevisionCards(
      allRevs,
      [...state.batches.values()],
      conflicts.filter((c) => c.kind !== 'duplicate_comments' && c.kind !== 'related_comments'),
    ).flatMap((card) => card.revisionIds.map((id) => [id, card] as const)),
  );

  const documentsOf = documentsByRevision(projectRoot, roots, opts.readText);
  const checks = checksOf(state, opts.me);
  const pendingBatches: SidebarBatchItem[] = [];
  for (const batch of state.batches.values()) {
    const activeRevs = batch.revisionIds
      .map((id) => state.revisions.get(id))
      .filter((r): r is Revision => isActiveRevision(r))
      .map((r) => {
        const item = toSidebarRevision(
          projectRoot,
          r,
          documentsOf,
          opts.readText,
          cardOf.get(r.revisionId),
        );
        const check = checks.get(r.revisionId);
        return check ? { ...item, check } : item;
      });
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

  // Settled suggestions, accepted ones too: the sidebar's Resolved group (KF D10).
  const historicalRevisions = [...state.revisions.values()]
    .filter((r) => isSettledRevision(r) && !takenBack(state, r))
    .map((r) => toSidebarRevision(projectRoot, r, documentsOf, opts.readText))
    .reverse();

  const touchedFiles = [
    ...new Set(allRevs.filter(isActiveRevision).flatMap((r) => r.sourceOps.map((o) => o.relPath))),
  ];
  const unsaved = checkUnsavedBuffers(projectRoot, touchedFiles);

  let verifyReport: VerifyReport | null = opts.verifyReport ?? null;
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
    ...(opts.me ? { me: opts.me } : {}),
    initialized: state.initialized || rounds.length > 0 || allComments.length > 0,
    activeRound,
    rounds,
    openComments,
    highlights,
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
    documents: roots.map((root) => ({
      path: root.path,
      label: labelOf(root.path) ?? root.path,
      ...(opts.readingOrder ? { files: filesReadBy(projectRoot, root.path, opts.readText) } : {}),
    })),
    ...(opts.sections
      ? {
          sections: sectionsWith(
            projectRoot,
            roots,
            [
              ...liveComments.flatMap((c) => {
                if (isClosedComment(c)) return [];
                const { relPath, from } = anchorSpan(c.anchor);
                return relPath ? [{ id: c.commentId, relPath, at: from ?? 0 }] : [];
              }),
              ...allRevs.filter(isActiveRevision).flatMap((r) => {
                const [op] = r.sourceOps;
                return op ? [{ id: r.revisionId, relPath: op.relPath, at: op.from }] : [];
              }),
            ],
            opts.readText,
          ),
        }
      : {}),
    ...(opts.pdfNotes ? { pdfNotes: toPdfNotes(opts.pdfNotes) } : {}),
    unsent: sidebarUnsentItems(unsent, (commentId) => {
      const comment = state.comments.get(commentId);
      return comment ? placement.documentsOf(comment) : [];
    }),
    changeSummaries: sidebarChangeSummaries(state.agentRequests.values()),
    ...(opts.history ? { history: historyOf(projectRoot, state) } : {}),
  };
}
