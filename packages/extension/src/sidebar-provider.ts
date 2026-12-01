import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type EventActor,
  acceptRevisions,
  anchorSpan,
  completeRound,
  createComment,
  deleteComment,
  errorMessage,
  makeTodo,
  readCurrentState,
  rejectRevision,
  reopenComment,
  replyComment,
  resolveComment,
  startRound,
  verifyProject,
} from '@palimtex/core';
import { acceptBatchFromView } from './review-prompts.js';
import { buildSidebarSnapshot } from './sidebar/model.js';
import type {
  SidebarFilter,
  SidebarHostToWebviewMessage,
  SidebarWebviewToHostMessage,
} from './sidebar/protocol.js';

export interface SidebarHostCallbacks {
  resolveProjectRoot: () => string | null;
  ensureInitialized: (projectRoot: string) => Promise<boolean>;
  resolveAuthor: () => EventActor;
  onStateMutated: (projectRoot: string, opts?: { resyncDocs?: boolean }) => void;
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
}

/**
 * VS Code WebviewViewProvider powering the Unified Review Sidebar (`palimtex.reviewSidebar`).
 */
export class PalimtexSidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private currentSearchQuery = '';

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly callbacks: SidebarHostCallbacks,
  ) {}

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
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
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

  /** Switch the list to one filter (PalimTeX: Show To-dos). */
  showFilter(filter: SidebarFilter): void {
    if (!this.view) {
      this.pendingFilter = filter;
      return;
    }
    const msg: SidebarHostToWebviewMessage = { type: 'sidebar.filter', filter };
    void this.view.webview.postMessage(msg);
  }

  refresh(projectRoot?: string): void {
    if (!this.view) return;
    const root = projectRoot ?? this.callbacks.resolveProjectRoot();
    if (!root) return;
    const snapshot = buildSidebarSnapshot(root, {
      searchQuery: this.currentSearchQuery,
      includeVerify: true,
    });
    const msg: SidebarHostToWebviewMessage = { type: 'sidebar.snapshot', snapshot };
    void this.view.webview.postMessage(msg);
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')],
    };

    const msgDisp = webviewView.webview.onDidReceiveMessage(
      async (msg: SidebarWebviewToHostMessage) => {
        const root = this.callbacks.resolveProjectRoot();
        if (!root) {
          void webviewView.webview.postMessage({
            type: 'sidebar.error',
            message: 'Open a LaTeX workspace folder to use PalimTeX Review.',
          });
          return;
        }
        if (
          msg.type !== 'sidebar.ready' &&
          msg.type !== 'sidebar.refresh' &&
          !(await this.callbacks.ensureInitialized(root))
        ) {
          void webviewView.webview.postMessage({
            type: 'sidebar.error',
            message:
              'PalimTeX is not initialized. Run “PalimTeX: Initialize Current Project” to enable review actions.',
          });
          return;
        }
        const actor = this.callbacks.resolveAuthor();

        try {
          switch (msg.type) {
            case 'sidebar.ready':
            case 'sidebar.refresh':
              if (msg.type === 'sidebar.refresh' && msg.searchQuery !== undefined) {
                this.currentSearchQuery = msg.searchQuery;
              }
              this.refresh(root);
              if (msg.type === 'sidebar.ready' && this.pendingFilter) {
                this.showFilter(this.pendingFilter);
                this.pendingFilter = undefined;
              }
              break;
            case 'round.start': {
              const name =
                msg.name ??
                (await vscode.window.showInputBox({
                  prompt: 'Review Round name (optional)',
                  placeHolder: 'e.g. Round 2 — Camera-Ready',
                }));
              startRound(root, actor, { ...(name ? { name } : {}) });
              this.callbacks.onStateMutated(root);
              break;
            }
            case 'round.complete': {
              completeRound(root, actor, { roundId: msg.roundId });
              this.callbacks.onStateMutated(root);
              break;
            }
            case 'verify.run': {
              const report = verifyProject(root, { shadowCompile: false });
              this.refresh(root);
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
              this.callbacks.onStateMutated(root);
              break;
            case 'comment.resolve':
              resolveComment(root, actor, msg.commentId);
              this.callbacks.onStateMutated(root);
              break;
            case 'comment.reopen':
              reopenComment(root, actor, msg.commentId);
              this.callbacks.onStateMutated(root);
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
              this.callbacks.onStateMutated(root);
              break;
            }
            case 'comment.delete':
              deleteComment(root, actor, msg.commentId);
              this.callbacks.onStateMutated(root);
              break;
            case 'comment.makeTodo':
              makeTodo(root, actor, msg.commentId, { todoType: msg.todoType });
              this.callbacks.onStateMutated(root);
              break;
            case 'comment.locate':
              await this.callbacks.locateComment(root, msg.commentId);
              break;
            case 'revision.accept':
              acceptRevisions(root, actor, msg.revisionIds, { reason: msg.reason });
              this.callbacks.onStateMutated(root, { resyncDocs: true });
              break;
            case 'revision.reject':
              rejectRevision(root, actor, msg.revisionId, msg.reason);
              this.callbacks.onStateMutated(root);
              break;
            case 'batch.accept':
              await acceptBatchFromView(root, actor, msg.batchId, msg.reason);
              this.callbacks.onStateMutated(root, { resyncDocs: true });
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
              this.refresh(root);
              break;
          }
        } catch (err) {
          void webviewView.webview.postMessage({
            type: 'sidebar.error',
            message: errorMessage(err),
          });
        }
      },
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
