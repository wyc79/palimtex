import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type Anchor,
  type EventActor,
  type ProjectedState,
  type RenderPdfMode,
  type RenderPdfResult,
  type ResolvedPdfTarget,
  acceptRevisions,
  anchorPdfSelectionToSource,
  createComment,
  createInitialState,
  deleteComment,
  detectOverlappingComments,
  detectRevisionConflicts,
  editComment,
  findProjectRoot,
  importExternalPdfAnnotations,
  makeOp,
  promoteHighlightToComment,
  proposeRevisions,
  replacementRangesOverlap,
  readCurrentState,
  rebaseAnchor,
  reanchorComment,
  rejectRevision,
  reopenComment,
  replyComment,
  resolveComment,
  resolveSourceOffsetsToPdfBoxes,
  sha256,
} from '@palimtex/core';
import type {
  PdfHostToWebviewMessage,
  PdfMode,
  PdfWebviewToHostMessage,
} from '@palimtex/webview-pdf';
import {
  ShadowBuildManager,
  checkCompileTrust,
  detectLatexWorkshopRecipe,
} from './compile-manager.js';
import { resolvePdfOverlaysForState } from './pdf-overlays.js';
import { buildProjectSetupRequiredHtml } from './project-initialization.js';

export interface PdfViewHostCallbacks {
  ensureInitialized: (projectRoot: string) => Promise<boolean>;
  resolveAuthor: () => EventActor;
  resolveOutputDir: (projectRoot: string) => string;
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

class PdfReadonlyDocument implements vscode.CustomDocument {
  constructor(public readonly uri: vscode.Uri) {}
  dispose(): void {}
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
      availableModes: entry.standaloneExternal
        ? [entry.mode]
        : ['canonical', 'proposed', 'redline'],
      ...(entry.pdfBuildHash ? { pdfBuildHash: entry.pdfBuildHash } : {}),
      title: entry.pdfPath ? path.basename(entry.pdfPath) : 'PalimTeX PDF View',
      isRedline,
      ...(entry.nonFatalError ? { nonFatalError: entry.nonFatalError } : {}),
      compileStatus: entry.pdfPath
        ? `${entry.mode === 'canonical' ? 'Original' : entry.mode === 'redline' ? 'Redline' : 'Proposed'} · ${path.basename(entry.pdfPath)}`
        : 'Not yet compiled',
      overlays,
      comments,
      revisions,
      batches,
      conflicts,
    };
  }

  private buildStateUpdatePayload(entry: ManagedPdfPanel): PdfHostToWebviewMessage {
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
      ...(entry.pdfBuildHash ? { pdfBuildHash: entry.pdfBuildHash } : {}),
      ...(entry.nonFatalError ? { nonFatalError: entry.nonFatalError } : {}),
    };
  }

  private getWebviewResourceRoots(projectRoot: string, extraFile?: string): vscode.Uri[] {
    const roots = [
      vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
      vscode.Uri.file(projectRoot),
      vscode.Uri.file(this.callbacks.resolveOutputDir(projectRoot)),
      ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri),
    ];
    if (extraFile) {
      roots.push(vscode.Uri.file(path.dirname(extraFile)));
    }
    return roots;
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
      outputDir: this.callbacks.resolveOutputDir(entry.projectRoot),
      timestamp: false,
      persistShadowDir: true,
      allowShellEscape: cfg.allowShellEscape,
      ...(cfg.customCommand ? { customCommand: cfg.customCommand } : {}),
    });

    this.applyRenderResultToEntry(entry, result);
  }

  private applyRenderResultToEntry(entry: ManagedPdfPanel, result: RenderPdfResult): void {
    entry.resolvedSelections?.clear();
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
      void entry.panel.webview.postMessage(this.buildLoadPayload(entry));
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
  }

  private attachMessageHandler(entry: ManagedPdfPanel): vscode.Disposable {
    return entry.panel.webview.onDidReceiveMessage(async (msg: PdfWebviewToHostMessage) => {
      const actor = this.callbacks.resolveAuthor();
      try {
        switch (msg.type) {
          case 'pdf.ready':
            void entry.panel.webview.postMessage(this.buildLoadPayload(entry));
            break;
          case 'pdf.switchMode':
            if (entry.standaloneExternal) break;
            entry.mode = msg.mode;
            {
              const cached = this.buildManager.getLatestResult(entry.projectRoot, msg.mode);
              if (cached && cached.ok && cached.pdfPath && fs.existsSync(cached.pdfPath)) {
                this.applyRenderResultToEntry(entry, cached);
              } else {
                await this.runBuildForEntry(entry, msg.mode);
              }
            }
            break;
          case 'pdf.refresh':
            if (entry.standaloneExternal) {
              void entry.panel.webview.postMessage(this.buildLoadPayload(entry));
            } else {
              await this.runBuildForEntry(entry, entry.mode);
            }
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
      this.projectPanels.set(projectRoot, entry);
      const msgDisp = this.attachMessageHandler(entry);
      panel.onDidDispose(() => {
        msgDisp.dispose();
        this.projectPanels.delete(projectRoot);
      });
      panel.webview.html = this.buildHtml(panel.webview);
      return;
    }

    entry.panel.webview.options = {
      enableScripts: true,
      localResourceRoots: this.getWebviewResourceRoots(projectRoot, result.pdfPath),
    };
    entry.panel.reveal(vscode.ViewColumn.Active, false);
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
          retainContextWhenHidden: true,
          localResourceRoots: this.getWebviewResourceRoots(projectRoot),
        },
      );
      entry = { panel, projectRoot, mode };
      this.projectPanels.set(projectRoot, entry);
      const msgDisp = this.attachMessageHandler(entry);
      panel.onDidDispose(() => {
        msgDisp.dispose();
        this.projectPanels.delete(projectRoot);
      });
      panel.webview.html = this.buildHtml(panel.webview);
    } else {
      entry.panel.reveal(vscode.ViewColumn.Active, false);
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
    for (const entry of [...this.projectPanels.values(), ...this.customPanels]) {
      if (entry.projectRoot === projectRoot) {
        void entry.panel.webview.postMessage(this.buildStateUpdatePayload(entry));
      }
    }
  }

  scheduleProposedAutoRefresh(projectRoot: string): void {
    const autoRefresh = vscode.workspace
      .getConfiguration('palimtex')
      .get<boolean>('autoRefreshProposedPdf', true);
    if (!autoRefresh) return;
    const entry = this.projectPanels.get(projectRoot);
    if (!entry || entry.mode !== 'proposed') return;
    const cfg = this.resolveCompileConfig();
    if (!cfg.allowed) return;

    void this.buildManager
      .scheduleBuild(
        projectRoot,
        {
          mode: 'proposed',
          compileRoot: entry.compileRoot,
          rootTex: entry.rootTex,
          outputDir: this.callbacks.resolveOutputDir(projectRoot),
          timestamp: false,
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
            if (!result.cancelled) {
              this.applyRenderResultToEntry(entry, result);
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
    const projectRoot =
      findProjectRoot(path.dirname(document.uri.fsPath), wsRoot) ??
      wsRoot ??
      path.dirname(document.uri.fsPath);
    if (!(await this.callbacks.ensureInitialized(projectRoot))) {
      webviewPanel.webview.options = { enableScripts: false };
      webviewPanel.webview.html = buildProjectSetupRequiredHtml(projectRoot);
      return;
    }
    const pdfPath = document.uri.fsPath;
    const stem = pdfPath.replace(/\.pdf$/i, '');
    const synctexCand = [`${stem}.synctex.gz`, `${stem}.synctex`].find((p) => fs.existsSync(p));
    const pdfBuildHash = fs.existsSync(pdfPath) ? sha256(fs.readFileSync(pdfPath)) : undefined;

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
