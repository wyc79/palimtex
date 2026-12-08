import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type Comment,
  type EventActor,
  type VerifyReport,
  amendPendingRevision,
  anchorSpan,
  chooseCommentAnchorCandidate,
  closeAppliedRevision,
  completeRound,
  createComment,
  deleteComment,
  editComment,
  errorMessage,
  makeTodo,
  promoteHighlightToComment,
  readCurrentState,
  rejectRevision,
  reopenComment,
  replyComment,
  resolveComment,
  startRound,
  verifyProject,
} from '@palimtex/core';
import { runBulkReview } from './bulk-review.js';
import {
  acceptBatchFromView,
  acceptRevisionsFromView,
  confirmBulkReview,
  saveFilesOfSuggestions,
  startDictation,
} from './review-prompts.js';
import { type ProjectUpdate, projectFiles } from './project-updates.js';
import { HandledRequests } from './request-ids.js';
import { CommentDraftStore } from './comment-drafts.js';
import { timeHandler, timeStep } from './slow-steps.js';
import { buildSidebarSnapshot } from './sidebar/model.js';
import type {
  SidebarCardRef,
  SidebarDraftsToWebviewMessage as SidebarDraftsMessage,
  SidebarFilter,
  SidebarHostToWebviewMessage,
  SidebarPdfNoteMessage,
  SidebarWebviewToHostMessage,
} from './sidebar/protocol.js';

export interface SidebarHostCallbacks {
  resolveProjectRoot: () => string | null;
  ensureInitialized: (projectRoot: string) => Promise<boolean>;
  resolveAuthor: () => EventActor;
  /** Review state changed: every view of the project is updated (resolves once they are). */
  onStateMutated: (projectRoot: string, opts?: { resyncDocs?: boolean }) => void | Promise<void>;
  openPdfView: (projectRoot: string) => Promise<void>;
  importPdfAnnotations: (projectRoot: string) => Promise<void>;
  revealInDocumentView: (
    projectRoot: string,
    relPath: string,
    from?: number,
    to?: number,
    commentId?: string,
    revisionId?: string,
  ) => Promise<void>;
  revealInPdfView: (
    projectRoot: string,
    relPath?: string,
    offset?: number,
    commentId?: string,
    revisionId?: string,
  ) => Promise<void>;
  jumpToSourceOffset: (projectRoot: string, relPath: string, offset: number) => Promise<void>;
  /** Show a comment where it was made (clicking its card). */
  locateComment: (projectRoot: string, commentId: string) => Promise<void>;
  /** The notes of the reader-mode PDF in front (listed as their own group), if any. */
  readPdfNotes?: () => { fileName: string; comments: readonly Comment[] } | undefined;
  /** An action on one of those notes: saved into that PDF, not the review log. */
  pdfNoteAction?: (msg: SidebarPdfNoteMessage) => Promise<void>;
  /** The sidebar shows a project (its first use this session may take a checkpoint). */
  onProjectShown?: (projectRoot: string) => void;
}

const isPdfNoteMessage = (msg: SidebarWebviewToHostMessage): msg is SidebarPdfNoteMessage =>
  'pdfNote' in msg && msg.pdfNote === true;

/**
 * VS Code WebviewViewProvider powering the Unified Review Sidebar (`palimtex.reviewSidebar`).
 */
export class PalimtexSidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private currentSearchQuery = '';
  /** Delete, resolve and Start round sent twice (a click repeated while busy) run once. */
  private readonly handled = new HandledRequests();
  /** The last verify report of each project (verify runs when asked, not on every update). */
  private readonly verifyReports = new Map<string, VerifyReport>();
  /** The snapshot waiting to be built (requests meanwhile join it) and the one being built. */
  private queued: { root?: string; update?: ProjectUpdate; done: Promise<void> } | undefined;
  private building: Promise<void> = Promise.resolve();
  /** The project whose list the sidebar shows. */
  private shownRoot: string | undefined;
  /** Unsent reply and edit text per project (KF D21), and the project last given to the view. */
  private readonly commentDrafts: CommentDraftStore;
  private draftsRoot: string | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly callbacks: SidebarHostCallbacks,
  ) {
    this.commentDrafts = new CommentDraftStore(context.workspaceState);
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = randomUUID().replace(/-/g, '');
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-sidebar.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-sidebar.css'),
    );
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource} data:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri.toString()}" />
  <title>PalimTeX Review</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }

  /** A filter asked for before the view was showing, applied once it is ready. */
  private pendingFilter: SidebarFilter | undefined;
  /** A card a PDF pin asked for before the view was showing, revealed once it is ready. */
  private pendingReveal: { projectRoot: string; card: SidebarCardRef } | undefined;

  /**
   * Clicking a pin in PDF View: show the sidebar (without taking the focus from the PDF) with
   * that PDF's project, and its card revealed. A sidebar never shown yet is opened first.
   */
  async revealCard(projectRoot: string, card: SidebarCardRef): Promise<void> {
    if (!this.view) {
      this.pendingReveal = { projectRoot, card };
      await vscode.commands.executeCommand('workbench.view.extension.palimtex');
      return;
    }
    this.view.show(true);
    await this.render(projectRoot);
    const msg: SidebarHostToWebviewMessage = { type: 'sidebar.reveal', ...card };
    void this.view?.webview.postMessage(msg);
  }

  /** Switch the list to one filter (PalimTeX: Show To-dos). */
  showFilter(filter: SidebarFilter): void {
    if (!this.view) {
      this.pendingFilter = filter;
      return;
    }
    const msg: SidebarHostToWebviewMessage = { type: 'sidebar.filter', filter };
    void this.view.webview.postMessage(msg);
  }

  /** A verify report just run (the palette's Run Verification): kept and shown in the sidebar. */
  showVerifyReport(projectRoot: string, report: VerifyReport): void {
    this.verifyReports.set(projectRoot, report);
    this.refresh(projectRoot);
  }

  /** Show the project's list again (built without blocking; requests close together are one). */
  refresh(projectRoot?: string): void {
    void this.render(projectRoot);
  }

  /**
   * One update of the project's views (KF D8): its list, from the update's state and files. The
   * list stays on the project in front: events another project records (an agent, a build
   * finishing) refresh it only once it is shown or acted on, so a card's buttons never vanish
   * under the person's click.
   */
  applyUpdate(update: ProjectUpdate): Promise<void> {
    const shown = this.shownRoot;
    const inFront = this.callbacks.resolveProjectRoot();
    const same = (a: string | null | undefined) =>
      Boolean(a) && path.resolve(a!) === path.resolve(update.projectRoot);
    if (!update.requested && shown !== undefined && !same(shown) && !same(inFront)) {
      return Promise.resolve();
    }
    return this.render(update.projectRoot, update);
  }

  private render(projectRoot?: string, update?: ProjectUpdate): Promise<void> {
    if (this.queued) {
      this.queued.root = projectRoot ?? this.queued.root;
      if (update) this.queued.update = update;
      return this.queued.done;
    }
    const job: { root?: string; update?: ProjectUpdate; done: Promise<void> } = {
      root: projectRoot,
      update,
      done: Promise.resolve(),
    };
    job.done = this.building.then(() => {
      if (this.queued === job) this.queued = undefined;
      return this.renderNow(job.root, job.update);
    });
    this.queued = job;
    this.building = job.done.catch(() => undefined);
    return job.done;
  }

  private async renderNow(projectRoot?: string, update?: ProjectUpdate): Promise<void> {
    if (!this.view) return;
    const root = projectRoot ?? this.callbacks.resolveProjectRoot();
    if (!root) return;
    const pdfNotes = this.callbacks.readPdfNotes?.();
    const fromUpdate = update && update.projectRoot === root ? update : undefined;
    const files = fromUpdate?.files ?? projectFiles(root);
    if (!fromUpdate) await files.revalidate();
    const snapshot = await files.runText((readText) =>
      timeStep('sidebar snapshot', () =>
        buildSidebarSnapshot(root, {
          searchQuery: this.currentSearchQuery,
          includeVerify: false,
          verifyReport: this.verifyReports.get(root) ?? null,
          ...(pdfNotes ? { pdfNotes } : {}),
          ...(fromUpdate ? { state: fromUpdate.state } : {}),
          readText,
        }),
      ),
    );
    const msg: SidebarHostToWebviewMessage = { type: 'sidebar.snapshot', snapshot };
    this.shownRoot = root;
    // A project's drafts, when it has any, go just before its first list (KF D21); a list for
    // another project with none sent starts the view's drafts empty.
    if (this.draftsRoot !== root) {
      this.draftsRoot = root;
      const kept = this.commentDrafts.get(`sidebar:${root}`) as SidebarDraftsMessage['drafts'];
      if (kept.length > 0) {
        const drafts: SidebarHostToWebviewMessage = {
          type: 'sidebar.drafts',
          projectRoot: root,
          drafts: kept,
        };
        void this.view?.webview.postMessage(drafts);
      }
    }
    void this.view?.webview.postMessage(msg);
  }

  /** Tell the webview a request is done (its buttons wait for this). */
  private done(webview: vscode.Webview, requestId: string | undefined): void {
    if (requestId === undefined) return;
    const msg: SidebarHostToWebviewMessage = { type: 'sidebar.done', requestId };
    void webview.postMessage(msg);
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')],
    };

    const msgDisp = webviewView.webview.onDidReceiveMessage((msg: SidebarWebviewToHostMessage) =>
      timeHandler(`sidebar ${msg.type}`, async () => {
        // Dictation and a reader-mode PDF's notes (they live in that PDF) need no project setup.
        if (msg.type === 'dictate') {
          await startDictation();
          return;
        }
        if (msg.type === 'sidebar.draftsChanged') {
          this.commentDrafts.set(`sidebar:${msg.projectRoot}`, msg.drafts);
          return;
        }
        const requestId = 'requestId' in msg ? msg.requestId : undefined;
        if (!this.handled.first(requestId)) {
          // The same click again (sent while the host was busy): it was done once.
          this.done(webviewView.webview, requestId);
          return;
        }
        const fail = (message: string) => {
          void webviewView.webview.postMessage({ type: 'sidebar.error', message });
          this.done(webviewView.webview, requestId);
        };
        if (isPdfNoteMessage(msg)) {
          try {
            await this.callbacks.pdfNoteAction?.(msg);
            this.done(webviewView.webview, requestId);
          } catch (err) {
            fail(errorMessage(err));
          }
          return;
        }
        const root = this.callbacks.resolveProjectRoot();
        if (!root) {
          fail('Open a LaTeX workspace folder to use PalimTeX Review.');
          return;
        }
        if (
          msg.type !== 'sidebar.ready' &&
          msg.type !== 'sidebar.refresh' &&
          !(await this.callbacks.ensureInitialized(root))
        ) {
          fail(
            'PalimTeX is not initialized. Run “PalimTeX: Initialize Current Project” to enable review actions.',
          );
          return;
        }
        const actor = this.callbacks.resolveAuthor();

        try {
          switch (msg.type) {
            case 'sidebar.ready':
            case 'sidebar.refresh': {
              // A view started (again): it gets its project's drafts with the first list.
              if (msg.type === 'sidebar.ready') this.draftsRoot = undefined;
              if (msg.type === 'sidebar.refresh' && msg.searchQuery !== undefined) {
                this.currentSearchQuery = msg.searchQuery;
              }
              // Opened by a pin: that PDF's project, with its card revealed.
              const opened = msg.type === 'sidebar.ready' ? this.pendingReveal : undefined;
              if (opened) this.pendingReveal = undefined;
              if (msg.type === 'sidebar.ready') {
                this.callbacks.onProjectShown?.(opened?.projectRoot ?? root);
              }
              await this.render(opened?.projectRoot ?? root);
              if (msg.type === 'sidebar.ready' && this.pendingFilter) {
                this.showFilter(this.pendingFilter);
                this.pendingFilter = undefined;
              }
              if (opened) {
                const reveal: SidebarHostToWebviewMessage = {
                  type: 'sidebar.reveal',
                  ...opened.card,
                };
                void webviewView.webview.postMessage(reveal);
              }
              break;
            }
            case 'round.start': {
              const name =
                msg.name ??
                (await vscode.window.showInputBox({
                  prompt: 'Review Round name (optional)',
                  placeHolder: 'e.g. Round 2 — Camera-Ready',
                }));
              startRound(root, actor, { ...(name ? { name } : {}) });
              this.done(webviewView.webview, requestId);
              await this.callbacks.onStateMutated(root);
              break;
            }
            case 'round.complete': {
              completeRound(root, actor, { roundId: msg.roundId });
              await this.callbacks.onStateMutated(root);
              break;
            }
            case 'verify.run': {
              const report = timeStep('verify', () =>
                verifyProject(root, { shadowCompile: false }),
              );
              this.verifyReports.set(root, report);
              await this.render(root);
              void vscode.window.showInformationMessage(
                `PalimTeX Verify: ${report.summary.errors} error(s), ${report.summary.warnings} warning(s) across ${report.summary.filesChecked} file(s).`,
              );
              break;
            }
            case 'pdf.open':
              await this.callbacks.openPdfView(root);
              break;
            case 'pdf.importAnnotations':
              await this.callbacks.importPdfAnnotations(root);
              break;
            case 'comment.reply':
              replyComment(root, actor, msg.commentId, msg.body);
              await this.callbacks.onStateMutated(root);
              break;
            case 'comment.edit':
              editComment(root, actor, msg.commentId, msg.body);
              await this.callbacks.onStateMutated(root);
              break;
            case 'comment.promote':
              promoteHighlightToComment(root, actor, msg.commentId, msg.body);
              await this.callbacks.onStateMutated(root);
              break;
            case 'bulk':
              if (msg.action === 'acceptSuggestions') await saveFilesOfSuggestions(root, msg.ids);
              await runBulkReview(root, actor, msg, confirmBulkReview);
              await this.callbacks.onStateMutated(root, {
                resyncDocs: msg.action === 'acceptSuggestions',
              });
              break;
            case 'comment.resolve':
              resolveComment(root, actor, msg.commentId);
              this.done(webviewView.webview, requestId);
              await this.callbacks.onStateMutated(root);
              break;
            case 'comment.reopen':
              reopenComment(root, actor, msg.commentId);
              await this.callbacks.onStateMutated(root);
              break;
            case 'comment.supersede': {
              const state = readCurrentState(root);
              const oldComment = state.comments.get(msg.commentId);
              if (!oldComment) break;
              const newBody =
                msg.body ??
                (await vscode.window.showInputBox({
                  prompt: `New editorial instruction superseding ${msg.commentId}`,
                  value: oldComment.body,
                }));
              if (!newBody || !newBody.trim()) break;
              const { relPath, from, to } = anchorSpan(oldComment.anchor);
              createComment(root, actor, {
                body: newBody.trim(),
                supersedesCommentIds: [msg.commentId],
                anchor:
                  relPath && from !== undefined && to !== undefined
                    ? { relPath, from, to }
                    : {
                        kind: 'pdf_only',
                        pdf: oldComment.anchor.historical.pdf ?? {
                          page: 1,
                          rects: [{ x: 72, y: 72, w: 40, h: 16 }],
                        },
                      },
              });
              await this.callbacks.onStateMutated(root);
              break;
            }
            case 'comment.delete':
              deleteComment(root, actor, msg.commentId);
              this.done(webviewView.webview, requestId);
              await this.callbacks.onStateMutated(root);
              break;
            case 'comment.makeTodo':
              makeTodo(root, actor, msg.commentId, { todoType: msg.todoType });
              await this.callbacks.onStateMutated(root);
              break;
            case 'comment.chooseAnchor': {
              // Anchored on the passage chosen, if it is still where it was listed (KF D27).
              const files = projectFiles(root);
              await files.revalidate();
              try {
                await files.runText((readText) =>
                  chooseCommentAnchorCandidate(
                    root,
                    actor,
                    msg.commentId,
                    {
                      candidate: msg.candidate,
                      expected: { relPath: msg.relPath, from: msg.from },
                    },
                    { readText },
                  ),
                );
              } catch (error) {
                this.refresh(root); // The list as the text is now, to choose again.
                throw error;
              }
              this.done(webviewView.webview, requestId);
              await this.callbacks.onStateMutated(root);
              break;
            }
            case 'comment.locate':
              await this.callbacks.locateComment(root, msg.commentId);
              break;
            case 'revision.accept':
              await acceptRevisionsFromView(root, actor, msg.revisionIds, msg.reason);
              await this.callbacks.onStateMutated(root, { resyncDocs: true });
              break;
            case 'revision.reject':
              rejectRevision(root, actor, msg.revisionId, msg.reason);
              await this.callbacks.onStateMutated(root);
              break;
            case 'revision.close':
              // Already in the file (KF D25): recorded as closed, no file changes.
              closeAppliedRevision(root, actor, msg.revisionId);
              await this.callbacks.onStateMutated(root);
              break;
            case 'revision.amend': {
              const [op, ...more] =
                readCurrentState(root).revisions.get(msg.revisionId)?.sourceOps ?? [];
              if (!op || more.length > 0) {
                throw new Error(
                  `${msg.revisionId} cannot be edited here: it does not make exactly one change.`,
                );
              }
              amendPendingRevision(root, actor, msg.revisionId, {
                sourceOps: [{ ...op, replacement: msg.replacement }],
                ...(msg.explanation !== undefined ? { explanation: msg.explanation } : {}),
                reason: 'Amended pending proposal in the review sidebar',
              });
              await this.callbacks.onStateMutated(root);
              break;
            }
            case 'batch.accept':
              await acceptBatchFromView(root, actor, msg.batchId, msg.reason);
              await this.callbacks.onStateMutated(root, { resyncDocs: true });
              break;
            case 'reveal.doc':
              await this.callbacks.revealInDocumentView(
                root,
                msg.relPath,
                msg.from,
                msg.to,
                msg.commentId,
                msg.revisionId,
              );
              break;
            case 'reveal.pdf':
              await this.callbacks.revealInPdfView(
                root,
                msg.relPath,
                msg.offset,
                msg.commentId,
                msg.revisionId,
              );
              break;
            case 'jump.source':
              await this.callbacks.jumpToSourceOffset(
                root,
                path.normalize(msg.relPath),
                msg.offset ?? 0,
              );
              break;
            case 'history.search':
              this.currentSearchQuery = msg.query;
              await this.render(root);
              break;
          }
        } catch (err) {
          fail(errorMessage(err));
        }
      }),
    );

    webviewView.onDidDispose(() => {
      msgDisp.dispose();
      if (this.view === webviewView) {
        this.view = undefined;
      }
    });

    webviewView.webview.html = this.buildHtml(webviewView.webview);
  }
}
