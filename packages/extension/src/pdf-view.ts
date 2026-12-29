import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type Anchor,
  type AnchorPdfSelectionOptions,
  type AnchorPdfSelectionResult,
  type Comment,
  type CommentsForPdf,
  type EventActor,
  type HistoricalReplacementRefusal,
  type PalimtexEvent,
  type PdfBuildRecord,
  type ProposedChanges,
  type Revision,
  type PdfBuildSummary,
  type PdfRect,
  type ProjectedState,
  type RedlineAgainst,
  type RenderPdfMode,
  type RenderPdfResult,
  type ResolvedPdfTarget,
  anchorPdfSelectionToSource,
  createComment,
  createInitialState,
  errorMessage,
  eventsChangeProposedPdf,
  findProjectRoot,
  getPdfBuildStatus,
  hasProjectConfig,
  readProjectConfig,
  hasPendingRedlineChanges,
  importExternalPdfAnnotations,
  isChangingRevision,
  isClosedComment,
  listNativePdfNotes,
  listPdfBuildSummaries,
  listPdfBuilds,
  PdfNotesError,
  addNativePdfNote,
  deleteNativePdfNote,
  deleteNativePdfNotes,
  editNativePdfNote,
  makeNativePdfTodo,
  makeTodo,
  replyNativePdfNote,
  resolveNativePdfNote,
  resolveNativePdfNotes,
  resolveRenderDir,
  projectRenderDir,
  type NativePdfNote,
  locatePdfPointInSource,
  pdfAnchorDocument,
  proposeRevisions,
  plural,
  pruneStaleRenderedCopies,
  readCurrentState,
  reanchorComment,
  recordPdfCommentDocuments,
  resolvePdfDocument,
  resolveSourceOffsetsToPdfBoxes,
  selectCommentsForPdf,
  setPdfBuildPinned,
  validateAnchoredReplacement,
  withDollarSigns,
  sha256,
  renderPdfAsync,
  listDailyTextVersions,
  openHeld,
  resolveRedlineAgainst,
  toPosix,
  attachCheckpointPdfs,
  listCheckpoints,
  type CheckpointSummary,
  computeProposalFingerprint,
  decodePaperText,
  readFileWatched,
  FileNotReadYet,
  runSynctexEditAsync,
  type SynctexEditMatch,
  latestCopyOf,
  pdfBuildStreamKey,
  recordUntrackedPdfOpened,
  type UntrackedPdfSeen,
  activeProposalRevisions,
  findRootTexForFile,
  checkMakeOriginal,
  isProposedRevision,
  makeProposedPdfOriginal,
  proposedChanges,
  proposedPdfSuggestions,
  rejectRevision,
} from '@palimtex/core';
import type { LitPlace } from '@palimtex/webview-doc';
import {
  type PdfBuildFailure,
  type PdfCheckpoint,
  type PdfCommentDraft,
  type PdfHistoryBuild,
  type PdfHostToWebviewMessage,
  type PdfMode,
  type PdfOverlayPin,
  type PdfVersionStatus,
  type PdfWebviewToHostMessage,
  firstLatexError,
} from '@palimtex/webview-pdf';
import {
  PdfBuildSelection,
  ShadowBuildManager,
  VSCODE_BUILD_ACTOR,
  coreViewerLeaseClient,
  resolveCompileConfig,
} from './compile-manager.js';
import { askAgentAbout } from './ask-agent.js';
import { resolvePdfOverlaysForState } from './pdf-overlays.js';
import { asOwnDoing } from './own-changes.js';
import { notesToComments, notesToOverlays } from './pdf-reader-mode.js';
import {
  acceptRevisionsFromView,
  confirmBulkReview,
  saveFilesOfSuggestions,
  startDictation,
} from './review-prompts.js';
import { cleanUpAfterRender, cleanUpArchiveNow, syncArchiveSettings } from './archive-settings.js';
import { tellKeptFiles } from './replaced-files.js';
import { decidedTogether, formatChangesIn } from './sidebar/model.js';
import type { SidebarCardRef } from './sidebar/protocol.js';
import { buildProjectSetupRequiredHtml } from './project-initialization.js';
import { palimtexOutputChannel, withRenderProgress } from './render-progress.js';
import { type ProjectUpdate, VIEW_FILE_STALL_MS, projectFiles } from './project-updates.js';
import { HandledRequests } from './request-ids.js';
import { colorsAttribute, keepColors } from './change-colors.js';
import { CommentDraftStore } from './comment-drafts.js';
import { DraftPictures } from './comment-pictures.js';
import { timeHandler, timeStep } from './slow-steps.js';
import {
  askForName,
  mustAskForName,
  nameTaken,
  offerAnotherName,
  whyRefused,
} from './author-name.js';
import { asShown } from './shown.js';

export interface PdfViewHostCallbacks {
  ensureInitialized: (projectRoot: string) => Promise<boolean>;
  resolveAuthor: (projectRoot?: string) => EventActor;
  resolveOutputDir: (projectRoot: string) => string;
  /** Review state changed: every view of the project is updated (resolves once they are). */
  onStateMutated: (projectRoot: string, opts?: { resyncDocs?: boolean }) => void | Promise<void>;
  /**
   * Follow the project's event log, as Document View does, so events others append (the CLI, an
   * agent) update this view even when nothing was done in VS Code yet.
   */
  watchProject?: (projectRoot: string) => void;
  revealInDocumentView: (
    projectRoot: string,
    relPath: string,
    from?: number,
    to?: number,
    commentId?: string,
    revisionId?: string,
  ) => Promise<void>;
  jumpToSourceOffset: (projectRoot: string, relPath: string, offset: number) => Promise<void>;
  /** Right-click PalimTeX Settings…: the Settings page for this project. */
  openSettings?: (projectRoot: string) => Promise<void>;
  /** Clicking a pin: its card in the review sidebar (the one list). */
  revealInSidebar?: (projectRoot: string, card: SidebarCardRef) => Promise<void>;
  /** The notes of the reader-mode PDF the sidebar lists changed, or another PDF is in front. */
  onReaderNotesChanged?: () => void;
  /** History's Save as checkpoint on an Original build (asks for a name). */
  saveBuildAsCheckpoint?: (projectRoot: string, buildId: string) => Promise<unknown>;
  /** A rebuild became a checkpoint's PDF: other views showing checkpoints refresh. */
  onCheckpointsChanged?: (projectRoot: string) => void;
  /** Clean Up Now ran, also when it found nothing or stopped half-way: numbers shown may be old. */
  onArchiveCleaned?: (projectRoot: string) => void;
}

/** Where to scroll a PDF View once it shows its PDF (a comment located from the sidebar). */
interface PendingPdfReveal {
  page: number;
  rects: PdfRect[];
  commentId?: string;
  revisionId?: string;
}

interface ManagedPdfPanel {
  panel: vscode.WebviewPanel;
  projectRoot: string;
  mode: PdfMode;
  /** A PDF PalimTeX does not build: comments live in the PDF itself (#11). */
  readerMode?: boolean;
  /** Folder that counts as the root for the reader-mode backup. */
  readerRoot?: string;
  readerNotes?: NativePdfNote[];
  /** Reader-mode messages run one at a time (each save starts from the previous one). */
  readerQueue?: Promise<unknown>;
  pdfPath?: string;
  synctexPath?: string;
  compileRoot?: string;
  shadowDir?: string;
  rootTex?: string;
  pdfBuildHash?: string;
  buildId?: string;
  sourceSnapshotId?: string;
  buildPublishedAt?: string;
  nonFatalError?: string;
  /**
   * A PDF opened from the Explorer that is a document's latest Original copy (the render
   * folder's, or an older output folder's): that document, whose new Original builds it shows.
   */
  followDocument?: string;
  /** The PDF file opened from the Explorer, whichever build or mode is shown now (KF D21). */
  openedPdfPath?: string;
  /** The mode PDF View is building itself: its result is shown when the build ends. */
  ownBuild?: PdfMode;
  /** The build type of the PDF on screen: a failed build leaves that PDF there (KF D17). */
  shownMode?: PdfMode;
  /** The last build that failed while another PDF stayed on screen, and its kept log (KF D17). */
  buildFailure?: { failure: PdfBuildFailure; logPath?: string };
  standaloneExternal?: boolean;
  /** Version history state; absent for arbitrary `.pdf` files opened as custom editors. */
  selection?: PdfBuildSelection;
  /** Messages are built without blocking and posted in the order asked for. */
  posting?: Promise<void>;
  /** The comment drafts' scope last given to the view (KF D21). */
  draftScope?: string;
  /** The version state last posted, and whether its build matched the files (not suggestions). */
  versionMessage?: Extract<PdfHostToWebviewMessage, { type: 'pdf.versionState' }>;
  sourceMatches?: boolean;
  resolvedSelections?: Map<
    string,
    {
      anchor: Omit<Anchor, 'anchorId'>;
      relPath: string;
      from: number;
      to: number;
      rawLatex: string;
      buildId: string;
      sourceSnapshotId: string;
    }
  >;
}

/** PDF View's words for each reason core's replacement check refuses a Replace. */
const REPLACE_REFUSALS: Record<
  HistoricalReplacementRefusal,
  (target: { relPath: string; from: number; to: number }, reason?: string) => string
> = {
  build_mismatch: () =>
    'Replacement does not match the host-resolved high-confidence PDF selection.',
  outside_project: ({ relPath }) => `Source path escapes the project: ${relPath}`,
  missing_file: ({ relPath }) => `Source file not found: ${relPath}`,
  linked_outside: ({ relPath }) => `Source path escapes the project through a link: ${relPath}`,
  target_changed: () => 'Historical selection changed or no longer has a unique safe target.',
  text_changed: ({ relPath, from, to }) =>
    `Target LaTeX changed on disk at ${relPath}:${from}..${to}; re-select and try again.`,
  overlaps_pending: () =>
    'This historical selection overlaps a pending revision; create a comment or resolve the existing proposal first.',
  invalid_op: (_target, reason) => reason ?? 'The replacement is not a valid edit.',
};

const NO_REDLINE_NOTICE =
  'No pending changes are left, so there is no Redline; showing the Original.';

/** Who records the document of older PDF comments when PDF View works it out. */
const PDF_VIEW_ACTOR: EventActor = { kind: 'system', name: 'palimtex-pdf-view' };

/** Viewer leases last 60 s in core; renew well before expiry while a panel stays open. */
const VIEWER_LEASE_RENEW_MS = 20_000;

const MODE_LABEL: Record<PdfMode, string> = {
  canonical: 'Original',
  proposed: 'Proposed',
  redline: 'Redline',
};

const ENGINE_NAME: Record<string, string> = {
  pdflatex: 'pdfLaTeX',
  xelatex: 'XeLaTeX',
  lualatex: 'LuaLaTeX',
};

/** `palimtex.showAgentChanges`: what PDF View does when an agent's suggestions land (KF D22). */
type ShowAgentChanges = 'open' | 'notify' | 'off';

/** The button that shows an agent's changes in PDF View (`notify`). */
const SHOW_IN_PDF = 'Show in PDF';

/** Where an agent's changes open: beside the editor, which keeps the focus. */
const AGENT_CHANGES_SHOWN = { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true };

/**
 * How long after an agent's last suggestion its changes are shown: more of its batch, or its own
 * Proposed render, may follow (KF D22, D23).
 */
const AGENT_SETTLE_MS = 2000;

/** Set while the PDF View in front is in reader mode (a `when` clause in the manifest). */
const READER_MODE_CONTEXT = 'palimtex.pdfReaderMode';

/** How long one SyncTeX lookup for a pin may take before the build's pins go without them. */
const PIN_SYNCTEX_TIMEOUT_MS = 2000;
/** A build whose SyncTeX stalled is not asked again for this long. */
const SYNCTEX_RETRY_MS = 60_000;

function projectFile(projectRoot: string, relPath: string): string {
  return path.join(projectRoot, ...relPath.split('/'));
}

function toHistoryBuild(
  summary: PdfBuildSummary,
  checkpoints: readonly CheckpointSummary[],
): PdfHistoryBuild {
  return {
    buildId: summary.build.buildId,
    buildType: summary.build.buildType,
    publishedAt: summary.build.publishedAt,
    isLatest: summary.isLatestForStream,
    pinned: summary.build.pinned,
    protectedBy: summary.protectionReasons.map((reason) => reason.kind),
    availability: summary.artifactAvailability,
    ...(summary.isHeld ? { isHeld: true } : {}),
    annotationCount: summary.annotationCount,
    ...(summary.build.rebuiltFrom ? { rebuiltFrom: rebuiltLabel(summary.build, checkpoints) } : {}),
    ...(summary.build.against ? { against: summary.build.against.label } : {}),
  };
}

/**
 * A document's Proposed build: how many suggestions it shows, what Make Original… accepts (none
 * for other builds, or when they cannot be listed).
 */
function proposedSuggestionCount(projectRoot: string, build: PdfBuildRecord): number | undefined {
  if (build.buildType !== 'proposed' || build.rebuiltFrom || build.against) return undefined;
  try {
    return proposedPdfSuggestions(projectRoot, build.buildId).length;
  } catch {
    return undefined;
  }
}

/** Make Original…'s confirming button. */
const MAKE_ORIGINAL = 'Accept and make Original';

/**
 * How History names the version a build was rebuilt from: the checkpoint holding it, else its
 * day, else its snapshot ID.
 */
function rebuiltLabel(
  build: PdfBuildRecord,
  checkpoints: readonly CheckpointSummary[],
): string | undefined {
  const from = build.rebuiltFrom;
  if (!from) return undefined;
  const document = build.projectRootTex ?? build.rootTex;
  const checkpoint = checkpoints.find((item) =>
    item.documents.some(
      (doc) =>
        doc.rootTex === document &&
        (doc.buildId === build.buildId || doc.snapshotId === from.snapshotId),
    ),
  );
  return checkpoint
    ? `checkpoint “${checkpoint.name}”`
    : (from.date ?? from.snapshotId.slice(0, 12));
}

/** The document's checkpoints as History lists them (its version and PDF in each). */
function toHistoryCheckpoints(
  checkpoints: readonly CheckpointSummary[],
  rootTex: string,
): PdfCheckpoint[] {
  return checkpoints.flatMap((checkpoint) => {
    const doc = checkpoint.documents.find((item) => item.rootTex === rootTex);
    if (!doc) return [];
    return [
      {
        checkpointId: checkpoint.checkpointId,
        name: checkpoint.name,
        ...(checkpoint.note ? { note: checkpoint.note } : {}),
        kind: checkpoint.kind,
        createdAt: checkpoint.createdAt,
        snapshotId: doc.snapshotId,
        ...(doc.buildId ? { buildId: doc.buildId } : {}),
        pdf: doc.pdf,
      },
    ];
  });
}

class PdfReadonlyDocument implements vscode.CustomDocument {
  constructor(public readonly uri: vscode.Uri) {}
  dispose(): void {}
}

/** A file's SHA-256, read without blocking; undefined when it does not download (KF D8). */
async function hashFileWithoutBlocking(file: string): Promise<string | undefined> {
  try {
    return sha256(
      await readFileWatched(file, VIEW_FILE_STALL_MS, () => new Error(`${file} did not download`)),
    );
  } catch {
    return undefined;
  }
}

function isInsideDir(dir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** A path for people: inside the workspace folder relative to it, inside home with `~`. */
function shownPath(file: string, wsRoot: string | undefined): string {
  if (wsRoot && isInsideDir(wsRoot, file)) return toPosix(path.relative(wsRoot, file));
  const home = os.homedir();
  return isInsideDir(home, file) ? `~/${toPosix(path.relative(home, file))}` : file;
}

/** What PDF View says about a PDF PalimTeX saw before somewhere else (KF D48). */
function seenBeforeNotice(
  seen: UntrackedPdfSeen | undefined,
  wsRoot: string | undefined,
): string | undefined {
  if (!seen?.from) return undefined;
  const where = shownPath(seen.from, wsRoot);
  if (seen.seen === 'moved') {
    return `PalimTeX saw this PDF before at ${where}: it was moved or renamed since. Its record and earlier versions moved with it.`;
  }
  return `A copy of ${where}, which PalimTeX saw before. This copy keeps a record of its own.`;
}

/** What PDF View asks for that is recorded as the person's. */
const WRITES: ReadonlySet<PdfWebviewToHostMessage['type']> = new Set([
  ...(['pdf.createComment', 'pdf.createHighlight', 'pdf.makeTodo', 'pdf.proposeReplace'] as const),
  ...(['pdf.reanchorComment', 'pdf.reviewSuggestion', 'pdf.makeOriginal'] as const),
  ...(['pdf.importAnnotations', 'pdf.pinBuild', 'pdf.cleanupArchive'] as const),
]);

/**
 * Manages PalimTeX's built-in PDF.js Webview (`palimtex.pdfView` + `Render PDF` panel),
 * SyncTeX overlay synchronization, and dual-surface comment/revision controls.
 */
export class PalimtexPdfViewManager implements vscode.CustomReadonlyEditorProvider<PdfReadonlyDocument> {
  private readonly projectPanels = new Map<string, ManagedPdfPanel>();
  private readonly customPanels = new Set<ManagedPdfPanel>();
  /** PDFs being opened to show a comment, by absolute path. */
  private readonly pendingReveals = new Map<string, PendingPdfReveal>();
  /** The reader-mode PDF View last in front: the sidebar lists its notes while it is active. */
  private lastReader: ManagedPdfPanel | undefined;
  /** The custom-editor PDF View that last set `palimtex.pdfReaderMode` (the one in front). */
  private contextPanel: ManagedPdfPanel | undefined;
  private readonly overlayCache = new Map<string, ResolvedPdfTarget | null>();
  /** The pictures on the pages comments on pictures are on, by PDF and page (KF D105). */
  private readonly picturesOnPages = new Map<string, Promise<PdfRect[]>>();
  /** Builds whose SyncTeX did not answer, and when (their pins skip SyncTeX for a while). */
  private readonly stalledSynctex = new Map<string, number>();
  /** A comment saved twice (Save clicked again while the host was busy) is recorded once. */
  private readonly handled = new HandledRequests();
  /** Agent suggestions seen and not shown yet, by project, with their wait (KF D22). */
  private readonly agentChanges = new Map<
    string,
    { ids: Set<string>; agents: Set<string>; timer?: ReturnType<typeof setTimeout> }
  >();
  private agentSettleMs = AGENT_SETTLE_MS;
  /** Whether the review sidebar is in sight. */
  private reviewInSight = false;
  /** What the cards open in the review sidebar are about (KF D127). */
  private lit: { projectRoot: string; places: readonly LitPlace[] } = {
    projectRoot: '',
    places: [],
  };
  readonly buildManager = new ShadowBuildManager(async (projectRoot, opts) => {
    syncArchiveSettings(projectRoot);
    const result = await renderPdfAsync(projectRoot, { ...opts, withoutCleanup: true });
    void cleanUpAfterRender(projectRoot, result, opts.actor ?? VSCODE_BUILD_ACTOR);
    return result;
  });

  private readonly commentDrafts: CommentDraftStore;
  /** The pictures in them. */
  private readonly draftPictures: DraftPictures;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly callbacks: PdfViewHostCallbacks,
  ) {
    this.commentDrafts = new CommentDraftStore(context.workspaceState);
    this.draftPictures = new DraftPictures(context);
  }

  // Comment drafts (KF D21): kept per PDF file for a PDF opened as one (from the Explorer), and
  // per document for the project's PDF View (whichever build or mode either shows: a copy that
  // follows its document's builds, or shows its Proposed PDF, keeps the file's drafts).
  private draftScope(entry: ManagedPdfPanel): string {
    return this.customPanels.has(entry)
      ? `pdf:${entry.openedPdfPath ?? entry.pdfPath ?? ''}`
      : `doc:${entry.projectRoot}:${this.streamRootTex(entry) ?? ''}`;
  }

  /** Give the view its drafts when it starts (`always`) or when it shows another document. */
  private postDrafts(entry: ManagedPdfPanel, always = false): void {
    const scope = this.draftScope(entry);
    if (!always && entry.draftScope === scope) return;
    entry.draftScope = scope;
    const drafts = this.commentDrafts.get(scope) as PdfCommentDraft[];
    const saved = this.commentDrafts.saved();
    const msg: PdfHostToWebviewMessage = {
      type: 'pdf.drafts',
      scope,
      drafts,
      ...(saved.length > 0 ? { saved } : {}),
    };
    void entry.panel.webview.postMessage(msg);
  }

  /** The review sidebar came into sight, or went out of it (KF D98). */
  reviewShown(shown: boolean): void {
    this.reviewInSight = shown;
    for (const entry of [...this.projectPanels.values(), ...this.customPanels]) {
      this.postReviewShown(entry);
    }
  }

  private postReviewShown(entry: ManagedPdfPanel): void {
    const msg: PdfHostToWebviewMessage = { type: 'pdf.reviewShown', shown: this.reviewInSight };
    void entry.panel.webview.postMessage(msg);
  }

  /** Lights every place of the cards open in the review sidebar, and no other (KF D127). */
  light(projectRoot: string, places: readonly LitPlace[]): void {
    if (places.length === 0 && this.lit.places.length === 0) return;
    this.lit = { projectRoot, places };
    const state = places.length > 0 ? this.readStateSafe(projectRoot) : createInitialState();
    const hasMark = ({ kind, id }: LitPlace) =>
      kind === 'comment'
        ? !isClosedComment(state.comments.get(id))
        : isChangingRevision(state.revisions.get(id));
    for (const entry of [...this.projectPanels.values(), ...this.customPanels]) {
      this.postLit(entry);
      // A resolved or settled one has no mark on the pages: its place is looked up and sent.
      if (!entry.readerMode && !this.litIn(entry).every(hasMark)) void this.postStateUpdate(entry);
    }
  }

  /**
   * The lit places a view can show: its project's, or the notes of the PDF the sidebar lists,
   * which may be outside that project.
   */
  private litIn(entry: ManagedPdfPanel): LitPlace[] {
    if (entry.readerMode) {
      return entry === this.lastReader ? this.lit.places.filter((place) => place.pdfNote) : [];
    }
    return path.resolve(entry.projectRoot) === path.resolve(this.lit.projectRoot)
      ? this.lit.places.filter((place) => !place.pdfNote)
      : [];
  }

  private postLit(entry: ManagedPdfPanel): void {
    const msg: PdfHostToWebviewMessage = { type: 'pdf.lit', places: this.litIn(entry) };
    void entry.panel.webview.postMessage(msg);
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = randomUUID().replace(/-/g, '');
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-pdf.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-pdf.css'),
    );
    return `<!DOCTYPE html>
<html lang="en"${colorsAttribute()}>
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; worker-src ${webview.cspSource} blob:; connect-src ${webview.cspSource} data: blob:; img-src ${webview.cspSource} data: blob:; font-src ${webview.cspSource} data:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri.toString()}" />
  <title>PalimTeX PDF View</title>
</head>
<body>
  <div id="app"${this.draftPictures.attribute(webview)}></div>
  <script type="module" nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }

  private getWorkerUri(webview: vscode.Webview): string {
    return webview
      .asWebviewUri(
        vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-pdf.worker.mjs'),
      )
      .toString();
  }

  private readStateSafe(projectRoot: string): ProjectedState {
    try {
      return readCurrentState(projectRoot);
    } catch {
      return createInitialState();
    }
  }

  /** The document (root `.tex`, project-relative) of the PDF a panel shows, when known. */
  private entryDocument(entry: ManagedPdfPanel, state?: ProjectedState): string | undefined {
    const streamRoot = this.streamRootTex(entry);
    if (streamRoot || !entry.pdfPath) return streamRoot;
    return resolvePdfDocument(
      entry.projectRoot,
      { buildId: entry.buildId, pdfSha256: entry.pdfBuildHash, pdfPath: entry.pdfPath },
      state,
    )?.document;
  }

  /**
   * On a load, older PDF comments first get their document recorded (state updates follow from
   * that event, so they only read). Returns the state to use.
   */
  private recordOlderComments(entry: ManagedPdfPanel, state: ProjectedState): ProjectedState {
    const undecided = [...state.comments.values()].some(
      (c) => c.status !== 'deleted' && c.anchor.kind === 'pdf_only' && !pdfAnchorDocument(c.anchor),
    );
    if (!undecided) return state;
    try {
      if (recordPdfCommentDocuments(entry.projectRoot, PDF_VIEW_ACTOR) > 0) {
        return this.readStateSafe(entry.projectRoot);
      }
    } catch {
      // A busy or read-only event log leaves them for the next load.
    }
    return state;
  }

  /**
   * Review state with this PDF's comments picked out: its document's comments, and apart the
   * PDF comments of no known document, worked out from files read through `readText`.
   */
  private readEntryState(
    entry: ManagedPdfPanel,
    state: ProjectedState,
    readText: (absFile: string) => string,
  ): CommentsForPdf {
    return selectCommentsForPdf(
      entry.projectRoot,
      state.comments.values(),
      { document: this.entryDocument(entry, state), pdfSha256: entry.pdfBuildHash },
      readText,
    );
  }

  /** A source file's text for a pin, read without blocking (none when it does not download). */
  private async sourceText(projectRoot: string, relPath: string): Promise<string | undefined> {
    const bytes = await this.bytesOf(projectRoot, path.resolve(projectRoot, relPath));
    return bytes && decodePaperText(bytes).text;
  }

  private async bytesOf(projectRoot: string, file: string): Promise<Buffer | undefined> {
    try {
      return await projectFiles(projectRoot).run((read) => read(file).data);
    } catch {
      return undefined;
    }
  }

  /** The pins and mode buttons of a panel, worked out without blocking the host (KF D8). */
  private async pinsAndModes(
    entry: ManagedPdfPanel,
    knownState: ProjectedState | undefined,
    /** `leavesPdfs`: no PDF is opened to find where a picture in it is now. */
    opts: { recordOlderComments: boolean; leavesPdfs?: boolean },
  ): Promise<{
    overlays: PdfOverlayPin[];
    modes: ReturnType<PalimtexPdfViewManager['modeAvailability']>;
  }> {
    let state = knownState ?? this.readStateSafe(entry.projectRoot);
    if (opts.recordOlderComments) state = this.recordOlderComments(entry, state);
    const files = projectFiles(entry.projectRoot);
    if (!knownState) await files.revalidate();
    const picked = await files.runText((readText) =>
      timeStep('PDF View comments', () => ({
        comments: this.readEntryState(entry, state, readText),
        modes: this.modeAvailability(entry, state, readText),
        formats: formatChangesIn(entry.projectRoot, state, readText),
      })),
    );
    const proposed =
      entry.mode === 'proposed' ? await this.proposedChangesOf(entry, state) : undefined;
    const build = entry.pdfBuildHash ?? entry.pdfPath ?? '';
    const stalledAt = this.stalledSynctex.get(build);
    if (stalledAt !== undefined && Date.now() - stalledAt > SYNCTEX_RETRY_MS) {
      this.stalledSynctex.delete(build);
    }
    const overlays = await resolvePdfOverlaysForState({
      projectRoot: entry.projectRoot,
      compileRoot: entry.compileRoot,
      shadowDir: entry.shadowDir,
      pdfPath: entry.pdfPath,
      synctexPath: entry.synctexPath,
      pdfBuildHash: entry.pdfBuildHash,
      isRedline: entry.mode === 'redline',
      state,
      me: this.callbacks.resolveAuthor(entry.projectRoot).name,
      comments: picked.comments.shown,
      unmarked: new Set(picked.formats.flatMap((format) => format.revisionIds)),
      lit: this.litIn(entry),
      cache: this.overlayCache,
      sourceText: (relPath) => this.sourceText(entry.projectRoot, relPath),
      pdfBytes: (file) =>
        opts.leavesPdfs ? Promise.resolve(undefined) : this.bytesOf(entry.projectRoot, file),
      // What was not looked for is not remembered as not there.
      pictures: opts.leavesPdfs ? new Map(this.picturesOnPages) : this.picturesOnPages,
      ...(proposed ? { proposed } : {}),
      synctexTimeoutMs: PIN_SYNCTEX_TIMEOUT_MS,
      stalledBuilds: new Set(this.stalledSynctex.keys()),
      onSynctexStalled: (stalled) => {
        this.stalledSynctex.set(stalled, Date.now());
        palimtexOutputChannel().appendLine(
          `delayed: SyncTeX for ${path.basename(entry.synctexPath ?? entry.pdfPath ?? 'the PDF')} did not answer within ${PIN_SYNCTEX_TIMEOUT_MS / 1000} s; pins that need it are left out for now.`,
        );
      },
    });
    return { overlays, modes: picked.modes };
  }

  /**
   * The suggestions' changes in the Proposed text a Proposed PDF compiles, so its marks sit on
   * what changed (KF D22): the suggestions a Proposed build applies, read without blocking.
   */
  private async proposedChangesOf(
    entry: ManagedPdfPanel,
    state: ProjectedState,
  ): Promise<ProposedChanges | undefined> {
    if (!entry.compileRoot) return undefined;
    const revisions = activeProposalRevisions(state);
    const texts = new Map<string, string | undefined>();
    for (const relPath of new Set(revisions.flatMap((r) => r.sourceOps.map((op) => op.relPath)))) {
      // The build leaves the suggestions on a file that is not UTF-8 out: nothing to mark (T28).
      const file = path.resolve(entry.projectRoot, relPath);
      const bytes = await this.bytesOf(entry.projectRoot, file);
      const read = bytes && decodePaperText(bytes);
      texts.set(relPath, read?.exact ? read.text : undefined);
    }
    return proposedChanges(entry.projectRoot, entry.compileRoot, revisions, (relPath) =>
      texts.get(relPath),
    );
  }

  /** Post a message built without blocking, after those asked for before it. */
  private post(
    entry: ManagedPdfPanel,
    build: () => Promise<PdfHostToWebviewMessage | undefined>,
  ): Promise<void> {
    entry.posting = (entry.posting ?? Promise.resolve())
      .then(build)
      .then((msg) => {
        if (msg) void entry.panel.webview.postMessage(msg);
      })
      .catch((error: unknown) => {
        palimtexOutputChannel().appendLine(`PDF View could not update: ${errorMessage(error)}`);
      });
    return entry.posting;
  }

  private postLoad(entry: ManagedPdfPanel): Promise<void> {
    this.postDrafts(entry);
    return this.post(entry, () => this.buildLoadPayload(entry));
  }

  private postStateUpdate(entry: ManagedPdfPanel, state?: ProjectedState): Promise<void> {
    return this.post(entry, () => this.buildStateUpdatePayload(entry, state));
  }

  private async buildLoadPayload(entry: ManagedPdfPanel): Promise<PdfHostToWebviewMessage> {
    if (entry.readerMode) return this.buildReaderPayload(entry, 'pdf.load');
    const isRedline = entry.mode === 'redline';
    const { overlays, modes } = await this.pinsAndModes(entry, undefined, {
      recordOlderComments: true,
    });

    const pdfUrl =
      entry.pdfPath && fs.existsSync(entry.pdfPath)
        ? entry.panel.webview.asWebviewUri(vscode.Uri.file(entry.pdfPath)).toString()
        : undefined;

    return {
      type: 'pdf.load',
      ...(pdfUrl ? { pdfUrl } : {}),
      workerUrl: this.getWorkerUri(entry.panel.webview),
      mode: entry.mode,
      ...modes,
      ...(entry.pdfBuildHash ? { pdfBuildHash: entry.pdfBuildHash } : {}),
      title: entry.pdfPath ? path.basename(entry.pdfPath) : 'PalimTeX PDF View',
      isRedline,
      ...(entry.nonFatalError ? { nonFatalError: entry.nonFatalError } : {}),
      compileStatus: entry.pdfPath
        ? `${MODE_LABEL[entry.mode]} · ${this.isArchivedPdf(entry) && entry.buildId ? asShown(entry.projectRoot, entry.buildId) : path.basename(entry.pdfPath)}`
        : 'Not yet compiled',
      overlays,
    };
  }

  private async buildStateUpdatePayload(
    entry: ManagedPdfPanel,
    state?: ProjectedState,
    leavesPdfs = false,
  ): Promise<PdfHostToWebviewMessage> {
    if (entry.readerMode) return this.buildReaderPayload(entry, 'pdf.stateUpdate');
    const { overlays, modes } = await this.pinsAndModes(entry, state, {
      recordOlderComments: false,
      leavesPdfs,
    });
    return {
      type: 'pdf.stateUpdate',
      overlays,
      mode: entry.mode,
      ...modes,
      ...(entry.pdfBuildHash ? { pdfBuildHash: entry.pdfBuildHash } : {}),
      ...(entry.nonFatalError ? { nonFatalError: entry.nonFatalError } : {}),
    };
  }

  /** Reader mode payloads: the PDF's own notes as pins (listed in the sidebar); no modes. */
  private buildReaderPayload(
    entry: ManagedPdfPanel,
    type: 'pdf.load' | 'pdf.stateUpdate',
  ): PdfHostToWebviewMessage {
    const notes = entry.readerNotes ?? [];
    const common = {
      overlays: notesToOverlays(notes, this.callbacks.resolveAuthor().name),
      mode: 'canonical' as const,
      availableModes: ['canonical'] as PdfMode[],
      readerMode: true,
      ...(entry.pdfBuildHash ? { pdfBuildHash: entry.pdfBuildHash } : {}),
      ...(entry.nonFatalError ? { nonFatalError: entry.nonFatalError } : {}),
    };
    if (type === 'pdf.stateUpdate') return { type, ...common };
    const pdfUri = entry.pdfPath
      ? entry.panel.webview
          .asWebviewUri(vscode.Uri.file(entry.pdfPath))
          // The file can change on disk (other apps, our own saves): never reuse a cached copy.
          .with({ query: `v=${(entry.pdfBuildHash ?? '').slice(0, 12)}` })
          .toString()
      : undefined;
    return {
      type,
      ...common,
      ...(pdfUri ? { pdfUrl: pdfUri } : {}),
      workerUrl: this.getWorkerUri(entry.panel.webview),
      title: entry.pdfPath ? path.basename(entry.pdfPath) : 'PDF',
      isRedline: false,
      compileStatus: 'Comments are saved in this PDF',
    };
  }

  private async refreshReaderNotes(entry: ManagedPdfPanel): Promise<void> {
    if (!entry.pdfPath || !fs.existsSync(entry.pdfPath)) return;
    const listed = await listNativePdfNotes(entry.pdfPath);
    entry.readerNotes = listed.notes;
    entry.pdfBuildHash = listed.sha256;
    if (entry === this.lastReader) this.callbacks.onReaderNotesChanged?.();
  }

  /**
   * The notes the review sidebar lists while a reader-mode PDF is the active PDF View (its
   * `Notes in <file>` group); undefined when none is in front.
   */
  activeReaderNotes(): { fileName: string; comments: Comment[] } | undefined {
    const entry = this.lastReader;
    if (!entry?.panel.active || !entry.pdfPath) return undefined;
    return {
      fileName: path.basename(entry.pdfPath),
      comments: notesToComments(entry.readerNotes ?? []),
    };
  }

  /** A sidebar action on the notes group, saved into the PDF as the view's own would be. */
  async runReaderNoteAction(msg: PdfWebviewToHostMessage): Promise<void> {
    if (this.lastReader) await this.runReaderTurn(this.lastReader, msg);
  }

  /** Clicking a note's card in the sidebar: show it on its page. */
  revealReaderNote(noteId: string): void {
    const entry = this.lastReader;
    const note = entry?.readerNotes?.find((candidate) => candidate.id === noteId);
    if (!entry || !note) return;
    entry.panel.reveal(entry.panel.viewColumn ?? vscode.ViewColumn.Active, true);
    this.postReveal(entry, { page: note.page, rects: note.rects, commentId: note.id });
  }

  /** Reader-mode messages run one at a time (each save starts from the previous one). */
  private runReaderTurn(entry: ManagedPdfPanel, msg: PdfWebviewToHostMessage): Promise<boolean> {
    const turn = (entry.readerQueue ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.handleReaderMessage(entry, msg));
    entry.readerQueue = turn;
    return turn;
  }

  /**
   * Comment actions on a reader-mode PDF write standard annotations into the file. Returns
   * false for messages the regular handler should take.
   */
  private async handleReaderMessage(
    entry: ManagedPdfPanel,
    msg: PdfWebviewToHostMessage,
  ): Promise<boolean> {
    const pdfPath = entry.pdfPath!;
    const author = this.callbacks.resolveAuthor().name;
    const write = { expectedSha256: entry.pdfBuildHash, workspaceRoot: entry.readerRoot };
    try {
      switch (msg.type) {
        case 'pdf.ready':
          this.postReviewShown(entry);
          if (this.lit.places.length > 0) this.postLit(entry);
          await this.refreshReaderNotes(entry);
          await this.postLoad(entry);
          await this.postVersionState(entry);
          await this.postPendingReveal(entry);
          return true;
        case 'pdf.createComment':
          await addNativePdfNote(
            pdfPath,
            {
              page: msg.page,
              rects: msg.rects,
              kind: msg.isPointSelection ? 'note' : 'highlight',
              contents: msg.body,
              author,
              ...(msg.selectedText || msg.nearbyText
                ? { quote: (msg.selectedText ?? msg.nearbyText)! }
                : {}),
              ...(msg.todo ? { todo: msg.todo } : {}),
            },
            write,
          );
          break;
        case 'pdf.makeTodo':
          await makeNativePdfTodo(pdfPath, msg.commentId, { type: msg.todoType }, write);
          break;
        case 'pdf.createHighlight':
          await addNativePdfNote(
            pdfPath,
            {
              page: msg.page,
              rects: msg.rects,
              kind: 'highlight',
              contents: '',
              author,
              ...(msg.selectedText ? { quote: msg.selectedText } : {}),
            },
            write,
          );
          break;
        case 'pdf.commentEdit':
        case 'pdf.promoteHighlight':
          await editNativePdfNote(pdfPath, msg.commentId, { contents: msg.body }, write);
          break;
        case 'pdf.commentReply':
          await replyNativePdfNote(pdfPath, msg.commentId, { contents: msg.body, author }, write);
          break;
        case 'pdf.commentDelete':
          await deleteNativePdfNote(pdfPath, msg.commentId, write);
          break;
        case 'pdf.commentResolve':
        case 'pdf.commentReopen':
          await resolveNativePdfNote(
            pdfPath,
            msg.commentId,
            { author, resolved: msg.type === 'pdf.commentResolve' },
            write,
          );
          break;
        case 'pdf.bulk': {
          if (msg.action !== 'resolveComments' && msg.action !== 'deleteComments') return true;
          const notes = new Map((entry.readerNotes ?? []).map((note) => [note.id, note]));
          const ids = msg.ids.filter(
            (id) => notes.has(id) && (msg.action === 'deleteComments' || !notes.get(id)!.resolved),
          );
          if (ids.length === 0) return true;
          if (
            msg.action === 'deleteComments' &&
            !(await confirmBulkReview(
              `Delete ${plural(ids.length, 'comment')}?`,
              'They are removed from the PDF file (a backup of the previous file is kept).',
              'Delete',
            ))
          ) {
            return true;
          }
          // One save (and one backup) for the whole action.
          if (msg.action === 'deleteComments') {
            await deleteNativePdfNotes(pdfPath, ids, write);
          } else {
            await resolveNativePdfNotes(pdfPath, ids, { author }, write);
          }
          break;
        }
        case 'pdf.resolveSelection':
          return true;
        case 'pdf.locateSource':
          void vscode.window.showInformationMessage(
            'PalimTeX: this PDF was not built by PalimTeX, so it has no source to locate.',
          );
          return true;
        default:
          return false;
      }
      if (msg.type === 'pdf.createComment') this.commentRecorded(entry, msg.requestId);
      await this.refreshReaderNotes(entry);
      await this.postStateUpdate(entry);
      if (msg.type === 'pdf.createComment') this.commentSaved(entry, msg.requestId);
    } catch (error) {
      if (msg.type === 'pdf.createComment') {
        this.commentSaved(entry, msg.requestId, errorMessage(error));
      }
      if (error instanceof PdfNotesError && error.code === 'PDF_CHANGED') {
        const pick = await vscode.window.showWarningMessage(
          `${error.message} Your comment was not saved.`,
          'Reload',
        );
        if (pick === 'Reload') {
          await this.refreshReaderNotes(entry);
          await this.postLoad(entry);
        }
      } else {
        void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
      }
    }
    return true;
  }

  /** Mode buttons for a payload, checking pending Redline changes once. */
  private modeAvailability(
    entry: ManagedPdfPanel,
    state: ProjectedState,
    readText: (absFile: string) => string,
  ): {
    availableModes: PdfMode[];
    redlineDisabledReason?: string;
  } {
    if (entry.standaloneExternal) return { availableModes: [entry.mode] };
    return this.redlineAvailable(entry, state, readText)
      ? { availableModes: ['canonical', 'proposed', 'redline'] }
      : {
          availableModes: ['canonical', 'proposed'],
          redlineDisabledReason: 'No pending changes: a Redline would match the Original.',
        };
  }

  private getWebviewResourceRoots(projectRoot: string, extraFile?: string): vscode.Uri[] {
    const roots = [
      vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
      vscode.Uri.file(projectRoot),
      vscode.Uri.file(this.callbacks.resolveOutputDir(projectRoot)),
      ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri),
      this.draftPictures.folder,
    ];
    const extraDir = extraFile ? path.dirname(extraFile) : undefined;
    if (extraDir && !roots.some((root) => isInsideDir(root.fsPath, extraDir))) {
      roots.push(vscode.Uri.file(extraDir));
    }
    return roots;
  }

  /** Replacing `webview.options` can reset the webview, so only do it when roots change. */
  private ensureResourceRoots(entry: ManagedPdfPanel, pdfPath?: string): void {
    const roots = this.getWebviewResourceRoots(entry.projectRoot, pdfPath);
    const current = new Set(
      (entry.panel.webview.options.localResourceRoots ?? []).map((uri) => uri.fsPath),
    );
    if (roots.every((root) => current.has(root.fsPath))) return;
    entry.panel.webview.options = {
      ...entry.panel.webview.options,
      enableScripts: true,
      localResourceRoots: roots,
    };
  }

  private async runBuildForEntry(
    entry: ManagedPdfPanel,
    mode: RenderPdfMode,
    opts: { engine?: 'xelatex' } = {},
  ): Promise<void> {
    const cfg = resolveCompileConfig(vscode.workspace);
    if (!cfg.allowed) {
      entry.nonFatalError = cfg.reason;
      void this.postStateUpdate(entry);
      void vscode.window.showWarningMessage(cfg.reason ?? 'Workspace is untrusted.');
      return;
    }

    void entry.panel.webview.postMessage({
      type: 'pdf.compileStatus',
      mode,
      status: 'building',
      message: `Compiling ${mode}...`,
    });

    // The same notification, steps, timings and Cancel as Render PDF.
    let result: RenderPdfResult;
    entry.ownBuild = mode;
    try {
      result = await withRenderProgress(
        `PalimTeX: Compiling the ${MODE_LABEL[mode]} PDF...`,
        ({ signal, onProgress }) =>
          this.buildManager.runImmediate(entry.projectRoot, {
            mode,
            compileRoot: entry.compileRoot,
            rootTex: entry.rootTex,
            allowShellEscape: cfg.allowShellEscape,
            ...(cfg.customCommand ? { customCommand: cfg.customCommand } : {}),
            // Retry with XeLaTeX: the explicit engine the palimtex.engine setting gives a build.
            ...(opts.engine ? { engine: opts.engine } : {}),
            signal,
            onProgress,
          }),
      );
    } catch (error) {
      // The build stopped before TeX ran (e.g. a file whose copy stalled).
      await this.showBuildFailure(entry, mode, { stopped: errorMessage(error) });
      return;
    } finally {
      if (entry.ownBuild === mode) entry.ownBuild = undefined;
    }

    // An engine asked for this one build: say how to keep it.
    const retried = Boolean(opts.engine && result.ok && result.pdfPath);
    await this.applyRenderResultToEntry(
      entry,
      result,
      retried
        ? `Built with ${ENGINE_NAME[opts.engine!]}, as asked for this build. To build with it every time, set palimtex.engine to ${opts.engine}.`
        : undefined,
    );
  }

  /**
   * A build failed (KF D17): the PDF on screen stays, with its mode, and the banner says which
   * build failed, the engine and how it was chosen, the first LaTeX error with its file and line
   * (or why it stopped before TeX ran) and which PDF is still shown; the PalimTeX output says it
   * too. Retry with XeLaTeX is offered after pdfLaTeX, Open log opens the build's kept log.
   */
  private async showBuildFailure(
    entry: ManagedPdfPanel,
    mode: PdfMode,
    from: { result?: RenderPdfResult; stopped?: string },
  ): Promise<void> {
    const result = from.result;
    const shown =
      entry.pdfPath && entry.shownMode
        ? {
            mode: entry.shownMode,
            ...(entry.buildPublishedAt ? { publishedAt: entry.buildPublishedAt } : {}),
          }
        : undefined;
    if (shown) entry.mode = shown.mode;
    const error = firstLatexError(result?.latexErrors);
    const failure: PdfBuildFailure = {
      mode,
      ...(result?.engine ? { engine: result.engine } : {}),
      ...(result?.engineSource ? { engineSource: result.engineSource } : {}),
      ...(result?.engineReason ? { engineReason: result.engineReason } : {}),
      ...(result?.engineRetry ? { engineRetry: result.engineRetry } : {}),
      ...(error ? { error } : {}),
      ...(from.stopped ? { stoppedBeforeTex: from.stopped } : {}),
      ...(shown ? { shown } : {}),
      canRetryXelatex: result?.engine === 'pdflatex',
      hasLog: Boolean(result?.logPath),
    };
    entry.buildFailure = { failure, ...(result?.logPath ? { logPath: result.logPath } : {}) };
    entry.nonFatalError = undefined;
    const out = palimtexOutputChannel();
    if (from.stopped) out.appendLine(`Build stopped: ${from.stopped}`);
    out.appendLine(
      `${MODE_LABEL[mode]} build failed${result ? ` (${ENGINE_NAME[result.engine] ?? result.engine}, exit ${result.exitCode})` : ''}${
        error
          ? `: ${error.file ? `${error.file}:` : ''}${error.line ? `${error.line}: ` : ''}${error.message}`
          : ''
      }`,
    );
    if (result?.logPath) out.appendLine(`  log: ${result.logPath}`);
    else if (result?.logTail) out.appendLine(result.logTail);
    void entry.panel.webview.postMessage({
      type: 'pdf.compileStatus',
      mode,
      status: 'error',
      message: from.stopped ? `Build stopped: ${from.stopped}` : `${MODE_LABEL[mode]} build failed`,
    });
    void this.post(entry, async () => ({ type: 'pdf.buildFailure', failure }));
    await this.postStateUpdate(entry);
  }

  /** Another PDF is shown: the failed-build banner goes. */
  private clearBuildFailure(entry: ManagedPdfPanel): void {
    if (!entry.buildFailure) return;
    entry.buildFailure = undefined;
    void this.post(entry, async () => ({ type: 'pdf.buildFailure' }));
  }

  /** Open log: the failed build's kept log beside PDF View, else the PalimTeX output. */
  private async openBuildLog(entry: ManagedPdfPanel): Promise<void> {
    const logPath = entry.buildFailure?.logPath;
    if (logPath && fs.existsSync(logPath)) {
      await vscode.window.showTextDocument(vscode.Uri.file(logPath), {
        preview: true,
        viewColumn: vscode.ViewColumn.Beside,
      });
      return;
    }
    palimtexOutputChannel().show(true);
  }

  /**
   * Show a finished build in a panel: the steps after a build (PDF View loading it, its pins
   * and version state) run without blocking the host (KF D8).
   */
  private async applyRenderResultToEntry(
    entry: ManagedPdfPanel,
    result: RenderPdfResult,
    note?: string,
  ): Promise<void> {
    if (result.noRedlineChanges) {
      entry.nonFatalError = NO_REDLINE_NOTICE;
      await this.showMode(entry, 'canonical');
      entry.nonFatalError = NO_REDLINE_NOTICE;
      await this.postStateUpdate(entry);
      return;
    }
    const alreadyDisplayed =
      result.ok &&
      Boolean(result.pdfPath) &&
      entry.mode === result.mode &&
      entry.pdfPath === result.pdfPath &&
      entry.buildId === result.buildId &&
      Boolean(result.pdfBuildHash) &&
      entry.pdfBuildHash === result.pdfBuildHash;
    if (!alreadyDisplayed) entry.resolvedSelections?.clear();
    entry.mode = result.mode;
    entry.compileRoot = result.compileRoot;
    entry.rootTex = result.rootTex;
    if (result.shadowDir) entry.shadowDir = result.shadowDir;
    if (result.ok && result.pdfPath) {
      entry.pdfPath = result.pdfPath;
      entry.synctexPath = result.synctexPath;
      entry.pdfBuildHash = result.pdfBuildHash ?? (await hashFileWithoutBlocking(result.pdfPath));
      entry.buildId = result.buildId;
      entry.sourceSnapshotId = result.sourceSnapshotId;
      entry.buildPublishedAt = result.buildId
        ? readCurrentState(entry.projectRoot).pdfBuilds.get(result.buildId)?.publishedAt
        : undefined;
      entry.shownMode = result.mode;
      const retry = result.engineRetry;
      entry.nonFatalError =
        [
          note,
          retry
            ? `Retried with ${ENGINE_NAME[retry.to] ?? retry.to}: ${ENGINE_NAME[retry.from] ?? retry.from} could not build it${retry.reason ? ` (${retry.reason})` : ''}.`
            : undefined,
          result.hasWarnings ? result.warningsSummary : undefined,
        ]
          .filter(Boolean)
          .join('\n') || undefined;
      entry.panel.title = `PDF: ${path.basename(result.pdfPath)}`;
      entry.selection?.setDisplayedBuild(entry.buildId);
      this.clearBuildFailure(entry);
      // Reloading the PDF on screen resets the viewer and its scroll position.
      await (alreadyDisplayed ? this.postStateUpdate(entry) : this.postLoad(entry));
    } else if (result.cancelled) {
      void entry.panel.webview.postMessage({
        type: 'pdf.compileStatus',
        mode: result.mode,
        status: 'ready',
        message: 'Build cancelled',
      });
    } else {
      // Redline (latexdiff or TeX) or any other build that made no PDF (KF D17).
      await this.showBuildFailure(entry, result.mode, { result });
    }
    if (!result.cancelled) await this.postVersionState(entry);
  }

  /** Show a mode: its chosen historical build, else its newest PDF. */
  private async showMode(
    entry: ManagedPdfPanel,
    mode: PdfMode,
    recorded: 'any' | 'current' = 'current',
  ): Promise<void> {
    entry.mode = mode;
    // Mode streams keep their own selection: return to a chosen historical build.
    const historicalId = entry.selection?.historicalBuildId(mode);
    const historical = historicalId
      ? readCurrentState(entry.projectRoot).pdfBuilds.get(historicalId)
      : undefined;
    if (historical) await this.displayArchivedBuild(entry, historical);
    else await this.showNewest(entry, recorded);
  }

  /**
   * The document's newest PDF in the panel's mode: this session's, or one recorded since (an
   * agent's render), else the one recorded before. Built only when there is none, or when
   * `recorded` is `current` and that earlier one no longer shows the files and suggestions as they
   * are, so switching between PDFs renders nothing twice (KF D78).
   */
  private async showNewest(entry: ManagedPdfPanel, recorded: 'any' | 'current'): Promise<void> {
    const cached = this.sessionResult(entry);
    const latest = hasProjectConfig(entry.projectRoot)
      ? this.streamSummaries(entry).find((row) => row.isLatestForStream)
      : undefined;
    if (cached && (!latest || !cached.buildId || cached.buildId === latest.build.buildId)) {
      await this.applyRenderResultToEntry(entry, cached);
    } else if (
      latest?.artifactAvailability === 'available' &&
      (cached ||
        recorded === 'any' ||
        (!latest.build.against &&
          !latest.build.rebuiltFrom &&
          (await this.isCurrentBuild(entry.projectRoot, latest.build.buildId))))
    ) {
      await this.displayArchivedBuild(entry, latest.build);
    } else if (cached) {
      await this.applyRenderResultToEntry(entry, cached);
    } else {
      await this.runBuildForEntry(entry, entry.mode);
    }
  }

  /** This session's last render of the panel's document in its mode, while its PDF is there. */
  private sessionResult(entry: ManagedPdfPanel): RenderPdfResult | undefined {
    const result = this.buildManager.getLatestResult(entry.projectRoot, entry.mode);
    if (!result?.ok || !result.pdfPath || !fs.existsSync(result.pdfPath)) return undefined;
    // One is kept for each mode, whichever document it is of.
    const isThisDocument =
      !entry.compileRoot ||
      !entry.rootTex ||
      path.resolve(result.compileRoot, result.rootTex) ===
        path.resolve(entry.compileRoot, entry.rootTex);
    return isThisDocument ? result : undefined;
  }

  /** Redline only exists while pending changes alter this manuscript. */
  private redlineAvailable(
    entry: ManagedPdfPanel,
    state: ProjectedState,
    readText: (absFile: string) => string,
  ): boolean {
    if (entry.standaloneExternal) return false;
    return hasPendingRedlineChanges(entry.projectRoot, {
      ...(entry.compileRoot ? { compileRoot: entry.compileRoot } : {}),
      ...(entry.rootTex ? { rootTex: entry.rootTex } : {}),
      state,
      readText,
    });
  }

  /** {@link redlineAvailable} with the project's files read without blocking. */
  private redlineAvailableNow(entry: ManagedPdfPanel, state?: ProjectedState): Promise<boolean> {
    const known = state ?? this.readStateSafe(entry.projectRoot);
    return projectFiles(entry.projectRoot).runText((readText) =>
      this.redlineAvailable(entry, known, readText),
    );
  }

  /**
   * When the last pending change is accepted or rejected, a panel following the latest Redline
   * returns to the Original (an intentionally opened historical Redline stays): the Original
   * shown this session, else its latest recorded build; only a project with neither builds one.
   */
  private async leaveObsoleteRedline(
    entry: ManagedPdfPanel,
    state?: ProjectedState,
  ): Promise<void> {
    if (
      entry.mode !== 'redline' ||
      !(entry.selection?.followsLatest('redline') ?? true) ||
      (await this.redlineAvailableNow(entry, state))
    ) {
      return;
    }
    await this.showMode(entry, 'canonical', 'any');
    entry.nonFatalError = NO_REDLINE_NOTICE;
    await this.postStateUpdate(entry);
  }

  private isArchivedPdf(entry: ManagedPdfPanel): boolean {
    if (!entry.buildId || !entry.pdfPath) return false;
    const rel = path.relative(
      path.join(entry.projectRoot, 'palimtex', 'build', 'archive'),
      entry.pdfPath,
    );
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  /** Project-relative root TeX identifying the displayed stream (matches `projectRootTex`). */
  private streamRootTex(entry: ManagedPdfPanel): string | undefined {
    if (!entry.compileRoot || !entry.rootTex) return undefined;
    return path
      .relative(entry.projectRoot, path.resolve(entry.compileRoot, entry.rootTex))
      .split(path.sep)
      .join('/');
  }

  private streamSummaries(entry: ManagedPdfPanel): PdfBuildSummary[] {
    const rootTex = this.streamRootTex(entry);
    return listPdfBuildSummaries(entry.projectRoot, {
      buildType: entry.mode,
      ...(rootTex ? { rootTex } : {}),
    });
  }

  /** The displayed document's checkpoints (none outside a set-up project). */
  private documentCheckpoints(entry: ManagedPdfPanel): CheckpointSummary[] {
    const rootTex = this.streamRootTex(entry);
    try {
      return rootTex ? listCheckpoints(entry.projectRoot, { rootTex }) : [];
    } catch {
      return [];
    }
  }

  /**
   * The displayed build's status. Whether it still matches the files is worked out from files
   * read without blocking (the project's kept reader).
   */
  private async readVersionStatus(
    entry: ManagedPdfPanel,
    checkpoints: readonly CheckpointSummary[],
    leavesPdf = false,
  ): Promise<PdfVersionStatus | undefined> {
    const buildId = entry.buildId;
    if (!buildId) return undefined;
    try {
      const status = await projectFiles(entry.projectRoot).run((readFile) =>
        timeStep('PDF View version state', () =>
          getPdfBuildStatus(entry.projectRoot, buildId, { readFile, leavesPdf }),
        ),
      );
      // Known to match its files only when worked out with the suggestions it was built from.
      entry.sourceMatches = status.matchesCurrentProposal ? status.matchesCurrentSource : undefined;
      const rebuiltFrom = rebuiltLabel(status.build, checkpoints);
      const suggestions = proposedSuggestionCount(entry.projectRoot, status.build);
      return {
        buildId: status.build.buildId,
        publishedAt: status.build.publishedAt,
        isLatestForStream: status.isLatestForStream,
        matchesCurrentSource: status.matchesCurrentSource,
        artifactAvailability: status.artifactAvailability,
        ...(rebuiltFrom ? { rebuiltFrom } : {}),
        ...(status.build.against ? { against: status.build.against.label } : {}),
        ...(suggestions !== undefined ? { suggestions } : {}),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * History and the version banner: worked out when builds or checkpoints change or another
   * build is shown, never for a comment or a suggestion (KF D8).
   */
  private postVersionState(entry: ManagedPdfPanel): Promise<void> {
    return this.post(entry, () => this.buildVersionState(entry));
  }

  private async buildVersionState(
    entry: ManagedPdfPanel,
    leavesPdf = false,
  ): Promise<PdfHostToWebviewMessage> {
    const disabled: PdfHostToWebviewMessage = {
      type: 'pdf.versionState',
      enabled: false,
      mode: entry.mode,
      followLatest: true,
      builds: [],
    };
    const selection = entry.selection;
    if (entry.readerMode || !hasProjectConfig(entry.projectRoot)) return disabled;
    const checkpoints = timeStep('PDF View checkpoints', () => this.documentCheckpoints(entry));
    if (!selection) {
      // A PDF opened from the Explorer has no History, but the build it shows has a status:
      // Make Original… on its Proposed PDF needs it, and follows suggestions made meanwhile.
      const status = await this.readVersionStatus(entry, checkpoints, leavesPdf);
      if (!status) return disabled;
      const message: Extract<PdfHostToWebviewMessage, { type: 'pdf.versionState' }> = {
        ...disabled,
        type: 'pdf.versionState',
        ...(entry.buildId ? { displayedBuildId: entry.buildId } : {}),
        status,
      };
      entry.versionMessage = message;
      return message;
    }
    let builds: PdfHistoryBuild[];
    try {
      builds = timeStep('PDF View build history', () =>
        this.streamSummaries(entry).map((summary) => toHistoryBuild(summary, checkpoints)),
      );
    } catch {
      return disabled;
    }
    const status = await this.readVersionStatus(entry, checkpoints, leavesPdf);
    const rootTex = this.streamRootTex(entry);
    const textVersions = rootTex
      ? listDailyTextVersions(entry.projectRoot, rootTex).map(({ date, snapshotId }) => ({
          date,
          snapshotId,
        }))
      : [];
    const message: Extract<PdfHostToWebviewMessage, { type: 'pdf.versionState' }> = {
      type: 'pdf.versionState',
      enabled: true,
      mode: entry.mode,
      followLatest: selection.followsLatest(entry.mode),
      ...(entry.buildId ? { displayedBuildId: entry.buildId } : {}),
      builds,
      ...(status ? { status } : {}),
      textVersions,
      checkpoints: rootTex ? toHistoryCheckpoints(checkpoints, rootTex) : [],
    };
    entry.versionMessage = message;
    return message;
  }

  /**
   * Suggestions changed: whether the Proposed or Redline PDF on screen still matches them, from
   * the suggestions' fingerprint the build recorded, without working the version state out again.
   * A change re-posts the version state, whose banner then offers to rebuild (KF D8).
   */
  private noteSuggestionsChanged(entry: ManagedPdfPanel, state: ProjectedState): Promise<void> {
    const message = entry.versionMessage;
    const status = message?.status;
    if (!message || !status || status.against || status.buildId !== entry.buildId) {
      return Promise.resolve();
    }
    const build = state.pdfBuilds.get(status.buildId);
    if (!build || build.buildType === 'canonical') return Promise.resolve();
    const sameSuggestions =
      (build.proposalFingerprint ?? undefined) ===
      computeProposalFingerprint(state.revisions.values());
    if (sameSuggestions && entry.sourceMatches === undefined) {
      // Last worked out while the suggestions differed, so whether its files match is not
      // known: the suggestions it shows are back (one rejected), so work it out once (KF D36 v1).
      return this.postVersionState(entry);
    }
    const matches = entry.sourceMatches === true && sameSuggestions;
    if (matches === status.matchesCurrentSource) return Promise.resolve();
    const next = { ...message, status: { ...status, matchesCurrentSource: matches } };
    entry.versionMessage = next;
    return this.post(entry, async () => next);
  }

  /** Show History again in the PDF Views of `projectRoot` (its checkpoints changed). */
  refreshHistory(projectRoot: string): void {
    for (const entry of [...this.projectPanels.values(), ...this.customPanels]) {
      if (entry.projectRoot === projectRoot && !entry.readerMode) void this.postVersionState(entry);
    }
  }

  /**
   * Rebuild this version (History): compile a daily text version as an Original PDF, recorded
   * like any build, and show it without making it the latest PDF.
   */
  private async rebuildTextVersion(
    entry: ManagedPdfPanel,
    version: { snapshotId: string; date?: string },
    checkpointName?: string,
  ): Promise<void> {
    const cfg = resolveCompileConfig(vscode.workspace);
    if (!cfg.allowed) {
      void vscode.window.showWarningMessage(cfg.reason ?? 'Workspace is untrusted.');
      return;
    }
    const label = checkpointName
      ? `checkpoint “${checkpointName}”`
      : (version.date ?? version.snapshotId.slice(0, 12));
    let result: RenderPdfResult;
    try {
      result = await withRenderProgress(
        `PalimTeX: Rebuilding the text version of ${label}...`,
        ({ signal, onProgress }) =>
          this.buildManager.runApart(entry.projectRoot, {
            mode: 'canonical',
            compileRoot: entry.compileRoot,
            rootTex: entry.rootTex,
            fromVersion: version,
            allowShellEscape: cfg.allowShellEscape,
            ...(cfg.customCommand ? { customCommand: cfg.customCommand } : {}),
            signal,
            onProgress,
          }),
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `PalimTeX could not rebuild the text version of ${label}: ${errorMessage(error)}`,
      );
      return;
    }
    if (result.cancelled) return;
    if (!result.ok || !result.buildId) {
      void vscode.window.showErrorMessage(
        `PalimTeX could not rebuild the text version of ${label}: ${
          result.warningsSummary ?? `compilation failed (exit ${result.exitCode})`
        }`,
      );
      await this.postVersionState(entry);
      return;
    }
    // A checkpoint still without its PDF (or whose build failed) gets this one.
    if (attachCheckpointPdfs(entry.projectRoot).length > 0) {
      this.callbacks.onCheckpointsChanged?.(entry.projectRoot);
    }
    await this.openBuild(entry, result.buildId);
    const used = result.version?.currentFilesUsed ?? [];
    void vscode.window.showInformationMessage(
      `PalimTeX rebuilt the text version of ${label}.` +
        (used.length > 0
          ? ` Not stored in that version, so the current file was used: ${used.join(', ')}.`
          : ''),
    );
  }

  /**
   * Redline against an earlier version (the palette command; History's Redline against this
   * version): the current Original text of one document compared with `spec` (a day, snapshot
   * ID, build ID, folder or .tex file, or git:<ref>, as core's `resolveRedlineAgainst` reads it).
   * Built apart from the Redline's latest PDF, then shown in PDF View (in `entry`, else the
   * project's panel).
   */
  async redlineAgainst(
    projectRoot: string,
    document: { compileRoot: string; rootTex: string },
    spec: string,
    entry?: ManagedPdfPanel,
  ): Promise<RenderPdfResult | undefined> {
    const projectRootTex = toPosix(
      path.relative(projectRoot, path.join(document.compileRoot, document.rootTex)),
    );
    let against: RedlineAgainst;
    try {
      against = resolveRedlineAgainst(projectRoot, projectRootTex, spec);
    } catch (error) {
      void vscode.window.showErrorMessage(asShown(projectRoot, `PalimTeX: ${errorMessage(error)}`));
      return undefined;
    }
    const cfg = resolveCompileConfig(vscode.workspace);
    if (!cfg.allowed) {
      void vscode.window.showWarningMessage(cfg.reason ?? 'Workspace is untrusted.');
      return undefined;
    }
    const failed = (why: string) =>
      void vscode.window.showErrorMessage(
        `PalimTeX could not make the Redline of ${projectRootTex} against ${against.label}: ${why}`,
      );
    let result: RenderPdfResult;
    try {
      result = await withRenderProgress(
        `PalimTeX: Redline of ${projectRootTex} against ${against.label}...`,
        ({ signal, onProgress }) =>
          this.buildManager.runApart(projectRoot, {
            mode: 'redline',
            compileRoot: document.compileRoot,
            rootTex: document.rootTex,
            against,
            allowShellEscape: cfg.allowShellEscape,
            ...(cfg.customCommand ? { customCommand: cfg.customCommand } : {}),
            signal,
            onProgress,
          }),
      );
    } catch (error) {
      failed(errorMessage(error));
      return undefined;
    }
    if (result.cancelled) return result;
    const target = entry ?? this.projectPanels.get(projectRoot);
    if (!result.ok || !result.buildId) {
      failed(result.warningsSummary ?? `compilation failed (exit ${result.exitCode})`);
      if (target) await this.postVersionState(target);
      return result;
    }
    const shown = target ?? this.createProjectPanel(projectRoot, result);
    shown.panel.reveal(vscode.ViewColumn.Active, false);
    this.ensureResourceRoots(shown, result.pdfPath);
    // Shown apart: never followed as the Redline's latest PDF, even as its stream's only build.
    const build = readCurrentState(projectRoot).pdfBuilds.get(result.buildId)!;
    shown.selection?.openHistorical(build.buildType, build.buildId);
    await this.displayArchivedBuild(shown, build);
    const notes = result.hasWarnings && result.warningsSummary ? ` ${result.warningsSummary}` : '';
    void vscode.window.showInformationMessage(
      `PalimTeX marked every change since ${against.label}: ${path.basename(
        result.renderedCopyPath ?? result.pdfPath ?? '',
      )}.${notes}`,
    );
    return result;
  }

  /** Show an immutable archived build; its SyncTeX and snapshot drive anchoring and overlays. */
  private async displayArchivedBuild(entry: ManagedPdfPanel, build: PdfBuildRecord): Promise<void> {
    this.setArchivedBuild(entry, this.bringBack(entry.projectRoot, build));
    this.clearBuildFailure(entry);
    await this.postLoad(entry);
    await this.postVersionState(entry);
  }

  /** A build that a cleanup removed is put back, with its text, while it is not deleted yet. */
  private bringBack(projectRoot: string, build: PdfBuildRecord): PdfBuildRecord {
    const pdfPath = build.artifacts.pdfRelPath;
    const isThere =
      build.artifactLifecycle !== 'removed' &&
      pdfPath !== undefined &&
      fs.existsSync(projectFile(projectRoot, pdfPath));
    const why = openHeld(projectRoot, VSCODE_BUILD_ACTOR, {
      ...(isThere ? {} : { buildIds: [build.buildId] }),
      snapshotIds: [build.sourceSnapshotId],
    });
    // Without its text the PDF can still be read.
    if (why && !isThere) throw new Error(why);
    return isThere ? build : (readCurrentState(projectRoot).pdfBuilds.get(build.buildId) ?? build);
  }

  /** Point a panel at an archived build (its PDF, SyncTeX and snapshot) without posting. */
  private setArchivedBuild(entry: ManagedPdfPanel, build: PdfBuildRecord): void {
    const pdfPath = build.artifacts.pdfRelPath
      ? projectFile(entry.projectRoot, build.artifacts.pdfRelPath)
      : undefined;
    if (!pdfPath || build.artifactLifecycle === 'removed' || !fs.existsSync(pdfPath)) {
      throw new Error(
        `The stored ${asShown(entry.projectRoot, build.buildId)} is no longer available.`,
      );
    }
    entry.resolvedSelections?.clear();
    entry.mode = build.buildType;
    entry.pdfPath = pdfPath;
    entry.synctexPath = build.artifacts.synctexRelPath
      ? projectFile(entry.projectRoot, build.artifacts.synctexRelPath)
      : undefined;
    entry.compileRoot = path.resolve(entry.projectRoot, build.compileRootRelPath ?? '.');
    entry.rootTex = build.rootTex;
    entry.shadowDir = undefined;
    entry.pdfBuildHash = build.pdfSha256;
    entry.buildId = build.buildId;
    entry.sourceSnapshotId = build.sourceSnapshotId;
    entry.buildPublishedAt = build.publishedAt;
    entry.shownMode = build.buildType;
    entry.nonFatalError = build.warnings?.join('\n') || undefined;
    const name = asShown(entry.projectRoot, build.buildId);
    entry.panel.title = `${path.basename(build.rootTex, '.tex')} · ${name}`;
    entry.selection?.setDisplayedBuild(build.buildId);
  }

  /**
   * A document's latest Original copy written before that document's latest build was published
   * (an older output folder nothing updates now): the panel opens on that build, and says so
   * (KF D18). A copy written after it (another tool built it) opens as it is.
   */
  private openOnLatestBuild(entry: ManagedPdfPanel, document: string): void {
    try {
      const state = readCurrentState(entry.projectRoot);
      const latestId = state.pdfBuildStreams.get(
        pdfBuildStreamKey(document, entry.mode),
      )?.latestBuildId;
      const build = latestId ? state.pdfBuilds.get(latestId) : undefined;
      if (!build || !entry.pdfPath || build.pdfSha256 === entry.pdfBuildHash) return;
      if (fs.statSync(entry.pdfPath).mtimeMs >= Date.parse(build.publishedAt)) return;
      const copy = toPosix(path.relative(entry.projectRoot, entry.pdfPath));
      this.setArchivedBuild(entry, build);
      entry.nonFatalError = [
        `${copy} is an older copy: showing the latest ${entry.mode === 'proposed' ? 'Proposed PDF' : 'Original'} (${asShown(entry.projectRoot, build.buildId)}).`,
        entry.nonFatalError,
      ]
        .filter(Boolean)
        .join('\n');
    } catch {
      // The copy as it is.
    }
  }

  /** Open Latest: the newest PDF, out of date or not (the banner says so). */
  private async showLatest(entry: ManagedPdfPanel): Promise<void> {
    entry.selection?.openLatest(entry.mode);
    await this.showNewest(entry, 'any');
  }

  private async openBuild(entry: ManagedPdfPanel, buildId: string): Promise<void> {
    const state = readCurrentState(entry.projectRoot);
    const build = state.pdfBuilds.get(buildId);
    if (!build) throw new Error(`Unknown PDF build: ${buildId}`);
    if (state.pdfBuildStreams.get(build.streamKey)?.latestBuildId === buildId) {
      entry.selection?.openLatest(build.buildType);
    } else {
      entry.selection?.openHistorical(build.buildType, buildId);
    }
    await this.displayArchivedBuild(entry, build);
  }

  private async revealArchive(projectRoot: string, buildId?: string): Promise<void> {
    const build = buildId ? readCurrentState(projectRoot).pdfBuilds.get(buildId) : undefined;
    // Every recorded build is kept in palimtex/build/archive/<day>/<build>/ (the render folder
    // holds only the current PDFs).
    const target = build?.artifacts.pdfRelPath
      ? projectFile(projectRoot, build.artifacts.pdfRelPath)
      : path.join(projectRoot, 'palimtex', 'build', 'archive');
    if (!fs.existsSync(target)) {
      void vscode.window.showInformationMessage(
        'PalimTeX has not archived any PDF builds for this project yet.',
      );
      return;
    }
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target));
  }

  /** Clean Up Now in the version history: the shared prompt and notice, in PDF View's words. */
  private async cleanupArchivePrompt(entry: ManagedPdfPanel, actor: EventActor): Promise<void> {
    let cancelled = false;
    let outcome: Awaited<ReturnType<typeof cleanUpArchiveNow>>;
    try {
      outcome = await cleanUpArchiveNow(entry.projectRoot, actor, 'pdf-view');
      cancelled = !outcome;
    } finally {
      if (!cancelled) this.callbacks.onArchiveCleaned?.(entry.projectRoot);
    }
    if (!outcome) return;
    void vscode.window.showInformationMessage(outcome.notice);
    if (outcome.cleaned) await this.postVersionState(entry);
  }

  /**
   * `synctex edit` answers for anchoring, got without blocking (KF D8): a question not answered
   * yet starts SyncTeX and stops the anchoring until the answer is in, then it runs again.
   */
  private readonly synctexEdit = (
    pdfPath: string,
    page: number,
    x: number,
    y: number,
    synctexPath?: string,
  ): SynctexEditMatch | null => {
    const key = JSON.stringify([pdfPath, page, x, y, synctexPath ?? '']);
    if (this.synctexAnswers.has(key)) return this.synctexAnswers.get(key)!;
    let asked = this.synctexAsked.get(key);
    if (!asked) {
      asked = runSynctexEditAsync(pdfPath, page, x, y, synctexPath, PIN_SYNCTEX_TIMEOUT_MS).then(
        (hit) => {
          if (this.synctexAnswers.size > 2000) this.synctexAnswers.clear();
          this.synctexAnswers.set(key, hit);
          this.synctexAsked.delete(key);
        },
      );
      this.synctexAsked.set(key, asked);
    }
    throw new FileNotReadYet(synctexPath ?? pdfPath, asked);
  };
  private readonly synctexAnswers = new Map<string, SynctexEditMatch | null>();
  private readonly synctexAsked = new Map<string, Promise<void>>();

  /** Anchor a selection on the PDF this panel shows (its build, SyncTeX and mode). */
  private anchorSelection(
    entry: ManagedPdfPanel,
    selection: Pick<
      AnchorPdfSelectionOptions,
      | 'page'
      | 'rects'
      | 'selectedText'
      | 'isRegionSelection'
      | 'isPointSelection'
      | 'point'
      | 'nearbyText'
    >,
  ): Promise<AnchorPdfSelectionResult> {
    // Project files and SyncTeX answers come without blocking the host (KF D8).
    return projectFiles(entry.projectRoot).runText((readText) =>
      timeStep('PDF View anchoring', () =>
        anchorPdfSelectionToSource({
          projectRoot: entry.projectRoot,
          compileRoot: entry.compileRoot,
          shadowDir: entry.shadowDir,
          pdfPath: entry.pdfPath,
          synctexPath: entry.synctexPath,
          ...selection,
          pdfBuildHash: entry.pdfBuildHash,
          buildId: entry.buildId,
          sourceSnapshotId: entry.sourceSnapshotId,
          buildPublishedAt: entry.buildPublishedAt,
          isRedlinePdf: entry.mode === 'redline',
          document: this.entryDocument(entry),
          readText,
          synctexEdit: this.synctexEdit,
        }),
      ),
    );
  }

  private registerProjectPanel(entry: ManagedPdfPanel): void {
    const selection = new PdfBuildSelection(coreViewerLeaseClient(entry.projectRoot));
    entry.selection = selection;
    selection.setDisplayedBuild(entry.buildId);
    const leaseTimer = setInterval(() => selection.renewLease(), VIEWER_LEASE_RENEW_MS);
    this.projectPanels.set(entry.projectRoot, entry);
    const msgDisp = this.attachMessageHandler(entry);
    entry.panel.onDidDispose(() => {
      clearInterval(leaseTimer);
      selection.dispose();
      msgDisp.dispose();
      this.projectPanels.delete(entry.projectRoot);
    });
    entry.panel.webview.html = this.buildHtml(entry.panel.webview);
    keepColors(entry.panel);
  }

  /**
   * The comment box's comment is recorded: the draft it was typed in goes, also if the view
   * closes before it hears back (KF D21).
   */
  private commentRecorded(entry: ManagedPdfPanel, requestId: string | undefined): void {
    this.commentDrafts.recorded(this.draftScope(entry), requestId);
  }

  /** The comment box's save is recorded (or failed): its box closes or says why. */
  private commentSaved(
    entry: ManagedPdfPanel,
    requestId: string | undefined,
    error?: string,
  ): void {
    if (requestId === undefined) return;
    const msg: PdfHostToWebviewMessage = {
      type: 'pdf.commentSaved',
      requestId,
      ...(error ? { error } : {}),
    };
    void entry.panel.webview.postMessage(msg);
  }

  private attachMessageHandler(entry: ManagedPdfPanel): vscode.Disposable {
    return entry.panel.webview.onDidReceiveMessage((msg: PdfWebviewToHostMessage) =>
      timeHandler(`PDF View ${msg.type}`, () => this.handleMessage(entry, msg)),
    );
  }

  private async handleMessage(entry: ManagedPdfPanel, msg: PdfWebviewToHostMessage): Promise<void> {
    {
      if (WRITES.has(msg.type) && !entry.readerNotes && mustAskForName(entry.projectRoot))
        await askForName(entry.projectRoot);
      const actor = this.callbacks.resolveAuthor(entry.projectRoot);
      // Save clicked again while the host was busy: recorded once, answered again (KF D8).
      if (msg.type === 'pdf.createComment' && !this.handled.first(msg.requestId)) {
        this.commentSaved(entry, msg.requestId);
        return;
      }
      if (msg.type === 'pdf.draftsChanged') {
        this.commentDrafts.set(msg.scope ?? this.draftScope(entry), msg.drafts);
        return;
      }
      const pictureDone = this.draftPictures.handle(entry.panel.webview, msg, entry.projectRoot);
      if (pictureDone) return pictureDone;
      if (msg.type === 'pdf.ready') this.postDrafts(entry, true);
      if (entry.readerMode && (await this.runReaderTurn(entry, msg))) return;
      try {
        switch (msg.type) {
          case 'pdf.ready':
            if (!entry.standaloneExternal && hasProjectConfig(entry.projectRoot)) {
              this.callbacks.watchProject?.(entry.projectRoot);
            }
            this.postReviewShown(entry);
            if (this.lit.places.length > 0) this.postLit(entry);
            await this.postLoad(entry);
            await this.postVersionState(entry);
            await this.postPendingReveal(entry);
            break;
          case 'pdf.switchMode':
            if (entry.standaloneExternal) break;
            if (msg.mode === 'redline' && !(await this.redlineAvailableNow(entry))) {
              await this.postStateUpdate(entry);
              break;
            }
            await this.showMode(entry, msg.mode);
            break;
          case 'pdf.refresh':
            if (entry.standaloneExternal) {
              await this.postLoad(entry);
            } else {
              // An explicit recompile shows its result, even from a historical view.
              entry.selection?.openLatest(entry.mode);
              await this.runBuildForEntry(entry, entry.mode);
            }
            break;
          case 'pdf.retryBuild':
            if (entry.standaloneExternal) break;
            entry.selection?.openLatest(msg.mode);
            entry.mode = msg.mode;
            await this.runBuildForEntry(entry, msg.mode, { engine: msg.engine });
            break;
          case 'pdf.openBuildLog':
            await this.openBuildLog(entry);
            break;
          case 'pdf.reviewSuggestion': {
            // A mark's Accept and Reject: the sidebar's own actions, for this suggestion and those
            // decided together with it (KF D126).
            const ids = decidedTogether(readCurrentState(entry.projectRoot)).get(
              msg.revisionId,
            ) ?? [msg.revisionId];
            if (msg.action === 'accept') {
              const { keptFiles } = await acceptRevisionsFromView(entry.projectRoot, actor, ids, {
                reason: 'Accepted on its mark in PDF View',
              });
              await this.callbacks.onStateMutated(entry.projectRoot, { resyncDocs: true });
              void tellKeptFiles(entry.projectRoot, actor, keptFiles).then(async (isBack) => {
                if (isBack) {
                  await this.callbacks.onStateMutated(entry.projectRoot, { resyncDocs: true });
                }
              });
            } else {
              for (const id of ids) {
                rejectRevision(entry.projectRoot, actor, id, 'Rejected on its mark in PDF View');
              }
              await this.callbacks.onStateMutated(entry.projectRoot);
            }
            break;
          }
          case 'pdf.openBuild':
            // History needs an initialized store; never create one implicitly (Q7).
            if (!entry.selection || !hasProjectConfig(entry.projectRoot)) break;
            await this.openBuild(entry, msg.buildId);
            break;
          case 'pdf.openLatest':
            if (!entry.selection || !hasProjectConfig(entry.projectRoot)) break;
            await this.showLatest(entry);
            break;
          case 'pdf.pinBuild':
            if (!entry.selection || !hasProjectConfig(entry.projectRoot)) break;
            setPdfBuildPinned(entry.projectRoot, actor, msg.buildId, msg.pinned);
            await this.postVersionState(entry);
            break;
          case 'pdf.openArchiveFolder':
            await this.revealArchive(entry.projectRoot, msg.buildId);
            break;
          case 'pdf.cleanupArchive':
            if (!entry.selection || !hasProjectConfig(entry.projectRoot)) break;
            await this.cleanupArchivePrompt(entry, actor);
            break;
          case 'pdf.redlineAgainst':
            if (!entry.selection || !hasProjectConfig(entry.projectRoot)) break;
            if (!entry.compileRoot || !entry.rootTex) break;
            await this.redlineAgainst(
              entry.projectRoot,
              { compileRoot: entry.compileRoot, rootTex: entry.rootTex },
              msg.against,
              entry,
            );
            break;
          case 'pdf.rebuildVersion':
            if (!entry.selection || !hasProjectConfig(entry.projectRoot)) break;
            await this.rebuildTextVersion(
              entry,
              { snapshotId: msg.snapshotId, ...(msg.date ? { date: msg.date } : {}) },
              msg.checkpointId
                ? this.documentCheckpoints(entry).find(
                    (item) => item.checkpointId === msg.checkpointId,
                  )?.name
                : undefined,
            );
            break;
          case 'pdf.saveBuildAsCheckpoint':
            if (!entry.selection || !hasProjectConfig(entry.projectRoot)) break;
            await this.callbacks.saveBuildAsCheckpoint?.(entry.projectRoot, msg.buildId);
            await this.postVersionState(entry);
            break;
          case 'pdf.makeOriginal':
            // Also on a PDF opened from the Explorer (no History there).
            if (entry.readerMode || !hasProjectConfig(entry.projectRoot)) break;
            try {
              await this.makeOriginal(entry, msg.buildId, actor);
            } finally {
              // The button waits for this, done, cancelled or refused.
              await this.postVersionState(entry);
            }
            break;
          case 'pdf.resolveSelection': {
            entry.resolvedSelections?.clear();
            const anchored = await this.anchorSelection(entry, {
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: msg.isRegionSelection,
            });
            const relPath = anchored.anchor.current.relPath;
            const from = anchored.anchor.current.from;
            const to = anchored.anchor.current.to;
            const uniquelyAnchored =
              anchored.anchor.current.status !== 'ambiguous' &&
              anchored.anchor.current.status !== 'pdf_only' &&
              Boolean(relPath) &&
              from !== undefined &&
              to !== undefined &&
              to > from;
            let rawLatex: string | undefined;
            if (uniquelyAnchored && relPath && from !== undefined && to !== undefined) {
              rawLatex = (await this.sourceText(entry.projectRoot, relPath))?.slice(from, to);
            }
            const selectionToken =
              uniquelyAnchored &&
              rawLatex !== undefined &&
              relPath &&
              from !== undefined &&
              to !== undefined &&
              entry.buildId &&
              entry.sourceSnapshotId &&
              anchored.anchor.current.confidence >= 0.8
                ? randomUUID()
                : undefined;
            if (
              selectionToken &&
              relPath &&
              from !== undefined &&
              to !== undefined &&
              rawLatex !== undefined
            ) {
              entry.resolvedSelections ??= new Map();
              entry.resolvedSelections.clear();
              entry.resolvedSelections.set(selectionToken, {
                anchor: anchored.anchor,
                relPath,
                from,
                to,
                rawLatex,
                buildId: entry.buildId!,
                sourceSnapshotId: entry.sourceSnapshotId!,
              });
            }
            void entry.panel.webview.postMessage({
              type: 'pdf.selectionResolved',
              requestId: msg.requestId,
              status: anchored.anchor.current.status,
              confidence: anchored.anchor.current.confidence,
              ...(anchored.anchor.current.candidateCount !== undefined
                ? { candidateCount: anchored.anchor.current.candidateCount }
                : {}),
              ...(relPath ? { relPath } : {}),
              ...(from !== undefined ? { from } : {}),
              ...(to !== undefined ? { to } : {}),
              ...(rawLatex !== undefined ? { rawLatex } : {}),
              ...(entry.buildId ? { buildId: entry.buildId } : {}),
              ...(entry.sourceSnapshotId ? { sourceSnapshotId: entry.sourceSnapshotId } : {}),
              ...(selectionToken ? { selectionToken } : {}),
            });
            break;
          }
          case 'pdf.proposeReplace': {
            const resolved = entry.resolvedSelections?.get(msg.selectionToken);
            if (
              !resolved ||
              !msg.buildId ||
              !msg.sourceSnapshotId ||
              msg.buildId !== entry.buildId ||
              msg.sourceSnapshotId !== entry.sourceSnapshotId
            ) {
              throw new Error(
                'Displayed PDF build changed after this selection was resolved; re-select and try again.',
              );
            }
            if (resolved.relPath !== msg.relPath || resolved.anchor.current.confidence < 0.8) {
              throw new Error(REPLACE_REFUSALS.build_mismatch(msg));
            }
            const checked = validateAnchoredReplacement(entry.projectRoot, {
              anchor: resolved.anchor,
              anchoredText: resolved.rawLatex,
              build: { buildId: resolved.buildId, sourceSnapshotId: resolved.sourceSnapshotId },
              expectedBuildId: msg.buildId,
              expectedSourceSnapshotId: msg.sourceSnapshotId,
              range: { from: msg.from, to: msg.to },
              expectedOriginal: msg.expectedOriginal,
              replacement: withDollarSigns(msg.replacement, msg.expectedOriginal),
            });
            if (!checked.op) {
              throw new Error(
                REPLACE_REFUSALS[checked.refusal ?? 'invalid_op'](msg, checked.reason),
              );
            }
            proposeRevisions(entry.projectRoot, actor, {
              batchName: `PDF Replace in ${path.basename(msg.relPath)}`,
              origin: 'manual_replace',
              revisions: [
                {
                  sourceOps: [checked.op],
                  explanation: msg.explanation?.trim() || 'Deterministic replacement from PDF View',
                },
              ],
            });
            entry.resolvedSelections?.delete(msg.selectionToken);
            await this.callbacks.onStateMutated(entry.projectRoot);
            this.scheduleProposedAutoRefresh(entry.projectRoot);
            break;
          }
          case 'pdf.reanchorComment': {
            const anchored = await this.anchorSelection(entry, {
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: msg.isRegionSelection,
            });
            reanchorComment(entry.projectRoot, actor, msg.commentId, {
              kind: 'prebuilt',
              anchor: anchored.anchor,
            });
            await this.callbacks.onStateMutated(entry.projectRoot);
            break;
          }
          case 'pdf.createComment': {
            const anchored = await this.anchorSelection(entry, {
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: msg.isRegionSelection,
              isPointSelection: msg.isPointSelection,
              point: msg.point,
              ...(msg.nearbyText ? { nearbyText: msg.nearbyText } : {}),
            });
            try {
              createComment(entry.projectRoot, actor, {
                body: msg.body,
                ...(msg.todo ? { annotationKind: 'todo', todoType: msg.todo.type } : {}),
                anchor: {
                  kind: 'prebuilt',
                  anchor: { ...anchored.anchor, anchorId: 'ANC-PENDING' },
                },
                pictures: this.draftPictures.read(msg.pictures),
              });
            } catch (error) {
              this.commentSaved(entry, msg.requestId, whyRefused(error));
              throw error;
            }
            this.commentRecorded(entry, msg.requestId);
            this.commentSaved(entry, msg.requestId);
            await this.callbacks.onStateMutated(entry.projectRoot);
            break;
          }
          case 'pdf.makeTodo':
            makeTodo(entry.projectRoot, actor, msg.commentId, { todoType: msg.todoType });
            await this.callbacks.onStateMutated(entry.projectRoot);
            break;
          case 'pdf.addCheckpoint':
            // A PDF PalimTeX did not build belongs to no project's versions.
            if (entry.readerMode || !hasProjectConfig(entry.projectRoot)) break;
            await vscode.commands.executeCommand(
              'palimtex.addCheckpointHere',
              vscode.Uri.file(entry.projectRoot),
            );
            break;
          case 'pdf.openSettings':
            await this.callbacks.openSettings?.(entry.projectRoot);
            break;
          case 'pdf.revealCard':
            await this.callbacks.revealInSidebar?.(entry.projectRoot, {
              kind: msg.kind,
              id: msg.id,
              ...(msg.edit ? { edit: true } : {}),
              ...(entry.readerMode ? { pdfNote: true } : {}),
            });
            break;
          case 'pdf.ask': {
            const { anchor } = await this.anchorSelection(entry, {
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: msg.isRegionSelection,
            });
            const { relPath, from, to, status, confidence } = anchor.current;
            const place =
              relPath && from !== undefined && status !== 'ambiguous'
                ? { relPath, from }
                : undefined;
            // Only a match of every word is what was selected. Less is found where the PDF has a
            // suggestion in it, or for a box, which stands for its whole table: as the page has it.
            const inFile =
              place && to !== undefined && confidence === 1
                ? (await this.sourceText(entry.projectRoot, place.relPath))?.slice(from, to)
                : undefined;
            await askAgentAbout(entry.projectRoot, {
              words: msg.selectedText,
              ...(inFile ? { quote: inFile } : {}),
              ...(place ? { place } : {}),
              page: msg.page,
              question: msg.question,
              pictures: this.draftPictures.readThere(msg.pictures),
            });
            break;
          }
          case 'pdf.createHighlight': {
            const anchored = await this.anchorSelection(entry, {
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: false,
            });
            createComment(entry.projectRoot, actor, {
              body: '',
              annotationKind: 'highlight',
              anchor: {
                kind: 'prebuilt',
                anchor: { ...anchored.anchor, anchorId: 'ANC-PENDING' },
              },
            });
            await this.callbacks.onStateMutated(entry.projectRoot);
            break;
          }
          case 'pdf.revealInDoc':
            await this.callbacks.revealInDocumentView(
              entry.projectRoot,
              msg.relPath,
              msg.from,
              msg.to,
              msg.commentId,
              msg.revisionId,
            );
            break;
          case 'pdf.locateSource': {
            if (entry.mode === 'redline') {
              void vscode.window.showInformationMessage(
                'PalimTeX: locate works on the Original and Proposed PDFs; the Redline PDF is compiled from a merged copy of the sources.',
              );
              break;
            }
            const pdfPath = entry.pdfPath;
            const located = pdfPath
              ? await projectFiles(entry.projectRoot).runText((readText) =>
                  locatePdfPointInSource({
                    projectRoot: entry.projectRoot,
                    compileRoot: entry.compileRoot,
                    shadowDir: entry.shadowDir,
                    pdfPath,
                    synctexPath: entry.synctexPath,
                    page: msg.page,
                    x: msg.point.x,
                    y: msg.point.y,
                    readText,
                    synctexEdit: this.synctexEdit,
                  }),
                )
              : null;
            if (!located) {
              void vscode.window.showInformationMessage(
                'PalimTeX: no source position for this spot (the PDF has no SyncTeX data, or the spot is not typeset text).',
              );
              break;
            }
            if (msg.target === 'source') {
              await this.callbacks.jumpToSourceOffset(
                entry.projectRoot,
                located.relPath,
                located.offset,
              );
            } else {
              await this.callbacks.revealInDocumentView(
                entry.projectRoot,
                located.relPath,
                located.offset,
                located.offset,
              );
            }
            break;
          }
          case 'pdf.importAnnotations':
            await this.importAnnotationsPrompt(entry.projectRoot, entry.pdfPath);
            break;
          case 'pdf.dictate':
            await startDictation();
            break;
          case 'pdf.find':
            await vscode.commands.executeCommand('editor.action.webvieweditor.showFind');
            break;
          case 'pdf.openExternal':
            if (entry.pdfPath && fs.existsSync(entry.pdfPath)) {
              await vscode.env.openExternal(vscode.Uri.file(entry.pdfPath));
            }
            break;
        }
      } catch (err) {
        const why = asShown(entry.projectRoot, `PalimTeX PDF View: ${whyRefused(err)}`);
        // The comment box stays open with its words.
        if (nameTaken(err) && msg.type !== 'pdf.createComment') {
          void offerAnotherName(entry.projectRoot, why, () => this.handleMessage(entry, msg));
        } else void vscode.window.showErrorMessage(why);
      }
    }
  }

  async openRenderedPdf(projectRoot: string, result: RenderPdfResult): Promise<void> {
    this.buildManager.setLatestResult(result, projectRoot);
    const entry = this.projectPanels.get(projectRoot);
    if (!entry) {
      this.createProjectPanel(projectRoot, result);
      return;
    }

    this.ensureResourceRoots(entry, result.pdfPath);
    entry.panel.reveal(vscode.ViewColumn.Active, false);
    entry.selection?.openLatest(result.mode);
    await this.applyRenderResultToEntry(entry, result);
  }

  /**
   * PalimTeX: Make the Proposed PDF the Original, on the project's PDF View in front. False when
   * none is in front or it does not show a Proposed PDF PalimTeX recorded (said to the person).
   */
  async makeOriginalInFront(projectRoot: string): Promise<boolean> {
    const entry = this.panelInFront(projectRoot);
    if (!entry || entry.mode !== 'proposed' || !entry.buildId) {
      void vscode.window.showInformationMessage(
        'PalimTeX: show a Proposed PDF in PDF View first: Make Original accepts the suggestions it shows and makes it the Original.',
      );
      return false;
    }
    try {
      await this.makeOriginal(
        entry,
        entry.buildId,
        this.callbacks.resolveAuthor(entry.projectRoot),
      );
    } catch (err) {
      void vscode.window.showErrorMessage(
        asShown(entry.projectRoot, `PalimTeX PDF View: ${whyRefused(err)}`),
      );
    } finally {
      await this.postVersionState(entry);
    }
    return true;
  }

  /**
   * Make Original… on the Proposed PDF on screen: ask first, naming the suggestions it shows; save
   * their unsaved files; then core accepts them and records that same PDF as the document's newest
   * Original, shown here as a compile's result would be. When the files it read are no longer what
   * it was built from, the Original is compiled instead, saying why. Refusals (out of date, no
   * suggestion, an agent) come from core, with nothing accepted.
   */
  private async makeOriginal(
    entry: ManagedPdfPanel,
    buildId: string,
    actor: EventActor,
  ): Promise<void> {
    // Another build came on screen since the click.
    if (entry.buildId !== buildId || entry.mode !== 'proposed') return;
    const root = entry.projectRoot;
    // Refused before asking (out of date, no suggestion, gone): core says why.
    const suggestions = await projectFiles(root).run((readFile) =>
      checkMakeOriginal(root, buildId, { readFile }),
    );
    const document = this.entryDocument(entry) ?? path.basename(entry.rootTex ?? 'the document');
    const list = suggestions
      .map(
        (revision) =>
          `${revision.revisionId}: ${[...new Set(revision.sourceOps.map((op) => toPosix(op.relPath)))].join(', ')}`,
      )
      .join('\n');
    const choice = await vscode.window.showWarningMessage(
      `Accept the ${plural(suggestions.length, 'suggestion')} in this Proposed PDF of ${document}?`,
      {
        modal: true,
        detail: `Your .tex files change to match it, and this PDF becomes the newest Original. Comments stay as they are.\n\n${asShown(root, list)}`,
      },
      MAKE_ORIGINAL,
    );
    if (choice !== MAKE_ORIGINAL) return;
    const ids = suggestions.map((revision) => revision.revisionId);
    await saveFilesOfSuggestions(root, ids);
    // The check before accepting reads what PDF View's banner reads; it may wait for a file, and
    // nothing is accepted before it is done.
    const result = await projectFiles(root).run((readFile) =>
      asOwnDoing(root, () =>
        makeProposedPdfOriginal(root, actor, buildId, { readFile, withoutCleanup: true }),
      ),
    );
    await this.callbacks.onStateMutated(root, { resyncDocs: true });
    const accepted = plural(result.acceptedRevisionIds.length, 'suggestion');
    const applied = result.alreadyAppliedRevisionIds;
    const appliedNote =
      applied.length > 0
        ? ` ${asShown(root, applied.join(', '))} ${applied.length === 1 ? 'was' : 'were'} already in the file and not accepted: close ${applied.length === 1 ? 'it' : 'them'} on ${applied.length === 1 ? 'its card' : 'their cards'}.`
        : '';
    if (result.render) {
      void cleanUpAfterRender(root, result.render, actor);
      this.buildManager.setLatestResult(result.render, root);
      this.ensureResourceRoots(entry, result.render.pdfPath);
      entry.selection?.openLatest('canonical');
      await this.applyRenderResultToEntry(entry, result.render);
      void vscode.window.showInformationMessage(
        `PalimTeX: accepted ${accepted}. This PDF is now the Original of ${document}; nothing was compiled.${appliedNote}`,
      );
      return;
    }
    void vscode.window.showWarningMessage(
      `PalimTeX: accepted ${accepted}, but ${result.compileNeeded ?? 'the files are not what the Proposed PDF was built from.'} Compiling the Original instead.${appliedNote}`,
    );
    entry.selection?.openLatest('canonical');
    entry.mode = 'canonical';
    await this.runBuildForEntry(entry, 'canonical');
  }

  /** The project's PDF View panel, opened on a render's PDF. */
  private createProjectPanel(
    projectRoot: string,
    result: RenderPdfResult,
    show: { viewColumn: vscode.ViewColumn; preserveFocus: boolean } = {
      viewColumn: vscode.ViewColumn.Active,
      preserveFocus: false,
    },
  ): ManagedPdfPanel {
    const panel = vscode.window.createWebviewPanel(
      'palimtex.pdfPanel',
      result.pdfPath ? `PDF: ${path.basename(result.pdfPath)}` : 'PalimTeX PDF View',
      show,
      {
        enableScripts: true,
        enableFindWidget: true,
        retainContextWhenHidden: true,
        localResourceRoots: this.getWebviewResourceRoots(projectRoot, result.pdfPath),
      },
    );
    const entry: ManagedPdfPanel = {
      panel,
      projectRoot,
      mode: result.mode,
      compileRoot: result.compileRoot,
      rootTex: result.rootTex,
      shadowDir: result.shadowDir,
      pdfPath: result.pdfPath,
      synctexPath: result.synctexPath,
      pdfBuildHash: result.pdfBuildHash,
      buildId: result.buildId,
      sourceSnapshotId: result.sourceSnapshotId,
      buildPublishedAt: result.buildId
        ? readCurrentState(projectRoot).pdfBuilds.get(result.buildId)?.publishedAt
        : undefined,
      nonFatalError: result.hasWarnings ? result.warningsSummary : undefined,
      ...(result.pdfPath ? { shownMode: result.mode } : {}),
    };
    this.registerProjectPanel(entry);
    return entry;
  }

  /** The project's PDF View panel, opened on a recorded build. */
  private createProjectPanelOnBuild(
    projectRoot: string,
    build: PdfBuildRecord,
    show: { viewColumn: vscode.ViewColumn; preserveFocus: boolean },
  ): ManagedPdfPanel {
    const pdfPath = build.artifacts.pdfRelPath
      ? projectFile(projectRoot, build.artifacts.pdfRelPath)
      : undefined;
    const panel = vscode.window.createWebviewPanel('palimtex.pdfPanel', 'PalimTeX PDF View', show, {
      enableScripts: true,
      enableFindWidget: true,
      retainContextWhenHidden: true,
      localResourceRoots: this.getWebviewResourceRoots(projectRoot, pdfPath),
    });
    const entry: ManagedPdfPanel = { panel, projectRoot, mode: build.buildType };
    this.setArchivedBuild(entry, build);
    this.registerProjectPanel(entry);
    return entry;
  }

  /**
   * The project's PDF View on `mode`: the PDF built this session, else the one on screen, else
   * the latest recorded build of the project's document; a PDF is built only when there is none
   * (showing a comment in the PDF never rebuilds it, KF D8).
   */
  async openOrCompileProjectPdf(
    projectRoot: string,
    mode: PdfMode = 'proposed',
  ): Promise<ManagedPdfPanel | undefined> {
    let entry = this.projectPanels.get(projectRoot);
    const cached = this.buildManager.getLatestResult(projectRoot, mode);
    if (cached && cached.ok && cached.pdfPath && fs.existsSync(cached.pdfPath)) {
      await this.openRenderedPdf(projectRoot, cached);
      return this.projectPanels.get(projectRoot);
    }
    if (entry && entry.mode === mode && entry.pdfPath && fs.existsSync(entry.pdfPath)) {
      entry.panel.reveal(vscode.ViewColumn.Active, false);
      return entry;
    }
    const recorded = this.latestRecordedBuild(projectRoot, mode);
    if (!entry) {
      const panel = vscode.window.createWebviewPanel(
        'palimtex.pdfPanel',
        'PalimTeX PDF View',
        { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
        {
          enableScripts: true,
          enableFindWidget: true,
          retainContextWhenHidden: true,
          localResourceRoots: this.getWebviewResourceRoots(projectRoot),
        },
      );
      entry = { panel, projectRoot, mode };
      this.registerProjectPanel(entry);
    } else {
      entry.panel.reveal(vscode.ViewColumn.Active, false);
      entry.selection?.openLatest(mode);
    }
    if (recorded) {
      this.ensureResourceRoots(entry, projectFile(projectRoot, recorded.artifacts.pdfRelPath!));
      entry.selection?.openLatest(mode);
      await this.displayArchivedBuild(entry, recorded);
    } else {
      await this.runBuildForEntry(entry, mode);
    }
    return entry;
  }

  /**
   * The latest recorded `mode` build of a document (default: the project's first) whose PDF is
   * there.
   */
  private latestRecordedBuild(
    projectRoot: string,
    mode: PdfMode,
    document?: string,
  ): PdfBuildRecord | undefined {
    if (!hasProjectConfig(projectRoot)) return undefined;
    try {
      const rootTex = document ?? readProjectConfig(projectRoot)?.rootTex;
      if (!rootTex) return undefined;
      return listPdfBuildSummaries(projectRoot, { buildType: mode, rootTex }).find(
        (row) => row.isLatestForStream && row.artifactAvailability === 'available',
      )?.build;
    } catch {
      return undefined;
    }
  }

  /**
   * One document's PDF, at a place in its source when given: the PDF on screen when it is that
   * document's, else its latest recorded Proposed PDF. False when it has none to show.
   */
  async showDocumentPdf(
    projectRoot: string,
    document: string,
    relPath: string,
    offset?: number,
  ): Promise<boolean> {
    let entry = this.projectPanels.get(projectRoot);
    const onScreen =
      entry?.pdfPath && fs.existsSync(entry.pdfPath) && this.entryDocument(entry) === document;
    if (entry && onScreen) {
      entry.panel.reveal(vscode.ViewColumn.Active, false);
    } else {
      const build = this.latestRecordedBuild(projectRoot, 'proposed', document);
      if (!build) return false;
      if (entry) {
        entry.panel.reveal(vscode.ViewColumn.Active, false);
        this.ensureResourceRoots(entry, projectFile(projectRoot, build.artifacts.pdfRelPath!));
        entry.selection?.openLatest('proposed');
        await this.displayArchivedBuild(entry, build);
      } else {
        entry = this.createProjectPanelOnBuild(projectRoot, build, {
          viewColumn: vscode.ViewColumn.Active,
          preserveFocus: false,
        });
      }
    }
    if (offset !== undefined) this.scrollToSource(entry, relPath, offset);
    return true;
  }

  /**
   * `document`'s Proposed PDF as its suggestions are now, compiled if need be, at the page being
   * read when one of the document's PDFs is on screen; false when there is none to show it from.
   */
  async showProposed(projectRoot: string, document: string): Promise<boolean> {
    if (!(await this.showDocumentPdf(projectRoot, document, document))) return false;
    const entry = this.projectPanels.get(projectRoot)!;
    entry.selection?.openLatest('proposed');
    const latest = this.latestRecordedBuild(projectRoot, 'proposed', document);
    if (!latest || !(await this.isCurrentBuild(projectRoot, latest.buildId))) {
      entry.mode = 'proposed';
      await this.runBuildForEntry(entry, 'proposed');
    } else if (entry.mode !== 'proposed' || entry.buildId !== latest.buildId) {
      this.ensureResourceRoots(entry, projectFile(projectRoot, latest.artifacts.pdfRelPath!));
      await this.displayArchivedBuild(entry, latest);
    }
    return true;
  }

  async showSourceOffsetInPdf(
    projectRoot: string,
    relPath: string,
    offset: number,
    commentId?: string,
    revisionId?: string,
  ): Promise<void> {
    const entry = await this.openOrCompileProjectPdf(projectRoot, 'proposed');
    if (entry) this.scrollToSource(entry, relPath, offset, commentId, revisionId);
  }

  /** Scroll a panel's PDF to a place in the source (SyncTeX); nothing when it has none there. */
  private scrollToSource(
    entry: ManagedPdfPanel,
    relPath: string,
    offset: number,
    commentId?: string,
    revisionId?: string,
  ): void {
    if (!entry.pdfPath || !fs.existsSync(entry.pdfPath)) return;
    const { projectRoot } = entry;
    const resolved = resolveSourceOffsetsToPdfBoxes({
      projectRoot,
      compileRoot: entry.compileRoot,
      shadowDir: entry.shadowDir,
      pdfPath: entry.pdfPath,
      synctexPath: entry.synctexPath,
      relPath,
      offset,
    });
    if (resolved) {
      void entry.panel.webview.postMessage({
        type: 'pdf.scrollTo',
        page: resolved.page,
        rects: resolved.rects,
        ...(commentId ? { commentId } : {}),
        ...(revisionId ? { revisionId } : {}),
      });
    }
  }

  /**
   * Add To-do from VS Code's menu or the palette: the active PDF View opens its comment box on
   * the last selection with the To-do switch on. False when no PDF View is active.
   */
  composeTodoInActive(todoType?: string): boolean {
    const active = [...this.projectPanels.values(), ...this.customPanels].find(
      (entry) => entry.panel.active,
    );
    if (!active) return false;
    void active.panel.webview.postMessage({ type: 'pdf.composeTodo', todoType });
    return true;
  }

  /**
   * The project's PDF View that is VS Code's active editor (the editor group focused last; a
   * click in the sidebar leaves it so), not a reader-mode PDF, whose notes are not the project's.
   */
  private panelInFront(projectRoot: string): ManagedPdfPanel | undefined {
    const root = path.resolve(projectRoot);
    return [...this.customPanels, ...this.projectPanels.values()].find(
      (entry) =>
        entry.panel.active && !entry.readerMode && path.resolve(entry.projectRoot) === root,
    );
  }

  /** Whether one of the project's PDF Views is in front (KF D30). */
  isInFront(projectRoot: string): boolean {
    return Boolean(this.panelInFront(projectRoot));
  }

  /** The document (root `.tex`) of the project's PDF View in front, when known (Send to Agent). */
  documentInFront(projectRoot: string): string | undefined {
    const entry = this.panelInFront(projectRoot);
    return entry ? this.entryDocument(entry) : undefined;
  }

  /**
   * Show a comment, or a pending suggestion, in the PDF View in front, at the pin that view draws
   * for it (clicking its sidebar card, KF D30, D58). False when no PDF View of the project is in
   * front or it draws no pin for it (settled, not in that document, or not placed on that build).
   */
  async revealInFront(
    projectRoot: string,
    card: { commentId: string } | { revisionId: string; from?: number },
  ): Promise<boolean> {
    const entry = this.panelInFront(projectRoot);
    if (!entry) return false;
    const { overlays } = await this.pinsAndModes(entry, undefined, { recordOlderComments: false });
    const pins = overlays.filter((candidate) => {
      if (candidate.unmarked) return false;
      return 'revisionId' in card
        ? candidate.id === card.revisionId && candidate.kind === 'revision'
        : candidate.id === card.commentId && candidate.kind !== 'revision';
    });
    // Of a suggestion with several changes, the one asked for.
    const pin = pins.find((one) => 'from' in card && one.from === card.from) ?? pins[0];
    if (!pin) return false;
    const { page, rects, id } = pin;
    this.postReveal(entry, {
      page,
      rects,
      ...('revisionId' in card ? { revisionId: id } : { commentId: id }),
    });
    return true;
  }

  /**
   * Show a PDF comment where it was made (clicking its sidebar card): its own PDF at its page
   * and box when that file is there, else the project PDF (by its source span, or its page).
   */
  async revealCommentInPdf(
    projectRoot: string,
    target: { pdfPath?: string; page: number; rects: PdfRect[]; relPath?: string; from?: number },
    commentId?: string,
  ): Promise<void> {
    const reveal: PendingPdfReveal = { page: target.page, rects: target.rects, commentId };
    if (target.pdfPath && fs.existsSync(target.pdfPath)) {
      const wanted = path.resolve(target.pdfPath);
      const open = [...this.customPanels, ...this.projectPanels.values()].find(
        (entry) => entry.pdfPath && path.resolve(entry.pdfPath) === wanted,
      );
      if (open) {
        open.panel.reveal(open.panel.viewColumn ?? vscode.ViewColumn.Active, false);
        this.postReveal(open, reveal);
        return;
      }
      this.pendingReveals.set(wanted, reveal);
      await vscode.commands.executeCommand(
        'vscode.openWith',
        vscode.Uri.file(wanted),
        'palimtex.pdfView',
      );
      return;
    }
    if (target.relPath && target.from !== undefined) {
      await this.showSourceOffsetInPdf(projectRoot, target.relPath, target.from, commentId);
      return;
    }
    const entry = await this.openOrCompileProjectPdf(projectRoot, 'proposed');
    if (entry) this.postReveal(entry, reveal);
  }

  private postReveal(entry: ManagedPdfPanel, reveal: PendingPdfReveal): void {
    void entry.panel.webview.postMessage({
      type: 'pdf.scrollTo',
      page: reveal.page,
      rects: reveal.rects,
      ...(reveal.commentId ? { commentId: reveal.commentId } : {}),
      ...(reveal.revisionId ? { revisionId: reveal.revisionId } : {}),
    });
  }

  /** A view opened to show a comment scrolls there once it has its PDF. */
  private async postPendingReveal(entry: ManagedPdfPanel): Promise<void> {
    const key = entry.pdfPath ? path.resolve(entry.pdfPath) : undefined;
    const reveal = key ? this.pendingReveals.get(key) : undefined;
    if (!key || !reveal) return;
    this.pendingReveals.delete(key);
    this.postReveal(entry, reveal);
  }

  async importAnnotationsPrompt(projectRoot: string, defaultPdfPath?: string): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      defaultUri: defaultPdfPath ? vscode.Uri.file(defaultPdfPath) : vscode.Uri.file(projectRoot),
      filters: { PDF: ['pdf'] },
      openLabel: 'Import PDF Annotations',
    });
    const pdfUri = picked?.[0];
    if (!pdfUri) return;

    const actor = this.callbacks.resolveAuthor(projectRoot);
    const res = await importExternalPdfAnnotations(projectRoot, actor, {
      pdfPath: pdfUri.fsPath,
    });
    await this.callbacks.onStateMutated(projectRoot);
    void vscode.window.showInformationMessage(
      `PalimTeX imported ${res.imported.length} annotation(s) from ${path.basename(res.pdfPath)} (${res.skippedDuplicates} duplicate(s) skipped; ${res.anchoredToSource} source-anchored, ${res.ambiguous} ambiguous, ${res.pdfOnly} PDF-only).`,
    );
  }

  /** Every PDF View of the project shown again, everything worked out anew. */
  broadcastState(projectRoot: string): Promise<void> {
    const files = projectFiles(projectRoot);
    return this.applyUpdate({
      projectRoot,
      state: this.readStateSafe(projectRoot),
      events: [],
      full: true,
      changes: { comments: true, revisions: true, builds: true, checkpoints: true, other: true },
      resyncDocs: false,
      requested: true,
      files,
    });
  }

  /**
   * One update of the project's PDF Views (KF D8): pins every time; the version state only when
   * builds or checkpoints changed (a suggestion only re-checks whether the shown PDF still
   * matches them); the Redline copies and leaving an obsolete Redline only for suggestions.
   */
  async applyUpdate(update: ProjectUpdate): Promise<void> {
    const { projectRoot, state, changes, full, look } = update;
    if (look) return this.applyLook(update);
    if ((full || changes.revisions) && hasProjectConfig(projectRoot)) {
      try {
        // A document's Proposed and Redline copies go once none of its suggestions is pending.
        timeStep('tidying Proposed and Redline copies', () =>
          pruneStaleRenderedCopies(projectRoot),
        );
      } catch {
        // Tidying the render folder never blocks review updates.
      }
    }
    const work: Promise<void>[] = [];
    for (const entry of [...this.projectPanels.values(), ...this.customPanels]) {
      if (entry.projectRoot !== projectRoot) continue;
      // A new build of the document on screen, from anywhere (the CLI, an agent): shown (KF D18).
      const published = this.publishedBuildToFollow(entry, state, update.events);
      if (published) {
        work.push(this.followPublishedBuild(entry, published));
        continue;
      }
      work.push(this.postStateUpdate(entry, state));
      if (entry.readerMode) continue;
      // A PDF opened from the Explorer too: its status keeps Make Original… current.
      if (full || changes.builds || changes.checkpoints) {
        work.push(this.postVersionState(entry));
      } else if (changes.revisions) {
        work.push(this.noteSuggestionsChanged(entry, state));
      }
      if (!entry.selection) continue;
      if (full || changes.revisions) work.push(this.leaveObsoleteRedline(entry, state));
    }
    if (update.events.length > 0) {
      this.scheduleProposedAutoRefresh(projectRoot, update.events);
      this.noteAgentChanges(projectRoot, update.events);
    }
    await Promise.all(work);
  }

  /**
   * What a look at the files found (KF D130): the pins first, then History and whether the PDF
   * shows the text as it is now. No PDF is opened, built or cleared away for it.
   */
  private async applyLook({ projectRoot, state, look, resyncDocs }: ProjectUpdate): Promise<void> {
    const entries = [...this.projectPanels.values(), ...this.customPanels].filter(
      (entry) => entry.projectRoot === projectRoot,
    );
    const work = entries.flatMap((entry) => [
      ...(look === 'history' || resyncDocs
        ? [this.post(entry, () => this.buildStateUpdatePayload(entry, state, true))]
        : []),
      ...(look === 'texts' && !entry.readerMode
        ? [this.post(entry, () => this.buildVersionState(entry, true))]
        : []),
    ]);
    await Promise.all(work);
  }

  private showAgentChangesSetting(): ShowAgentChanges {
    const value = vscode.workspace
      .getConfiguration('palimtex')
      .get<string>('showAgentChanges', 'open');
    return value === 'notify' || value === 'off' ? value : 'open';
  }

  /**
   * An agent's suggestions landed (KF D22): once it has gone quiet for a moment, PDF View shows
   * the Proposed PDF with each change marked (`palimtex.showAgentChanges`: open, the default;
   * notify; off). Only agents' suggestions count: a person's own Suggesting edits never build.
   */
  private noteAgentChanges(projectRoot: string, events: readonly PalimtexEvent[]): void {
    const proposed = events.filter(
      // One that came with a merged PalimTeX folder is not news.
      (event) =>
        event.type === 'revision.proposed' && event.actor.kind === 'agent' && !event.origin,
    );
    if (proposed.length === 0 || this.showAgentChangesSetting() === 'off') return;
    const waiting = this.agentChanges.get(projectRoot) ?? { ids: new Set(), agents: new Set() };
    for (const event of proposed) {
      const id = (event.payload.revision as { revisionId?: unknown } | undefined)?.revisionId;
      if (typeof id === 'string') waiting.ids.add(id);
      waiting.agents.add(event.actor.name);
    }
    clearTimeout(waiting.timer);
    waiting.timer = setTimeout(() => {
      this.agentChanges.delete(projectRoot);
      void this.showAgentChanges(projectRoot, waiting.ids, waiting.agents).catch(
        (error: unknown) => {
          palimtexOutputChannel().appendLine(
            `PalimTeX could not show the agent's changes: ${errorMessage(error)}`,
          );
        },
      );
    }, this.agentSettleMs);
    this.agentChanges.set(projectRoot, waiting);
  }

  /** The agent's suggestions still pending: shown in PDF View, or offered first (`notify`). */
  private async showAgentChanges(
    projectRoot: string,
    ids: ReadonlySet<string>,
    agents: ReadonlySet<string>,
  ): Promise<void> {
    const state = this.readStateSafe(projectRoot);
    const pending = [...ids]
      .map((id) => state.revisions.get(id))
      .filter((revision): revision is Revision => isProposedRevision(revision));
    const document = this.agentChangesDocument(projectRoot, pending);
    if (!document) return;
    const setting = this.showAgentChangesSetting();
    if (setting === 'off') return;
    if (setting === 'notify') {
      const answer = await vscode.window.showInformationMessage(
        `PalimTeX: ${[...agents].join(', ')} proposed ${plural(pending.length, 'change')} to ${document.relPath}.`,
        SHOW_IN_PDF,
      );
      if (answer !== SHOW_IN_PDF) return;
    }
    await this.openAgentChanges(projectRoot, document);
  }

  /** The document the changes are shown in: the one PDF View shows, else the first one changed. */
  private agentChangesDocument(
    projectRoot: string,
    revisions: readonly Revision[],
  ): { compileRoot: string; rootTex: string; relPath: string } | undefined {
    const documents = [];
    for (const relPath of new Set(revisions.flatMap((r) => r.sourceOps.map((op) => op.relPath)))) {
      const found = findRootTexForFile(projectRoot, path.resolve(projectRoot, relPath));
      if (found) documents.push(found);
    }
    const entry = this.projectPanels.get(projectRoot);
    const shown = entry ? this.streamRootTex(entry) : undefined;
    return documents.find((doc) => doc.relPath === shown) ?? documents[0];
  }

  /**
   * The Proposed PDF of `document` beside the editor, without taking focus, with every change
   * marked (KF D22): a recorded Proposed build that matches the suggestions and files now (the
   * agent's own render, KF D23), else one build. Never prompts: with an untrusted workspace it
   * says so in the PalimTeX output.
   */
  private async openAgentChanges(
    projectRoot: string,
    document: { compileRoot: string; rootTex: string; relPath: string },
  ): Promise<void> {
    if (!hasProjectConfig(projectRoot)) return;
    const cfg = resolveCompileConfig(vscode.workspace);
    if (!cfg.allowed) {
      palimtexOutputChannel().appendLine(
        `An agent proposed changes to ${document.relPath}; PDF View does not build them: ${cfg.reason ?? 'the workspace is not trusted'}.`,
      );
      return;
    }
    const ready = await this.matchingProposedBuild(projectRoot, document.relPath);
    // The project's PDF View, else a PDF View opened from the Explorer on the document's Proposed
    // copy (KF D46): it turns to the new Proposed PDF, so no second view opens.
    const entry =
      this.projectPanels.get(projectRoot) ??
      [...this.customPanels].find(
        (panel) =>
          panel.projectRoot === projectRoot &&
          panel.mode === 'proposed' &&
          panel.followDocument === document.relPath,
      );
    if (entry) {
      entry.panel.reveal(undefined, true);
      entry.selection?.openLatest('proposed');
      if (ready) {
        await this.displayArchivedBuild(entry, ready);
        return;
      }
      entry.mode = 'proposed';
      entry.compileRoot = document.compileRoot;
      entry.rootTex = document.rootTex;
      await this.runBuildForEntry(entry, 'proposed');
      return;
    }
    if (ready) {
      this.createProjectPanelOnBuild(projectRoot, ready, AGENT_CHANGES_SHOWN);
      return;
    }
    const result = await this.buildDocument(
      projectRoot,
      document,
      'proposed',
      "to show the agent's changes",
    );
    if (result) this.createProjectPanel(projectRoot, result, AGENT_CHANGES_SHOWN);
  }

  /**
   * Build `document`'s PDF in `mode` with no PDF View on it (the same notification, steps and
   * Cancel as Render PDF), saying `purpose`. Undefined when it failed (said, with Open Log),
   * stopped or was cancelled.
   */
  private async buildDocument(
    projectRoot: string,
    document: { compileRoot: string; rootTex: string; relPath: string },
    mode: 'canonical' | 'proposed',
    purpose: string,
  ): Promise<RenderPdfResult | undefined> {
    const cfg = resolveCompileConfig(vscode.workspace);
    const label = `the ${MODE_LABEL[mode]} PDF of ${document.relPath}`;
    let result: RenderPdfResult;
    try {
      result = await withRenderProgress(
        `PalimTeX: Building ${label} ${purpose}...`,
        ({ signal, onProgress }) =>
          this.buildManager.runImmediate(projectRoot, {
            mode,
            compileRoot: document.compileRoot,
            rootTex: document.rootTex,
            allowShellEscape: cfg.allowShellEscape,
            ...(cfg.customCommand ? { customCommand: cfg.customCommand } : {}),
            signal,
            onProgress,
          }),
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `PalimTeX could not build ${label}: ${errorMessage(error)}`,
      );
      return undefined;
    }
    if (result.cancelled) return undefined;
    if (!result.ok || !result.pdfPath) {
      const error = firstLatexError(result.latexErrors);
      const where = error?.file ? `${error.file}${error.line ? `:${error.line}` : ''}: ` : '';
      const answer = await vscode.window.showErrorMessage(
        `PalimTeX could not build ${label} ${purpose}${error ? `: ${where}${error.message}` : '.'}`,
        'Open Log',
      );
      if (answer === 'Open Log') palimtexOutputChannel().show(true);
      return undefined;
    }
    return result;
  }

  /**
   * Send to Agent's Accept and Send made `document`'s Proposed PDF its Original (KF D45): the
   * project's PDF View on that document shows it, as Make Original does. A PDF View opened from
   * the Explorer on its latest copy follows it as it follows any new build (KF D18).
   */
  async showOriginal(
    projectRoot: string,
    document: string,
    render: RenderPdfResult,
  ): Promise<void> {
    this.buildManager.setLatestResult(render, projectRoot);
    const entry = this.projectPanels.get(projectRoot);
    if (!entry || this.streamRootTex(entry) !== document) return;
    this.ensureResourceRoots(entry, render.pdfPath);
    entry.selection?.openLatest('canonical');
    await this.applyRenderResultToEntry(entry, render);
  }

  /**
   * Send to Agent's Accept and Send accepted `document`'s suggestions (KF D45): its Original is
   * compiled, in the project's PDF View when it shows that document, else in the background with
   * Render PDF's notification. A failure is said; nothing is undone.
   */
  async compileOriginal(projectRoot: string, document: string): Promise<void> {
    const entry = this.projectPanels.get(projectRoot);
    if (entry && this.streamRootTex(entry) === document) {
      entry.selection?.openLatest('canonical');
      entry.mode = 'canonical';
      await this.runBuildForEntry(entry, 'canonical');
      return;
    }
    const cfg = resolveCompileConfig(vscode.workspace);
    if (!cfg.allowed) {
      palimtexOutputChannel().appendLine(
        `The suggestions of ${document} were accepted; the Original was not compiled: ${cfg.reason ?? 'the workspace is not trusted'}.`,
      );
      return;
    }
    const found = findRootTexForFile(projectRoot, projectFile(projectRoot, document));
    if (!found) return;
    const result = await this.buildDocument(
      projectRoot,
      found,
      'canonical',
      'with the accepted suggestions',
    );
    if (result) this.buildManager.setLatestResult(result, projectRoot);
  }

  /** The latest recorded Proposed build of `document` when it matches the suggestions and files now. */
  private async matchingProposedBuild(
    projectRoot: string,
    document: string,
  ): Promise<PdfBuildRecord | undefined> {
    const state = this.readStateSafe(projectRoot);
    const latestId = state.pdfBuildStreams.get(
      pdfBuildStreamKey(document, 'proposed'),
    )?.latestBuildId;
    return latestId && (await this.isCurrentBuild(projectRoot, latestId))
      ? state.pdfBuilds.get(latestId)
      : undefined;
  }

  /** Whether a recorded build's PDF is there and shows the files and suggestions as they are. */
  private async isCurrentBuild(projectRoot: string, buildId: string): Promise<boolean> {
    try {
      const status = await projectFiles(projectRoot).run((readFile) =>
        getPdfBuildStatus(projectRoot, buildId, { readFile }),
      );
      return (
        status.matchesCurrentProposal &&
        status.matchesCurrentSource &&
        status.artifactAvailability === 'available'
      );
    } catch {
      return false;
    }
  }

  /**
   * The newly published build a panel should show instead of its PDF (KF D18): the latest build of
   * the document and mode on screen, when the panel follows the latest (no older build opened from
   * History), the events published a build of that stream, and PDF View is not building it itself
   * (its own build is shown when it ends). A PDF opened from the Explorer follows only when it is
   * a document's latest Original copy (`followDocument`); a reader-mode PDF never does.
   */
  private publishedBuildToFollow(
    entry: ManagedPdfPanel,
    state: ProjectedState,
    events: readonly PalimtexEvent[],
  ): PdfBuildRecord | undefined {
    if (entry.readerMode || entry.ownBuild === entry.mode) return undefined;
    if (!(entry.selection?.followsLatest(entry.mode) ?? true)) return undefined;
    const document = entry.selection ? this.streamRootTex(entry) : entry.followDocument;
    if (!document) return undefined;
    const streamKey = pdfBuildStreamKey(document, entry.mode);
    const published = events.some(
      (event) =>
        event.type === 'pdf.build_published' &&
        (event.payload.build as { streamKey?: unknown } | undefined)?.streamKey === streamKey,
    );
    if (!published) return undefined;
    const latestId = state.pdfBuildStreams.get(streamKey)?.latestBuildId;
    if (!latestId || latestId === entry.buildId) return undefined;
    const build = state.pdfBuilds.get(latestId);
    return build && build.artifactLifecycle !== 'removed' && build.artifacts.pdfRelPath
      ? build
      : undefined;
  }

  /** Show a newly published build where the reader is (the webview keeps the page, P4). */
  private async followPublishedBuild(entry: ManagedPdfPanel, build: PdfBuildRecord): Promise<void> {
    try {
      await this.displayArchivedBuild(entry, build);
    } catch (error) {
      palimtexOutputChannel().appendLine(
        `PDF View could not show ${build.buildId}: ${errorMessage(error)}`,
      );
      await this.postStateUpdate(entry);
    }
  }

  /**
   * Rebuild the Proposed PDF in the background, only when the owner turned this on
   * (`palimtex.autoRefreshProposedPdf`, off by default since KF D8: otherwise the Proposed PDF
   * is rebuilt when asked, and PDF View says when it no longer matches the suggestions). With
   * `events` (from the event tailer), only suggestion changes trigger a build: a build's own
   * `pdf.*` events must not start the next one, and comments never change the PDF.
   */
  scheduleProposedAutoRefresh(projectRoot: string, events?: readonly PalimtexEvent[]): void {
    if (events && !eventsChangeProposedPdf(events)) return;
    const autoRefresh = vscode.workspace
      .getConfiguration('palimtex')
      .get<boolean>('autoRefreshProposedPdf', false);
    if (!autoRefresh) return;
    const entry = this.projectPanels.get(projectRoot);
    if (!entry || entry.mode !== 'proposed') return;
    const cfg = resolveCompileConfig(vscode.workspace);
    if (!cfg.allowed) return;

    void this.buildManager
      .scheduleBuild(
        projectRoot,
        {
          mode: 'proposed',
          compileRoot: entry.compileRoot,
          rootTex: entry.rootTex,
          allowShellEscape: cfg.allowShellEscape,
          ...(cfg.customCommand ? { customCommand: cfg.customCommand } : {}),
        },
        {
          onStart: () => {
            void entry.panel.webview.postMessage({
              type: 'pdf.compileStatus',
              mode: 'proposed',
              status: 'building',
              message: 'Refreshing Proposed PDF...',
            });
          },
          onFinish: (result) => {
            if (result.cancelled) return;
            if (
              entry.mode === result.mode &&
              (entry.selection?.shouldDisplayPublished(result.mode) ?? true)
            ) {
              void this.applyRenderResultToEntry(entry, result);
            } else {
              void this.postVersionState(entry);
            }
          },
        },
      )
      .catch(() => {
        // Non-fatal in background refresh.
      });
  }

  // CustomReadonlyEditorProvider implementation for opening arbitrary `.pdf` files in VS Code
  openCustomDocument(uri: vscode.Uri): PdfReadonlyDocument {
    return new PdfReadonlyDocument(uri);
  }

  async resolveCustomEditor(
    document: PdfReadonlyDocument,
    webviewPanel: vscode.WebviewPanel,
  ): Promise<void> {
    const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const pdfPath = document.uri.fsPath;
    const found = findProjectRoot(path.dirname(pdfPath), wsRoot);
    const projectRoot = found ?? wsRoot ?? path.dirname(pdfPath);
    const stem = pdfPath.replace(/\.pdf$/i, '');
    const synctexCand = [`${stem}.synctex.gz`, `${stem}.synctex`].find((p) => fs.existsSync(p));
    const pdfBuildHash = fs.existsSync(pdfPath)
      ? await hashFileWithoutBlocking(pdfPath)
      : undefined;
    // A PDF PalimTeX does not build (no SyncTeX, no recorded build) opens in reader mode: no
    // project setup, and comments are saved into the PDF itself (#11).
    const initialized = Boolean(found && hasProjectConfig(found));
    const sameBuild =
      initialized && pdfBuildHash
        ? listPdfBuilds(found!).find((build) => build.pdfSha256 === pdfBuildHash)
        : undefined;
    const knownBuild = Boolean(sameBuild);
    // A copy of a recorded build (the render folder's latest copy has no SyncTeX beside it):
    // that build's SyncTeX places the pins of comments made on the source (KF D30 v7).
    const buildSynctex =
      !synctexCand && sameBuild?.artifacts.synctexRelPath
        ? projectFile(found!, sameBuild.artifacts.synctexRelPath)
        : undefined;
    const sameBuildSynctex = buildSynctex && fs.existsSync(buildSynctex) ? buildSynctex : undefined;
    // PalimTeX's own output folders hold builds even without a record (a latest-only copy,
    // or a build that finished with errors); comments there must not go into the file.
    const inPalimtexOutput =
      initialized &&
      [
        resolveRenderDir(found!, projectRenderDir(found!)),
        path.join(found!, 'palimtex'),
        path.join(found!, 'rendered_pdfs'),
      ].some((dir) => isInsideDir(dir, pdfPath));
    const readerMode = !synctexCand && !knownBuild && !inPalimtexOutput;
    // Outside any project, its record on this computer: made the first time, and following the
    // PDF when it is moved or renamed (KF D48). Never in the way of opening it.
    let seenBefore: string | undefined;
    if (readerMode && !initialized) {
      try {
        seenBefore = seenBeforeNotice(
          recordUntrackedPdfOpened(pdfPath, {
            ...(pdfBuildHash ? { sha256: pdfBuildHash } : {}),
            ...(wsRoot ? { workspaceRoot: wsRoot } : {}),
          }),
          wsRoot,
        );
      } catch (error) {
        palimtexOutputChannel().appendLine(
          `PalimTeX could not record ${pdfPath} on this computer: ${errorMessage(error)}`,
        );
      }
    }
    // A document's latest Original or Proposed copy shows that document's new builds of that
    // kind as they come (KF D18, D46).
    const latestCopy = initialized && !readerMode ? latestCopyOf(found!, pdfPath) : undefined;
    const followDocument = latestCopy?.document;
    const copyMode = latestCopy?.mode ?? 'canonical';
    if (!readerMode && !(await this.callbacks.ensureInitialized(projectRoot))) {
      webviewPanel.webview.options = { enableScripts: false };
      webviewPanel.webview.html = buildProjectSetupRequiredHtml(projectRoot);
      return;
    }

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: this.getWebviewResourceRoots(projectRoot, pdfPath),
    };

    const entry: ManagedPdfPanel = {
      panel: webviewPanel,
      projectRoot,
      mode: copyMode,
      pdfPath,
      openedPdfPath: pdfPath,
      synctexPath: synctexCand ?? sameBuildSynctex,
      ...(sameBuildSynctex
        ? { compileRoot: path.resolve(projectRoot, sameBuild!.compileRootRelPath ?? '.') }
        : {}),
      pdfBuildHash,
      shownMode: copyMode,
      standaloneExternal: !synctexCand,
      ...(followDocument ? { followDocument } : {}),
      ...(readerMode ? { readerMode: true, readerRoot: wsRoot ?? path.dirname(pdfPath) } : {}),
      ...(seenBefore ? { nonFatalError: seenBefore } : {}),
    };
    if (followDocument) this.openOnLatestBuild(entry, followDocument);
    this.customPanels.add(entry);
    const msgDisp = this.attachMessageHandler(entry);
    // The sidebar lists a reader-mode PDF's own notes while that PDF is in front.
    const viewDisp = readerMode ? this.trackReader(entry) : undefined;
    const contextDisp = this.trackReaderModeContext(entry);
    webviewPanel.onDidDispose(() => {
      msgDisp.dispose();
      viewDisp?.dispose();
      contextDisp.dispose();
      this.customPanels.delete(entry);
      if (this.lastReader === entry) {
        this.lastReader = undefined;
        this.callbacks.onReaderNotesChanged?.();
      }
    });
    webviewPanel.webview.html = this.buildHtml(webviewPanel.webview);
    keepColors(webviewPanel);
  }

  /**
   * `palimtex.pdfReaderMode` says whether the PDF View in front shows a PDF PalimTeX did not
   * build, so VS Code's own right-click menu leaves out Add Checkpoint… there.
   */
  private trackReaderModeContext(entry: ManagedPdfPanel): vscode.Disposable {
    const set = (value: boolean) =>
      void vscode.commands.executeCommand('setContext', READER_MODE_CONTEXT, value);
    const update = () => {
      if (!entry.panel.active) return;
      this.contextPanel = entry;
      set(Boolean(entry.readerMode));
    };
    update();
    const listener = entry.panel.onDidChangeViewState(update);
    return {
      dispose: () => {
        listener.dispose();
        if (this.contextPanel !== entry) return;
        this.contextPanel = undefined;
        set(false);
      },
    };
  }

  /** A reader-mode panel opened is in front; it stays the sidebar's until another one is. */
  private trackReader(entry: ManagedPdfPanel): vscode.Disposable {
    this.lastReader = entry;
    return entry.panel.onDidChangeViewState(() => {
      if (entry.panel.active) this.lastReader = entry;
      this.callbacks.onReaderNotesChanged?.();
    });
  }

  dispose(): void {
    this.buildManager.dispose();
  }
}
