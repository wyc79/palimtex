import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type AcceptRevisionsResult,
  type AsyncProjectFileReader,
  type Comment,
  type EventActor,
  type VerifyReport,
  amendPendingRevision,
  anchorSpan,
  chooseCommentAnchorCandidate,
  commentsWithTypedQuote,
  closeAppliedRevision,
  completeRound,
  createComment,
  deleteComment,
  editComment,
  errorMessage,
  isTodoComment,
  listNotUtf8Files,
  listProjectRoots,
  makeTodo,
  noteRevision,
  placeComments,
  promoteHighlightToComment,
  readCurrentState,
  ReplacedFileChangedError,
  ShownNames,
  readCommentThreads,
  readingOnce,
  rejectAndInstruct,
  rejectRevision,
  reopenComment,
  replyComment,
  requestAgent,
  restoreChange,
  takeBackFromAgent,
  resolveComment,
  startRound,
  verifyProject,
  withDollarSigns,
} from '@palimtex/core';
import {
  canSendToAgent,
  inApp,
  launchAgentForRequest,
  sendDestinations,
  tellTakenBack,
} from './agent-launch.js';
import { type OriginalViews, acceptBeforeSending } from './send-accept.js';
import { runBulkReview } from './bulk-review.js';
import {
  type DictatedAt,
  acceptBatchFromView,
  acceptRevisionsFromView,
  confirmBulkReview,
  saveFilesOfSuggestions,
  startDictation,
  unsavedTextsOf,
} from './review-prompts.js';
import { type ProjectUpdate, projectFiles } from './project-updates.js';
import { showReplacedFiles, tellKeptFiles } from './replaced-files.js';
import { HandledRequests } from './request-ids.js';
import { colorsAttribute, keepColors } from './change-colors.js';
import { CommentDraftStore } from './comment-drafts.js';
import { DraftPictures, PictureArrivals, PictureLooks } from './comment-pictures.js';
import { timeHandler, timeStep } from './slow-steps.js';
import { ReferencesSection } from './settings/references.js';
import { agentAnswered } from './sidebar/calm-list.js';
import { buildSidebarSnapshot, picturesShown } from './sidebar/model.js';
import { changesToSend } from './sidebar/send-panel.js';
import { SIDE_TABS_SETTING, sideTabsInApp } from './settings/panel.js';
import { agentSaidOn, approvalWords, sidebarThread } from './sidebar/threads.js';
import type { LitPlace } from '@palimtex/webview-doc';
import type {
  SidebarCardRef,
  SidebarCommentItem,
  SidebarDraftsToWebviewMessage as SidebarDraftsMessage,
  SidebarFilter,
  SidebarHostToWebviewMessage,
  SidebarPdfNoteMessage,
  SidebarWebviewToHostMessage,
} from './sidebar/protocol.js';
import { askForName, mustAskForName, whyRefused } from './author-name.js';
import { asShown } from './shown.js';

export interface SidebarHostCallbacks {
  resolveProjectRoot: () => string | null;
  ensureInitialized: (projectRoot: string) => Promise<boolean>;
  resolveAuthor: (projectRoot?: string) => EventActor;
  /** The history now, as every view shows it: for a list shown without an update. */
  historyNow?: (projectRoot: string) => Promise<Pick<ProjectUpdate, 'state' | 'log'> | undefined>;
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
  /** Show a suggestion on the PDF View in front; false when none is, or it draws no mark for it. */
  revealSuggestionInFront?: (
    projectRoot: string,
    revisionId: string,
    /** Which of its changes, by where it starts. */
    from?: number,
  ) => Promise<boolean>;
  /** A document's Proposed PDF, compiled when there is none as its suggestions are now. */
  showProposedPdf?: (projectRoot: string, document: string) => Promise<void>;
  /** The notes of the reader-mode PDF in front (listed as their own group), if any. */
  readPdfNotes?: () => { fileName: string; comments: readonly Comment[] } | undefined;
  /** An action on one of those notes: saved into that PDF, not the review log. */
  pdfNoteAction?: (msg: SidebarPdfNoteMessage) => Promise<void>;
  /** The sidebar shows a project (its first use this session may take a checkpoint). */
  onProjectShown?: (projectRoot: string) => void;
  /** The sidebar came into sight, or went out of it: hidden, or another view in its place. */
  onShown?: (shown: boolean) => void;
  /** What the cards open in the sidebar are about: lit in both views until the next (KF D127). */
  onLit?: (projectRoot: string, places: readonly LitPlace[]) => void;
  /**
   * The document (root `.tex`) of the view in front, VS Code's active editor (KF D30): Send to
   * Agent's list offers it first. PDF View, Document View and the text editor of any of its
   * files are the same document.
   */
  documentInFront?: (projectRoot: string) => string | undefined;
  /**
   * Where a document's new Original is shown, or compiled, after Send to Agent's Accept and Send
   * (KF D45): PDF View. Without it the suggestions are still accepted, and nothing is compiled.
   */
  originalViews?: OriginalViews;
}

/**
 * Where a message came from: the sidebar, the Review Threads page in the editor area, or the
 * History and To-dos pages (the desktop app's tabs, KF D118).
 */
type Surface = 'sidebar' | 'threads' | 'history' | 'todos';

/** The pages besides the sidebar: each a panel of its own on the same list. */
const PAGES = {
  threads: { viewType: 'palimtex.reviewThreads', title: 'PalimTeX: Review Threads' },
  history: { viewType: 'palimtex.history', title: 'PalimTeX: History' },
  todos: { viewType: 'palimtex.todos', title: 'PalimTeX: To-dos' },
} as const;
type Page = keyof typeof PAGES;

const isPdfNoteMessage = (msg: SidebarWebviewToHostMessage): msg is SidebarPdfNoteMessage =>
  'pdfNote' in msg && msg.pdfNote === true;

/** What the sidebar and its pages ask for that is recorded as the person's. */
const WRITES: ReadonlySet<SidebarWebviewToHostMessage['type']> = new Set([
  ...(['comment.reply', 'comment.edit', 'comment.promote', 'comment.resolve'] as const),
  ...(['comment.reopen', 'comment.supersede', 'comment.delete', 'comment.makeTodo'] as const),
  ...(['comment.chooseAnchor', 'todo.add', 'bulk', 'round.start', 'round.complete'] as const),
  ...(['revision.accept', 'revision.reject', 'revision.rejectAndInstruct'] as const),
  ...(['revision.close', 'revision.amend', 'revision.note', 'batch.accept'] as const),
  ...(['history.restore', 'agent.takeBack', 'agent.send', 'agent.answer'] as const),
  ...(['pdf.importAnnotations'] as const),
]);

/**
 * VS Code WebviewViewProvider powering the Unified Review Sidebar (`palimtex.reviewSidebar`).
 */
export class PalimtexSidebarProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private currentSearchQuery = '';
  /**
   * Whether the sidebar's view lists by the paper's sections (it says so when it starts): the
   * desktop app's list, which leaves to-dos to the To-dos page.
   */
  private listsSections = false;
  /** Delete, resolve and Start round sent twice (a click repeated while busy) run once. */
  private readonly handled = new HandledRequests();
  /** The last verify report of each project (verify runs when asked, not on every update). */
  private readonly verifyReports = new Map<string, VerifyReport>();
  /** The snapshot waiting to be built (requests meanwhile join it) and the one being built. */
  private queued:
    { root?: string; update?: ProjectUpdate; skipQuotes: boolean; done: Promise<void> } | undefined;
  private building: Promise<void> = Promise.resolve();
  /** The project whose list the sidebar shows. */
  private shownRoot: string | undefined;
  /** The project whose list was last asked for; it may still be being built. */
  private wantedRoot: string | undefined;
  /** Each project's files that are not UTF-8, as last looked at. */
  private readonly notUtf8Files = new Map<string, readonly string[]>();
  /** Comments whose quote this window had looked for in the cited paper's PDF. */
  private readonly quotesLookedFor = new Set<string>();
  /** One ReferencesSection per paper, so looks coalesce and close when the sidebar disposes. */
  private readonly referenceSections = new Map<string, ReferencesSection>();
  private disposed = false;
  /** Unsent reply and edit text per project (KF D21), and the project last given to each view. */
  private readonly commentDrafts: CommentDraftStore;
  /** The pictures in them. */
  private readonly draftPictures: DraftPictures;
  private readonly showAgain = (root: string) => {
    if (root === this.shownRoot) this.refresh(root);
  };
  private readonly arrivals = new PictureArrivals(this.showAgain);
  private readonly looks = new PictureLooks(this.showAgain);
  private readonly draftsRoot = new Map<Surface, string>();
  /**
   * The pages besides the sidebar: Review Threads, every thread of the project on one page
   * (request 4), History, what the paper took and turned down (KF D118), and To-dos.
   */
  private readonly pages = new Map<Page, vscode.WebviewPanel>();
  /** A to-do's card asked for before the To-dos page had started, revealed once it has. */
  private pendingTodo: SidebarCardRef | undefined;
  /** What the cards open in the sidebar, and on the To-dos page, are about (KF D127). */
  private readonly litBy = new Map<Surface, readonly LitPlace[]>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly callbacks: SidebarHostCallbacks,
  ) {
    this.commentDrafts = new CommentDraftStore(context.workspaceState);
    this.draftPictures = new DraftPictures(context);
    context.subscriptions?.push(this.arrivals, this);
  }

  /** Close every reference look started by this sidebar when the extension stops. */
  dispose(): void {
    this.disposed = true;
    for (const section of this.referenceSections.values()) section.close();
    this.referenceSections.clear();
  }

  /** What its pages may load: their own code, the open folder's pictures (KF D81), drafts'. */
  private resourceRoots(): vscode.Uri[] {
    return [
      vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
      ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri),
      this.draftPictures.folder,
    ];
  }

  private buildHtml(webview: vscode.Webview, surface: Surface = 'sidebar'): string {
    const nonce = randomUUID().replace(/-/g, '');
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-sidebar.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-sidebar.css'),
    );
    return `<!DOCTYPE html>
<html lang="en"${colorsAttribute()}>
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource} data:; img-src ${webview.cspSource} data:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri.toString()}" />
  <title>${surface === 'sidebar' ? 'PalimTeX Review' : PAGES[surface].title}</title>
</head>
<body>
  <div id="app" data-mode="${surface}"${this.draftPictures.attribute(webview)}></div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }

  /** A filter asked for before the view was showing, applied once it is ready. */
  private pendingFilter: SidebarFilter | undefined;
  /** A card a PDF pin asked for before the view was showing, revealed once it is ready. */
  private pendingReveal: { projectRoot: string; card: SidebarCardRef } | undefined;
  /** Send to Agent's list asked for before the view was showing, opened once it is ready. */
  private pendingSend: { projectRoot: string; frontDocument?: string } | undefined;

  /**
   * Send to Agent… (the command, PDF View's and Document View's title bars): show the sidebar
   * with the project's unsent comments and replies listed, all ticked, the whole project chosen
   * and `frontDocument` offered first to narrow it to (KF D31).
   */
  async openSendPanel(projectRoot: string, frontDocument?: string): Promise<void> {
    if (!this.view) {
      this.pendingSend = { projectRoot, ...(frontDocument ? { frontDocument } : {}) };
      await vscode.commands.executeCommand('workbench.view.extension.palimtex');
      return;
    }
    this.view.show(false);
    await this.render(projectRoot);
    void this.view?.webview.postMessage(this.sendPanelMessage(projectRoot, frontDocument));
  }

  private sendPanelMessage(root: string, frontDocument?: string): SidebarHostToWebviewMessage {
    return {
      type: 'sidebar.sendPanel',
      ...(frontDocument ? { frontDocument } : {}),
      destinations: sendDestinations(root),
    };
  }

  /**
   * PalimTeX: Review Threads: one page in the editor area listing every comment thread of the
   * project in full, with filters, acting through the sidebar's own handlers (request 4).
   */
  openThreadsPage(projectRoot: string): Promise<void> {
    return this.openPage('threads', projectRoot);
  }

  /**
   * History (the desktop app's History tab, KF D118): what the paper took and turned down, newest
   * first, each with Revert or Bring back. Not a command of VS Code's.
   */
  openHistoryPage(projectRoot: string): Promise<void> {
    return this.openPage('history', projectRoot);
  }

  /**
   * To-dos (the desktop app's To-dos tab): the open ones in the paper's order, adding one and
   * marking one done. Not a command of VS Code's, whose sidebar has them under its To-dos filter.
   */
  openTodosPage(projectRoot: string, preserveFocus = false): Promise<void> {
    return this.openPage('todos', projectRoot, preserveFocus);
  }

  private async openPage(page: Page, projectRoot: string, preserveFocus = false): Promise<void> {
    const open = this.pages.get(page);
    if (open) {
      open.reveal(undefined, preserveFocus);
      await this.render(projectRoot);
      return;
    }
    const viewColumn = vscode.ViewColumn.Active;
    const panel = vscode.window.createWebviewPanel(
      PAGES[page].viewType,
      PAGES[page].title,
      preserveFocus ? { viewColumn, preserveFocus } : viewColumn,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: this.resourceRoots(),
      },
    );
    this.pages.set(page, panel);
    this.draftsRoot.delete(page);
    const msgDisp = panel.webview.onDidReceiveMessage((msg: SidebarWebviewToHostMessage) =>
      timeHandler(`${page} page ${msg.type}`, () => this.handleMessage(panel.webview, msg, page)),
    );
    panel.onDidDispose(() => {
      msgDisp.dispose();
      if (this.pages.get(page) !== panel) return;
      this.pages.delete(page);
      if (this.litBy.has(page)) this.light(page, projectRoot, []);
    });
    panel.webview.html = this.buildHtml(panel.webview, page);
    keepColors(panel);
    await this.render(projectRoot);
  }

  /**
   * Clicking a pin in PDF View: show the sidebar (without taking the focus from the PDF) with
   * that PDF's project, and its card revealed. A sidebar never shown yet is opened first.
   */
  async revealCard(projectRoot: string, card: SidebarCardRef): Promise<void> {
    if (this.isOnTodosPage(projectRoot, card)) {
      const started = this.pages.has('todos');
      if (!started) this.pendingTodo = card;
      await this.openTodosPage(projectRoot, true);
      if (started) this.tellTodosPage(card);
      return;
    }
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

  /** Whether a card is on the To-dos page only: the app's Review lists no other to-dos. */
  private isOnTodosPage(projectRoot: string, card: SidebarCardRef): boolean {
    if (!this.listsSections || card.kind !== 'comment' || card.pdfNote) return false;
    const { state, threads } = readCommentThreads(projectRoot);
    const comment = state.comments.get(card.id);
    if (!comment || !isTodoComment(comment)) return false;
    const thread = threads.get(card.id) ?? [];
    return !agentAnswered({
      thread: sidebarThread(comment, thread, state, new ShownNames(state)),
    });
  }

  private tellTodosPage(card: SidebarCardRef): void {
    const msg: SidebarHostToWebviewMessage = { type: 'sidebar.reveal', ...card };
    void this.pages.get('todos')?.webview.postMessage(msg);
  }

  /**
   * Both views light what the cards open in the sidebar or on the To-dos page are about, whichever
   * was opened last; with none open there, what is still open on the other.
   */
  private light(surface: Surface, projectRoot: string, places: readonly LitPlace[]): void {
    this.litBy.set(surface, places);
    const other = [...this.litBy.values()].find((open) => open.length > 0);
    this.callbacks.onLit?.(projectRoot, places.length > 0 ? places : (other ?? []));
  }

  /**
   * A comment or suggestion shown in the paper by its id, as clicking its card does; one that
   * only changes pictures shows its card instead (it has no words to go to). False when the
   * project has none of that id.
   */
  async showItem(projectRoot: string, id: string): Promise<boolean> {
    const state = readCurrentState(projectRoot);
    if (state.comments.has(id)) {
      await this.callbacks.locateComment(projectRoot, id);
      return true;
    }
    const revision = state.revisions.get(id);
    if (!revision) return false;
    const op = revision.sourceOps[0];
    if (!op) {
      await this.revealCard(projectRoot, { kind: 'revision', id });
      return true;
    }
    if (!(await this.callbacks.revealSuggestionInFront?.(projectRoot, id))) {
      await this.callbacks.revealInDocumentView(
        projectRoot,
        op.relPath,
        op.from,
        op.to,
        undefined,
        id,
      );
    }
    return true;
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

  /** Whether pictures that cards wait for have come (KF D130): how many. */
  lookForPictures(): Promise<number> {
    return this.arrivals.look();
  }

  /** The project whose list is shown, if any is. */
  get shownProject(): string | undefined {
    return this.shownRoot;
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

  private render(
    projectRoot?: string,
    update?: ProjectUpdate,
    { skipQuotes = Boolean(update?.look) }: { skipQuotes?: boolean } = {},
  ): Promise<void> {
    this.wantedRoot =
      projectRoot ?? this.queued?.root ?? this.callbacks.resolveProjectRoot() ?? undefined;
    if (this.queued) {
      this.queued.root = projectRoot ?? this.queued.root;
      if (update) this.queued.update = update;
      this.queued.skipQuotes = this.queued.skipQuotes && skipQuotes;
      return this.queued.done;
    }
    const job: {
      root?: string;
      update?: ProjectUpdate;
      skipQuotes: boolean;
      done: Promise<void>;
    } = {
      root: projectRoot,
      update,
      skipQuotes,
      done: Promise.resolve(),
    };
    job.done = this.building.then(() => {
      if (this.queued === job) this.queued = undefined;
      return this.renderNow(job.root, job.update, job.skipQuotes);
    });
    this.queued = job;
    this.building = job.done.catch(() => undefined);
    return job.done;
  }

  /**
   * Look for the paper's files that cannot be changed, once the list is shown: a file slow to
   * download never holds it back. Found others than before, the list is shown again with them.
   */
  private async lookForNotUtf8(
    root: string,
    files: AsyncProjectFileReader,
    skipQuotes = false,
  ): Promise<void> {
    let found: readonly string[];
    try {
      found = await files.runText((readText) =>
        readingOnce(() => listNotUtf8Files(root, { isUtf8: files.isUtf8, readText })),
      );
    } catch {
      return; // No document to look at, or it cannot be read now.
    }
    if (found.join('\n') === (this.notUtf8Files.get(root) ?? []).join('\n')) return;
    this.notUtf8Files.set(root, found);
    // Not when the person has gone on to another project meanwhile.
    if (this.shownRoot === root && this.wantedRoot === root) {
      await this.render(root, undefined, { skipQuotes });
    }
  }

  private async renderNow(
    projectRoot?: string,
    update?: ProjectUpdate,
    skipQuotes = Boolean(update?.look),
  ): Promise<void> {
    if (!this.view && this.pages.size === 0) return;
    const root = projectRoot ?? this.callbacks.resolveProjectRoot();
    if (!root) return;
    const pdfNotes = this.callbacks.readPdfNotes?.();
    const fromUpdate = update && update.projectRoot === root ? update : undefined;
    const files = fromUpdate?.files ?? projectFiles(root);
    if (!fromUpdate) await files.revalidate();
    const now = fromUpdate ?? (await this.callbacks.historyNow?.(root));
    const snapshot = await files.runText((readText) =>
      timeStep('sidebar snapshot', () =>
        readingOnce(() =>
          buildSidebarSnapshot(root, {
            searchQuery: this.currentSearchQuery,
            includeVerify: false,
            verifyReport: this.verifyReports.get(root) ?? null,
            ...(pdfNotes ? { pdfNotes } : {}),
            ...(now ? { state: now.state } : {}),
            ...(now?.log ? { log: now.log } : {}),
            readText,
            hashOf: files.hashOf,
            unsavedTexts: unsavedTextsOf(root),
            notUtf8Files: this.notUtf8Files.get(root) ?? [],
            // Only the Review Threads page orders files as their document reads them.
            readingOrder: this.pages.has('threads'),
            // Only a list in the paper's order needs them.
            sections: this.listsSections || this.pages.has('todos'),
            me: this.callbacks.resolveAuthor(root).name,
            // Only the History page lists what was decided, and where it is now.
            history: this.pages.has('history'),
          }),
        ),
      ),
    );
    const tabs = this.listsSections ? await sideTabsInApp() : undefined;
    if (tabs?.some(({ id, on }) => id === 'todos' && !on)) snapshot.todosTabOff = true;
    const pictures = picturesShown(snapshot);
    const looking = this.looks.look(root, pictures);
    if (looking) await looking;
    this.shownRoot = root;
    this.arrivals.watch(root, pictures);
    // How much waits for the next send (the desktop app says it on its Send to Agent button).
    void vscode.commands.executeCommand('setContext', 'palimtex.unsent', snapshot.unsent.length);
    // And the person's own changes it would send to be checked (KF D116).
    void vscode.commands.executeCommand(
      'setContext',
      'palimtex.toCheck',
      changesToSend(snapshot).length,
    );
    // The sidebar and its pages show the same project's list.
    const shownIn: Array<[Surface, vscode.Webview | undefined]> = [
      ['sidebar', this.view?.webview],
      ['threads', this.pages.get('threads')?.webview],
      ['history', this.pages.get('history')?.webview],
      ['todos', this.pages.get('todos')?.webview],
    ];
    for (const [surface, webview] of shownIn) {
      if (!webview) continue;
      // A project's drafts, when it has any, go just before its first list (KF D21); a list for
      // another project with none sent starts the view's drafts empty.
      if (this.draftsRoot.get(surface) !== root) {
        this.draftsRoot.set(surface, root);
        const kept = this.commentDrafts.get(`${surface}:${root}`) as SidebarDraftsMessage['drafts'];
        if (kept.length > 0) {
          const drafts: SidebarHostToWebviewMessage = {
            type: 'sidebar.drafts',
            projectRoot: root,
            drafts: kept,
          };
          void webview.postMessage(drafts);
        }
      }
      const msg: SidebarHostToWebviewMessage = {
        type: 'sidebar.snapshot',
        snapshot,
        projectUri: webview.asWebviewUri(vscode.Uri.file(root)).toString(),
      };
      void webview.postMessage(msg);
    }
    void this.lookForNotUtf8(root, files, skipQuotes || Boolean(fromUpdate?.look));
    if (!skipQuotes && !fromUpdate?.look) {
      this.lookForQuotes(root, [...snapshot.openComments, ...snapshot.historicalComments]);
    }
  }

  /**
   * In the app: comments quote a cited paper with no record that it was checked, as those of
   * earlier versions do. Looking for the references checks their words too, once for each comment
   * in a window; what is found is in the history, and so in the list (KF D186).
   */
  private lookForQuotes(root: string, comments: readonly SidebarCommentItem[]): void {
    if (!inApp() || this.disposed) return;
    const before = this.quotesLookedFor.size;
    for (const { commentId } of commentsWithTypedQuote(comments)) {
      this.quotesLookedFor.add(`${root} ${commentId}`);
    }
    if (this.quotesLookedFor.size > before) {
      const key = path.resolve(root);
      let section = this.referenceSections.get(key);
      if (!section) {
        section = new ReferencesSection(root, () => {});
        this.referenceSections.set(key, section);
      }
      void section.look();
    }
  }

  /** Tell the webview a request is done (its buttons wait for this). */
  private done(
    webview: vscode.Webview,
    requestId: string | undefined,
    opts: { kept?: boolean } = {},
  ): void {
    if (requestId === undefined) return;
    const msg: SidebarHostToWebviewMessage = {
      type: 'sidebar.done',
      requestId,
      ...(opts.kept ? { kept: true } : {}),
    };
    void webview.postMessage(msg);
  }

  /** Where a comment is, for the words around it; only the desktop app asks for them. */
  private placeOf(commentId: string | undefined): DictatedAt | undefined {
    const root = this.shownRoot ?? this.callbacks.resolveProjectRoot();
    if (!commentId || !root || !inApp()) return undefined;
    try {
      const comment = readCurrentState(root).comments.get(commentId);
      const at = comment && anchorSpan(comment.anchor);
      return at?.relPath ? { file: path.join(root, at.relPath), offset: at.from } : undefined;
    } catch {
      return undefined; // a history that cannot be read keeps nobody from speaking
    }
  }

  /** One message from the sidebar or the Review Threads page, run through core. */
  private async handleMessage(
    webview: vscode.Webview,
    msg: SidebarWebviewToHostMessage,
    surface: Surface,
  ): Promise<void> {
    // Dictation and a reader-mode PDF's notes (they live in that PDF) need no project setup.
    if (msg.type === 'dictate') {
      await startDictation(this.placeOf(msg.commentId));
      return;
    }
    if (msg.type === 'sidebar.draftsChanged') {
      this.commentDrafts.set(`${surface}:${msg.projectRoot}`, msg.drafts);
      return;
    }
    if (msg.type === 'review.lit') {
      this.light(surface, msg.projectRoot, msg.places);
      return;
    }
    const pictureDone = this.draftPictures.handle(webview, msg, this.shownRoot);
    if (pictureDone) return pictureDone;
    const requestId = 'requestId' in msg ? msg.requestId : undefined;
    if (!this.handled.first(requestId)) {
      // The same click again (sent while the host was busy): it was done once.
      this.done(webview, requestId);
      return;
    }
    const fail = (message: string, projectRoot?: string) => {
      void webview.postMessage({
        type: 'sidebar.error',
        message: projectRoot ? asShown(projectRoot, message) : message,
        ...(requestId === undefined ? {} : { requestId }),
      } satisfies SidebarHostToWebviewMessage);
      this.done(webview, requestId);
    };
    if (isPdfNoteMessage(msg)) {
      try {
        await this.callbacks.pdfNoteAction?.(msg);
        this.done(webview, requestId);
      } catch (err) {
        fail(errorMessage(err));
      }
      return;
    }
    // The page acts on the project it lists (the sidebar's); the sidebar on the one in front.
    const root =
      surface !== 'sidebar'
        ? (this.shownRoot ?? this.callbacks.resolveProjectRoot())
        : this.callbacks.resolveProjectRoot();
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
    if (WRITES.has(msg.type) && mustAskForName(root)) await askForName(root);
    const actor = this.callbacks.resolveAuthor(root);

    try {
      switch (msg.type) {
        case 'sidebar.ready':
        case 'sidebar.refresh': {
          // A view started (again): it gets its project's drafts with the first list.
          if (msg.type === 'sidebar.ready') this.draftsRoot.delete(surface);
          if (msg.type === 'sidebar.ready' && surface === 'sidebar') {
            this.listsSections = msg.sections === true;
            this.light(surface, root, []); // A list started again has no card open.
          }
          if (surface !== 'sidebar') {
            await this.render(root);
            if (surface === 'todos' && this.pendingTodo) {
              this.tellTodosPage(this.pendingTodo);
              this.pendingTodo = undefined;
            }
            break;
          }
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
          // Its Refresh button also looks for what the system did not tell of (KF D130).
          if (msg.type === 'sidebar.refresh') {
            await vscode.commands.executeCommand('palimtex.refresh');
          }
          if (msg.type === 'sidebar.ready' && this.pendingFilter) {
            this.showFilter(this.pendingFilter);
            this.pendingFilter = undefined;
          }
          const send = msg.type === 'sidebar.ready' ? this.pendingSend : undefined;
          if (send) {
            this.pendingSend = undefined;
            await this.render(send.projectRoot);
            void webview.postMessage(this.sendPanelMessage(send.projectRoot, send.frontDocument));
          }
          if (opened && this.isOnTodosPage(opened.projectRoot, opened.card)) {
            await this.revealCard(opened.projectRoot, opened.card);
          } else if (opened) {
            const reveal: SidebarHostToWebviewMessage = {
              type: 'sidebar.reveal',
              ...opened.card,
            };
            void webview.postMessage(reveal);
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
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        }
        case 'round.complete': {
          completeRound(root, actor, { roundId: msg.roundId });
          await this.callbacks.onStateMutated(root);
          break;
        }
        case 'verify.run': {
          const report = timeStep('verify', () => verifyProject(root, { shadowCompile: false }));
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
          replyComment(root, actor, msg.commentId, msg.body, {
            pictures: this.draftPictures.read(msg.pictures),
          });
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        case 'comment.edit':
          editComment(root, actor, msg.commentId, msg.body, { replyId: msg.replyId });
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        case 'comment.promote':
          promoteHighlightToComment(root, actor, msg.commentId, msg.body);
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        case 'bulk':
          if (msg.action === 'acceptSuggestions') await saveFilesOfSuggestions(root, msg.ids);
          await runBulkReview(root, actor, msg, confirmBulkReview, (accepted) =>
            this.tellKept(root, actor, accepted),
          );
          await this.callbacks.onStateMutated(root, {
            resyncDocs: msg.action === 'acceptSuggestions',
          });
          break;
        case 'comment.resolve':
          resolveComment(root, actor, msg.commentId);
          this.done(webview, requestId);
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
              prompt: `New editorial instruction superseding ${asShown(root, msg.commentId)}`,
              value: oldComment.body,
            }));
          if (!newBody || !newBody.trim()) break;
          const unsavedTexts = unsavedTextsOf(root);
          const [placed] = placeComments(root, [oldComment], { unsavedTexts });
          const { relPath, from, to } = anchorSpan(placed!.anchor);
          createComment(root, actor, {
            body: newBody.trim(),
            supersedesCommentIds: [msg.commentId],
            unsavedTexts,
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
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        case 'todo.add': {
          // About the paper as a whole: one about a passage is made on its words.
          const roots = listProjectRoots(root);
          const main = roots.find((document) => document.role === 'main') ?? roots[0];
          if (!main) throw new Error('Choose the main document of this paper in Settings first.');
          createComment(root, actor, {
            body: msg.body.trim(),
            annotationKind: 'todo',
            anchor: { kind: 'document', relPath: main.path },
            pictures: this.draftPictures.read(msg.pictures),
          });
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        }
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
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        }
        case 'comment.locate':
          await this.callbacks.locateComment(root, msg.commentId);
          break;
        case 'revision.accept':
          this.tellKept(
            root,
            actor,
            await acceptRevisionsFromView(root, actor, msg.revisionIds, {
              ...msg,
              pictures: this.draftPictures.read(msg.pictures),
            }),
          );
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root, { resyncDocs: true });
          break;
        case 'revision.showFiles':
          await showReplacedFiles(root, msg.revisionId);
          break;
        case 'revision.reject':
          rejectRevision(root, actor, msg.revisionId, msg.reason);
          await this.callbacks.onStateMutated(root);
          break;
        case 'revision.rejectAndInstruct':
          rejectAndInstruct(root, actor, msg.revisionIds, {
            ...msg,
            pictures: this.draftPictures.read(msg.pictures),
          });
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        case 'revision.close':
          // Already in the file (KF D25): recorded as closed, no file changes.
          closeAppliedRevision(root, actor, msg.revisionId);
          await this.callbacks.onStateMutated(root);
          break;
        case 'revision.amend': {
          const { sourceOps: [op, ...more] = [], explanation } =
            readCurrentState(root).revisions.get(msg.revisionId) ?? {};
          if (!op || more.length > 0) {
            throw new Error(
              `${msg.revisionId} cannot be edited here: it does not make exactly one change.`,
            );
          }
          amendPendingRevision(root, actor, msg.revisionId, {
            sourceOps: [{ ...op, replacement: withDollarSigns(msg.replacement, op.replacement) }],
            // What the person wrote in its place is theirs, as a note is.
            ...(msg.explanation !== undefined && msg.explanation !== explanation
              ? { explanation: msg.explanation, isNote: true }
              : {}),
            reason: 'Amended pending proposal in the review sidebar',
            unsavedTexts: unsavedTextsOf(root),
          });
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        }
        case 'revision.note': {
          const { revisionId } = noteRevision(root, actor, msg.revisionId, msg.note, {
            unsavedTexts: unsavedTextsOf(root),
          });
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          // It has a new number: its card stays the one that is open.
          void webview.postMessage({
            type: 'sidebar.reveal',
            kind: 'revision',
            id: revisionId,
          } satisfies SidebarHostToWebviewMessage);
          break;
        }
        case 'batch.accept':
          this.tellKept(root, actor, await acceptBatchFromView(root, actor, msg.batchId, msg));
          await this.callbacks.onStateMutated(root, { resyncDocs: true });
          break;
        case 'reveal.doc':
          if (
            msg.inFront &&
            msg.revisionId &&
            (await this.callbacks.revealSuggestionInFront?.(root, msg.revisionId, msg.from))
          ) {
            break;
          }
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
        case 'number.copy':
          await vscode.env.clipboard.writeText(msg.id);
          break;
        case 'pdf.showProposed':
          await this.callbacks.showProposedPdf?.(root, path.posix.normalize(msg.document));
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
        case 'history.restore':
          // A change of the person's own, or their request to the agent (KF D118).
          restoreChange(root, actor, msg.revisionId);
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        case 'todos.open':
          await this.openTodosPage(root);
          break;
        case 'agent.openSend': {
          await this.render(root);
          const frontDocument = this.callbacks.documentInFront?.(root);
          void webview.postMessage(this.sendPanelMessage(root, frontDocument));
          break;
        }
        case 'agent.send': {
          // Nobody there to take it: the person is told, and nothing else happens (KF D106).
          if (!(await canSendToAgent(root, msg.to))) {
            this.done(webview, requestId, { kept: true });
            break;
          }
          // Suggestions pending on what is sent: accepted and made the Original first, when the
          // person says so (KF D45). Cancelled, the list stays open with its note.
          if (!(await acceptBeforeSending(root, actor, msg, this.callbacks.originalViews))) {
            this.done(webview, requestId, { kept: true });
            break;
          }
          // Recorded first (the event log is the agent's queue), then the agent is started.
          const request = requestAgent(root, actor, {
            items: msg.items,
            ...(msg.checks?.length ? { checks: msg.checks } : {}),
            ...(msg.note ? { note: msg.note } : {}),
            ...(msg.document ? { document: msg.document } : {}),
            pictures: this.draftPictures.read(msg.pictures),
          });
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          const count = request.items.length + (request.checks?.length ?? 0);
          await launchAgentForRequest(root, request.requestId, count, msg.chat, msg.to);
          break;
        }
        case 'agent.takeBack': {
          const taken = takeBackFromAgent(root, actor, {
            commentIds: msg.commentIds,
            ...(msg.revisionIds ? { revisionIds: msg.revisionIds } : {}),
          });
          await tellTakenBack(root, taken);
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        }
        case 'agent.answer': {
          const { state, threads } = readCommentThreads(root);
          const comment = state.comments.get(msg.commentId);
          if (!comment) throw new Error(`${msg.commentId} is not there anymore.`);
          const said = agentSaidOn(comment, threads.get(msg.commentId) ?? [], state);
          let words = msg.body?.trim() ?? '';
          const pictures = this.draftPictures.read(msg.pictures);
          if (!words && pictures.length === 0) {
            // Only what the person saw is approved.
            if (said?.kind !== 'waits' || said.entryId !== msg.entryId) {
              throw new Error(
                `${msg.commentId} has changed since you looked. Read what is there now, then decide.`,
              );
            }
            words = approvalWords(said);
          }
          // It goes with everything else not sent yet, when the person sends (KF D87).
          replyComment(root, actor, msg.commentId, words, { pictures });
          this.done(webview, requestId);
          await this.callbacks.onStateMutated(root);
          break;
        }
        case 'threads.open':
          await this.openThreadsPage(root);
          break;
      }
    } catch (err) {
      // Its card says so too from now on, with Accept anyway (KF D158); so do those Accept all names.
      if (err instanceof ReplacedFileChangedError || msg.type === 'bulk') this.refresh(root);
      fail(whyRefused(err), root);
    }
  }

  /** The files an accept kept before it replaced them; one put back again is shown in every view. */
  private tellKept(root: string, actor: EventActor, accepted?: AcceptRevisionsResult): void {
    void tellKeptFiles(root, actor, accepted?.keptFiles).then(async (isBack) => {
      if (isBack) await this.callbacks.onStateMutated(root, { resyncDocs: true });
    });
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: this.resourceRoots(),
    };

    const msgDisp = webviewView.webview.onDidReceiveMessage((msg: SidebarWebviewToHostMessage) =>
      timeHandler(`sidebar ${msg.type}`, () =>
        this.handleMessage(webviewView.webview, msg, 'sidebar'),
      ),
    );
    // Review says that there are to-dos while their tab is off (KF D181).
    const configDisp = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(SIDE_TABS_SETTING)) this.refresh(this.shownRoot);
    });

    this.callbacks.onShown?.(webviewView.visible);
    webviewView.onDidChangeVisibility(() => this.callbacks.onShown?.(webviewView.visible));
    webviewView.onDidDispose(() => {
      msgDisp.dispose();
      configDisp.dispose();
      if (this.view === webviewView) {
        this.view = undefined;
        this.callbacks.onShown?.(false);
        this.litBy.delete('sidebar');
        this.callbacks.onLit?.('', []);
      }
    });

    webviewView.webview.html = this.buildHtml(webviewView.webview);
    keepColors(webviewView);
  }
}
