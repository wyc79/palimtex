import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type Anchor,
  type EventActor,
  type PalimtexEvent,
  type PdfBuildRecord,
  type PdfBuildSummary,
  type ProjectedState,
  type RenderPdfMode,
  type RenderPdfResult,
  type ResolvedPdfTarget,
  acceptRevisions,
  anchorPdfSelectionToSource,
  cleanupPdfArchive,
  createComment,
  createInitialState,
  deleteComment,
  detectOverlappingComments,
  detectRevisionConflicts,
  editComment,
  ensureProjectIdentity,
  eventsChangeProposedPdf,
  findProjectRoot,
  getPdfBuildStatus,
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
  replyNativePdfNote,
  resolveNativePdfNote,
  resolveNativePdfNotes,
  resolveRenderDir,
  projectRenderDir,
  type NativePdfNote,
  locatePdfPointInSource,
  makeOp,
  planPdfArchiveCleanup,
  promoteHighlightToComment,
  proposeRevisions,
  pruneStaleRedlineCopies,
  replacementRangesOverlap,
  readCurrentState,
  rebaseAnchor,
  reanchorComment,
  rejectRevision,
  reopenComment,
  replyComment,
  resolveComment,
  resolveSourceOffsetsToPdfBoxes,
  setPdfBuildPinned,
  sha256,
  updatePdfArchiveSettings,
} from '@palimtex/core';
import type {
  PdfHistoryBuild,
  PdfHostToWebviewMessage,
  PdfMode,
  PdfVersionStatus,
  PdfWebviewToHostMessage,
} from '@palimtex/webview-pdf';
import {
  PdfBuildSelection,
  ShadowBuildManager,
  checkCompileTrust,
  coreViewerLeaseClient,
  detectLatexWorkshopRecipe,
} from './compile-manager.js';
import { runBulkReview } from './bulk-review.js';
import { resolvePdfOverlaysForState } from './pdf-overlays.js';
import { notesToComments, notesToOverlays } from './pdf-reader-mode.js';
import { confirmBulkReview, startDictation } from './review-prompts.js';
import { buildProjectSetupRequiredHtml } from './project-initialization.js';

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

const NO_REDLINE_NOTICE =
  'No pending changes are left, so there is no Redline; showing the Original.';

/** Viewer leases last 60 s in core; renew well before expiry while a panel stays open. */
const VIEWER_LEASE_RENEW_MS = 20_000;

const MODE_LABEL: Record<PdfMode, string> = {
  canonical: 'Original',
  proposed: 'Proposed',
  redline: 'Redline',
};

function projectFile(projectRoot: string, relPath: string): string {
  return path.join(projectRoot, ...relPath.split('/'));
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function toHistoryBuild(summary: PdfBuildSummary): PdfHistoryBuild {
  return {
    buildId: summary.build.buildId,
    buildType: summary.build.buildType,
    publishedAt: summary.build.publishedAt,
    isLatest: summary.isLatestForStream,
    pinned: summary.build.pinned,
    protectedBy: summary.protectionReasons.map((reason) => reason.kind),
    availability: summary.artifactAvailability,
    annotationCount: summary.annotationCount,
  };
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
  private readonly overlayCache = new Map<string, ResolvedPdfTarget | null>();
  readonly buildManager = new ShadowBuildManager();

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

  private buildLoadPayload(entry: ManagedPdfPanel): PdfHostToWebviewMessage {
    if (entry.readerMode) return this.buildReaderPayload(entry, 'pdf.load');
    const state = this.readStateSafe(entry.projectRoot);
    const comments = [...state.comments.values()];
    const revisions = [...state.revisions.values()];
    const batches = [...state.batches.values()];
    const conflicts = [
      ...detectOverlappingComments(comments),
      ...detectRevisionConflicts(revisions),
    ];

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
      comments,
      revisions,
      batches,
      conflicts,
    };
  }

  private buildStateUpdatePayload(entry: ManagedPdfPanel): PdfHostToWebviewMessage {
    if (entry.readerMode) return this.buildReaderPayload(entry, 'pdf.stateUpdate');
    const state = this.readStateSafe(entry.projectRoot);
    const comments = [...state.comments.values()];
    const revisions = [...state.revisions.values()];
    const batches = [...state.batches.values()];
    const conflicts = [
      ...detectOverlappingComments(comments),
      ...detectRevisionConflicts(revisions),
    ];

    const overlays = resolvePdfOverlaysForState({
      projectRoot: entry.projectRoot,
      compileRoot: entry.compileRoot,
      shadowDir: entry.shadowDir,
      pdfPath: entry.pdfPath,
      synctexPath: entry.synctexPath,
      pdfBuildHash: entry.pdfBuildHash,
      isRedline: entry.mode === 'redline',
      state,
      cache: this.overlayCache,
    });

    return {
      type: 'pdf.stateUpdate',
      overlays,
      comments,
      revisions,
      batches,
      conflicts,
      mode: entry.mode,
      ...this.modeAvailability(entry),
      ...(entry.pdfBuildHash ? { pdfBuildHash: entry.pdfBuildHash } : {}),
      ...(entry.nonFatalError ? { nonFatalError: entry.nonFatalError } : {}),
    };
  }

  /** Reader mode payloads: the PDF's own notes as comments; no suggestions or modes. */
  private buildReaderPayload(
    entry: ManagedPdfPanel,
    type: 'pdf.load' | 'pdf.stateUpdate',
  ): PdfHostToWebviewMessage {
    const notes = entry.readerNotes ?? [];
    const common = {
      overlays: notesToOverlays(notes),
      comments: notesToComments(notes),
      revisions: [],
      batches: [],
      conflicts: [],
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
            },
            write,
          );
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
              `Delete ${ids.length} comment${ids.length === 1 ? '' : 's'}?`,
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
        void vscode.window.showErrorMessage(
          `PalimTeX: ${error instanceof Error ? error.message : String(error)}`,
        );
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

  private resolveCompileConfig(): {
    allowed: boolean;
    reason?: string;
    allowShellEscape: boolean;
    customCommand?: { command: string; args: string[] };
  } {
    const allowShellSetting = vscode.workspace
      .getConfiguration('palimtex')
      .get<boolean>('allowShellEscape', false);
    const trust = checkCompileTrust(vscode.workspace.isTrusted, allowShellSetting);
    if (!trust.allowed) {
      return {
        allowed: false,
        reason: trust.reason,
        allowShellEscape: false,
      };
    }

    const lwCfg = vscode.workspace.getConfiguration('latex-workshop.latex');
    const recipes = lwCfg.get<Array<{ name?: string; tools?: unknown[] }>>('recipes');
    const tools = lwCfg.get<Array<{ name?: string; command?: string; args?: unknown[] }>>('tools');
    const detected = detectLatexWorkshopRecipe({ recipes, tools }, trust.allowShellEscape);

    return {
      allowed: true,
      allowShellEscape: trust.allowShellEscape,
      ...(detected.source === 'latex-workshop'
        ? { customCommand: { command: detected.command, args: detected.args } }
        : {}),
    };
  }

  private async runBuildForEntry(entry: ManagedPdfPanel, mode: RenderPdfMode): Promise<void> {
    if (
      this.callbacks.ensureRenderFolder &&
      !(await this.callbacks.ensureRenderFolder(entry.projectRoot))
    ) {
      return;
    }
    const cfg = this.resolveCompileConfig();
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

    const result = await this.buildManager.runImmediate(entry.projectRoot, {
      mode,
      compileRoot: entry.compileRoot,
      rootTex: entry.rootTex,
      persistShadowDir: true,
      allowShellEscape: cfg.allowShellEscape,
      ...(cfg.customCommand ? { customCommand: cfg.customCommand } : {}),
    });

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
    } else if (!result.cancelled) {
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

  private hasArchive(projectRoot: string): boolean {
    return fs.existsSync(path.join(projectRoot, 'palimtex', 'config.json'));
  }

  private hasRenderFolder(projectRoot: string): boolean {
    try {
      const config = JSON.parse(
        fs.readFileSync(path.join(projectRoot, 'palimtex', 'config.json'), 'utf8'),
      ) as { renderDir?: string };
      return typeof config.renderDir === 'string';
    } catch {
      return false;
    }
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

  private readVersionStatus(entry: ManagedPdfPanel): PdfVersionStatus | undefined {
    if (!entry.buildId) return undefined;
    try {
      const status = getPdfBuildStatus(entry.projectRoot, entry.buildId);
      return {
        buildId: status.build.buildId,
        publishedAt: status.build.publishedAt,
        isLatestForStream: status.isLatestForStream,
        matchesCurrentSource: status.matchesCurrentSource,
        artifactAvailability: status.artifactAvailability,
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
    if (!entry.selection || !this.hasArchive(entry.projectRoot)) {
      void entry.panel.webview.postMessage(disabled);
      return;
    }
    let builds: PdfHistoryBuild[];
    try {
      builds = this.streamSummaries(entry).map(toHistoryBuild);
    } catch {
      void entry.panel.webview.postMessage(disabled);
      return;
    }
    const status = this.readVersionStatus(entry);
    void entry.panel.webview.postMessage({
      type: 'pdf.versionState',
      enabled: true,
      mode: entry.mode,
      followLatest: entry.selection.followsLatest(entry.mode),
      ...(entry.buildId ? { displayedBuildId: entry.buildId } : {}),
      builds,
      ...(status ? { status } : {}),
    });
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
    const latest = this.hasArchive(entry.projectRoot)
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

  /** Explicitly set VS Code retention settings override the project config; others keep it. */
  private applyArchiveSettings(projectRoot: string): {
    recentBuilds: number;
    dailyCanonicalDays: number;
  } {
    const cfg = vscode.workspace.getConfiguration('palimtex');
    const explicit = (key: string): number | undefined => {
      const inspected = cfg.inspect<number>(key);
      return inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;
    };
    const recentBuilds = explicit('pdfArchiveRecentBuilds');
    const dailyCanonicalDays = explicit('pdfArchiveDailyCanonicalDays');
    if (recentBuilds !== undefined || dailyCanonicalDays !== undefined) {
      return updatePdfArchiveSettings(projectRoot, {
        ...(recentBuilds !== undefined ? { recentBuilds } : {}),
        ...(dailyCanonicalDays !== undefined ? { dailyCanonicalDays } : {}),
      });
    }
    return ensureProjectIdentity(projectRoot).retention!;
  }

  private async cleanupArchivePrompt(entry: ManagedPdfPanel, actor: EventActor): Promise<void> {
    const root = entry.projectRoot;
    const retention = this.applyArchiveSettings(root);
    const plan = planPdfArchiveCleanup(root);
    if (plan.eligibleBuilds.length === 0) {
      void vscode.window.showInformationMessage(
        `PalimTeX: nothing to clean up. All ${plan.builds.length} archived PDF build(s) are kept.`,
      );
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      `Remove ${plan.eligibleBuilds.length} old archived PDF build(s) (${formatBytes(plan.eligibleBytes)})?`,
      {
        modal: true,
        detail:
          `Kept: the latest and ${retention.recentBuilds} most recent builds per root and mode, ` +
          `one Original build per day for ${retention.dailyCanonicalDays} days, pinned builds, ` +
          'builds open in a viewer, and builds linked to comments, highlights, or revisions. ' +
          'Removed builds stay in history; their PDFs are deleted from the render folder archive ' +
          '(Proposed builds: palimtex/build/archive). Legacy PDFs and latest copies are never removed.',
      },
      'Remove',
    );
    if (choice !== 'Remove') return;
    const result = cleanupPdfArchive(root, actor);
    const skipped =
      result.skippedBuilds.length > 0
        ? ` ${result.skippedBuilds.length} became protected meanwhile and were kept.`
        : '';
    void vscode.window.showInformationMessage(
      `PalimTeX removed ${result.removedBuildIds.length} archived PDF build(s) (${formatBytes(result.removedBytes)}).${skipped}`,
    );
    this.postVersionState(entry);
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
      if (entry.readerMode) {
        const turn = (entry.readerQueue ?? Promise.resolve())
          .catch(() => undefined)
          .then(() => this.handleReaderMessage(entry, msg));
        entry.readerQueue = turn;
        if (await turn) return;
      }
      try {
        switch (msg.type) {
          case 'pdf.ready':
            void entry.panel.webview.postMessage(this.buildLoadPayload(entry));
            this.postVersionState(entry);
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
            if (!entry.selection || !this.hasArchive(entry.projectRoot)) break;
            this.openBuild(entry, msg.buildId);
            break;
          case 'pdf.openLatest':
            if (!entry.selection || !this.hasArchive(entry.projectRoot)) break;
            await this.showLatest(entry);
            break;
          case 'pdf.pinBuild':
            if (!entry.selection || !this.hasArchive(entry.projectRoot)) break;
            setPdfBuildPinned(entry.projectRoot, actor, msg.buildId, msg.pinned);
            this.postVersionState(entry);
            break;
          case 'pdf.openArchiveFolder':
            await this.revealArchive(entry.projectRoot, msg.buildId);
            break;
          case 'pdf.cleanupArchive':
            if (!entry.selection || !this.hasArchive(entry.projectRoot)) break;
            await this.cleanupArchivePrompt(entry, actor);
            break;
          case 'pdf.resolveSelection': {
            entry.resolvedSelections?.clear();
            const anchored = anchorPdfSelectionToSource({
              projectRoot: entry.projectRoot,
              compileRoot: entry.compileRoot,
              shadowDir: entry.shadowDir,
              pdfPath: entry.pdfPath,
              synctexPath: entry.synctexPath,
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: msg.isRegionSelection,
              pdfBuildHash: entry.pdfBuildHash,
              buildId: entry.buildId,
              sourceSnapshotId: entry.sourceSnapshotId,
              buildPublishedAt: entry.buildPublishedAt,
              isRedlinePdf: entry.mode === 'redline',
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
            if (
              resolved.buildId !== msg.buildId ||
              resolved.sourceSnapshotId !== msg.sourceSnapshotId ||
              resolved.relPath !== msg.relPath ||
              resolved.anchor.current.confidence < 0.8
            ) {
              throw new Error(
                'Replacement does not match the host-resolved high-confidence PDF selection.',
              );
            }
            const absTex = path.resolve(entry.projectRoot, msg.relPath);
            const relativeTarget = path.relative(path.resolve(entry.projectRoot), absTex);
            if (
              relativeTarget === '..' ||
              relativeTarget.startsWith(`..${path.sep}`) ||
              path.isAbsolute(relativeTarget)
            ) {
              throw new Error(`Source path escapes the project: ${msg.relPath}`);
            }
            if (!fs.existsSync(absTex)) {
              throw new Error(`Source file not found: ${msg.relPath}`);
            }
            const realRoot = fs.realpathSync(entry.projectRoot);
            const realTarget = fs.realpathSync(absTex);
            const realRelative = path.relative(realRoot, realTarget);
            if (
              realRelative === '..' ||
              realRelative.startsWith(`..${path.sep}`) ||
              path.isAbsolute(realRelative)
            ) {
              throw new Error(`Source path escapes the project through a link: ${msg.relPath}`);
            }
            const sourceText = fs.readFileSync(absTex, 'utf8');
            const revalidatedAnchor = rebaseAnchor(
              { ...resolved.anchor, anchorId: 'ANC-PENDING' },
              sourceText,
            );
            if (
              (revalidatedAnchor.current.status !== 'valid' &&
                revalidatedAnchor.current.status !== 'rebased') ||
              revalidatedAnchor.current.confidence < 0.8 ||
              revalidatedAnchor.current.from !== resolved.from ||
              revalidatedAnchor.current.to !== resolved.to ||
              msg.from < resolved.from ||
              msg.to > resolved.to ||
              msg.expectedOriginal !==
                resolved.rawLatex.slice(msg.from - resolved.from, msg.to - resolved.from)
            ) {
              throw new Error(
                'Historical selection changed or no longer has a unique safe target.',
              );
            }
            const liveSlice = sourceText.slice(msg.from, msg.to);
            if (liveSlice !== msg.expectedOriginal) {
              throw new Error(
                `Target LaTeX changed on disk at ${msg.relPath}:${msg.from}..${msg.to}; re-select and try again.`,
              );
            }
            const overlapsPending = [...readCurrentState(entry.projectRoot).revisions.values()]
              .filter((revision) => revision.status === 'pending' || revision.status === 'draft')
              .flatMap((revision) => revision.sourceOps)
              .some(
                (op) =>
                  (process.platform === 'win32'
                    ? path.resolve(entry.projectRoot, op.relPath).toLowerCase() ===
                      path.resolve(entry.projectRoot, msg.relPath).toLowerCase()
                    : path.resolve(entry.projectRoot, op.relPath) ===
                      path.resolve(entry.projectRoot, msg.relPath)) &&
                  replacementRangesOverlap(msg.from, msg.to, op.from, op.to),
              );
            if (overlapsPending) {
              throw new Error(
                'This historical selection overlaps a pending revision; create a comment or resolve the existing proposal first.',
              );
            }
            const opKind =
              msg.from === msg.to ? 'insert' : msg.replacement.length === 0 ? 'delete' : 'replace';
            const op = makeOp(sourceText, msg.relPath, msg.from, msg.to, msg.replacement, opKind);
            proposeRevisions(entry.projectRoot, actor, {
              batchName: `PDF Replace in ${path.basename(msg.relPath)}`,
              origin: 'manual_replace',
              revisions: [
                {
                  sourceOps: [op],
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
            const anchored = anchorPdfSelectionToSource({
              projectRoot: entry.projectRoot,
              compileRoot: entry.compileRoot,
              shadowDir: entry.shadowDir,
              pdfPath: entry.pdfPath,
              synctexPath: entry.synctexPath,
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: msg.isRegionSelection,
              pdfBuildHash: entry.pdfBuildHash,
              buildId: entry.buildId,
              sourceSnapshotId: entry.sourceSnapshotId,
              buildPublishedAt: entry.buildPublishedAt,
              isRedlinePdf: entry.mode === 'redline',
            });
            reanchorComment(entry.projectRoot, actor, msg.commentId, {
              kind: 'prebuilt',
              anchor: anchored.anchor,
            });
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          }
          case 'pdf.createComment': {
            const anchored = anchorPdfSelectionToSource({
              projectRoot: entry.projectRoot,
              compileRoot: entry.compileRoot,
              shadowDir: entry.shadowDir,
              pdfPath: entry.pdfPath,
              synctexPath: entry.synctexPath,
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: msg.isRegionSelection,
              isPointSelection: msg.isPointSelection,
              point: msg.point,
              ...(msg.nearbyText ? { nearbyText: msg.nearbyText } : {}),
              pdfBuildHash: entry.pdfBuildHash,
              buildId: entry.buildId,
              sourceSnapshotId: entry.sourceSnapshotId,
              buildPublishedAt: entry.buildPublishedAt,
              isRedlinePdf: entry.mode === 'redline',
            });
            createComment(entry.projectRoot, actor, {
              body: msg.body,
              anchor: {
                kind: 'prebuilt',
                anchor: { ...anchored.anchor, anchorId: 'ANC-PENDING' },
              },
            });
            this.callbacks.onStateMutated(entry.projectRoot);
            break;
          }
          case 'pdf.createHighlight': {
            const anchored = anchorPdfSelectionToSource({
              projectRoot: entry.projectRoot,
              compileRoot: entry.compileRoot,
              shadowDir: entry.shadowDir,
              pdfPath: entry.pdfPath,
              synctexPath: entry.synctexPath,
              page: msg.page,
              rects: msg.rects,
              selectedText: msg.selectedText,
              isRegionSelection: false,
              pdfBuildHash: entry.pdfBuildHash,
              buildId: entry.buildId,
              sourceSnapshotId: entry.sourceSnapshotId,
              buildPublishedAt: entry.buildPublishedAt,
              isRedlinePdf: entry.mode === 'redline',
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
          case 'pdf.batchAccept': {
            const state = this.readStateSafe(entry.projectRoot);
            const batch = state.batches.get(msg.batchId);
            if (batch) {
              const pending = batch.revisionIds.filter(
                (rid) => state.revisions.get(rid)?.status === 'pending',
              );
              if (pending.length > 0) {
                acceptRevisions(entry.projectRoot, actor, pending, { reason: msg.reason });
              }
            }
            this.callbacks.onStateMutated(entry.projectRoot, { resyncDocs: true });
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
        void vscode.window.showErrorMessage(
          `PalimTeX PDF View: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  async openRenderedPdf(projectRoot: string, result: RenderPdfResult): Promise<void> {
    this.buildManager.setLatestResult(result, projectRoot);
    let entry = this.projectPanels.get(projectRoot);
    if (!entry) {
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
      entry = {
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
      return;
    }

    this.ensureResourceRoots(entry, result.pdfPath);
    entry.panel.reveal(vscode.ViewColumn.Active, false);
    entry.selection?.openLatest(result.mode);
    this.applyRenderResultToEntry(entry, result);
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
    if (this.hasRenderFolder(projectRoot)) {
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
    if (this.hasArchive(projectRoot) && !this.hasRenderFolder(projectRoot)) return;
    const cfg = this.resolveCompileConfig();
    if (!cfg.allowed) return;

    void this.buildManager
      .scheduleBuild(
        projectRoot,
        {
          mode: 'proposed',
          compileRoot: entry.compileRoot,
          rootTex: entry.rootTex,
          persistShadowDir: true,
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
    const initialized = Boolean(
      found && fs.existsSync(path.join(found, 'palimtex', 'config.json')),
    );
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
    webviewPanel.onDidDispose(() => {
      msgDisp.dispose();
      this.customPanels.delete(entry);
    });
    webviewPanel.webview.html = this.buildHtml(webviewPanel.webview);
  }

  dispose(): void {
    this.buildManager.dispose();
  }
}
