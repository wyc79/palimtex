import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type AnchorCandidate,
  type AnchorCurrent,
  type BatchConflict,
  type Comment,
  type CommentPicture,
  type ContentsEntry,
  type FormatChange,
  type PalimtexEvent,
  type PdfRect,
  type ProjectRootConfig,
  type ProjectedState,
  type StateOf,
  type Revision,
  type RevisionBatch,
  type SourceOp,
  type ThreadEntry,
  type UnsavedTexts,
  type VerifyReport,
  ATTACHMENTS_DIR,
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
  describeFormerNumber,
  documentContents,
  findRootTexForFile,
  fitRevisionOps,
  followsRejected,
  fromProjectRel,
  groupByContents,
  isDoneTodo,
  isOpenTodo,
  isTodoComment,
  listCommentAnchorCandidates,
  listProjectRoots,
  needsAnchorChoice,
  notUtf8Notice,
  offsetToLineCol,
  listFormatChanges,
  placeComments,
  isPersonHere,
  nameShownHere,
  readCurrentState,
  readEvents,
  readPaperText,
  restoreOf,
  revisionChanges,
  suggestedTodoTypeOf,
  todoTypeLabel,
  ShownNames,
  type UnplacedEntry,
  createInitialState,
  describeUnplaced,
  FileNotReadYet,
  detectOverlappingComments,
  detectRevisionConflicts,
  documentReadsFile,
  filesChangedSince,
  formatRevisionDiff,
  isActiveRevision,
  isAlreadyApplied,
  isChangingRevision,
  isClosedComment,
  isHighlightComment,
  isSettledRevision,
  pictureFile,
  pictureFileName,
  pictureLabel,
  searchHistory,
  selectCommentsForPdf,
  sha256,
  unsentAgentItems,
  verifyProject,
  toPosix,
  whereChangeIs,
  whereNow,
} from '@palimtex/core';
import {
  type PictureView,
  type RevisionCardModel,
  buildRevisionCards,
} from '@palimtex/webview-doc';
import type {
  SidebarBatchItem,
  SidebarCheck,
  SidebarCommentItem,
  SidebarCommentSurface,
  SidebarGroupPlace,
  SidebarHistoryItem,
  SidebarPdfNotes,
  SidebarRevisionItem,
  SidebarSnapshot,
} from './protocol.js';
import {
  agentSaidOn,
  sendStateOf,
  decisionWords,
  sidebarChangeSummaries,
  sidebarThread,
  sidebarUnsentItems,
} from './threads.js';
import { changesOf, suggestersOf } from './writers.js';

/** Reads a project file as text. */
type ReadText = (absFile: string) => string;

/** The pictures a webview can draw; a figure that is a PDF is named instead. */
const DRAWN_PICTURE = /\.(png|jpe?g|gif|svg|webp)$/i;
const PICTURE = /\.(png|jpe?g|gif|svg|webp|pdf|e?ps|tiff?|bmp|ico)$/i;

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
        texts.set(relPath, (readText ?? readPaperText)(file));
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
  /** The pictures that go with its words, with their files. */
  attachedOf?: (c: Comment) => PictureView[] | undefined;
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

/** The pictures of every card. */
export const picturesShown = ({
  openComments,
  historicalComments,
}: SidebarSnapshot): PictureView[] =>
  [...openComments, ...historicalComments].flatMap((c) =>
    [c, ...(c.thread ?? [])].flatMap(({ attached }) => attached ?? []),
  );

/** An entry's pictures as a card shows them. */
function pictureViews(
  projectRoot: string,
  pictures: readonly CommentPicture[] | undefined,
): PictureView[] | undefined {
  return pictures?.map((picture, index) => ({
    picture,
    label: pictureLabel(pictures, index),
    ...(pictureFile(projectRoot, picture)
      ? { file: `${ATTACHMENTS_DIR}/${pictureFileName(picture)}` }
      : {}),
  }));
}

/** What nothing says of which of several things it was done to, each in a sentence. */
const doubtsOf = (
  thing: { unplaced?: UnplacedEntry[] },
  id: string,
  names: ShownNames | undefined,
): { doubts?: string[] } =>
  thing.unplaced && names
    ? {
        doubts: thing.unplaced.map(
          (entry) =>
            `${names.who(entry.actor)} ${describeUnplaced(entry, id, (each) => names.of(each))}`,
        ),
      }
    : {};

/** `names`: none for a PDF's own notes, which have no numbers in the review. */
function toSidebarComment(
  c: Comment,
  placement: CardPlacement,
  names?: ShownNames,
): SidebarCommentItem {
  const { relPath, from, to } = anchorSpan(c.anchor);
  const quote = c.anchor.historical.pdf?.selectedText ?? c.anchor.historical.quote;
  const pictures = picturesNamedIn(quote ?? '').map((file) => path.posix.basename(file));
  const nearbyText = c.anchor.historical.pdf?.nearbyText;
  const page = c.anchor.current.pdf?.page ?? c.anchor.historical.pdf?.page;
  const surface = classifyCommentSurface(c);
  const suggestedTodoType = suggestedTodoTypeOf(c);
  const anchorCandidates = placement.candidatesOf?.(c) ?? [];
  const formerly = describeFormerNumber(c.commentId, c.mergedFrom);
  const attached = placement.attachedOf?.(c);
  return {
    commentId: c.commentId,
    ...(formerly ? { formerly } : {}),
    ...doubtsOf(c, c.commentId, names),
    roundId: c.roundId,
    surface,
    status: c.status,
    anchorStatus: c.anchor.current.status,
    confidence: c.anchor.current.confidence,
    candidateCount: c.anchor.current.candidateCount,
    // One about the paper as a whole is on no words.
    ...(from === undefined && page === undefined ? {} : anchorBadge(c.anchor.current)),
    ...(anchorCandidates.length > 0 ? { anchorCandidates } : {}),
    body: c.body,
    ...(c.checkedQuote ? { checkedQuote: c.checkedQuote } : {}),
    author: c.externalPdfProvenance?.externalAuthor ?? names?.who(c.author) ?? c.author.name,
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
    ...(c.supersededByCommentId && names
      ? { supersededBy: names.of(c.supersededByCommentId) }
      : {}),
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
    ...(attached ? { attached } : {}),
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
  batch: RevisionBatch | undefined,
  documentsOf: (rev: Revision) => string[],
  names: ShownNames,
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
  const formerly = describeFormerNumber(rev.revisionId, rev.mergedFrom);
  return {
    revisionId: rev.revisionId,
    ...(formerly ? { formerly } : {}),
    ...doubtsOf(rev, rev.revisionId, names),
    batchId: rev.batchId,
    roundId: rev.roundId,
    ...(rev.groupId ? { groupId: rev.groupId } : {}),
    status: rev.status,
    explanation: names.explanation(rev),
    ...(rev.noteBy ? { note: rev.explanation } : {}),
    commentIds: rev.commentIds,
    cited: rev.citedHistoryIds.map((id) => names.cited(id)),
    verificationFindings: rev.verificationFindings,
    ...places[0],
    ...(places.length > 1 ? { places } : {}),
    diffPreview,
    changes: changesOf(rev, batch, names),
    ...suggestersOf(rev, batch, names),
    ...picturesOf([rev]),
    ...(rev.decision?.reason ? { decisionReason: names.reason(rev.decision.reason) } : {}),
    ...(rev.decision?.actor ? { decisionActor: names.who(rev.decision.actor) } : {}),
    ...(rev.decision ? { decided: decisionWords(rev.decision, names) } : {}),
    ...(rev.appliedReason ? { appliedReason: names.in(rev.appliedReason) } : {}),
    updatedAt: rev.updatedAt,
    ...(card?.conflictReasons.length
      ? { conflictReasons: card.conflictReasons.map((reason) => names.in(reason)) }
      : {}),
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

/** Each document's contents, read when first asked for; none for one that cannot be read. */
function contentsReader(
  projectRoot: string,
  readText: ReadText | undefined,
): (document: string) => ContentsEntry[] {
  const read = new Map<string, ContentsEntry[]>();
  return (document) => {
    let entries = read.get(document);
    if (!entries) {
      try {
        entries = documentContents(projectRoot, document, readText);
      } catch (error) {
        if (error instanceof FileNotReadYet) throw error;
        entries = [];
      }
      read.set(document, entries);
    }
    return entries;
  };
}

/**
 * Places by the contents entry they are in, as the documents are read, each once (a shared
 * file's in the first document reading it), and those in no document's text (`rest`).
 */
function placesByContents<Place extends { relPath: string; at: number }>(
  roots: readonly ProjectRootConfig[],
  places: readonly Place[],
  contentsOf: (document: string) => ContentsEntry[],
): { found: Array<{ document: string; entry: ContentsEntry; places: Place[] }>; rest: Place[] } {
  let rest = [...places];
  const found = roots.flatMap(({ path: document }) => {
    if (rest.length === 0) return [];
    const entries = contentsOf(document);
    const groups = groupByContents(entries, rest);
    const placed = new Set(groups.flat());
    rest = rest.filter((place) => !placed.has(place));
    return groups.flatMap((inEntry, index) =>
      inEntry.length > 0 ? [{ document, entry: entries[index]!, places: inEntry }] : [],
    );
  });
  return { found, rest };
}

/** A section as the app's left side names it, with its document when that is not the main one. */
function sectionName(
  document: string,
  entry: ContentsEntry,
  roots: readonly ProjectRootConfig[],
  labelOf: (document: string) => string | undefined,
): string {
  const section = entry.kind === 'front' ? 'Front matter' : entry.title || 'Untitled section';
  return document === roots[0]?.path ? section : `${section} (${labelOf(document) ?? document})`;
}

/** The section a place is in, named the same way; none in a file no document reads. */
export function sectionAt(
  projectRoot: string,
  place: { relPath: string; at: number },
  readText: ReadText,
): string | undefined {
  const roots = readRoots(projectRoot);
  const [found] = placesByContents(roots, [place], contentsReader(projectRoot, readText)).found;
  return found && sectionName(found.document, found.entry, roots, documentLabels(roots));
}

/**
 * Every place of suggestions decided together, as the paper is read (KF D126): each with its
 * section, named with its document when that is not the main one; then what is in no section by
 * its file, and pictures and other files by their names.
 */
function placesOfGroups(
  revisions: readonly Revision[],
  batches: ReadonlyMap<string, RevisionBatch>,
  roots: readonly ProjectRootConfig[],
  labelOf: (document: string) => string | undefined,
  contentsOf: (document: string) => ContentsEntry[],
  names: ShownNames,
): SidebarGroupPlace[] {
  const places = revisions.flatMap((rev) => {
    const changes = changesOf(rev, batches.get(rev.batchId), names);
    return rev.sourceOps.map((op, i) => ({
      revisionId: rev.revisionId,
      relPath: op.relPath,
      at: op.from,
      to: op.to,
      removed: op.expectedOriginal,
      inserted: op.replacement,
      writers: changes[i]!.writers,
    }));
  });
  const { found, rest } = placesByContents(roots, places, contentsOf);
  const item = ({ at, ...place }: (typeof places)[number], where: string) => ({
    ...place,
    where,
    from: at,
  });
  return [
    ...found.flatMap(({ document, entry, places: inEntry }) =>
      inEntry.map((place) => item(place, sectionName(document, entry, roots, labelOf))),
    ),
    ...rest.map((place) => item(place, place.relPath)),
    ...revisions.flatMap((rev) =>
      rev.assetOps.flatMap(({ kind, targetRelPath }) =>
        kind === 'reference_existing'
          ? []
          : [
              {
                revisionId: rev.revisionId,
                where: targetRelPath,
                file: kind === 'import_new' ? ('new' as const) : ('replaced' as const),
              },
            ],
      ),
    ),
  ];
}

/** The format changes waiting; none where the project's documents cannot be read. */
export function formatChangesIn(
  projectRoot: string,
  state: ProjectedState,
  readText: ReadText | undefined,
): FormatChange[] {
  try {
    return listFormatChanges(projectRoot, state, readText ? { readText } : {});
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    return [];
  }
}

/** The hash of a file of the project (an absolute path), undefined where it cannot be read. */
type HashOf = (absFile: string) => string | undefined;

const readHash: HashOf = (absFile) => {
  try {
    return sha256(fs.readFileSync(absFile));
  } catch {
    return undefined;
  }
};

/** The files that suggestions put in or replace, and which of them are drawn on the card. */
function picturesOf(
  revisions: readonly Revision[],
): Pick<SidebarRevisionItem, 'assetFiles' | 'newPictures'> {
  // Only while it waits: afterwards the paper has the picture, or the person did not want it.
  const files = revisions.flatMap(({ status, assetOps }) => {
    const waits = status === 'pending' || status === 'conflicting';
    return assetOps.map((op) => ({ ...op, waits, replaces: op.kind === 'replace_asset' }));
  });
  const newPictures = files.flatMap(({ targetRelPath, stagedRelPath, waits, replaces }) =>
    waits && stagedRelPath && DRAWN_PICTURE.test(targetRelPath)
      ? [{ relPath: targetRelPath, staged: stagedRelPath, replaces }]
      : [],
  );
  return {
    ...(files.length > 0
      ? {
          assetFiles: files.map(({ targetRelPath, kind, waits, replaces, replacesSha256 }) => ({
            relPath: targetRelPath,
            kind,
            ...(waits && replaces && !PICTURE.test(targetRelPath)
              ? { whole: true as const, ...(replacesSha256 ? {} : { keptFirst: true as const }) }
              : {}),
          })),
        }
      : {}),
    ...(newPictures.length > 0 ? { newPictures } : {}),
  };
}

/** The longest the lines of LaTeX of one file are sent to the list. */
const MOST_SOURCE = 20_000;

/** What a diff has before the lines themselves: its file's name twice over, and line numbers. */
const DIFF_HEAD = /^Index: .*\n=+\n--- .*\n\+\+\+ .*\n/gm;
const DIFF_PLACE = /^@@ .* @@.*\n/gm;

/** What the one card of a format change has that a suggestion's own has not. */
function formatCard(
  format: FormatChange,
  from: {
    projectRoot: string;
    state: ProjectedState;
    documentsOf: (rev: Revision) => string[];
    labelOf: (document: string) => string | undefined;
    readText: ReadText | undefined;
    names: ShownNames;
  },
): Partial<SidebarRevisionItem> {
  const { projectRoot, state, documentsOf, labelOf, readText, names } = from;
  const revisions = format.revisionIds.map((id) => state.revisions.get(id)!);
  const sources = revisions.flatMap((rev) => {
    if (rev.sourceOps.length === 0) return [];
    // Its files are named over their lines.
    const diff = formatRevisionDiff(projectRoot, rev, readText)
      .replace(DIFF_HEAD, '')
      .replace(DIFF_PLACE, '…\n')
      .replace(/^…\n/, '');
    const relPath = [...new Set(rev.sourceOps.map((op) => op.relPath))].join(', ');
    const rest = diff.length > MOST_SOURCE ? '\n… and more, in the file itself' : '';
    return [{ relPath, diff: diff.slice(0, MOST_SOURCE) + rest }];
  });
  return {
    explanation: names.in(format.explanation),
    commentIds: [...new Set(revisions.flatMap((rev) => rev.commentIds))],
    documents: [...new Set(revisions.flatMap(documentsOf))],
    diffPreview: '',
    changes: [],
    editableText: undefined,
    // Its pictures: a journal's logo.
    ...picturesOf(revisions),
    format: {
      what: format.what,
      pages: format.pages.map((page) => ({
        ...page,
        label: labelOf(page.document) ?? page.document,
      })),
      revisionIds: format.revisionIds,
      sources,
    },
  };
}

/**
 * Suggestions with their changes to files that are not saved where they are in the text as typed
 * (`readTyped`). A change whose words are not there has no place, so nothing to be compared by.
 */
function placedInTyped(
  projectRoot: string,
  revisions: readonly Revision[],
  notSaved: ReadonlySet<string>,
  readTyped: ReadText,
): Revision[] {
  const textOf = (relPath: string) => {
    try {
      return readTyped(fromProjectRel(projectRoot, relPath));
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      return undefined;
    }
  };
  const placed = (op: SourceOp): SourceOp[] => {
    if (!notSaved.has(toPosix(op.relPath))) return [op];
    const fit = fitRevisionOps([op], textOf);
    return 'ops' in fit ? fit.ops : [];
  };
  return revisions.map((rev) =>
    isChangingRevision(rev) ? { ...rev, sourceOps: rev.sourceOps.flatMap(placed) } : rev,
  );
}

/** What is said of marks on the same words: core names them by their numbers, for agents. */
function conflictWords({ kind }: BatchConflict): string {
  switch (kind) {
    case 'duplicate_comments':
      return 'The same comment is on the same words twice.';
    case 'related_comments':
      return 'One comment takes another on the same words further.';
    case 'contradictory_comments':
      return 'Two comments on the same words may ask for different things.';
    default:
      return 'Another suggestion changes the same words.';
  }
}

/** The suggestions decided together with each pending one, itself among them, when there are any. */
export function decidedTogether(
  state: Pick<ProjectedState, 'revisions' | 'batches'>,
): Map<string, string[]> {
  const cards = buildRevisionCards([...state.revisions.values()], [...state.batches.values()], []);
  return new Map(
    cards
      .filter((card) => card.revisionIds.length > 1)
      .flatMap((card) => card.revisionIds.map((id) => [id, card.revisionIds] as const)),
  );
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
 * the review state when the caller has read it; `log`: the event log it was projected from (read
 * here when not given: each comment's thread and what no agent has had come from it, KF D31,
 * D35); `readText`: how project files are read (VS Code passes the project's kept reader,
 * so each document's inputs are worked out once while no file changes); `verifyReport`: a
 * verify report kept from before, used when `includeVerify` is false; `readingOrder`: also each
 * document's files in reading order.
 */
/**
 * Where each change of the person's own stands with its check, and the agent's corrections of
 * them, with what the person had written (KF D116). Only the person's own sends count.
 */
/**
 * What the paper took and turned down, newest first (the History page, KF D118): each change with
 * who suggested and decided it, where it is now, whether bringing it back is as simple as typing
 * it, and how far that has got once asked for.
 */
export function historyOf(
  projectRoot: string,
  state: ProjectedState,
  names = new ShownNames(state),
): SidebarHistoryItem[] {
  const items: SidebarHistoryItem[] = [];
  for (const rev of state.revisions.values()) {
    const outcome =
      rev.status === 'rejected'
        ? 'rejected'
        : rev.status === 'accepted' || rev.status === 'closed_as_applied'
          ? 'accepted'
          : undefined;
    if (!outcome || !rev.decision) continue;
    const batch = state.batches.get(rev.batchId);
    const { actor } = rev.decision;
    const restored = restoreOf(state, rev.revisionId);
    const place = whereChangeIs(projectRoot, rev);
    items.push({
      revisionId: rev.revisionId,
      outcome,
      at: rev.decision.at,
      ...suggestersOf(rev, batch, names),
      decidedBy: { name: names.who(actor), agent: actor.kind === 'agent' },
      changes: changesOf(rev, batch, names),
      ...(rev.noteBy ? { note: rev.explanation } : {}),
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
    if (!isPersonHere(state, request.requestedBy, me)) continue;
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
    log?: StateOf;
    readText?: ReadText;
    /** The text of files open with unsaved changes: a comment made on words only they have. */
    unsavedTexts?: UnsavedTexts;
    /** List the files each document reads, in order (for the Review Threads page). */
    readingOrder?: boolean;
    /** Also the sections with something in them (the calm list): a pass over the documents. */
    sections?: boolean;
    /** The name of whoever is looking. */
    me?: string;
    /** What the paper took and turned down (the History page, KF D118): reads the files. */
    history?: boolean;
    /** The paper's files that are not UTF-8 (core's `listNotUtf8Files`): read, never changed. */
    notUtf8Files?: readonly string[];
    /** Whether a file is still the one a suggestion was made to replace: read as `readText` is. */
    hashOf?: HashOf;
  } = {},
): SidebarSnapshot {
  let events: PalimtexEvent[] = [];
  let state = opts.state ?? createInitialState();
  try {
    const log = opts.log ?? readEvents(projectRoot);
    ({ events } = log);
    state = opts.state ?? readCurrentState(projectRoot, log);
  } catch {
    // An unreadable log: no threads.
  }
  const names = new ShownNames(state);
  // Another format of the paper is one card, its first suggestion's.
  const formatOf = new Map(
    formatChangesIn(projectRoot, state, opts.readText).flatMap((format) =>
      format.revisionIds.map((id) => [id, format] as const),
    ),
  );
  const isOnAnother = (id: string) => (formatOf.get(id)?.revisionIds[0] ?? id) !== id;
  const threads = buildCommentThreads(events, state);
  const unsent = unsentAgentItems(state, threads);
  const unsentCount = new Map<string, number>();
  for (const item of unsent) {
    unsentCount.set(item.commentId, (unsentCount.get(item.commentId) ?? 0) + 1);
  }
  const attachedTo = (pictures: readonly CommentPicture[] | undefined) =>
    pictureViews(projectRoot, pictures);
  const threadOf = (c: Comment) => {
    const entries: readonly ThreadEntry[] = threads.get(c.commentId) ?? [];
    const count = unsentCount.get(c.commentId) ?? 0;
    const said = count === 0 ? agentSaidOn(c, entries, state) : undefined;
    const told = new Set<FormatChange>();
    const thread = sidebarThread(c, entries, state, names, attachedTo).flatMap((entry) => {
      // What is on one card is one entry too, that card's, whichever parts of it answer this.
      const format = entry.kind === 'proposed' && formatOf.get(entry.revisionId ?? '');
      if (!format) return [entry];
      if (told.has(format)) return [];
      told.add(format);
      const text = [...format.what, names.in(format.explanation)].filter(Boolean).join('\n');
      return [{ ...entry, revisionId: format.revisionIds[0], text, changes: [] }];
    });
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

  // Each on its words as its file is now, resolved ones too (KF D120); on what is typed and not
  // saved, one whose words the saved file does not have (KF D135).
  const listed = [...state.comments.values()].filter((c) => c.status !== 'deleted');
  const inSaved = placeComments(
    projectRoot,
    listed,
    opts.readText ? { readText: opts.readText } : {},
  );
  const { unsavedTexts = {} } = opts;
  const typedOnly = new Set<string>();
  const liveComments = inSaved.map((c, i) => {
    const { relPath, status } = c.anchor.current;
    if (status !== 'orphaned' || !relPath || unsavedTexts[relPath] === undefined) return c;
    const [typed] = placeComments(projectRoot, [listed[i]!], { unsavedTexts });
    if (typed!.anchor.current.status === 'orphaned') return c;
    typedOnly.add(c.commentId);
    return typed!;
  });
  const allComments = liveComments.filter((c) => !isHighlightComment(c));
  const roots = readRoots(projectRoot);
  const labelOf = documentLabels(roots);
  const knownDocuments = new Set(roots.map((root) => root.path));
  const originOf = originLabeller(projectRoot, roots, opts.readText);
  const readTyped: ReadText = (file) =>
    unsavedTexts[toPosix(path.relative(projectRoot, file))] ??
    (opts.readText ?? readPaperText)(file);
  const originOfTyped = originLabeller(projectRoot, roots, readTyped);
  const placement: CardPlacement = {
    originOf: (c, surface) => (typedOnly.has(c.commentId) ? originOfTyped : originOf)(c, surface),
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
    attachedOf: ({ pictures }) => attachedTo(pictures),
  };
  const toItem = (c: Comment) => {
    const { follows, ...item } = toSidebarComment(c, placement, names);
    return follows && !followsRejected(state, c) ? { ...item, follows } : item;
  };
  const openComments = allComments.filter((c) => !isClosedComment(c)).map(toItem);
  const historicalComments = allComments.filter(isClosedComment).map(toItem).reverse();
  const highlights = liveComments
    .filter((c) => isHighlightComment(c) && !isClosedComment(c))
    .map(toItem);

  const allRevs = [...state.revisions.values()];
  const touchedFiles = [
    ...new Set(allRevs.filter(isActiveRevision).flatMap((r) => r.sourceOps.map((o) => o.relPath))),
  ];
  const unsaved = checkUnsavedBuffers(projectRoot, touchedFiles);
  const notSaved = new Set([...unsaved.dirtyPaths, ...Object.keys(unsavedTexts)]);
  // Some are recorded in the saved file, some in what is typed since: compared in one text.
  const conflicts = [
    ...detectOverlappingComments(
      Object.keys(unsavedTexts).length === 0
        ? allComments
        : placeComments(projectRoot, listed, { readText: opts.readText, unsavedTexts }),
    ),
    ...detectRevisionConflicts(placedInTyped(projectRoot, allRevs, notSaved, readTyped)),
  ].map((conflict) => ({ ...conflict, message: conflictWords(conflict) }));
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

  const contentsOf = contentsReader(projectRoot, opts.readText);
  const together = allRevs.filter(
    (r) => (cardOf.get(r.revisionId)?.revisionIds.length ?? 0) > 1 && !formatOf.has(r.revisionId),
  );

  const documentsOf = documentsByRevision(projectRoot, roots, opts.readText);
  const checks = checksOf(state, opts.me);
  const pendingBatches: SidebarBatchItem[] = [];
  for (const batch of state.batches.values()) {
    const activeRevs = batch.revisionIds
      .map((id) => state.revisions.get(id))
      .filter((r): r is Revision => isActiveRevision(r))
      .filter((r) => !isOnAnother(r.revisionId))
      .map((r) => {
        const item = toSidebarRevision(
          projectRoot,
          r,
          batch,
          documentsOf,
          names,
          opts.readText,
          cardOf.get(r.revisionId),
        );
        const check = checks.get(r.revisionId);
        const format = formatOf.get(r.revisionId);
        const hashNow = (relPath: string) =>
          (opts.hashOf ?? readHash)(path.join(projectRoot, ...relPath.split('/')));
        const changedFiles = filesChangedSince(state, [r], hashNow).map((relPath) => ({
          relPath,
          sha256: hashNow(relPath)!,
        }));
        return {
          ...item,
          ...(changedFiles.length > 0 ? { changedFiles } : {}),
          ...(format
            ? formatCard(format, {
                projectRoot,
                state,
                documentsOf,
                labelOf,
                readText: opts.readText,
                names,
              })
            : {}),
          ...(check ? { check } : {}),
        };
      });
    if (activeRevs.length > 0) {
      pendingBatches.push({
        batchId: batch.batchId,
        name: names.of(batch.batchId),
        roundId: batch.roundId,
        origin: batch.origin,
        by: names.suggester(batch),
        ...(batch.provenance.sessionId ? { sessionId: batch.provenance.sessionId } : {}),
        status: batch.status,
        revisions: activeRevs,
      });
    }
  }

  // Settled suggestions, accepted ones too: the sidebar's Resolved group (KF D10).
  const historicalRevisions = [...state.revisions.values()]
    .filter(isSettledRevision)
    .map((r) =>
      toSidebarRevision(
        projectRoot,
        r,
        state.batches.get(r.batchId),
        documentsOf,
        names,
        opts.readText,
      ),
    )
    .reverse();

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

  // Not where another person's words would be taken for theirs, as the page goes by the name.
  const me = opts.me && nameShownHere(state, opts.me);
  const searchQuery = (opts.searchQuery ?? '').trim();
  const searchHits = searchQuery
    ? searchHistory(projectRoot, searchQuery, { includeRejected: true, limit: 30, byName: true })
    : [];

  return {
    projectRoot,
    ...(me === undefined ? {} : { me }),
    shown: names.all(),
    initialized: state.initialized || rounds.length > 0 || allComments.length > 0,
    activeRound,
    rounds,
    openComments,
    highlights,
    pendingBatches,
    ...(together.length > 0
      ? { groupPlaces: placesOfGroups(together, state.batches, roots, labelOf, contentsOf, names) }
      : {}),
    conflicts: conflicts.map((c) => ({ ...c, message: names.in(c.message) })),
    unsavedDirtyPaths: unsaved.dirtyPaths,
    ...(opts.notUtf8Files?.length
      ? { notUtf8: { files: [...opts.notUtf8Files], why: notUtf8Notice(opts.notUtf8Files) } }
      : {}),
    verifyReport: verifyReport && {
      ...verifyReport,
      findings: verifyReport.findings.map((f) => ({ ...f, message: names.in(f.message) })),
    },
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
          // What is in no document's text (a point on a PDF page, a `.bib` entry) is in none: the
          // list puts it after them.
          sections: placesByContents(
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
            contentsOf,
          ).found.map(({ places }) => ({ ids: places.map((place) => place.id) })),
        }
      : {}),
    ...(opts.pdfNotes ? { pdfNotes: toPdfNotes(opts.pdfNotes) } : {}),
    unsent: sidebarUnsentItems(unsent, names, (commentId) => {
      const comment = state.comments.get(commentId);
      return comment ? placement.documentsOf(comment) : [];
    }),
    changeSummaries: sidebarChangeSummaries(state.agentRequests.values(), names),
    ...(opts.history ? { history: historyOf(projectRoot, state, names) } : {}),
  };
}
