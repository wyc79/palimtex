import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  ShownNames,
  type AsyncProjectFileReader,
  type Comment,
  type ProjectedState,
  type ProposeRevisionItemInput,
  type RenderPdfResult,
  type Revision,
  type SourceOp,
  type TidyReport,
  amendPendingRevision,
  buildLatexProjectIndex,
  buildManuscriptOutline,
  completeRound,
  consolidateNestedPalimtex,
  describeCopy,
  describeInnerFolder,
  describeMergedFolder,
  describeMergedMeanwhile,
  describeNotMerged,
  describeNumber,
  correctedWords,
  createComment,
  createInitialState,
  errorMessage,
  FileNotReadYet,
  findNestedPalimtexDirs,
  listed,
  planInnerFolders,
  summarizeInnerFolder,
  findProjectRoot,
  findRootTexForFile,
  fromProjectRel,
  hasProjectConfig,
  assertLettersBelong,
  isActiveRevision,
  isAscii,
  isProposedRevision,
  NotUtf8Error,
  type OtherEncoding,
  joinInsertions,
  listKeptTexts,
  notUtf8Notice,
  offsetToLineCol,
  otherEncodingOf,
  placeComments,
  proposeRevisions,
  putAsideJustNow,
  readCurrentState,
  readingOnce,
  readPaperText,
  checkRevisionsAgainstDisk,
  reanchorComment,
  referenceExistingAsset,
  rejectRevision,
  renderPdfAsync,
  sha256,
  stageAsset,
  startRound,
  supersedeRevision,
  supersedeRevisions,
  scanRootCandidates,
  verifyProject,
  toPosix,
  type UnsavedTexts,
  validateOp,
  type Writer,
  personAsRead,
  withWriters,
} from '@palimtex/core';
import {
  type DocDraftsToWebviewMessage as DocDraftsMessage,
  type EditorCommandName,
  type EditorMode,
  type HostToWebviewMessage,
  type LitPlace,
  type ViewMode,
  type WebviewToHostMessage,
  makeUpdateFigureOp,
} from '@palimtex/webview-doc';
import { askAgentAbout } from './ask-agent.js';
import { EditorBufferRegistry } from './buffer-sync.js';
import { VSCODE_BUILD_ACTOR, resolveCompileConfig, useCompileSettings } from './compile-manager.js';
import {
  addFileToDocument,
  chooseRootDocuments,
  connectBibliography,
  pickProjectRoots,
  rootTexForFile,
  setDocumentPdfHistory,
} from './root-documents.js';
import { EDITED_MEANWHILE, startDictation, unsavedTextsOf } from './review-prompts.js';
import { cleanUpAfterRender, syncArchiveSettings } from './archive-settings.js';
import { putBackFromList } from './held-versions.js';
import {
  type SettingsPanelDeps,
  openSettingsPanel,
  recountSettingsPanel,
  refreshSettingsPanel,
} from './settings/panel.js';
import type { SettingsSection } from './settings/protocol.js';
import { openTidiedPage } from './settings/tidied-page.js';
import { type ProjectUpdate, ProjectUpdates, projectFiles } from './project-updates.js';
import { ChangesByOthers } from './own-changes.js';
import { openKeptFile } from './replaced-files.js';
import { HandledRequests } from './request-ids.js';
import { CommentDraftStore } from './comment-drafts.js';
import { DraftPictures } from './comment-pictures.js';
import { timeHandler, timeStep } from './slow-steps.js';
import {
  insertFigureTransaction,
  listProjectImages,
  resolveDocumentImageFiles,
  resolvePendingFigureImages,
  resolveDocumentTableInputs,
} from './figure-bridge.js';
import { PalimtexPdfViewManager } from './pdf-view.js';
import { readerMessageFor } from './pdf-reader-mode.js';
import { palimtexOutputChannel, withRenderProgress } from './render-progress.js';
import {
  chooseRenderFolder,
  offerPendingRenderMoveOnce,
  resolveProjectRenderFolder,
} from './render-folder.js';
import { LayoutTidier, tidyProjectFolders } from './layout-tidy.js';
import {
  ProjectInitializationGate,
  buildProjectSetupRequiredHtml,
  initializeExtensionProject,
  obviousProjectRoots,
} from './project-initialization.js';
import { PalimtexSidebarProvider } from './sidebar-provider.js';
import { type FrontView, commentLocateTarget } from './sidebar/model.js';
import type { SidebarCardRef } from './sidebar/protocol.js';
import { inApp, launchAgentForRequest } from './agent-launch.js';
import { Refresher, tellOfDamagedLines } from './refresh.js';
import {
  type ShownWords,
  ViewTexts,
  conflictingWith,
  reconcileExternalTextChange,
  sourceOpsToLineColEdits,
} from './workspace-bridge.js';
import { DailyTextVersionScheduler } from './text-versions.js';
import { colorsAttribute, keepColors } from './change-colors.js';
import { CheckpointService } from './checkpoints.js';
import { chooseRedlineAgainst } from './redline-against.js';
import { exportSubmissionCopy } from './submission-export.js';
import {
  askForName,
  askedAuthorIn,
  authorIn,
  mustAskForName,
  nameTaken,
  offerAnotherName,
  takeOverAuthorName,
  tellOfSameName,
  whyRefused,
} from './author-name.js';
import { asShown } from './shown.js';
import { writersShown } from './sidebar/writers.js';

/** What Document View asks for that is recorded as the person's. */
const WRITES: ReadonlySet<WebviewToHostMessage['type']> = new Set([
  ...(['suggest.propose', 'suggest.supersede', 'suggest.sync', 'comment.create'] as const),
  ...(['comment.reanchor', 'revision.amend', 'figure.insertExisting'] as const),
  ...(['figure.importLocal', 'figure.dropImage', 'figure.updateCard'] as const),
]);

function resolveProjectRootForUri(uri: vscode.Uri): string {
  const wsFolder = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
  const searchStop = wsFolder ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (searchStop) {
    return findProjectRoot(path.dirname(uri.fsPath), searchStop) ?? searchStop;
  }
  return findProjectRoot(path.dirname(uri.fsPath)) ?? path.dirname(uri.fsPath);
}

/** Open a project file in the text editor at `column`, with the cursor at `offset`. */
async function jumpToSourceOffset(
  projectRoot: string,
  relPath: string,
  offset: number,
  column: vscode.ViewColumn,
): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(
    vscode.Uri.file(path.resolve(projectRoot, relPath)),
  );
  const editor = await vscode.window.showTextDocument(doc, column);
  const pos = offsetToLineCol(doc.getText(), offset);
  const vPos = new vscode.Position(pos.line, pos.character);
  editor.selection = new vscode.Selection(vPos, vPos);
  editor.revealRange(new vscode.Range(vPos, vPos));
}

async function renderPdfForUri(
  projectRoot: string,
  docUri: vscode.Uri,
  docText: string,
  isDirty: boolean,
  mode: 'canonical' | 'proposed',
  webview?: vscode.Webview,
  onOutputDirChanged?: (newDir: string) => void,
  pdfManager?: PalimtexPdfViewManager,
): Promise<void> {
  const compile = resolveCompileConfig(vscode.workspace);
  if (!compile.allowed) {
    void vscode.window.showWarningMessage(compile.reason ?? 'Workspace is untrusted.');
    if (webview) {
      void webview.postMessage({
        type: 'pdf.rendered',
        ok: false,
        hasWarnings: true,
        mode,
        durationMs: 0,
        message: compile.reason ?? 'Workspace is untrusted.',
      });
    }
    return;
  }

  const resolvedRoot = findRootTexForFile(projectRoot, docUri.fsPath);
  const compileRoot = resolvedRoot?.compileRoot ?? projectRoot;
  const rootTex = resolvedRoot?.rootTex;
  const relToCompile = toPosix(path.relative(compileRoot, docUri.fsPath));
  const unsavedOverrides =
    isDirty && !relToCompile.startsWith('..') ? { [relToCompile]: docText } : undefined;
  const actor = authorIn(projectRoot);
  offerPendingRenderMoveOnce(projectRoot, actor);
  syncArchiveSettings(projectRoot);

  const outChannel = palimtexOutputChannel();
  let result: RenderPdfResult;
  try {
    result = await withRenderProgress(
      `PalimTeX: Rendering ${mode} PDF${rootTex ? ` (${rootTex})` : ''}...`,
      ({ signal, onProgress }) =>
        renderPdfAsync(projectRoot, {
          compileRoot,
          ...(rootTex ? { rootTex } : {}),
          currentFileFsPath: docUri.fsPath,
          mode,
          actor: VSCODE_BUILD_ACTOR,
          withoutCleanup: true,
          allowShellEscape: compile.allowShellEscape,
          ...(compile.customCommand ? { customCommand: compile.customCommand } : {}),
          ...(compile.engine ? { engine: compile.engine } : {}),
          ...(unsavedOverrides ? { unsavedOverrides } : {}),
          signal,
          onProgress,
        }),
    );
  } catch (error) {
    // The build stopped before TeX ran (e.g. a file whose copy stalled).
    const message = `PDF render stopped: ${errorMessage(error)}`;
    outChannel.appendLine(message);
    if (webview) {
      void webview.postMessage({
        type: 'pdf.rendered',
        ok: false,
        hasWarnings: true,
        mode,
        durationMs: 0,
        message,
      });
    }
    const action = await vscode.window.showErrorMessage(`PalimTeX: ${message}`, 'Show Log');
    if (action === 'Show Log') outChannel.show(true);
    return;
  }
  if (result.cancelled) {
    const message = 'Render cancelled; nothing was saved.';
    if (webview) {
      void webview.postMessage({
        type: 'pdf.rendered',
        ok: false,
        hasWarnings: false,
        mode,
        durationMs: 0,
        message,
      });
    }
    void vscode.window.showInformationMessage(`PalimTeX: ${message}`);
    return;
  }

  outChannel.appendLine(
    `[Render ${new Date().toISOString()}] root=${result.rootTex} mode=${result.mode} engine=${result.engine} ok=${String(result.ok)} exit=${result.exitCode} duration=${result.durationMs}ms out=${result.pdfPath ?? result.outputDir}`,
  );
  if (result.skippedDirs?.length) {
    outChannel.appendLine(`Left out of the build: ${result.skippedDirs.join(', ')}`);
  }
  if (result.warningsSummary) {
    outChannel.appendLine(`Warnings / BibTeX notes:\n${result.warningsSummary}`);
  }
  void cleanUpAfterRender(projectRoot, result, VSCODE_BUILD_ACTOR);
  if (!result.ok && result.logTail) {
    outChannel.appendLine(result.logTail);
  }

  const outName = result.pdfPath ? path.basename(result.pdfPath) : result.rootTex;
  const summaryMsg = result.ok
    ? result.hasWarnings
      ? `Rendered ${outName} (with BibTeX/LaTeX warnings) in ${result.durationMs} ms`
      : `Rendered ${outName} (${result.mode}, ${result.engine}) in ${result.durationMs} ms`
    : `PDF render failed for ${result.rootTex} (exit ${result.exitCode}): ${result.logTail.slice(-300)}`;

  if (webview) {
    void webview.postMessage({
      type: 'pdf.rendered',
      ok: result.ok,
      hasWarnings: result.hasWarnings,
      ...(result.pdfPath ? { pdfPath: result.pdfPath } : {}),
      outputDir: result.outputDir,
      mode: result.mode,
      durationMs: result.durationMs,
      message: summaryMsg,
    });
  }

  if (result.ok && result.pdfPath) {
    const pdfUri = vscode.Uri.file(result.pdfPath);
    const openMode = vscode.workspace
      .getConfiguration('palimtex')
      .get<string>('pdfOpenMode', 'builtin');
    if (openMode === 'external') {
      await vscode.env.openExternal(pdfUri);
    } else if (pdfManager) {
      await pdfManager.openRenderedPdf(projectRoot, result);
    }
    const buttons = result.hasWarnings
      ? ['Open in System Preview', 'Show Log', 'Change Output Folder']
      : ['Open in System Preview', 'Change Output Folder'];
    const action = result.hasWarnings
      ? await vscode.window.showWarningMessage(summaryMsg, ...buttons)
      : await vscode.window.showInformationMessage(summaryMsg, ...buttons);
    if (action === 'Open in System Preview') {
      await vscode.env.openExternal(pdfUri);
    } else if (action === 'Show Log') {
      outChannel.show(true);
    } else if (action === 'Change Output Folder') {
      const updated = await chooseRenderFolder(projectRoot, await askedAuthorIn(projectRoot));
      if (updated) onOutputDirChanged?.(updated);
    }
  } else {
    const action = await vscode.window.showErrorMessage(`PalimTeX: ${summaryMsg}`, 'Show Log');
    if (action === 'Show Log') {
      outChannel.show(true);
    }
  }
}

/** Whether core refused a change for its letters, or those of the file it is in (not UTF-8). */
const isAboutLetters = (error: unknown): boolean =>
  ['FILE_NOT_UTF8', 'LETTERS_NEED_UTF8', 'LETTER_NOT_READABLE'].includes(
    String((error as { code?: unknown } | undefined)?.code),
  );

/** The desktop app's own command: open a text kept of one file (given a document that lists it). */
const APP_KEPT_TEXT = 'palimtex.app.openKeptText';

/** Said when a comment comes too late for the words it was made on; its own stay in the box. */
const WORDS_CHANGED =
  'The words you selected were changed meanwhile, so the comment is not saved. What you wrote is kept: select the words it is about, and save it again.';

/** Said when an edit takes away what a suggestion changes. */
const A_SUGGESTION_CHANGED =
  'The words a suggestion changes were edited, so it does not fit the text any more. Review shows which one.';
const SUGGESTIONS_CHANGED =
  'The words some suggestions change were edited, so they do not fit the text any more. Review shows which ones.';

/** A file as it is saved; undefined when there is none. */
function savedText(file: string): string | undefined {
  try {
    return readPaperText(file);
  } catch {
    return undefined;
  }
}

/** One open Document View. */
interface DocumentViewEntry {
  panel: vscode.WebviewPanel;
  document: vscode.TextDocument;
  projectRoot: string;
  relPath: string;
  mode: EditorMode;
  viewMode: ViewMode;
  /** Figure images last sent, kept until suggestions or the text change. */
  images?: { imageUris: Record<string, string>; pendingImageUris: Record<string, string> };
  /** Messages are built without blocking and posted in the order asked for. */
  posting: Promise<void>;
  /** The webview said ready and its text was sent: it can act on a reveal. */
  loaded?: boolean;
  /** Why its file can only be read and commented on (not UTF-8), as of the last load. */
  readOnly?: string;
  /** Why accented letters do not belong in its file, which has none yet, as of the last load. */
  otherEncoding?: OtherEncoding;
  /** The view's last `edit.applyOps` that the text was changed by, or that was refused. */
  editId?: number;
  /** What its edits are made on. */
  texts: ViewTexts;
  /** Which changes of the file are not the person's own doing here. */
  byOthers: ChangesByOthers;
  /** Why letters it suggested cannot be stored, as last told: it sends them again and again. */
  toldWhy?: string;
}

/**
 * Why a file can be read and commented on and not changed, or undefined for one that can be. A
 * file that does not download now is not judged; accepting looks at it again.
 */
async function whyReadOnly(
  files: AsyncProjectFileReader,
  absFile: string,
  relPath: string,
): Promise<string | undefined> {
  try {
    return (await files.run(() => files.isUtf8(absFile))) ? undefined : notUtf8Notice([relPath]);
  } catch {
    return undefined;
  }
}

/** Why accented letters do not belong in a file that has none yet (core's `otherEncodingOf`). */
async function whyAsciiOnly(
  files: AsyncProjectFileReader,
  projectRoot: string,
  relPath: string,
): Promise<OtherEncoding | undefined> {
  try {
    return await files.runText((readText) =>
      otherEncodingOf(projectRoot, relPath, { isUtf8: files.isUtf8, readText }),
    );
  } catch {
    return undefined;
  }
}

class PalimtexDocumentEditorProvider implements vscode.CustomTextEditorProvider {
  private readonly webviews = new Set<DocumentViewEntry>();
  /**
   * What to show in a Document View that is still starting, by project and file: a webview
   * drops a reveal that arrives before its text, so it is sent after the view's first load.
   */
  private readonly pendingReveals = new Map<string, HostToWebviewMessage>();
  private readonly startModes = new Map<string, EditorMode>();
  private pdfManager?: PalimtexPdfViewManager;
  /** A comment saved twice (Save clicked again while the host was busy) is recorded once. */
  private readonly handled = new HandledRequests();
  /** Comment drafts typed and not saved yet, per document (KF D21). */
  private readonly commentDrafts: CommentDraftStore;
  /** The pictures in them. */
  private readonly draftPictures: DraftPictures;
  /** What the cards open in the review sidebar are about (KF D127). */
  private lit: { projectRoot: string; places: readonly LitPlace[] } = {
    projectRoot: '',
    places: [],
  };

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly resolveBufferRegistry: (projectRoot: string) => EditorBufferRegistry,
    private readonly ensureInitialized: (projectRoot: string) => Promise<boolean>,
    /** The review sidebar is the one list: a clicked highlight or suggestion shows its card. */
    private readonly revealInSidebar: (projectRoot: string, card: SidebarCardRef) => Promise<void>,
    /** One update of every view per change (KF D8). */
    private readonly updates: ProjectUpdates,
  ) {
    this.commentDrafts = new CommentDraftStore(context.workspaceState);
    this.draftPictures = new DraftPictures(context);
    this.draftPictures.tidy();
  }

  setPdfManager(pdfManager: PalimtexPdfViewManager): void {
    this.pdfManager = pdfManager;
  }

  /** Post a message built without blocking, after those asked for before it. */
  private post(
    entry: DocumentViewEntry,
    build: () => Promise<HostToWebviewMessage | undefined>,
  ): Promise<void> {
    entry.posting = entry.posting
      .then(build)
      .then((msg) => {
        if (msg) void entry.panel.webview.postMessage(msg);
      })
      .catch((error: unknown) => {
        palimtexOutputChannel().appendLine(
          `Document View could not update ${entry.relPath}: ${errorMessage(error)}`,
        );
      });
    return entry.posting;
  }

  /** One update of the project's Document Views: comments and suggestions, or the whole text. */
  async applyUpdate(update: ProjectUpdate): Promise<void> {
    const names = new ShownNames(update.state);
    const shown = names.all();
    const revisions = writtenRevisions(update.state, names);
    const posts: Promise<void>[] = [];
    for (const entry of this.webviews) {
      if (entry.projectRoot !== update.projectRoot) continue;
      if (update.resyncDocs) {
        posts.push(this.post(entry, () => this.buildLoadMessage(entry, update.state)));
        continue;
      }
      posts.push(
        this.post(entry, async () => {
          // Pending suggestions can add or replace figure images: only they change the maps.
          if (!entry.images || update.full || update.changes.revisions) {
            entry.images = await this.figureImageUris(entry, revisions);
          }
          const { images } = entry;
          return readingOnce(() => ({
            type: 'state.update',
            comments: commentsShownIn(entry, update.state),
            revisions,
            shown,
            ...whoIsLooking(update.state, update.projectRoot),
            ...correctionsFor(update.state),
            ...images,
          }));
        }),
      );
    }
    await Promise.all(posts);
  }

  /**
   * Webview URIs for the figures of one open file: current images (including figures that
   * pending suggestions insert) and the proposed images pending suggestions add or replace.
   */
  private figureImageUris(
    entry: DocumentViewEntry,
    revisions: readonly Revision[],
  ): Promise<{ imageUris: Record<string, string>; pendingImageUris: Record<string, string> }> {
    const { panel, projectRoot, document, relPath } = entry;
    const insertedText = revisions
      .filter(isProposedRevision)
      .flatMap((rev) => rev.sourceOps.filter((op) => op.relPath === relPath))
      .map((op) => op.replacement)
      .join('\n');
    const wsRoots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const text = `${document.getText()}\n${insertedText}`;
    return projectFiles(projectRoot).runText((readText) =>
      timeStep('Document View figures', () => {
        const resolved = resolveDocumentImageFiles(
          projectRoot,
          document.uri.fsPath,
          text,
          wsRoots,
          readText,
        );
        const toUri = (abs: string) => panel.webview.asWebviewUri(vscode.Uri.file(abs)).toString();
        const imageUris = Object.fromEntries(
          Object.entries(resolved).map(([raw, abs]) => [raw, toUri(abs)]),
        );
        const pendingImageUris = Object.fromEntries(
          Object.entries(resolvePendingFigureImages(projectRoot, relPath, revisions, resolved)).map(
            ([raw, abs]) => [raw, toUri(abs)],
          ),
        );
        return { imageUris, pendingImageUris };
      }),
    );
  }

  /** Ask for one update of the project's views (after recording something). */
  private requestUpdate(projectRoot: string, opts?: { resyncDocs?: boolean }): Promise<void> {
    return this.updates.request(projectRoot, opts);
  }

  /** The whole text with everything it shows, read without blocking the host. */
  private async buildLoadMessage(
    entry: DocumentViewEntry,
    knownState?: ProjectedState,
  ): Promise<HostToWebviewMessage> {
    const { projectRoot, document, mode, viewMode, editId } = entry;
    const changesByOthers = entry.byOthers.count;
    const relPath = toPosix(path.relative(projectRoot, document.uri.fsPath));
    const text = document.getText();
    entry.texts.add(text);
    let state: ProjectedState;
    try {
      state = knownState ?? (await this.updates.historyNow(projectRoot)).state;
    } catch {
      state = createInitialState();
    }
    const comments = commentsShownIn(entry, state);
    const names = new ShownNames(state);
    const revisions = writtenRevisions(state, names);
    const files = projectFiles(projectRoot);
    if (!knownState) await files.revalidate();
    entry.readOnly = await whyReadOnly(files, document.uri.fsPath, relPath);
    entry.otherEncoding = isAscii(text)
      ? await whyAsciiOnly(files, projectRoot, relPath)
      : undefined;
    const read = await files.runText((readText) =>
      timeStep('Document View load', () => {
        let outline: ReturnType<typeof buildManuscriptOutline> = [];
        try {
          outline = buildManuscriptOutline(projectRoot, relPath, readText);
        } catch (error) {
          if (error instanceof FileNotReadYet) throw error;
          outline = [];
        }
        if (!outline.some((item) => item.relPath === relPath)) {
          outline.unshift({ relPath, headings: [] });
        }
        const inputContents = resolveDocumentTableInputs(
          projectRoot,
          document.uri.fsPath,
          text,
          readText,
        );
        let latexIndex: ReturnType<typeof buildLatexProjectIndex> | undefined;
        try {
          // Citations and labels come from the open file's own document (main or supplement).
          latexIndex = buildLatexProjectIndex(
            projectRoot,
            rootTexForFile(projectRoot, document.uri.fsPath, readText),
            readText,
          );
        } catch (error) {
          if (error instanceof FileNotReadYet) throw error;
          latexIndex = undefined;
        }
        return { outline, inputContents, latexIndex };
      }),
    );
    entry.images = await this.figureImageUris(entry, revisions);
    entry.texts.showsAlso(Object.values(read.inputContents).map((input) => input.text));

    return {
      type: 'document.load',
      relPath,
      text,
      ...(editId === undefined ? {} : { editId }),
      changesByOthers,
      baseSha256: sha256(text),
      mode,
      viewMode,
      outline: read.outline,
      comments,
      revisions,
      shown: names.all(),
      ...whoIsLooking(state, projectRoot),
      ...correctionsFor(state),
      ...entry.images,
      ...(Object.keys(read.inputContents).length > 0 ? { inputContents: read.inputContents } : {}),
      renderOutputDir: resolveProjectRenderFolder(projectRoot),
      ...(entry.readOnly ? { readOnly: entry.readOnly } : {}),
      ...(read.latexIndex ? { latexIndex: read.latexIndex } : {}),
    };
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = randomUUID().replace(/-/g, '');
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-doc.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview-doc.css'),
    );
    return `<!DOCTYPE html>
<html lang="en"${colorsAttribute()}>
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource} data:; img-src ${webview.cspSource} data:;" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri.toString()}" />
  <title>PalimTeX Document View</title>
</head>
<body>
  <div id="app"${this.draftPictures.attribute(webview)}></div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }

  async resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel,
  ): Promise<void> {
    const projectRoot = resolveProjectRootForUri(document.uri);
    const relPath = toPosix(path.relative(projectRoot, document.uri.fsPath));
    const key = this.revealKey(projectRoot, relPath);
    let mode: EditorMode = this.startModes.get(key) ?? 'suggesting';
    this.startModes.delete(key);
    let viewMode: ViewMode = 'redline';
    let lastKnownText = document.getText();

    if (!(await this.ensureInitialized(projectRoot))) {
      webviewPanel.webview.options = { enableScripts: false };
      webviewPanel.webview.html = buildProjectSetupRequiredHtml(projectRoot);
      return;
    }
    const bufferRegistry = this.resolveBufferRegistry(projectRoot);
    this.updates.watch(projectRoot);
    if (!document.isDirty) {
      // The file may have changed while nothing was watching (another editor, git, an agent):
      // show suggestions whose text changed as conflicting rather than pending.
      try {
        checkRevisionsAgainstDisk(projectRoot, {
          relPaths: [relPath],
          actor: { kind: 'system', name: 'vscode-extension' },
        });
      } catch {
        // Opening the view never depends on this check.
      }
    }

    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
        vscode.Uri.file(projectRoot),
        vscode.Uri.file(path.dirname(projectRoot)),
        ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri),
        this.draftPictures.folder,
      ],
    };

    const record: DocumentViewEntry = {
      panel: webviewPanel,
      document,
      projectRoot,
      relPath,
      mode,
      viewMode,
      posting: Promise.resolve(),
      texts: new ViewTexts(),
      byOthers: new ChangesByOthers(document),
    };
    this.webviews.add(record);

    const syncDocument = (): Promise<void> => {
      lastKnownText = document.getText();
      return this.post(record, () => this.buildLoadMessage(record));
    };

    /**
     * Save the document before its file is changed at `place`, an offset of the text the view shows.
     * False when it was not saved, or saving gave it another text up to there (a file changed by
     * another program, whose text the person chose): the place would be another one, so nothing is
     * changed, the view gets the text there is, and `what` is said not to have been done.
     */
    const savedUpTo = async (place: number, what: string): Promise<boolean> => {
      if (!document.isDirty) return true;
      const shown = document.getText().slice(0, place);
      const saved = await document.save();
      if (saved && document.getText().slice(0, place) === shown) return true;
      await syncDocument();
      void vscode.window.showWarningMessage(
        `PalimTeX: ${what}, because ${path.basename(relPath)} ${saved ? 'has another text now' : 'could not be saved first'}. Try again where you want it.`,
      );
      return false;
    };

    /** The edit being applied for the view, and those after it: one at a time, in order. */
    let applying: number | undefined;
    let editing: Promise<void> = Promise.resolve();
    /** How many of them are not in the text yet: what is selected may be in what they make. */
    let toApply = 0;
    const applyEdits = async (ops: SourceOp[], editId?: number): Promise<void> => {
      applying = editId;
      let isRefused = true;
      try {
        const wsEdit = new vscode.WorkspaceEdit();
        const live = document.getText();
        const placed = record.texts.placed(ops, live);
        record.texts.edited(ops);
        if (record.readOnly) throw new NotUtf8Error([relPath]);
        if (record.otherEncoding && isAscii(live)) {
          for (const op of ops) {
            assertLettersBelong(record.otherEncoding, { relPath, after: op.replacement });
          }
        }
        if (!placed) throw new Error(EDITED_MEANWHILE);
        for (const edit of sourceOpsToLineColEdits(live, joinInsertions(placed))) {
          wsEdit.replace(
            document.uri,
            new vscode.Range(edit.startLine, edit.startChar, edit.endLine, edit.endChar),
            edit.newText,
          );
        }
        await vscode.workspace.applyEdit(wsEdit);
        isRefused = false;
      } finally {
        applying = undefined;
        // Refused: the view shows it already and is told what the text is (KF D133).
        if (editId === undefined ? isRefused : record.editId !== editId) {
          if (editId !== undefined) record.editId = editId;
          await syncDocument();
        }
      }
    };

    /**
     * What the view suggests, on its file as it is now: others may have changed that since the text
     * the view has. With what is typed there and not saved, core is given that text too (KF D136).
     * Undefined when the words it changes are not there.
     */
    const inFileNow = (
      revisions: ProposeRevisionItemInput[],
    ): { revisions: ProposeRevisionItemInput[]; unsavedTexts?: UnsavedTexts } | undefined => {
      const live = document.isDirty ? document.getText() : savedText(document.uri.fsPath);
      if (live === undefined) return { revisions }; // Not a file yet: core says what can be suggested in it.
      const placed: ProposeRevisionItemInput[] = [];
      for (const revision of revisions) {
        const { sourceOps = [] } = revision;
        const isHere = sourceOps.every((op) => op.relPath === relPath);
        const ops = isHere ? record.texts.placed(sourceOps, live) : sourceOps;
        if (!ops || (isHere && ops.some((op) => !validateOp(live, op).ok))) return undefined;
        placed.push({ ...revision, sourceOps: ops });
      }
      return {
        revisions: placed,
        ...(document.isDirty ? { unsavedTexts: { [relPath]: live } } : {}),
      };
    };

    /**
     * Words selected in the view, in their file as it is now: as an editor has it, with what is
     * typed and not saved (given to core with them, KF D135), or, changed there, as it is saved.
     * Undefined when they are in neither.
     */
    const wordsNow = (
      words: ShownWords,
    ): { anchor: ShownWords; text?: string; unsavedTexts?: UnsavedTexts } | undefined => {
      const isHere = words.relPath === relPath;
      const unsaved =
        isHere && document.isDirty
          ? document.getText()
          : unsavedTextsOf(projectRoot)[words.relPath];
      const typed = unsaved === undefined ? undefined : record.texts.wordsIn(words, unsaved);
      if (typed) {
        return { anchor: typed, text: unsaved!, unsavedTexts: { [words.relPath]: unsaved! } };
      }
      const saved = words.baseSha256
        ? savedText(fromProjectRel(projectRoot, words.relPath))
        : undefined;
      if (saved === undefined) return { anchor: words }; // Core reads the file, or says it is gone.
      const anchor = record.texts.wordsIn(words, saved);
      return anchor && { anchor, text: saved };
    };

    const changeDocSub = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.toString() === document.uri.toString()) {
        const nextText = e.document.getText();
        record.byOthers.heard(applying !== undefined);
        if (applying !== undefined && nextText !== lastKnownText) record.editId = applying;
        // What a look at the files brought is shown; the person's next change records it.
        const isLook = this.updates.isReloading && !e.document.isDirty;
        if (e.document.isDirty) {
          bufferRegistry.markDirty(relPath, nextText);
        } else if (!isLook || bufferRegistry.isDirty(relPath)) {
          bufferRegistry.markClean(relPath, nextText);
        }
        if (nextText !== lastKnownText) {
          if (isLook) this.updates.notRecorded(projectRoot, [relPath]);
          const { conflictingRevisionIds } = isLook
            ? conflictingWith(projectRoot, relPath, nextText)
            : reconcileExternalTextChange(projectRoot, relPath, nextText);
          if (conflictingRevisionIds.length > 0) {
            void webviewPanel.webview.postMessage({
              type: 'external.conflict',
              relPath,
              message:
                conflictingRevisionIds.length === 1 ? A_SUGGESTION_CHANGED : SUGGESTIONS_CHANGED,
              conflictingRevisionIds,
            });
          }
        }
        lastKnownText = nextText;
        void syncDocument();
      }
    });

    const saveDocSub = vscode.workspace.onDidSaveTextDocument((saved) => {
      if (saved.uri.toString() === document.uri.toString()) record.byOthers.wasSaved();
    });

    const msgSub = webviewPanel.webview.onDidReceiveMessage((msg: WebviewToHostMessage) =>
      timeHandler(`Document View ${msg.type}`, () => handle(msg)),
    );
    const draftScope = `docview:${document.uri.fsPath}`;
    /** What waits in Suggesting for the other half of a pair (KF D144). */
    const heldScope = `${draftScope}:held`;
    /** Refuse a change to a file whose letters it would damage, and show the text as it is. */
    const refuseChange = async (): Promise<never> => {
      await syncDocument();
      throw new NotUtf8Error([relPath]);
    };
    const handle = async (msg: WebviewToHostMessage): Promise<void> => {
      if (WRITES.has(msg.type) && mustAskForName(projectRoot, msg.type === 'suggest.sync'))
        await askForName(projectRoot);
      const actor = authorIn(projectRoot);
      try {
        const pictureDone = this.draftPictures.handle(webviewPanel.webview, msg, projectRoot);
        if (pictureDone) return await pictureDone;
        switch (msg.type) {
          case 'ready': {
            record.editId = undefined;
            const drafts = this.commentDrafts.get(draftScope) as DocDraftsMessage['drafts'];
            const saved = this.commentDrafts.saved();
            const held = this.commentDrafts.get(heldScope) as DocDraftsMessage['held'];
            void webviewPanel.webview.postMessage({
              type: 'drafts.load',
              drafts,
              ...(held?.length ? { held } : {}),
              ...(saved.length > 0 ? { saved } : {}),
            } satisfies DocDraftsMessage);
            await syncDocument();
            if (this.lit.places.length > 0) this.postLit(record);
            record.loaded = true;
            const reveal = this.pendingReveals.get(key);
            if (reveal) {
              this.pendingReveals.delete(key);
              void this.post(record, async () => reveal);
            }
            break;
          }
          case 'drafts.changed':
            this.commentDrafts.set(draftScope, msg.drafts);
            break;
          case 'held.changed':
            this.commentDrafts.set(heldScope, msg.held);
            break;
          case 'mode.changed':
            mode = msg.mode;
            record.mode = msg.mode;
            break;
          case 'viewMode.changed':
            viewMode = msg.viewMode;
            record.viewMode = msg.viewMode;
            break;
          case 'edit.applyOps': {
            toApply += 1;
            const applied = editing.then(() => applyEdits(msg.ops, msg.editId));
            editing = applied.catch(() => undefined).then(() => void (toApply -= 1));
            await applied;
            break;
          }
          case 'suggest.propose': {
            const now = inFileNow(msg.revisions);
            if (!now) throw new Error(EDITED_MEANWHILE);
            proposeRevisions(projectRoot, actor, {
              batchName: msg.batchName,
              origin: 'manual_suggesting',
              ...now,
            });
            await this.requestUpdate(projectRoot);
            break;
          }
          case 'suggest.supersede': {
            const now = inFileNow(msg.revisions);
            if (!now) throw new Error(EDITED_MEANWHILE);
            supersedeRevision(projectRoot, actor, msg.oldRevisionId, {
              batchName: msg.batchName,
              origin: 'manual_suggesting',
              ...now,
            });
            await this.requestUpdate(projectRoot);
            break;
          }
          case 'suggest.sync': {
            // What this sync did, for its reply: Document View plans its next sync on it (D9).
            const reply: Extract<HostToWebviewMessage, { type: 'suggest.synced' }> = {
              type: 'suggest.synced',
              syncId: msg.syncId,
              created: [],
              settled: [],
            };
            let next = 0;
            try {
              for (const [i, item] of msg.ops.entries()) {
                next = i;
                const now =
                  item.action === 'reject' ? { revisions: [] } : inFileNow(item.revisions);
                // The view sends it again once it has the text as it is now.
                if (!now) {
                  (reply.refused ??= []).push(i);
                  continue;
                }
                try {
                  if (item.action === 'propose') {
                    const proposed = proposeRevisions(projectRoot, actor, {
                      batchName: item.batchName,
                      origin: 'manual_suggesting',
                      ...now,
                    });
                    reply.created.push(...proposed.revisions);
                  } else if (item.action === 'supersede') {
                    const state = readCurrentState(projectRoot);
                    const activeOldIds = item.oldRevisionIds.filter((id) =>
                      isActiveRevision(state.revisions.get(id)),
                    );
                    if (activeOldIds.length > 0) {
                      const replaced = supersedeRevisions(
                        projectRoot,
                        actor,
                        activeOldIds,
                        {
                          batchName: item.batchName,
                          origin: 'manual_suggesting',
                          ...now,
                        },
                        item.reason,
                      );
                      reply.created.push(...replaced.revisions);
                      for (const revisionId of replaced.supersededRevisionIds) {
                        reply.settled.push({ revisionId, status: 'superseded' });
                      }
                    } else {
                      const proposed = proposeRevisions(projectRoot, actor, {
                        batchName: item.batchName,
                        origin: 'manual_suggesting',
                        ...now,
                      });
                      reply.created.push(...proposed.revisions);
                    }
                  } else if (item.action === 'reject') {
                    const state = readCurrentState(projectRoot);
                    if (isActiveRevision(state.revisions.get(item.revisionId))) {
                      rejectRevision(projectRoot, actor, item.revisionId, item.reason, {
                        takenBack: item.takenBack,
                      });
                      reply.settled.push({ revisionId: item.revisionId, status: 'rejected' });
                    }
                  }
                } catch (error) {
                  const taken = nameTaken(error);
                  if (!taken && !isAboutLetters(error)) throw error;
                  // The rest is stored; the view has the reason, and its words stay on the page.
                  (reply.refused ??= []).push(i);
                  reply.why = taken
                    ? `The last change is not stored yet: ${taken} What you typed is on this page, and is stored by itself once you have.`
                    : errorMessage(error);
                }
              }
            } catch (error) {
              // Said in Document View in plain words; it sends them again until they are stored.
              reply.isFailed = true;
              for (let i = next; i < msg.ops.length; i++) (reply.refused ??= []).push(i);
              palimtexOutputChannel().appendLine(`Not stored: ${errorMessage(error)}`);
            }
            // Once, not each time the view sends them again.
            // A taken name was just asked about.
            if (reply.why && reply.why !== record.toldWhy && !mustAskForName(projectRoot)) {
              void vscode.window.showErrorMessage(`PalimTeX: ${reply.why}`);
            }
            record.toldWhy = reply.why;
            // After its views' update (one per change, coalesced with others: KF D8), also after a
            // failure, so Document View does not wait for it forever.
            await this.requestUpdate(projectRoot);
            if (reply.created.length > 0) {
              // As that update has them: with whose their words are.
              const state = readCurrentState(projectRoot);
              const all = writtenRevisions(state, new ShownNames(state));
              const made = new Set(reply.created.map(({ revisionId }) => revisionId));
              reply.created = all.filter(({ revisionId }) => made.has(revisionId));
            }
            void webviewPanel.webview.postMessage(reply);
            break;
          }
          case 'comment.create': {
            if (toApply > 0) await editing;
            const saved = (error?: string): void =>
              void webviewPanel.webview.postMessage({
                type: 'comment.saved',
                requestId: msg.requestId,
                ...(error ? { error } : {}),
              } satisfies HostToWebviewMessage);
            // Save clicked again while the host was busy: recorded once, answered again.
            if (!this.handled.first(msg.requestId)) {
              saved();
              break;
            }
            try {
              const now = wordsNow(msg);
              if (!now) throw new Error(WORDS_CHANGED);
              createComment(projectRoot, actor, {
                body: msg.body,
                ...(msg.todo ? { annotationKind: 'todo', todoType: msg.todo.type } : {}),
                anchor: now.anchor,
                unsavedTexts: now.unsavedTexts,
                pictures: this.draftPictures.read(msg.pictures),
              });
            } catch (error) {
              saved(whyRefused(error));
              throw error;
            }
            // Recorded: its draft goes, also if the view closes before it hears back (KF D21).
            this.commentDrafts.recorded(draftScope, msg.requestId);
            saved();
            await this.requestUpdate(projectRoot);
            break;
          }
          case 'agent.ask': {
            await editing; // the text the words were selected in
            const now = wordsNow({ ...msg, to: msg.from + msg.quote.length });
            await askAgentAbout(projectRoot, {
              words: msg.words,
              quote: msg.quote,
              suggested: msg.suggested,
              ...(now
                ? { place: { relPath: msg.relPath, from: now.anchor.from, text: now.text } }
                : {}),
              question: msg.question,
              pictures: this.draftPictures.readThere(msg.pictures),
            });
            break;
          }
          case 'comment.reanchor':
            if (
              document.isDirty &&
              toPosix(path.relative(projectRoot, document.uri.fsPath)) === msg.relPath
            ) {
              // Typed in another editor: how that text is to be saved is the person's to say.
              if (record.readOnly) {
                throw new Error(
                  `${relPath} has changes that are not saved, and it is not saved as UTF-8, so PalimTeX does not save it for you. Save it, then move the comment again.`,
                );
              }
              if (!(await savedUpTo(msg.to, 'the comment was not moved'))) break;
            }
            reanchorComment(projectRoot, actor, msg.commentId, {
              relPath: msg.relPath,
              from: msg.from,
              to: msg.to,
            });
            await this.requestUpdate(projectRoot);
            break;
          case 'comment.dictate':
            await startDictation({ file: document.uri.fsPath, offset: msg.at });
            break;
          case 'sidebar.revealCard':
            await this.revealInSidebar(projectRoot, {
              kind: msg.kind,
              id: msg.id,
              ...(msg.edit ? { edit: true } : {}),
            });
            break;
          case 'revision.amend':
            amendPendingRevision(projectRoot, actor, msg.revisionId, {
              sourceOps: msg.sourceOps,
              explanation: msg.explanation,
              reason: msg.reason,
              unsavedTexts: unsavedTextsOf(projectRoot),
            });
            await this.requestUpdate(projectRoot);
            break;
          case 'latex.requestIndex':
            try {
              const index = buildLatexProjectIndex(
                projectRoot,
                rootTexForFile(projectRoot, document.uri.fsPath),
              );
              void webviewPanel.webview.postMessage({ type: 'latex.index', index });
            } catch {
              // Ignore index refresh failure on malformed projects
            }
            break;
          case 'source.jumpToOffset':
            await jumpToSourceOffset(
              projectRoot,
              msg.relPath,
              msg.offset,
              vscode.ViewColumn.Beside,
            );
            break;
          case 'outline.openFile': {
            const docDir = path.dirname(document.uri.fsPath);
            const resolvedRoot = findRootTexForFile(projectRoot, document.uri.fsPath);
            const candidates = [
              path.resolve(projectRoot, msg.relPath),
              path.resolve(projectRoot, `${msg.relPath}.tex`),
              ...(resolvedRoot
                ? [
                    path.resolve(resolvedRoot.compileRoot, msg.relPath),
                    path.resolve(resolvedRoot.compileRoot, `${msg.relPath}.tex`),
                  ]
                : []),
              path.resolve(docDir, msg.relPath),
              path.resolve(docDir, `${msg.relPath}.tex`),
            ];
            const resolved =
              candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile()) ?? candidates[0]!;
            const targetUri = vscode.Uri.file(resolved);
            await vscode.commands.executeCommand(
              'vscode.openWith',
              targetUri,
              'palimtex.documentView',
            );
            break;
          }
          case 'images.list': {
            const images = listProjectImages(projectRoot);
            void webviewPanel.webview.postMessage({ type: 'images.listed', images });
            break;
          }
          case 'figure.pickExisting': {
            const images = listProjectImages(projectRoot);
            const picked = await vscode.window.showQuickPick(images, {
              placeHolder: 'Select an existing project image',
            });
            if (picked) {
              const assetOp = referenceExistingAsset(projectRoot, picked);
              void webviewPanel.webview.postMessage({
                type: 'asset.picked',
                requestId: msg.requestId,
                assetOp,
              });
            }
            break;
          }
          case 'figure.importLocal': {
            const uris = await vscode.window.showOpenDialog({
              canSelectMany: false,
              filters: { Images: ['png', 'jpg', 'jpeg', 'pdf', 'eps', 'svg'] },
            });
            const srcUri = uris?.[0];
            if (srcUri) {
              const targetRel =
                msg.targetRelPath ?? path.posix.join('figures', path.basename(srcUri.fsPath));
              const assetOp = stageAsset(projectRoot, srcUri.fsPath, targetRel, 'import_new');
              void webviewPanel.webview.postMessage({
                type: 'asset.picked',
                requestId: msg.requestId,
                assetOp,
              });
            }
            break;
          }
          case 'figure.insertExisting': {
            if (record.readOnly) await refuseChange();
            if (
              mode === 'editing' &&
              !(await savedUpTo(msg.insertOffset, 'the figure was not inserted'))
            ) {
              break;
            }
            insertFigureTransaction(projectRoot, mode, actor, {
              relPath: msg.relPath,
              insertOffset: msg.insertOffset,
              existingRelPath: msg.existingRelPath,
              opId: msg.opId,
              caption: msg.caption,
              label: msg.label,
              width: msg.width,
              placement: msg.placement,
              unsavedTexts: unsavedTextsOf(projectRoot),
            });
            await syncDocument();
            await this.requestUpdate(projectRoot);
            break;
          }
          case 'figure.dropImage': {
            if (record.readOnly) await refuseChange();
            if (
              mode === 'editing' &&
              !(await savedUpTo(msg.insertOffset, 'the figure was not inserted'))
            ) {
              break;
            }
            insertFigureTransaction(projectRoot, mode, actor, {
              relPath: msg.relPath,
              insertOffset: msg.insertOffset,
              droppedImage: { fileName: msg.fileName, dataBase64: msg.dataBase64 },
              opId: msg.opId,
              caption: msg.caption,
              label: msg.label,
              width: msg.width,
              placement: msg.placement,
              unsavedTexts: unsavedTextsOf(projectRoot),
            });
            await syncDocument();
            await this.requestUpdate(projectRoot);
            break;
          }
          case 'figure.updateCard': {
            if (record.readOnly) await refuseChange();
            const op = makeUpdateFigureOp(
              document.getText(),
              msg.relPath,
              msg.blockFrom,
              msg.blockTo,
              msg.spec,
            );
            // In Editing the view makes the change itself, as an edit of the text.
            if (op && mode === 'suggesting') {
              proposeRevisions(projectRoot, actor, {
                batchName: `Update figure in ${msg.relPath}`,
                origin: 'manual_suggesting',
                revisions: [{ sourceOps: [op], explanation: 'Update figure card properties' }],
                unsavedTexts: unsavedTextsOf(projectRoot),
              });
              await this.requestUpdate(projectRoot);
            }
            break;
          }
          case 'pdf.render': {
            await renderPdfForUri(
              projectRoot,
              document.uri,
              document.getText(),
              document.isDirty,
              msg.mode ?? 'proposed',
              webviewPanel.webview,
              (newDir) => this.notifyOutputDirChanged(newDir),
              this.pdfManager,
            );
            break;
          }
          case 'pdf.showAtOffset': {
            if (this.pdfManager) {
              await this.pdfManager.showSourceOffsetInPdf(
                projectRoot,
                msg.relPath,
                msg.offset,
                msg.commentId,
                msg.revisionId,
              );
            }
            break;
          }
          case 'pdf.chooseOutputDir': {
            const newDir = await chooseRenderFolder(projectRoot, await askedAuthorIn(projectRoot));
            if (newDir) {
              this.notifyOutputDirChanged(newDir);
            }
            break;
          }
          default:
            break;
        }
      } catch (err) {
        const why = asShown(projectRoot, `PalimTeX: ${whyRefused(err)}`);
        // The comment box stays open with its words; what is typed is on the page (`suggest.sync`).
        if (nameTaken(err) && msg.type !== 'comment.create') {
          void offerAnotherName(projectRoot, why, () => handle(msg));
        } else void vscode.window.showErrorMessage(why);
      }
    };

    webviewPanel.onDidDispose(() => {
      this.webviews.delete(record);
      // Closed before it loaded: what it was opened to show is not shown next time.
      if (!record.loaded) this.pendingReveals.delete(this.revealKey(projectRoot, relPath));
      record.byOthers.dispose();
      changeDocSub.dispose();
      saveDocSub.dispose();
      msgSub.dispose();
    });

    webviewPanel.webview.html = this.buildHtml(webviewPanel.webview);
    keepColors(webviewPanel);
  }

  notifyOutputDirChanged(outputDir: string): void {
    for (const entry of this.webviews) {
      void entry.panel.webview.postMessage({
        type: 'pdf.outputDir',
        outputDir,
      });
    }
  }

  sendEditorCommandToActive(command: EditorCommandName): boolean {
    for (const entry of this.webviews) {
      if (entry.panel.active) {
        void entry.panel.webview.postMessage({
          type: 'editor.command',
          command,
        });
        return true;
      }
    }
    return false;
  }

  /** Add To-do from VS Code's menu or the palette, in the active Document View. */
  composeTodoInActive(todoType?: string): boolean {
    const active = [...this.webviews].find((entry) => entry.panel.active);
    if (!active) return false;
    const msg: HostToWebviewMessage = { type: 'todo.compose', todoType };
    void active.panel.webview.postMessage(msg);
    return true;
  }

  /** Update every view of the project, recomputing everything (its setup or files changed). */
  refreshAllForRoot(projectRoot: string, opts?: { resyncDocs?: boolean }): Promise<void> {
    return this.updates.request(projectRoot, { full: true, ...opts });
  }

  private revealKey(projectRoot: string, relPath: string): string {
    return `${projectRoot}\u0000${relPath}`;
  }

  /** The mode a document not open yet opens in, this once (the desktop app's new papers). */
  openIn(projectRoot: string, relPath: string, mode: EditorMode): void {
    this.startModes.set(this.revealKey(projectRoot, relPath), mode);
  }

  async revealInDocumentView(
    projectRoot: string,
    relPath: string,
    from?: number,
    to?: number,
    commentId?: string,
    revisionId?: string,
  ): Promise<void> {
    const reveal: HostToWebviewMessage = {
      type: 'reveal.range',
      relPath,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(commentId ? { commentId } : {}),
      ...(revisionId ? { revisionId } : {}),
    };
    const existing = [...this.webviews].find(
      (entry) => entry.projectRoot === projectRoot && entry.relPath === relPath,
    );
    // Shown in its own editor group, not moved into the one in front (KF D30 v3).
    if (existing)
      existing.panel.reveal(existing.panel.viewColumn ?? vscode.ViewColumn.Active, false);
    if (existing?.loaded) {
      // After any text still being sent, so the webview has the passage when it looks.
      void this.post(existing, async () => reveal);
      return;
    }
    // A view still starting (or not open yet) shows it once its text is in: it says ready
    // when its page has loaded, which can take seconds on a busy computer.
    const key = this.revealKey(projectRoot, relPath);
    this.pendingReveals.set(key, reveal);
    if (existing) return;
    const targetUri = vscode.Uri.file(path.resolve(projectRoot, relPath));
    try {
      await vscode.commands.executeCommand('vscode.openWith', targetUri, 'palimtex.documentView', {
        viewColumn: vscode.ViewColumn.Active,
      });
    } catch (err) {
      this.pendingReveals.delete(key);
      throw err;
    }
  }

  /** Lights every place of the cards open in the review sidebar, and no other (KF D127). */
  light(projectRoot: string, places: readonly LitPlace[]): void {
    if (places.length === 0 && this.lit.places.length === 0) return;
    this.lit = { projectRoot, places };
    for (const entry of this.webviews) this.postLit(entry);
  }

  private postLit(entry: DocumentViewEntry): void {
    const places = this.lit.projectRoot === entry.projectRoot ? this.lit.places : [];
    const lit = places.filter((place) => !place.pdfNote);
    void this.post(entry, async () => ({ type: 'review.lit', places: lit }));
  }

  /** Whether one of the project's Document Views is VS Code's active editor (KF D30). */
  isInFront(projectRoot: string): boolean {
    return Boolean(this.fileInFront(projectRoot));
  }

  /** The file of the project's Document View that is VS Code's active editor, if one is. */
  fileInFront(projectRoot: string): string | undefined {
    const root = path.resolve(projectRoot);
    return [...this.webviews].find(
      (entry) => entry.panel.active && path.resolve(entry.projectRoot) === root,
    )?.document.uri.fsPath;
  }

  dispose(): void {
    this.updates.dispose();
  }
}

/**
 * Every suggestion with whose its words are, which a view that has no batches needs (KF D132), by
 * the names people read.
 */
const writtenRevisions = ({ revisions, batches }: ProjectedState, names: ShownNames): Revision[] =>
  [...revisions.values()].map((rev) =>
    writersShown(withWriters(rev, batches.get(rev.batchId)), names),
  );

/** Whose what is typed is, for a view: nobody it knows until something here is theirs. */
function whoIsLooking(state: ProjectedState, projectRoot: string): { me?: Writer } {
  const me = personAsRead(state, authorIn(projectRoot).name);
  return me ? { me } : {};
}

/**
 * The person's own words under the agent's corrections of their changes (KF D118), for Document
 * View to strike between the paper's words and the agent's.
 */
function correctionsFor(state: ProjectedState): {
  corrections?: Record<string, Record<string, string>>;
} {
  const words = correctedWords(state);
  if (words.size === 0) return {};
  return {
    corrections: Object.fromEntries(
      [...words].map(([id, ops]) => [id, Object.fromEntries(ops)] as const),
    ),
  };
}

/**
 * A project's comments for one Document View: those on its file placed in its text as it is now,
 * also while it is not saved, so none is marked on other words (KF D120).
 */
function commentsShownIn(entry: DocumentViewEntry, state: ProjectedState): Comment[] {
  const { projectRoot, relPath, document } = entry;
  const unsavedTexts = { [relPath]: document.getText() };
  return [...state.comments.values()].flatMap((comment) =>
    comment.anchor.current.relPath === relPath
      ? placeComments(projectRoot, [comment], { unsavedTexts })
      : [comment],
  );
}

export function activate(context: vscode.ExtensionContext): void {
  takeOverAuthorName();
  // PDF View's builds read the palimtex.engine setting through the build manager.
  useCompileSettings(vscode.workspace);
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const projectRoot = workspaceFolder
    ? (findProjectRoot(workspaceFolder, workspaceFolder) ?? workspaceFolder)
    : null;
  const bufferRegistries = new Map<string, EditorBufferRegistry>();
  const preparedBufferRoots = new Set<string>();
  const rootKey = (root: string): string => {
    const resolved = path.resolve(root);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const resolveBufferRegistry = (root: string): EditorBufferRegistry => {
    const resolved = path.resolve(root);
    const key = rootKey(resolved);
    let registry = bufferRegistries.get(key);
    if (!registry) {
      // VS Code keeps unsaved text when it is quit; the desktop app does not.
      const endsWithProgram = vscode.env.uriScheme === 'palimtex';
      registry = new EditorBufferRegistry(resolved, { endsWithProgram });
      bufferRegistries.set(key, registry);
    }
    return registry;
  };
  const prepareBuffers = (root: string): void => {
    const key = rootKey(root);
    if (preparedBufferRoots.has(key)) return;
    const registry = resolveBufferRegistry(root);
    for (const document of vscode.workspace.textDocuments) {
      if (
        document.uri.scheme === 'file' &&
        document.isDirty &&
        rootKey(resolveProjectRootForUri(document.uri)) === key
      ) {
        registry.markDirty(document.uri.fsPath, document.getText());
      }
    }
    preparedBufferRoots.add(key);
  };
  const initializationGate = new ProjectInitializationGate((root, candidates) =>
    pickProjectRoots(root, candidates),
  );
  // Checkpoints: the automatic return checkpoint on the first use of a set-up project this
  // session, checkpoint PDFs built in the background, Add Checkpoint… and Save as checkpoint.
  const checkpoints: CheckpointService = new CheckpointService({
    runApart: (root, options) => pdfManager.buildManager.runApart(root, options),
    onChanged: (root) => {
      pdfManager.refreshHistory(root);
      refreshSettingsPanel(root);
    },
  });
  // A project in an older folder shape is tidied, or asked about once (layout.tidy).
  const layoutTidier = new LayoutTidier({
    actor: askedAuthorIn,
    onTidied: (root) => {
      pdfManager.refreshHistory(root);
      refreshSettingsPanel(root);
      void updates.request(root);
    },
  });
  const followedRoots = new Set<string>();
  const followFiles = async (root: string): Promise<void> => {
    const key = rootKey(root);
    if (followedRoots.has(key) || !hasProjectConfig(root)) return;
    followedRoots.add(key);
    try {
      const files = projectFiles(root);
      await files.revalidate();
      const { followedCommentIds } = await files.runText((readText) =>
        checkRevisionsAgainstDisk(root, {
          readText,
          isUtf8: files.isUtf8,
          unsavedTexts: unsavedTextsOf(root),
          actor: { kind: 'system', name: 'vscode-extension' },
        }),
      );
      if (followedCommentIds) await updates.request(root);
    } catch (error) {
      palimtexOutputChannel().appendLine(
        `PalimTeX could not check the comments of ${root} against its files: ${errorMessage(error)}`,
      );
    }
  };
  // The first use of a set-up project this session: its checkpoints, its folders, its open
  // comments back on their words where files changed while nothing kept them there (KF D120), and
  // a name that two computers have: their entries may have met while this was closed.
  const touchProject = (root: string): void => {
    checkpoints.touch(root);
    void layoutTidier.touch(root);
    void followFiles(root);
    if (!hasProjectConfig(root)) return;
    setUpRoots.add(root);
    void tellOfSameName(root);
    tellOfDamagedLines(root);
  };
  /** Projects known to be set up, without asking a slow drive again. */
  const setUpRoots = new Set<string>();
  const ensureInitialized = async (root: string): Promise<boolean> => {
    try {
      const ready = await initializationGate.ensure(root, async () => {
        const action = await vscode.window.showInformationMessage(
          `PalimTeX is not initialized for ${path.basename(root)}. Initialize this project?`,
          {
            modal: true,
            detail: `This creates ${path.join(root, 'palimtex')} for local review state; the current PDFs go to rendered_pdfs/ (change it later with Set Render Output Folder). No LaTeX or PDF files will be changed.`,
          },
          'Initialize Project',
          'Not Now',
        );
        if (action === 'Initialize Project') return 'initialize';
        return action === 'Not Now' ? 'not-now' : undefined;
      });
      if (ready) {
        prepareBuffers(root);
        touchProject(root);
      }
      return ready;
    } catch (error) {
      void vscode.window.showErrorMessage(
        `PalimTeX could not initialize this project: ${errorMessage(error)}`,
      );
      return false;
    }
  };

  // One update of every view per change: after a host action records its events, or when the
  // event log tailer sees events others appended (KF D8).
  const updates = new ProjectUpdates({
    log: (line) => palimtexOutputChannel().appendLine(line),
    apply: async (update) => {
      // Counting what is stored looks at every file of it.
      if (update.changes.builds && !update.look)
        recountSettingsPanel(update.projectRoot, update.state);
      // After what a look found in the history: PDF View's versions alone depend on the rest.
      const isForPdfOnly = update.look === 'texts' && !update.resyncDocs && !update.full;
      const views = isForPdfOnly
        ? [pdfManager.applyUpdate(update)]
        : [
            provider.applyUpdate(update),
            sidebarProvider.applyUpdate(update),
            pdfManager.applyUpdate(update),
          ];
      for (const result of await Promise.allSettled(views)) {
        if (result.status === 'rejected') {
          palimtexOutputChannel().appendLine(
            `PalimTeX could not update a view: ${errorMessage(result.reason)}`,
          );
        }
      }
      // What the person just wrote came after an entry that was cut off.
      const putAside = putAsideJustNow();
      if (putAside) void vscode.window.showWarningMessage(`PalimTeX: ${putAside}`);
      void tellOfSameName(update.projectRoot);
      tellOfDamagedLines(update.projectRoot);
    },
  });
  const provider = new PalimtexDocumentEditorProvider(
    context,
    resolveBufferRegistry,
    ensureInitialized,
    (root, card) => sidebarProvider.revealCard(root, card),
    updates,
  );
  const pdfManager: PalimtexPdfViewManager = new PalimtexPdfViewManager(context, {
    ensureInitialized,
    resolveAuthor: authorIn,
    resolveOutputDir: (root) => resolveProjectRenderFolder(root),
    onStateMutated: (root, opts) => updates.request(root, opts),
    watchProject: (root) => void updates.watch(root),
    revealInDocumentView: (root, relPath, from, to, commentId, revisionId) =>
      provider.revealInDocumentView(root, relPath, from, to, commentId, revisionId),
    jumpToSourceOffset: (root, relPath, offset) =>
      jumpToSourceOffset(root, relPath, offset, vscode.ViewColumn.Active),
    openSettings: (root) => openSettingsForRoot(root),
    // The review sidebar is the one list: a pin shows its card there.
    revealInSidebar: (root, card) => sidebarProvider.revealCard(root, card),
    onReaderNotesChanged: () => sidebarProvider.refresh(),
    saveBuildAsCheckpoint: (root, buildId) =>
      askForName(root).then(() => checkpoints.saveBuild(root, authorIn(root), buildId)),
    onCheckpointsChanged: (root) => refreshSettingsPanel(root),
    onArchiveCleaned: (root) => recountSettingsPanel(root),
  });
  provider.setPdfManager(pdfManager);

  const resolveActiveProjectRoot = (): string | null => {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri && activeUri.scheme === 'file') {
      return resolveProjectRootForUri(activeUri);
    }
    // Document View and PDF View are custom editors: their tab names the file.
    const tabUri = (
      vscode.window.tabGroups?.activeTabGroup.activeTab?.input as { uri?: vscode.Uri } | undefined
    )?.uri;
    if (tabUri?.scheme === 'file') return resolveProjectRootForUri(tabUri);
    return projectRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  };

  /**
   * Which of the project's views is in front (KF D30): VS Code's active editor, the one in the
   * editor group focused last. Clicking the sidebar does not change it, so with PDF View and the
   * text side by side it is whichever of them was clicked in last.
   */
  const frontView = (root: string): FrontView | undefined => {
    if (pdfManager.isInFront(root)) return 'pdf';
    if (provider.isInFront(root)) return 'doc';
    return vscode.window.activeTextEditor ? 'text' : undefined;
  };

  /**
   * The document of the view in front (Send to Agent's list offers it first): its PDF View's,
   * or the root of the file its Document View or text editor shows. They are one document.
   */
  const documentInFront = (root: string): string | undefined => {
    if (pdfManager.isInFront(root)) return pdfManager.documentInFront(root);
    const file =
      provider.fileInFront(root) ??
      (vscode.window.activeTextEditor?.document.uri.scheme === 'file'
        ? vscode.window.activeTextEditor.document.uri.fsPath
        : undefined);
    try {
      return rootTexForFile(root, file);
    } catch {
      return undefined;
    }
  };

  const sidebarProvider: PalimtexSidebarProvider = new PalimtexSidebarProvider(context, {
    resolveProjectRoot: resolveActiveProjectRoot,
    ensureInitialized,
    resolveAuthor: authorIn,
    onStateMutated: (root, opts) => updates.request(root, opts),
    openPdfView: async (root) => {
      await pdfManager.openOrCompileProjectPdf(root, 'proposed');
    },
    importPdfAnnotations: async (root) => {
      await pdfManager.importAnnotationsPrompt(root);
    },
    revealInDocumentView: (root, relPath, from, to, commentId, revisionId) =>
      provider.revealInDocumentView(root, relPath, from, to, commentId, revisionId),
    revealInPdfView: async (root, relPath, offset, commentId, revisionId) => {
      if (relPath && offset !== undefined) {
        await pdfManager.showSourceOffsetInPdf(root, relPath, offset, commentId, revisionId);
      } else {
        await pdfManager.openOrCompileProjectPdf(root, 'proposed');
      }
    },
    showProposedPdf: async (root, document) => {
      if (await pdfManager.showProposed(root, document)) return;
      const uri = vscode.Uri.file(fromProjectRel(root, document));
      await vscode.commands.executeCommand('palimtex.renderPdf', uri);
    },
    jumpToSourceOffset: (root, relPath, offset) =>
      jumpToSourceOffset(root, relPath, offset, vscode.ViewColumn.Active),
    readPdfNotes: () => pdfManager.activeReaderNotes(),
    onProjectShown: (root) => touchProject(root),
    onShown: (shown) => pdfManager.reviewShown(shown),
    onLit: (root, places) => {
      provider.light(root, places);
      pdfManager.light(root, places);
    },
    documentInFront,
    originalViews: pdfManager,
    historyNow: (root) => updates.historyNow(root).catch(() => undefined),
    pdfNoteAction: async (msg) => {
      if (msg.type === 'comment.locate') {
        pdfManager.revealReaderNote(msg.commentId);
        return;
      }
      await pdfManager.runReaderNoteAction(readerMessageFor(msg));
    },
    revealSuggestionInFront: async (root, revisionId, from) =>
      frontView(root) === 'pdf' && pdfManager.revealInFront(root, { revisionId, from }),
    // Clicking a card shows the comment in the view in front (KF D30): PDF View at its pin there,
    // Document View or the text editor at its words; else where it was made.
    locateComment: async (root, commentId) => {
      const recorded = readCurrentState(root).comments.get(commentId);
      if (!recorded) return;
      // Where its words are now, a resolved one's too, whose place is not kept up (KF D120).
      const [comment] = placeComments(root, [recorded], { unsavedTexts: unsavedTextsOf(root) });
      if (!comment) return;
      const front = frontView(root);
      if (front === 'pdf' && (await pdfManager.revealInFront(root, { commentId }))) return;
      const target = commentLocateTarget(root, comment, front);
      if (target?.view === 'doc') {
        await provider.revealInDocumentView(
          root,
          target.relPath,
          target.from,
          target.to,
          commentId,
        );
      } else if (target?.view === 'text') {
        await jumpToSourceOffset(root, target.relPath, target.from ?? 0, vscode.ViewColumn.Active);
      } else if (target) {
        await pdfManager.revealCommentInPdf(root, target, commentId);
      }
    },
  });

  // Co-authors' comments, text and pictures from a folder the system says nothing of (KF D130):
  // the Refresh button, and by itself while the window is in front.
  const refresher = new Refresher({
    updates,
    projects: (isAsked) => {
      const inFront = isAsked ? resolveActiveProjectRoot() : null;
      if (inFront && !setUpRoots.has(inFront) && hasProjectConfig(inFront)) setUpRoots.add(inFront);
      const shown = [sidebarProvider.shownProject, inFront].filter(
        (root): root is string => typeof root === 'string' && setUpRoots.has(root),
      );
      return [...new Set([...updates.watched(), ...shown])];
    },
    lookForPictures: () => sidebarProvider.lookForPictures(),
    me: (root) => authorIn(root).name,
    log: (line) => palimtexOutputChannel().appendLine(line),
  });
  refresher.inFront(vscode.window.state?.focused === true);
  context.subscriptions.push(
    refresher,
    ...[
      vscode.window.onDidChangeWindowState?.(({ focused }) => refresher.inFront(focused)),
      vscode.workspace.onDidSaveTextDocument((doc) => refresher.saved(doc)),
    ].filter((item) => item !== undefined),
    vscode.commands.registerCommand('palimtex.refresh', () => refresher.refresh()),
  );

  /** The Settings page for a project (the palette, the sidebar gear, both views' menus). */
  async function openSettingsForRoot(
    targetRoot: string | null,
    section?: SettingsSection,
  ): Promise<void> {
    if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
    const deps: SettingsPanelDeps = {
      extensionUri: context.extensionUri,
      resolveAuthor: authorIn,
      onProjectChanged: (root, renderFolder) => {
        sidebarProvider.refresh(root);
        if (renderFolder) provider.notifyOutputDirChanged(renderFolder);
      },
    };
    openSettingsPanel(targetRoot, deps, section);
  }

  const runConsolidate = async (targetRoot: string) => {
    const nested = findNestedPalimtexDirs(targetRoot);
    if (nested.length === 0) {
      void vscode.window.showInformationMessage(
        'PalimTeX: there is no other PalimTeX folder in this project.',
      );
      return;
    }
    const plans = planInnerFolders(targetRoot);
    const possible = plans.filter((plan) => !plan.refused);
    const left = plans.filter((plan) => plan.refused && plan.copy?.added !== 0);
    // Set up around one that cannot be merged, this project would hide its comments.
    const settingUp = !hasProjectConfig(targetRoot);
    if (possible.length === 0 || (settingUp && left.length > 0)) {
      for (const plan of possible.length === 0 ? plans : left) {
        void vscode.window.showErrorMessage(`PalimTeX: ${summarizeInnerFolder(plan)}`);
      }
      return;
    }
    const answer = await vscode.window.showInformationMessage(
      possible.length === 1
        ? `Merge the PalimTeX folder of ${possible[0]!.folder}/ into this project’s?`
        : `Merge ${possible.length} PalimTeX folders into this project’s?`,
      { modal: true, detail: plans.flatMap(describeInnerFolder).join('\n') },
      'Merge',
    );
    if (answer !== 'Merge' || !(await ensureInitialized(targetRoot))) return;
    const actor = await askedAuthorIn(targetRoot);
    const res = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'PalimTeX: merging, and checking that everything came over…',
      },
      async () => {
        // The notice first: the merge reads and compares every stored file.
        await new Promise((resolve) => setTimeout(resolve, 50));
        return consolidateNestedPalimtex(targetRoot, { actor });
      },
    );
    provider.refreshAllForRoot(res.rootDir);
    const out = palimtexOutputChannel();
    const refused = res.refused.map(({ folder, reason }) => describeNotMerged(folder, reason));
    const lines = [
      ...res.merged.flatMap((folder) => describeMergedFolder(folder)),
      ...refused,
      ...res.mergedMeanwhile.map(describeMergedMeanwhile),
    ];
    lines.forEach((line) => out.appendLine(line));
    for (const { folder, reason } of res.refused) {
      if (plans.some((plan) => plan.folder === folder && plan.staysThere)) continue;
      void vscode.window.showErrorMessage(`PalimTeX: ${describeNotMerged(folder, reason)}`);
    }
    for (const folder of res.merged) {
      const said = describeMergedFolder(folder);
      const show = folder.unfinished
        ? vscode.window.showWarningMessage
        : vscode.window.showInformationMessage;
      const numbers = folder.numbers.length > 0 ? ['Show New Numbers'] : [];
      void show(`PalimTeX: ${said[0]} ${said.at(-1)}`, ...numbers).then((pick) => {
        if (pick !== 'Show New Numbers') return;
        out.appendLine(`New numbers of ${folder.folder}/:`);
        folder.numbers.forEach((change) => out.appendLine(`  ${describeNumber(change)}`));
        out.show(true);
      });
    }
    if (settingUp && res.merged.length > 0) {
      const pick = await vscode.window.showInformationMessage(
        'PalimTeX: papers that are open still use the old folder. Reload the window so that they use this project’s.',
        'Reload Window',
      );
      if (pick === 'Reload Window') {
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
    }
  };

  if (workspaceFolder) {
    // By their records only: nothing is opened that a synced folder would download first.
    const inner = planInnerFolders(workspaceFolder, { openFiles: false }).filter(
      (plan) => !plan.staysThere,
    );
    // Not to be merged, but nothing else shows what was added in them.
    for (const { folder, copy } of inner) {
      if (!copy) continue;
      void vscode.window.showInformationMessage(
        `PalimTeX: ${folder}/ ${describeCopy(folder, copy)}.`,
      );
    }
    const names = inner.filter((plan) => !plan.copy).map((plan) => `${plan.folder}/`);
    if (names.length > 0) {
      void vscode.window
        .showInformationMessage(
          `PalimTeX: ${listed(names)} ${names.length === 1 ? 'has a PalimTeX folder of its own' : 'have PalimTeX folders of their own'}, whose comments do not show in this project. They can be merged into it; you see what changes first.`,
          'Consolidate Now',
        )
        .then((pick) => {
          if (pick === 'Consolidate Now') {
            void runConsolidate(workspaceFolder);
          }
        });
    }
  }
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider('palimtex.documentView', provider, {
      supportsMultipleEditorsPerDocument: false,
      webviewOptions: { enableFindWidget: true },
    }),
    vscode.window.registerCustomEditorProvider('palimtex.pdfView', pdfManager, {
      supportsMultipleEditorsPerDocument: false,
      webviewOptions: { enableFindWidget: true },
    }),
    // Kept while hidden, so a pin can reveal a card at once and unsent replies survive.
    vscode.window.registerWebviewViewProvider('palimtex.reviewSidebar', sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    provider,
    pdfManager,
  );

  // Daily text versions after saves (core keeps one per document per day, only on changes).
  const versionScheduler = new DailyTextVersionScheduler({
    log: (line) => palimtexOutputChannel().appendLine(line),
  });
  textVersions = versionScheduler;
  context.subscriptions.push(
    versionScheduler,
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.scheme !== 'file') return;
      const root = resolveProjectRootForUri(e.document.uri);
      const { fsPath } = e.document.uri;
      const registry = resolveBufferRegistry(root);
      if (e.document.isDirty) {
        if (hasProjectConfig(root)) registry.markDirty(fsPath, e.document.getText());
      } else if (registry.isDirty(fsPath)) {
        // Changed back, not saved: what waits for a save (`filesNotSaved`) waits no longer.
        registry.markClean(fsPath, e.document.getText());
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme !== 'file') return;
      const root = resolveProjectRootForUri(doc.uri);
      if (!hasProjectConfig(root)) return;
      resolveBufferRegistry(root).markClean(doc.uri.fsPath, doc.getText());
      // Its suggestions judged against the saved text: one whose change was typed in is already
      // applied, one taken out again is pending again (KF D25).
      try {
        checkRevisionsAgainstDisk(root, {
          relPaths: [toPosix(path.relative(root, doc.uri.fsPath))],
          actor: { kind: 'system', name: 'vscode-extension' },
        });
      } catch {
        // Saving never depends on this check.
      }
      // The text as left is saved first, before this save's daily version.
      touchProject(root);
      versionScheduler.saved(root);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme !== 'file') return;
      const root = resolveProjectRootForUri(doc.uri);
      if (!hasProjectConfig(root)) return;
      resolveBufferRegistry(root).remove(doc.uri.fsPath);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('palimtex.initializeProject', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot) {
        void vscode.window.showWarningMessage('PalimTeX: Open a LaTeX workspace first.');
        return;
      }
      if (hasProjectConfig(targetRoot)) {
        prepareBuffers(targetRoot);
        void vscode.window.showInformationMessage(
          `PalimTeX is already initialized in ${targetRoot}.`,
        );
        return;
      }
      try {
        const candidates = scanRootCandidates(targetRoot);
        const roots =
          obviousProjectRoots(candidates) ??
          (candidates.length > 0 ? await pickProjectRoots(targetRoot, candidates) : undefined);
        if (candidates.length > 0 && !roots) return;
        const result = initializeExtensionProject(targetRoot, roots);
        prepareBuffers(targetRoot);
        provider.refreshAllForRoot(targetRoot);
        sidebarProvider.refresh(targetRoot);
        void vscode.window.showInformationMessage(
          `PalimTeX initialized ${result.rootDir} with root ${result.config.rootTex}.`,
        );
      } catch (error) {
        void vscode.window.showErrorMessage(
          `PalimTeX initialization failed: ${errorMessage(error)}`,
        );
      }
    }),
    vscode.commands.registerCommand('palimtex.addCheckpoint', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      await askForName(targetRoot);
      await checkpoints.addFromPalette(targetRoot, authorIn(targetRoot));
    }),
    // What cleanups removed and is not deleted yet (also Put Back… on the Settings page).
    vscode.commands.registerCommand('palimtex.putBackRemoved', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      try {
        await askForName(targetRoot);
        const notice = await putBackFromList(targetRoot, authorIn(targetRoot));
        if (!notice) return;
        void vscode.window.showInformationMessage(`PalimTeX: ${notice}`);
        recountSettingsPanel(targetRoot);
        pdfManager.refreshHistory(targetRoot);
      } catch (error) {
        void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
      }
    }),
    // Right-click Add Checkpoint… in Document View and PDF View: the view's own project. PDF
    // View's page menu passes its project's folder; VS Code's own menu passes the webview's
    // context, so the view in front decides.
    vscode.commands.registerCommand('palimtex.addCheckpointHere', async (target?: unknown) => {
      const given = target as { scheme?: string; fsPath?: string } | undefined;
      const input = vscode.window.tabGroups?.activeTabGroup.activeTab?.input as
        { uri?: vscode.Uri; viewType?: string } | undefined;
      const viewUri =
        given?.scheme === 'file'
          ? (given as vscode.Uri)
          : input?.viewType && input.uri?.scheme === 'file'
            ? input.uri
            : undefined;
      const targetRoot = !viewUri
        ? resolveActiveProjectRoot()
        : hasProjectConfig(viewUri.fsPath)
          ? viewUri.fsPath
          : resolveProjectRootForUri(viewUri);
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      await askForName(targetRoot);
      await checkpoints.addFromPalette(targetRoot, authorIn(targetRoot));
    }),
    // `section`: the desktop app's Agent tab opens its own; a title bar's button passes others.
    vscode.commands.registerCommand('palimtex.openSettings', async (section?: unknown) => {
      await openSettingsForRoot(
        resolveActiveProjectRoot(),
        section === 'agent' ? section : undefined,
      );
    }),
    // Right-click PalimTeX Settings… in Document View and PDF View: the view's own project.
    vscode.commands.registerCommand('palimtex.openSettingsHere', async () => {
      const input = vscode.window.tabGroups?.activeTabGroup.activeTab?.input as
        { uri?: vscode.Uri; viewType?: string } | undefined;
      const viewUri = input?.viewType && input.uri?.scheme === 'file' ? input.uri : undefined;
      await openSettingsForRoot(
        viewUri ? resolveProjectRootForUri(viewUri) : resolveActiveProjectRoot(),
      );
    }),
    ...(
      [
        ['palimtex.addTodoVerify', 'verify'],
        ['palimtex.addTodoEvidence', 'evidence'],
        ['palimtex.addTodoWrite', 'write'],
        ['palimtex.addTodoCustom', 'custom'],
      ] as const
    ).map(([command, todoType]) =>
      vscode.commands.registerCommand(command, () => {
        if (provider.composeTodoInActive(todoType)) return;
        if (pdfManager.composeTodoInActive(todoType)) return;
        void vscode.window.showInformationMessage(
          'PalimTeX: select text in Document View or PDF View to add a to-do there.',
        );
      }),
    ),
    vscode.commands.registerCommand('palimtex.showTodos', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.palimtex');
      sidebarProvider.showFilter('todos');
    }),
    // Send to Agent… (KF D31): the sidebar's list of what the agent has not had, the whole
    // project chosen and the document in front offered (worked out before the sidebar shows).
    vscode.commands.registerCommand('palimtex.sendToAgent', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      await sidebarProvider.openSendPanel(targetRoot, documentInFront(targetRoot));
    }),
    vscode.commands.registerCommand('palimtex.openReviewThreads', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      await sidebarProvider.openThreadsPage(targetRoot);
    }),
    // The desktop app's History tab (KF D118): registered, not contributed, so not in VS Code's.
    vscode.commands.registerCommand('palimtex.openHistory', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      await sidebarProvider.openHistoryPage(targetRoot);
    }),
    // Dictate beside a box that is no page's of the extension: the Agent tab's (the app's).
    vscode.commands.registerCommand('palimtex.dictate', () => startDictation()),
    // The desktop app's To-dos tab: registered, not contributed, as History is.
    vscode.commands.registerCommand('palimtex.openTodos', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      await sidebarProvider.openTodosPage(targetRoot);
    }),
    vscode.commands.registerCommand('palimtex.makeProposedOriginal', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      await pdfManager.makeOriginalInFront(targetRoot);
    }),
    vscode.commands.registerCommand('palimtex.chooseRootDocuments', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      try {
        await chooseRootDocuments(targetRoot);
        sidebarProvider.refresh(targetRoot);
      } catch (error) {
        void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
      }
    }),
    vscode.commands.registerCommand('palimtex.setPdfHistory', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      await setDocumentPdfHistory(targetRoot, vscode.window.activeTextEditor?.document.uri.fsPath);
    }),
    vscode.commands.registerCommand('palimtex.connectBibliography', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot || !(await ensureInitialized(targetRoot))) return;
      try {
        await askForName(targetRoot);
        const changed = await connectBibliography(
          targetRoot,
          authorIn(targetRoot),
          vscode.window.activeTextEditor?.document.uri.fsPath,
        );
        if (changed) {
          provider.refreshAllForRoot(targetRoot);
          sidebarProvider.refresh(targetRoot);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(`PalimTeX: ${errorMessage(error)}`);
      }
    }),
    vscode.commands.registerCommand('palimtex.findInView', () =>
      vscode.commands.executeCommand('editor.action.webvieweditor.showFind'),
    ),
    vscode.commands.registerCommand('palimtex.openDocumentView', async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (target) {
        await vscode.commands.executeCommand('vscode.openWith', target, 'palimtex.documentView');
      }
    }),
    vscode.commands.registerCommand('palimtex.openRawSource', async (uri?: vscode.Uri) => {
      // From the Command Palette while Document View (a custom editor) is active there is no
      // active text editor: use the file of the active tab.
      const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      const target =
        uri ??
        vscode.window.activeTextEditor?.document.uri ??
        (activeTab instanceof vscode.TabInputCustom ? activeTab.uri : undefined);
      if (target) {
        await vscode.commands.executeCommand('vscode.openWith', target, 'default');
      }
    }),
    vscode.commands.registerCommand('palimtex.renderPdf', async (uri?: vscode.Uri) => {
      const doc =
        uri !== undefined
          ? await vscode.workspace.openTextDocument(uri)
          : (vscode.window.activeTextEditor?.document ??
            vscode.workspace.textDocuments.find((d) => d.fileName.endsWith('.tex')));
      if (!doc) {
        void vscode.window.showWarningMessage('PalimTeX: Open a .tex file first to render PDF.');
        return;
      }
      const docRoot = resolveProjectRootForUri(doc.uri);
      if (!(await ensureInitialized(docRoot))) return;
      await renderPdfForUri(
        docRoot,
        doc.uri,
        doc.getText(),
        doc.isDirty,
        'proposed',
        undefined,
        undefined,
        pdfManager,
      );
    }),
    vscode.commands.registerCommand('palimtex.openPdfView', async (uri?: vscode.Uri) => {
      const targetRoot = uri
        ? resolveProjectRootForUri(uri)
        : (projectRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
      if (!targetRoot) {
        void vscode.window.showWarningMessage('PalimTeX: Open a LaTeX workspace first.');
        return;
      }
      if (!(await ensureInitialized(targetRoot))) return;
      await pdfManager.openOrCompileProjectPdf(targetRoot, 'proposed');
    }),
    // A place in the paper, in the view asked for (the desktop app's contents list and its
    // Document, PDF and Source switch; VS Code has no menu for it). The PDF is the one of the
    // file's own document, built when it has none.
    vscode.commands.registerCommand(
      'palimtex.showPlace',
      async (
        uri: vscode.Uri,
        view: 'document' | 'pdf' | 'source',
        from?: number,
        to?: number,
        mode?: 'editing',
      ) => {
        const root = resolveProjectRootForUri(uri);
        const relPath = toPosix(path.relative(root, uri.fsPath));
        if (view === 'source') {
          await jumpToSourceOffset(root, relPath, from ?? 0, vscode.ViewColumn.Active);
          return;
        }
        if (!(await ensureInitialized(root))) return;
        if (view === 'document') {
          if (mode === 'editing') provider.openIn(root, relPath, mode);
          await provider.revealInDocumentView(root, relPath, from, to);
          return;
        }
        const document = rootTexForFile(root, uri.fsPath);
        if (!document || !(await pdfManager.showDocumentPdf(root, document, relPath, from))) {
          await vscode.commands.executeCommand('palimtex.renderPdf', uri);
        }
      },
    ),
    // A comment or suggestion shown in the paper by its id, as clicking its card does, and a
    // recorded request given to the agent again (the desktop app's agent chat; VS Code has no
    // menu for either).
    vscode.commands.registerCommand('palimtex.showReviewItem', (root: string, id: string) =>
      sidebarProvider.showItem(root, id),
    ),
    vscode.commands.registerCommand('palimtex.setUpProject', (root: string) =>
      ensureInitialized(root),
    ),
    // A new .tex file suggested in a document and shown there (the desktop app's Add to the
    // Paper, KF D83; VS Code has no menu for it).
    vscode.commands.registerCommand('palimtex.addFileToDocument', async (uri: vscode.Uri) => {
      const root = resolveProjectRootForUri(uri);
      if (!(await ensureInitialized(root))) return;
      try {
        await askForName(root);
        const actor = authorIn(root);
        const id = await addFileToDocument(root, actor, uri.fsPath);
        if (!id) return;
        provider.refreshAllForRoot(root);
        sidebarProvider.refresh(root);
        await sidebarProvider.showItem(root, id);
      } catch (error) {
        void vscode.window.showErrorMessage(asShown(root, `PalimTeX: ${errorMessage(error)}`));
      }
    }),
    vscode.commands.registerCommand(
      'palimtex.launchAgent',
      (root: string, requestId: string, itemCount: number) =>
        launchAgentForRequest(root, requestId, itemCount),
    ),
    // A document's current text against an earlier version: the document of `uri` (else of the
    // active file) and `against` (else chosen from a list).
    vscode.commands.registerCommand(
      'palimtex.redlineAgainst',
      async (uri?: vscode.Uri, against?: unknown) => {
        const fileUri =
          uri?.scheme === 'file'
            ? uri
            : (vscode.window.activeTextEditor?.document.uri ??
              (vscode.window.tabGroups?.activeTabGroup.activeTab?.input as { uri?: vscode.Uri })
                ?.uri);
        const targetRoot =
          fileUri?.scheme === 'file'
            ? resolveProjectRootForUri(fileUri)
            : resolveActiveProjectRoot();
        if (!targetRoot) {
          void vscode.window.showWarningMessage('PalimTeX: Open a LaTeX workspace first.');
          return;
        }
        if (!(await ensureInitialized(targetRoot))) return;
        let chosen: Awaited<ReturnType<typeof chooseRedlineAgainst>>;
        try {
          chosen = await chooseRedlineAgainst(
            targetRoot,
            fileUri?.scheme === 'file' ? fileUri.fsPath : undefined,
            typeof against === 'string' ? against : undefined,
          );
        } catch (error) {
          void vscode.window.showErrorMessage(
            asShown(targetRoot, `PalimTeX: ${errorMessage(error)}`),
          );
          return;
        }
        if (!chosen) return;
        const kept = listKeptTexts(targetRoot).find(({ id }) => id === chosen.against);
        // Not a text but a picture, say, from before another one took its place (KF D158).
        if (kept?.from === 'replaced-file') {
          const me = () => askForName(targetRoot).then(() => authorIn(targetRoot));
          if (await openKeptFile(targetRoot, me, kept.id)) {
            await updates.request(targetRoot, { resyncDocs: true });
          }
          return;
        }
        // Chosen from the list in the app, a text kept of one file opens as text.
        if (inApp() && !against && kept) {
          const document = vscode.Uri.file(path.join(chosen.compileRoot, chosen.rootTex));
          await vscode.commands.executeCommand(APP_KEPT_TEXT, document, chosen.against);
          return;
        }
        await pdfManager.redlineAgainst(targetRoot, chosen, chosen.against);
      },
    ),
    // A venue-ready copy of one document: the document of `target` (a file of it; the project
    // folder or nothing: the only one, else asked) and `profile` (else the only one, else asked).
    vscode.commands.registerCommand(
      'palimtex.exportSubmission',
      async (target?: vscode.Uri, profile?: unknown) => {
        const fileUri =
          target?.scheme === 'file'
            ? target
            : (vscode.window.activeTextEditor?.document.uri ??
              (vscode.window.tabGroups?.activeTabGroup.activeTab?.input as { uri?: vscode.Uri })
                ?.uri);
        const targetRoot =
          fileUri?.scheme !== 'file'
            ? resolveActiveProjectRoot()
            : hasProjectConfig(fileUri.fsPath)
              ? fileUri.fsPath
              : resolveProjectRootForUri(fileUri);
        if (!targetRoot) {
          void vscode.window.showWarningMessage('PalimTeX: Open a LaTeX workspace first.');
          return undefined;
        }
        if (!(await ensureInitialized(targetRoot))) return undefined;
        const file =
          fileUri?.scheme === 'file' && fileUri.fsPath !== targetRoot ? fileUri.fsPath : undefined;
        return exportSubmissionCopy(targetRoot, {
          ...(file ? { file } : {}),
          ...(typeof profile === 'string' ? { profile } : {}),
          actor: authorIn(targetRoot),
        });
      },
    ),
    vscode.commands.registerCommand('palimtex.importPdfAnnotations', async (uri?: vscode.Uri) => {
      const targetRoot = uri
        ? resolveProjectRootForUri(uri)
        : (projectRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
      if (!targetRoot) {
        void vscode.window.showWarningMessage('PalimTeX: Open a LaTeX workspace first.');
        return;
      }
      if (!(await ensureInitialized(targetRoot))) return;
      await pdfManager.importAnnotationsPrompt(targetRoot, uri?.fsPath);
    }),
    vscode.commands.registerCommand('palimtex.runVerification', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot) {
        void vscode.window.showWarningMessage('PalimTeX: Open a LaTeX workspace first.');
        return;
      }
      if (!(await ensureInitialized(targetRoot))) return;
      const report = timeStep('verify', () => verifyProject(targetRoot, { shadowCompile: false }));
      sidebarProvider.showVerifyReport(targetRoot, report);
      void vscode.window.showInformationMessage(
        `PalimTeX Verify: ${report.summary.errors} error(s), ${report.summary.warnings} warning(s) across ${report.summary.filesChecked} file(s).`,
      );
    }),
    vscode.commands.registerCommand('palimtex.startRound', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot) {
        void vscode.window.showWarningMessage('PalimTeX: Open a LaTeX workspace first.');
        return;
      }
      if (!(await ensureInitialized(targetRoot))) return;
      // First: the round's name would be typed for nothing.
      await askForName(targetRoot);
      const name = await vscode.window.showInputBox({
        prompt: 'Review Round name (optional)',
        placeHolder: 'e.g. Round 2 — Camera-Ready',
      });
      const created = startRound(targetRoot, authorIn(targetRoot), { ...(name ? { name } : {}) });
      provider.refreshAllForRoot(targetRoot);
      void vscode.window.showInformationMessage(
        asShown(targetRoot, `PalimTeX started ${created.roundId}.`),
      );
    }),
    vscode.commands.registerCommand('palimtex.completeRound', async () => {
      const targetRoot = resolveActiveProjectRoot();
      if (!targetRoot) {
        void vscode.window.showWarningMessage('PalimTeX: Open a LaTeX workspace first.');
        return;
      }
      if (!(await ensureInitialized(targetRoot))) return;
      await askForName(targetRoot);
      const completed = completeRound(targetRoot, authorIn(targetRoot));
      provider.refreshAllForRoot(targetRoot);
      void vscode.window.showInformationMessage(
        asShown(targetRoot, `PalimTeX completed ${completed.roundId}.`),
      );
    }),
    vscode.commands.registerCommand('palimtex.consolidateStores', async () => {
      const targetRoot =
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
        projectRoot ??
        vscode.workspace.textDocuments.find((d) => d.fileName.endsWith('.tex'))?.uri.fsPath;
      if (!targetRoot) {
        void vscode.window.showWarningMessage('PalimTeX: Open a workspace folder first.');
        return;
      }
      const rootDir = fs.statSync(targetRoot).isDirectory() ? targetRoot : path.dirname(targetRoot);
      await runConsolidate(rootDir);
    }),
    vscode.commands.registerCommand('palimtex.tidyProjectFolders', async (uri?: vscode.Uri) => {
      const fallbackRoot =
        projectRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
      const targetRoot = uri ? (findProjectRoot(uri.fsPath) ?? fallbackRoot) : fallbackRoot;
      if (!(await ensureInitialized(targetRoot))) return;
      await tidyProjectFolders(targetRoot, await askedAuthorIn(targetRoot), (root) => {
        pdfManager.refreshHistory(root);
        refreshSettingsPanel(root);
        void updates.request(root);
      });
    }),
    // What Tidying Moved: after tidying, from its notice and from Settings (KF D129).
    vscode.commands.registerCommand(
      'palimtex.showTidied',
      (project: vscode.Uri, report?: TidyReport) =>
        openTidiedPage(project.fsPath, context.extensionUri, report),
    ),
    vscode.commands.registerCommand(
      'palimtex.chooseRenderOutputDir',
      async (folderUri?: vscode.Uri) => {
        const fallbackRoot =
          projectRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
        const targetRoot = folderUri
          ? (findProjectRoot(folderUri.fsPath) ?? fallbackRoot)
          : fallbackRoot;
        if (!(await ensureInitialized(targetRoot))) return;
        const author = await askedAuthorIn(targetRoot);
        const chosen = await chooseRenderFolder(targetRoot, author, folderUri);
        if (chosen) {
          provider.notifyOutputDirChanged(chosen);
        }
      },
    ),
    vscode.commands.registerCommand('palimtex.doc.toggleBold', () => {
      provider.sendEditorCommandToActive('toggleBold');
    }),
    vscode.commands.registerCommand('palimtex.doc.toggleItalic', () => {
      provider.sendEditorCommandToActive('toggleItalic');
    }),
    vscode.commands.registerCommand('palimtex.doc.toggleUnderline', () => {
      provider.sendEditorCommandToActive('toggleUnderline');
    }),
    vscode.commands.registerCommand('palimtex.doc.undo', () => {
      provider.sendEditorCommandToActive('undo');
    }),
    vscode.commands.registerCommand('palimtex.doc.redo', () => {
      provider.sendEditorCommandToActive('redo');
    }),
  );

  // Activation is the first PalimTeX use this session of the workspace's set-up projects (Q7:
  // a folder without palimtex/config.json is never touched).
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const root = findProjectRoot(folder.uri.fsPath, folder.uri.fsPath);
    if (root) touchProject(root);
  }
}

/** Taken after saves; pending versions are taken before the extension stops. */
let textVersions: DailyTextVersionScheduler | undefined;

export function deactivate(): Promise<void> | undefined {
  useCompileSettings(undefined);
  // Subscriptions are disposed by VS Code; pending text versions finish first.
  return textVersions?.flush();
}
