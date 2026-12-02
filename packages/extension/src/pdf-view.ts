import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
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
  type PdfBuildSummary,
  type PdfRect,
  type ProjectedState,
  type RedlineAgainst,
  type RenderPdfMode,
  type RenderPdfResult,
  type ResolvedPdfTarget,
  acceptRevisions,
  anchorPdfSelectionToSource,
  createComment,
  createInitialState,
  deleteComment,
  editComment,
  errorMessage,
  eventsChangeProposedPdf,
  findProjectRoot,
  getPdfBuildStatus,
  hasProjectConfig,
  hasPendingRedlineChanges,
  importExternalPdfAnnotations,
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
  promoteHighlightToComment,
  proposeRevisions,
  plural,
  pruneStaleRedlineCopies,
  readCurrentState,
  reanchorComment,
  recordPdfCommentDocuments,
  rejectRevision,
  reopenComment,
  replyComment,
  resolveComment,
  resolvePdfDocument,
  resolveSourceOffsetsToPdfBoxes,
  selectCommentsForPdf,
  setPdfBuildPinned,
  validateAnchoredReplacement,
  sha256,
  renderPdfAsync,
  listDailyTextVersions,
  resolveRedlineAgainst,
  toPosix,
  attachCheckpointPdfs,
  listCheckpoints,
  type CheckpointSummary,
} from '@palimtex/core';
import type {
  PdfCheckpoint,
  PdfHistoryBuild,
  PdfHostToWebviewMessage,
  PdfMode,
  PdfVersionStatus,
  PdfWebviewToHostMessage,
} from '@palimtex/webview-pdf';
import {
  PdfBuildSelection,
  ShadowBuildManager,
  coreViewerLeaseClient,
  resolveCompileConfig,
} from './compile-manager.js';
import { runBulkReview } from './bulk-review.js';
import { resolvePdfOverlaysForState } from './pdf-overlays.js';
import { notesToComments, notesToOverlays } from './pdf-reader-mode.js';
import { acceptBatchFromView, confirmBulkReview, startDictation } from './review-prompts.js';
import { cleanUpArchiveNow, syncArchiveSettings } from './archive-settings.js';
import type { SidebarCardRef } from './sidebar/protocol.js';
import { buildProjectSetupRequiredHtml } from './project-initialization.js';
import { hasRenderFolder } from './render-folder.js';
import { palimtexOutputChannel, withRenderProgress } from './render-progress.js';

export interface PdfViewHostCallbacks {
  ensureInitialized: (projectRoot: string) => Promise<boolean>;
  resolveAuthor: () => EventActor;
  resolveOutputDir: (projectRoot: string) => string;
  /** One-time render folder setup before compiling; false when the user chose Not Now. */
  ensureRenderFolder?: (projectRoot: string) => Promise<boolean>;
  onStateMutated: (projectRoot: string, opts?: { resyncDocs?: boolean }) => void;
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
}

/** Where to scroll a PDF View once it shows its PDF (a comment located from the sidebar). */
interface PendingPdfReveal {
  page: number;
  rects: PdfRect[];
  commentId?: string;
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
  standaloneExternal?: boolean;
  /** Version history state; absent for arbitrary `.pdf` files opened as custom editors. */
  selection?: PdfBuildSelection;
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

/** Set while the PDF View in front is in reader mode (a `when` clause in the manifest). */
const READER_MODE_CONTEXT = 'palimtex.pdfReaderMode';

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
    annotationCount: summary.annotationCount,
    ...(summary.build.rebuiltFrom ? { rebuiltFrom: rebuiltLabel(summary.build, checkpoints) } : {}),
    ...(summary.build.against ? { against: summary.build.against.label } : {}),
  };
}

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

function isInsideDir(dir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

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
  readonly buildManager = new ShadowBuildManager((projectRoot, opts) => {
    syncArchiveSettings(projectRoot);
    return renderPdfAsync(projectRoot, opts);
  });

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly callbacks: PdfViewHostCallbacks,
  ) {}

  private buildHtml(webview: vscode.Webview): string {
    const nonce = randomUUID().replace(/-/g, '');
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-pdf.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-pdf.css'),
    );
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; worker-src ${webview.cspSource} blob:; connect-src ${webview.cspSource} data: blob:; img-src ${webview.cspSource} data: blob:; font-src ${webview.cspSource} data:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri.toString()}" />
  <title>PalimTeX PDF View</title>
</head>
<body>
  <div id="app"></div>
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
   * Review state with this PDF's comments picked out: its document's comments, and apart the
   * PDF comments of no known document. On a load, older PDF comments first get their document
   * recorded (state updates follow from that event, so they only read).
   */
  private readEntryState(
    entry: ManagedPdfPanel,
    opts: { recordOlderComments: boolean },
  ): {
    state: ProjectedState;
    comments: CommentsForPdf;
  } {
    let state = this.readStateSafe(entry.projectRoot);
    const undecided =
      opts.recordOlderComments &&
      [...state.comments.values()].some(
        (c) =>
          c.status !== 'deleted' && c.anchor.kind === 'pdf_only' && !pdfAnchorDocument(c.anchor),
      );
    if (undecided) {
      try {
        if (recordPdfCommentDocuments(entry.projectRoot, PDF_VIEW_ACTOR) > 0) {
          state = this.readStateSafe(entry.projectRoot);
        }
      } catch {
        // A busy or read-only event log leaves them for the next load.
      }
    }
    const comments = selectCommentsForPdf(entry.projectRoot, state.comments.values(), {
      document: this.entryDocument(entry, state),
      pdfSha256: entry.pdfBuildHash,
    });
    return { state, comments };
  }

  private buildLoadPayload(entry: ManagedPdfPanel): PdfHostToWebviewMessage {
    if (entry.readerMode) return this.buildReaderPayload(entry, 'pdf.load');
    const { state, comments: forPdf } = this.readEntryState(entry, { recordOlderComments: true });
    const isRedline = entry.mode === 'redline';
    const overlays = resolvePdfOverlaysForState({
      projectRoot: entry.projectRoot,
      compileRoot: entry.compileRoot,
      shadowDir: entry.shadowDir,
      pdfPath: entry.pdfPath,
      synctexPath: entry.synctexPath,
      pdfBuildHash: entry.pdfBuildHash,
      isRedline,
      state,
      comments: forPdf.shown,
      cache: this.overlayCache,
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
      ...this.modeAvailability(entry),
      ...(entry.pdfBuildHash ? { pdfBuildHash: entry.pdfBuildHash } : {}),
      title: entry.pdfPath ? path.basename(entry.pdfPath) : 'PalimTeX PDF View',
      isRedline,
      ...(entry.nonFatalError ? { nonFatalError: entry.nonFatalError } : {}),
      compileStatus: entry.pdfPath
        ? `${MODE_LABEL[entry.mode]} · ${this.isArchivedPdf(entry) ? entry.buildId : path.basename(entry.pdfPath)}`
        : 'Not yet compiled',
      overlays,
    };
  }

  private buildStateUpdatePayload(entry: ManagedPdfPanel): PdfHostToWebviewMessage {
    if (entry.readerMode) return this.buildReaderPayload(entry, 'pdf.stateUpdate');
    const { state, comments: forPdf } = this.readEntryState(entry, {
      recordOlderComments: false,
    });
    const overlays = resolvePdfOverlaysForState({
      projectRoot: entry.projectRoot,
      compileRoot: entry.compileRoot,
      shadowDir: entry.shadowDir,
      pdfPath: entry.pdfPath,
      synctexPath: entry.synctexPath,
      pdfBuildHash: entry.pdfBuildHash,
      isRedline: entry.mode === 'redline',
      state,
      comments: forPdf.shown,
      cache: this.overlayCache,
    });

    return {
      type: 'pdf.stateUpdate',
      overlays,
      mode: entry.mode,
      ...this.modeAvailability(entry),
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
      overlays: notesToOverlays(notes),
      mode: 'canonical' as const,
      availableModes: ['canonical'] as PdfMode[],
      readerMode: true,
      ...(entry.pdfBuildHash ? { pdfBuildHash: entry.pdfBuildHash } : {}),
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
          await this.refreshReaderNotes(entry);
          void entry.panel.webview.postMessage(this.buildLoadPayload(entry));
          this.postVersionState(entry);
          this.postPendingReveal(entry);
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
      await this.refreshReaderNotes(entry);
      void entry.panel.webview.postMessage(this.buildStateUpdatePayload(entry));
    } catch (error) {
      if (error instanceof PdfNotesError && error.code === 'PDF_CHANGED') {
        const pick = await vscode.window.showWarningMessage(
          `${error.message} Your comment was not saved.`,
          'Reload',
        );
        if (pick === 'Reload') {
          await this.refreshReaderNotes(entry);
          void entry.panel.webview.postMessage(this.buildLoadPayload(entry));
        }
      } else {
        void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
      }
    }
    return true;
  }

  /** Mode buttons for a payload, checking pending Redline changes once. */
  private modeAvailability(entry: ManagedPdfPanel): {
    availableModes: PdfMode[];
    redlineDisabledReason?: string;
  } {
    if (entry.standaloneExternal) return { availableModes: [entry.mode] };
    return this.redlineAvailable(entry)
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

  private async runBuildForEntry(entry: ManagedPdfPanel, mode: RenderPdfMode): Promise<void> {
    if (
      this.callbacks.ensureRenderFolder &&
      !(await this.callbacks.ensureRenderFolder(entry.projectRoot))
    ) {
      return;
    }
    const cfg = resolveCompileConfig(vscode.workspace);
    if (!cfg.allowed) {
      entry.nonFatalError = cfg.reason;
      void entry.panel.webview.postMessage(this.buildStateUpdatePayload(entry));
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
            signal,
            onProgress,
          }),
      );
    } catch (error) {
      // The build stopped before TeX ran (e.g. a file whose copy stalled).
      entry.nonFatalError = `Build stopped: ${errorMessage(error)}`;
      palimtexOutputChannel().appendLine(entry.nonFatalError);
      void entry.panel.webview.postMessage({
        type: 'pdf.compileStatus',
        mode,
        status: 'error',
        message: entry.nonFatalError,
      });
      void entry.panel.webview.postMessage(this.buildStateUpdatePayload(entry));
      return;
    }

    this.applyRenderResultToEntry(entry, result);
  }

  private applyRenderResultToEntry(entry: ManagedPdfPanel, result: RenderPdfResult): void {
    if (result.noRedlineChanges) {
      entry.nonFatalError = NO_REDLINE_NOTICE;
      void this.showMode(entry, 'canonical').then(() => {
        entry.nonFatalError = NO_REDLINE_NOTICE;
        void entry.panel.webview.postMessage(this.buildStateUpdatePayload(entry));
      });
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
      entry.pdfBuildHash = result.pdfBuildHash ?? sha256(fs.readFileSync(result.pdfPath));
      entry.buildId = result.buildId;
      entry.sourceSnapshotId = result.sourceSnapshotId;
      entry.buildPublishedAt = result.buildId
        ? readCurrentState(entry.projectRoot).pdfBuilds.get(result.buildId)?.publishedAt
        : undefined;
      entry.nonFatalError = result.hasWarnings ? result.warningsSummary : undefined;
      entry.panel.title = `PDF: ${path.basename(result.pdfPath)}`;
      entry.selection?.setDisplayedBuild(entry.buildId);
      // Reloading the PDF on screen resets the viewer and its scroll position.
      void entry.panel.webview.postMessage(
        alreadyDisplayed ? this.buildStateUpdatePayload(entry) : this.buildLoadPayload(entry),
      );
    } else if (result.isRedline || result.nonFatal) {
      entry.nonFatalError = result.logTail?.trim() || 'latexdiff redline build failed (non-fatal).';
      void entry.panel.webview.postMessage({
        type: 'pdf.compileStatus',
        mode: result.mode,
        status: 'error',
        message: 'Redline failed (non-fatal)',
      });
      void entry.panel.webview.postMessage(this.buildStateUpdatePayload(entry));
    } else if (result.cancelled) {
      void entry.panel.webview.postMessage({
        type: 'pdf.compileStatus',
        mode: result.mode,
        status: 'ready',
        message: 'Build cancelled',
      });
    } else {
      entry.nonFatalError = `Compilation failed (exit ${result.exitCode}).`;
      void entry.panel.webview.postMessage({
        type: 'pdf.compileStatus',
        mode: result.mode,
        status: 'error',
        message: entry.nonFatalError,
      });
      void entry.panel.webview.postMessage(this.buildStateUpdatePayload(entry));
    }
    if (!result.cancelled) this.postVersionState(entry);
  }

  /** Show a mode: its chosen historical build, the cached latest result, or a fresh build. */
  private async showMode(entry: ManagedPdfPanel, mode: PdfMode): Promise<void> {
    entry.mode = mode;
    // Mode streams keep their own selection: return to a chosen historical build.
    const historicalId = entry.selection?.historicalBuildId(mode);
    const historical = historicalId
      ? readCurrentState(entry.projectRoot).pdfBuilds.get(historicalId)
      : undefined;
    if (historical) {
      this.displayArchivedBuild(entry, historical);
      return;
    }
    const cached = this.buildManager.getLatestResult(entry.projectRoot, mode);
    if (cached && cached.ok && cached.pdfPath && fs.existsSync(cached.pdfPath)) {
      this.applyRenderResultToEntry(entry, cached);
    } else {
      await this.runBuildForEntry(entry, mode);
    }
  }

  /** Redline only exists while pending changes alter this manuscript. */
  private redlineAvailable(entry: ManagedPdfPanel): boolean {
    if (entry.standaloneExternal) return false;
    return hasPendingRedlineChanges(entry.projectRoot, {
      ...(entry.compileRoot ? { compileRoot: entry.compileRoot } : {}),
      ...(entry.rootTex ? { rootTex: entry.rootTex } : {}),
    });
  }

  /**
   * When the last pending change is accepted or rejected, a panel following the latest Redline
   * returns to the Original (an intentionally opened historical Redline stays).
   */
  private async leaveObsoleteRedline(entry: ManagedPdfPanel): Promise<void> {
    if (
      entry.mode !== 'redline' ||
      !(entry.selection?.followsLatest('redline') ?? true) ||
      this.redlineAvailable(entry)
    ) {
      return;
    }
    await this.showMode(entry, 'canonical');
    entry.nonFatalError = NO_REDLINE_NOTICE;
    void entry.panel.webview.postMessage(this.buildStateUpdatePayload(entry));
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

  private readVersionStatus(
    entry: ManagedPdfPanel,
    checkpoints: readonly CheckpointSummary[],
  ): PdfVersionStatus | undefined {
    if (!entry.buildId) return undefined;
    try {
      const status = getPdfBuildStatus(entry.projectRoot, entry.buildId);
      const rebuiltFrom = rebuiltLabel(status.build, checkpoints);
      return {
        buildId: status.build.buildId,
        publishedAt: status.build.publishedAt,
        isLatestForStream: status.isLatestForStream,
        matchesCurrentSource: status.matchesCurrentSource,
        artifactAvailability: status.artifactAvailability,
        ...(rebuiltFrom ? { rebuiltFrom } : {}),
        ...(status.build.against ? { against: status.build.against.label } : {}),
      };
    } catch {
      return undefined;
    }
  }

  private postVersionState(entry: ManagedPdfPanel): void {
    const disabled: PdfHostToWebviewMessage = {
      type: 'pdf.versionState',
      enabled: false,
      mode: entry.mode,
      followLatest: true,
      builds: [],
    };
    if (!entry.selection || !hasProjectConfig(entry.projectRoot)) {
      void entry.panel.webview.postMessage(disabled);
      return;
    }
    const checkpoints = this.documentCheckpoints(entry);
    let builds: PdfHistoryBuild[];
    try {
      builds = this.streamSummaries(entry).map((summary) => toHistoryBuild(summary, checkpoints));
    } catch {
      void entry.panel.webview.postMessage(disabled);
      return;
    }
    const status = this.readVersionStatus(entry, checkpoints);
    const rootTex = this.streamRootTex(entry);
    const textVersions = rootTex
      ? listDailyTextVersions(entry.projectRoot, rootTex).map(({ date, snapshotId }) => ({
          date,
          snapshotId,
        }))
      : [];
    void entry.panel.webview.postMessage({
      type: 'pdf.versionState',
      enabled: true,
      mode: entry.mode,
      followLatest: entry.selection.followsLatest(entry.mode),
      ...(entry.buildId ? { displayedBuildId: entry.buildId } : {}),
      builds,
      ...(status ? { status } : {}),
      textVersions,
      checkpoints: rootTex ? toHistoryCheckpoints(checkpoints, rootTex) : [],
    });
  }

  /** Show History again in the PDF Views of `projectRoot` (its checkpoints changed). */
  refreshHistory(projectRoot: string): void {
    for (const entry of [...this.projectPanels.values(), ...this.customPanels]) {
      if (entry.projectRoot === projectRoot && !entry.readerMode) this.postVersionState(entry);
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
    if (
      this.callbacks.ensureRenderFolder &&
      !(await this.callbacks.ensureRenderFolder(entry.projectRoot))
    ) {
      return;
    }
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
      this.postVersionState(entry);
      return;
    }
    // A checkpoint still without its PDF (or whose build failed) gets this one.
    if (attachCheckpointPdfs(entry.projectRoot).length > 0) {
      this.callbacks.onCheckpointsChanged?.(entry.projectRoot);
    }
    this.openBuild(entry, result.buildId);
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
      void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
      return undefined;
    }
    if (
      this.callbacks.ensureRenderFolder &&
      !(await this.callbacks.ensureRenderFolder(projectRoot))
    ) {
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
      if (target) this.postVersionState(target);
      return result;
    }
    const shown = target ?? this.createProjectPanel(projectRoot, result);
    shown.panel.reveal(vscode.ViewColumn.Active, false);
    this.ensureResourceRoots(shown, result.pdfPath);
    // Shown apart: never followed as the Redline's latest PDF, even as its stream's only build.
    const build = readCurrentState(projectRoot).pdfBuilds.get(result.buildId)!;
    shown.selection?.openHistorical(build.buildType, build.buildId);
    this.displayArchivedBuild(shown, build);
    const notes = result.hasWarnings && result.warningsSummary ? ` ${result.warningsSummary}` : '';
    void vscode.window.showInformationMessage(
      `PalimTeX marked every change since ${against.label}: ${path.basename(
        result.renderedCopyPath ?? result.pdfPath ?? '',
      )}.${notes}`,
    );
    return result;
  }

  /** Show an immutable archived build; its SyncTeX and snapshot drive anchoring and overlays. */
  private displayArchivedBuild(entry: ManagedPdfPanel, build: PdfBuildRecord): void {
    const pdfPath = build.artifacts.pdfRelPath
      ? projectFile(entry.projectRoot, build.artifacts.pdfRelPath)
      : undefined;
    if (!pdfPath || build.artifactLifecycle === 'removed' || !fs.existsSync(pdfPath)) {
      throw new Error(`The archived PDF for ${build.buildId} is no longer available.`);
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
    entry.nonFatalError = build.warnings?.join('\n') || undefined;
    entry.panel.title = `PDF: ${path.basename(build.rootTex, '.tex')} · ${build.buildId}`;
    entry.selection?.setDisplayedBuild(build.buildId);
    void entry.panel.webview.postMessage(this.buildLoadPayload(entry));
    this.postVersionState(entry);
  }

  /** Open Latest: the newest compile of this session, else the stream's latest archived build. */
  private async showLatest(entry: ManagedPdfPanel): Promise<void> {
    entry.selection?.openLatest(entry.mode);
    const cached = this.buildManager.getLatestResult(entry.projectRoot, entry.mode);
    const cachedUsable = Boolean(cached?.ok && cached.pdfPath && fs.existsSync(cached.pdfPath));
    const latest = hasProjectConfig(entry.projectRoot)
      ? this.streamSummaries(entry).find((row) => row.isLatestForStream)
      : undefined;
    if (
      cached &&
      cachedUsable &&
      (!latest || !cached.buildId || cached.buildId === latest.build.buildId)
    ) {
      this.applyRenderResultToEntry(entry, cached);
    } else if (latest?.artifactAvailability === 'available') {
      this.displayArchivedBuild(entry, latest.build);
    } else if (cached && cachedUsable) {
      this.applyRenderResultToEntry(entry, cached);
    } else {
      await this.runBuildForEntry(entry, entry.mode);
    }
  }

  private openBuild(entry: ManagedPdfPanel, buildId: string): void {
    const state = readCurrentState(entry.projectRoot);
    const build = state.pdfBuilds.get(buildId);
    if (!build) throw new Error(`Unknown PDF build: ${buildId}`);
    if (state.pdfBuildStreams.get(build.streamKey)?.latestBuildId === buildId) {
      entry.selection?.openLatest(build.buildType);
    } else {
      entry.selection?.openHistorical(build.buildType, buildId);
    }
    this.displayArchivedBuild(entry, build);
  }

  private async revealArchive(projectRoot: string, buildId?: string): Promise<void> {
    const build = buildId ? readCurrentState(projectRoot).pdfBuilds.get(buildId) : undefined;
    const renderArchive = path.join(this.callbacks.resolveOutputDir(projectRoot), 'archive');
    const target = build?.artifacts.pdfRelPath
      ? projectFile(projectRoot, build.artifacts.pdfRelPath)
      : fs.existsSync(renderArchive)
        ? renderArchive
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
    const outcome = await cleanUpArchiveNow(entry.projectRoot, actor, 'pdf-view');
    if (!outcome) return;
    void vscode.window.showInformationMessage(outcome.notice);
    if (outcome.cleaned) this.postVersionState(entry);
  }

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
  ): AnchorPdfSelectionResult {
    return anchorPdfSelectionToSource({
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
    });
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
  }

  private attachMessageHandler(entry: ManagedPdfPanel): vscode.Disposable {
    return entry.panel.webview.onDidReceiveMessage(async (msg: PdfWebviewToHostMessage) => {
      const actor = this.callbacks.resolveAuthor();
      if (entry.readerMode && (await this.runReaderTurn(entry, msg))) return;
      try {
        switch (msg.type) {
          case 'pdf.ready':
            void entry.panel.webview.postMessage(this.buildLoadPayload(entry));
            this.postVersionState(entry);
            this.postPendingReveal(entry);
            break;
          case 'pdf.switchMode':
            if (entry.standaloneExternal) break;
            if (msg.mode === 'redline' && !this.redlineAvailable(entry)) {
              void entry.panel.webview.postMessage(this.buildStateUpdatePayload(entry));
              break;
            }
            await this.showMode(entry, msg.mode);
            break;
          case 'pdf.refresh':
            if (entry.standaloneExternal) {
              void entry.panel.webview.postMessage(this.buildLoadPayload(entry));
            } else {
              // An explicit recompile shows its result, even from a historical view.
              entry.selection?.openLatest(entry.mode);
              await this.runBuildForEntry(entry, entry.mode);
            }
            break;
          case 'pdf.openBuild':
            // History needs an initialized store; never create one implicitly (Q7).
            if (!entry.selection || !hasProjectConfig(entry.projectRoot)) break;
            this.openBuild(entry, msg.buildId);
            break;
          case 'pdf.openLatest':
            if (!entry.selection || !hasProjectConfig(entry.projectRoot)) break;
            await this.showLatest(entry);
            break;
          case 'pdf.pinBuild':
            if (!entry.selection || !hasProjectConfig(entry.projectRoot)) break;
            setPdfBuildPinned(entry.projectRoot, actor, msg.buildId, msg.pinned);
            this.postVersionState(entry);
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
            this.postVersionState(entry);
            break;
          case 'pdf.resolveSelection': {
            entry.resolvedSelections?.clear();
            const anchored = this.anchorSelection(entry, {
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
              const absTex = path.resolve(entry.projectRoot, relPath);
              if (fs.existsSync(absTex)) {
                rawLatex = fs.readFileSync(absTex, 'utf8').slice(from, to);
              }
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
              replacement: msg.replacement,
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
            this.callbacks.onStateMutated(entry.projectRoot);
            this.scheduleProposedAutoRefresh(entry.projectRoot);
            break;
          }
          case 'pdf.reanchorComment': {
            const anchored = this.anchorSelection(entry, {
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: msg.isRegionSelection,
            });
            reanchorComment(entry.projectRoot, actor, msg.commentId, {
              kind: 'prebuilt',
              anchor: anchored.anchor,
            });
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          }
          case 'pdf.createComment': {
            const anchored = this.anchorSelection(entry, {
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: msg.isRegionSelection,
              isPointSelection: msg.isPointSelection,
              point: msg.point,
              ...(msg.nearbyText ? { nearbyText: msg.nearbyText } : {}),
            });
            createComment(entry.projectRoot, actor, {
              body: msg.body,
              ...(msg.todo ? { annotationKind: 'todo', todoType: msg.todo.type } : {}),
              anchor: {
                kind: 'prebuilt',
                anchor: { ...anchored.anchor, anchorId: 'ANC-PENDING' },
              },
            });
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          }
          case 'pdf.makeTodo':
            makeTodo(entry.projectRoot, actor, msg.commentId, { todoType: msg.todoType });
            this.callbacks.onStateMutated(entry.projectRoot);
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
          case 'pdf.createHighlight': {
            const anchored = this.anchorSelection(entry, {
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
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          }
          case 'pdf.promoteHighlight':
            promoteHighlightToComment(entry.projectRoot, actor, msg.commentId, msg.body);
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          case 'pdf.commentReply':
            replyComment(entry.projectRoot, actor, msg.commentId, msg.body);
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          case 'pdf.commentEdit':
            editComment(entry.projectRoot, actor, msg.commentId, msg.body);
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          case 'pdf.commentDelete':
            deleteComment(entry.projectRoot, actor, msg.commentId);
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          case 'pdf.commentResolve':
            resolveComment(entry.projectRoot, actor, msg.commentId);
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          case 'pdf.commentReopen':
            reopenComment(entry.projectRoot, actor, msg.commentId);
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          case 'pdf.revisionAccept':
            acceptRevisions(entry.projectRoot, actor, msg.revisionIds, { reason: msg.reason });
            this.callbacks.onStateMutated(entry.projectRoot, { resyncDocs: true });
            break;
          case 'pdf.revisionReject':
            rejectRevision(entry.projectRoot, actor, msg.revisionId, msg.reason);
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          case 'pdf.batchAccept':
            await acceptBatchFromView(entry.projectRoot, actor, msg.batchId, msg.reason);
            this.callbacks.onStateMutated(entry.projectRoot, { resyncDocs: true });
            break;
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
            const located = entry.pdfPath
              ? locatePdfPointInSource({
                  projectRoot: entry.projectRoot,
                  compileRoot: entry.compileRoot,
                  shadowDir: entry.shadowDir,
                  pdfPath: entry.pdfPath,
                  synctexPath: entry.synctexPath,
                  page: msg.page,
                  x: msg.point.x,
                  y: msg.point.y,
                })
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
          case 'pdf.jumpToSource':
            await this.callbacks.jumpToSourceOffset(
              entry.projectRoot,
              msg.relPath,
              msg.offset ?? 0,
            );
            break;
          case 'pdf.importAnnotations':
            await this.importAnnotationsPrompt(entry.projectRoot, entry.pdfPath);
            break;
          case 'pdf.dictate':
            await startDictation();
            break;
          case 'pdf.bulk':
            await runBulkReview(entry.projectRoot, actor, msg, confirmBulkReview);
            this.callbacks.onStateMutated(entry.projectRoot, {
              resyncDocs: msg.action === 'acceptSuggestions',
            });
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
        void vscode.window.showErrorMessage(`PalimTeX PDF View: ${errorMessage(err)}`);
      }
    });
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
    this.applyRenderResultToEntry(entry, result);
  }

  /** The project's PDF View panel, opened on a render's PDF. */
  private createProjectPanel(projectRoot: string, result: RenderPdfResult): ManagedPdfPanel {
    const panel = vscode.window.createWebviewPanel(
      'palimtex.pdfPanel',
      result.pdfPath ? `PDF: ${path.basename(result.pdfPath)}` : 'PalimTeX PDF View',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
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
    };
    this.registerProjectPanel(entry);
    return entry;
  }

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
    await this.runBuildForEntry(entry, mode);
    return entry;
  }

  async showSourceOffsetInPdf(
    projectRoot: string,
    relPath: string,
    offset: number,
    commentId?: string,
    revisionId?: string,
  ): Promise<void> {
    const entry = await this.openOrCompileProjectPdf(projectRoot, 'proposed');
    if (!entry || !entry.pdfPath || !fs.existsSync(entry.pdfPath)) {
      return;
    }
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
    });
  }

  /** A view opened to show a comment scrolls there once it has its PDF. */
  private postPendingReveal(entry: ManagedPdfPanel): void {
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

    const actor = this.callbacks.resolveAuthor();
    const res = await importExternalPdfAnnotations(projectRoot, actor, {
      pdfPath: pdfUri.fsPath,
    });
    this.callbacks.onStateMutated(projectRoot);
    void vscode.window.showInformationMessage(
      `PalimTeX imported ${res.imported.length} annotation(s) from ${path.basename(res.pdfPath)} (${res.skippedDuplicates} duplicate(s) skipped; ${res.anchoredToSource} source-anchored, ${res.ambiguous} ambiguous, ${res.pdfOnly} PDF-only).`,
    );
  }

  broadcastState(projectRoot: string): void {
    if (hasRenderFolder(projectRoot)) {
      try {
        pruneStaleRedlineCopies(projectRoot);
      } catch {
        // Tidying the render folder never blocks review updates.
      }
    }
    for (const entry of [...this.projectPanels.values(), ...this.customPanels]) {
      if (entry.projectRoot === projectRoot) {
        void entry.panel.webview.postMessage(this.buildStateUpdatePayload(entry));
        if (entry.selection) {
          this.postVersionState(entry);
          void this.leaveObsoleteRedline(entry);
        }
      }
    }
  }

  /**
   * Rebuild the Proposed PDF in the background. With `events` (from the event tailer),
   * only suggestion changes trigger a build: a build's own `pdf.*` events must not start
   * the next one, and comments never change the PDF.
   */
  scheduleProposedAutoRefresh(projectRoot: string, events?: readonly PalimtexEvent[]): void {
    if (events && !eventsChangeProposedPdf(events)) return;
    const autoRefresh = vscode.workspace
      .getConfiguration('palimtex')
      .get<boolean>('autoRefreshProposedPdf', true);
    if (!autoRefresh) return;
    const entry = this.projectPanels.get(projectRoot);
    if (!entry || entry.mode !== 'proposed') return;
    // Background builds never prompt; they wait for the one-time render folder setup.
    if (hasProjectConfig(projectRoot) && !hasRenderFolder(projectRoot)) return;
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
              this.applyRenderResultToEntry(entry, result);
            } else {
              this.postVersionState(entry);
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
    const pdfBuildHash = fs.existsSync(pdfPath) ? sha256(fs.readFileSync(pdfPath)) : undefined;
    // A PDF PalimTeX does not build (no SyncTeX, no recorded build) opens in reader mode: no
    // project setup, and comments are saved into the PDF itself (#11).
    const initialized = Boolean(found && hasProjectConfig(found));
    const knownBuild =
      initialized &&
      Boolean(pdfBuildHash) &&
      listPdfBuilds(found!).some((build) => build.pdfSha256 === pdfBuildHash);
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
      mode: 'canonical',
      pdfPath,
      synctexPath: synctexCand,
      pdfBuildHash,
      standaloneExternal: !synctexCand,
      ...(readerMode ? { readerMode: true, readerRoot: wsRoot ?? path.dirname(pdfPath) } : {}),
    };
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
