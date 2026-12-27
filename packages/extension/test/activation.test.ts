import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MACHINE_DIR_ENV,
  acceptRevisions,
  addNativePdfNote,
  chooseNameHere,
  checkUnsavedBuffers,
  createComment,
  initProject,
  listCheckpoints,
  keepFileText,
  keepWholeFile,
  keptTextName,
  listDailyTextVersions,
  listNativePdfNotes,
  makeOp,
  proposeRevisions,
  readCurrentState,
  readEvents,
  recordDailyTextVersions,
  recoverIncompleteTransaction,
  cleanUpArchiveAfterRenderAsync,
  renderPdfAsync,
  DEFAULT_SUBMISSION_PROFILE,
  SubmissionError,
  exportSubmission,
  setSubmissionProfiles,
  sha256,
  type SubmissionReport,
  setDisplayName,
  setProjectRoots,
  startSession,
  updateCheckpointSettings,
  resolveComment,
  type RenderPdfResult,
} from '@palimtex/core';
import type { SuggestSyncReply } from '@palimtex/webview-doc';
import type { PdfOverlayPin } from '@palimtex/webview-pdf';

const vscodeState = vi.hoisted(() => ({
  workspaceRoot: '',
  prompts: [] as Array<string | undefined>,
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  customEditors: new Map<string, unknown>(),
  customEditorOptions: new Map<string, unknown>(),
  executed: [] as string[],
  changeHandler: undefined as ((event: unknown) => void) | undefined,
  changeHandlers: [] as Array<(event: unknown) => void>,
  saveHandlers: [] as Array<(document: unknown) => void>,
  textDocuments: [] as unknown[],
  /** Documents `openTextDocument` can open, by file path (none unless a test adds them). */
  openableDocuments: new Map<string, unknown>(),
  viewProviders: new Map<string, unknown>(),
  /** Each `showTextDocument` call: the file, the editor column and the cursor set on it. */
  shownDocuments: [] as Array<{ fsPath: string; column: unknown; cursor?: unknown }>,
  infos: [] as string[],
  errors: [] as string[],
  /** Each command run with its arguments (file arguments as their path). */
  executedWith: [] as Array<{ id: string; args: unknown[] }>,
  /** What `vscode.openWith` does besides being recorded (VS Code opening the custom editor). */
  onOpenWith: undefined as ((args: unknown[]) => Promise<void>) | undefined,
  /** The editor tab in front, as `window.tabGroups` reports it. */
  activeTabInput: undefined as unknown,
  /** Each progress notification: its options, the messages it showed, and its Cancel. */
  progress: [] as Array<{ options: unknown; messages: string[]; cancel: () => void }>,
  outputLines: [] as string[],
  /** OS dictation requests (the dictation module is replaced so none really starts). */
  dictations: 0,
  /** Answers to input boxes, in order (none queued: Escape). */
  inputAnswers: [] as Array<string | undefined>,
  warnings: [] as string[],
  errorChoices: [] as string[],
  /** Each quick pick's items, and the labels to choose in order (none left: dismissed). */
  quickPicks: [] as Array<Array<{ label: string; description?: string }>>,
  quickPickChoices: [] as string[],
}));

vi.mock('../src/dictation.js', () => ({
  triggerOsDictation: async () => {
    vscodeState.dictations += 1;
    return { ok: true };
  },
}));

// Only rendering (and the export that renders) is replaced, so a test can see which document a
// render or export was asked for.
vi.mock('@palimtex/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@palimtex/core')>()),
  exportSubmission: vi.fn(),
  cleanUpArchiveAfterRenderAsync: vi.fn(async () => undefined),
  renderPdfAsync: vi.fn(async (_root: string, opts: { rootTex?: string; mode?: string }) => ({
    ok: false,
    rootTex: opts.rootTex ?? '',
    mode: opts.mode ?? 'proposed',
    engine: 'pdflatex',
    exitCode: 1,
    durationMs: 0,
    outputDir: '',
    hasWarnings: false,
    logTail: '',
  })),
}));

vi.mock('vscode', () => {
  const disposable = () => ({ dispose() {} });
  const fileUri = (fsPath: string) => ({
    fsPath,
    path: fsPath.replaceAll('\\', '/'),
    scheme: 'file',
    toString: () => `file:///${fsPath.replaceAll('\\', '/')}`,
  });
  const workspace = {
    get workspaceFolders() {
      return vscodeState.workspaceRoot ? [{ uri: fileUri(vscodeState.workspaceRoot) }] : undefined;
    },
    getWorkspaceFolder: () =>
      vscodeState.workspaceRoot ? { uri: fileUri(vscodeState.workspaceRoot) } : undefined,
    getConfiguration: () => ({
      get: <T>(_key: string, fallback?: T) => fallback,
      inspect: () => undefined,
      update: async () => undefined,
    }),
    get textDocuments() {
      return vscodeState.textDocuments;
    },
    isTrusted: true,
    onDidChangeTextDocument: (handler: (event: unknown) => void) => {
      vscodeState.changeHandlers.push(handler);
      vscodeState.changeHandler = (event) => {
        for (const listener of vscodeState.changeHandlers) listener(event);
      };
      return disposable();
    },
    onDidSaveTextDocument: (handler: (document: unknown) => void) => {
      vscodeState.saveHandlers.push(handler);
      return disposable();
    },
    onDidCloseTextDocument: () => disposable(),
    onDidChangeConfiguration: () => disposable(),
    openTextDocument: async (uri?: { fsPath: string }) =>
      uri ? vscodeState.openableDocuments.get(uri.fsPath) : undefined,
  };
  const window = {
    activeTextEditor: undefined,
    registerCustomEditorProvider: (viewType: string, provider: unknown, options?: unknown) => {
      vscodeState.customEditors.set(viewType, provider);
      vscodeState.customEditorOptions.set(viewType, options);
      return disposable();
    },
    registerWebviewViewProvider: (viewType: string, provider: unknown) => {
      vscodeState.viewProviders.set(viewType, provider);
      return disposable();
    },
    showInformationMessage: async (message: string) => {
      vscodeState.infos.push(message);
      return vscodeState.prompts.shift();
    },
    showWarningMessage: async (message: string) => {
      vscodeState.warnings.push(message);
      return undefined;
    },
    showErrorMessage: async (message: string) => {
      vscodeState.errors.push(message);
      return vscodeState.errorChoices.shift();
    },
    showInputBox: async () => vscodeState.inputAnswers.shift(),
    showQuickPick: async (items: Array<{ label: string; description?: string }>) => {
      vscodeState.quickPicks.push(items);
      const choice = vscodeState.quickPickChoices.shift();
      return items.find((item) => item.label === choice);
    },
    showOpenDialog: async () => undefined,
    showTextDocument: async (document: { uri: { fsPath: string } }, column: unknown) => {
      const shown: (typeof vscodeState.shownDocuments)[number] = {
        fsPath: document.uri.fsPath,
        column,
      };
      vscodeState.shownDocuments.push(shown);
      return {
        set selection(value: { active: unknown }) {
          shown.cursor = value.active;
        },
        revealRange() {},
      };
    },
    // As VS Code does: the task gets a progress reporter and a cancellation token.
    withProgress: async (
      options: unknown,
      task: (
        progress: { report(value: { message?: string }): void },
        token: { onCancellationRequested(listener: () => void): { dispose(): void } },
      ) => Promise<unknown>,
    ) => {
      const listeners = new Set<() => void>();
      const record = {
        options,
        messages: [] as string[],
        cancel: () => listeners.forEach((listener) => listener()),
      };
      vscodeState.progress.push(record);
      return task(
        { report: ({ message }) => message && record.messages.push(message) },
        {
          onCancellationRequested: (listener) => {
            listeners.add(listener);
            return { dispose: () => listeners.delete(listener) };
          },
        },
      );
    },
    createOutputChannel: () => ({
      appendLine: (line: string) => vscodeState.outputLines.push(line),
      show() {},
      dispose() {},
    }),
    tabGroups: {
      get activeTabGroup() {
        return {
          activeTab: vscodeState.activeTabInput ? { input: vscodeState.activeTabInput } : undefined,
        };
      },
    },
  };
  class TabInputCustom {
    constructor(
      readonly uri: unknown,
      readonly viewType: string,
    ) {}
  }
  return {
    workspace,
    window,
    commands: {
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        vscodeState.commands.set(id, handler);
        return disposable();
      },
      executeCommand: async (id: string, ...args: unknown[]) => {
        vscodeState.executed.push(id);
        vscodeState.executedWith.push({
          id,
          args: args.map((arg) => (arg as { fsPath?: string })?.fsPath ?? arg),
        });
        if (id === 'vscode.openWith') await vscodeState.onOpenWith?.(args);
        return undefined;
      },
    },
    TabInputCustom,
    env: { openExternal: async () => true },
    Uri: {
      file: fileUri,
      joinPath: (base: { fsPath: string }, ...segments: string[]) =>
        fileUri([base.fsPath, ...segments].join('/')),
    },
    ViewColumn: { Active: 1, Beside: -2 },
    ProgressLocation: { Notification: 15 },
    ConfigurationTarget: { Workspace: 2 },
    Position: class {
      constructor(
        readonly line: number,
        readonly character: number,
      ) {}
    },
    Range: class {},
    Selection: class {
      constructor(
        readonly anchor: unknown,
        readonly active: unknown,
      ) {}
    },
  };
});

import { activate } from '../src/extension.js';
import { redlineAgainstChoices } from '../src/redline-against.js';
import { PalimtexPdfViewManager } from '../src/pdf-view.js';
import { PalimtexSidebarProvider } from '../src/sidebar-provider.js';

const tempDirs: string[] = [];
const contexts: vscode.ExtensionContext[] = [];
const TWO_DOC_PAPER = fileURLToPath(
  new URL('../../../tests/fixtures/two-doc-paper', import.meta.url),
);

function makeWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-activation-'));
  tempDirs.push(root);
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n', 'utf8');
  return root;
}

function makeContext(root: string): vscode.ExtensionContext {
  return {
    extensionUri: vscode.Uri.file(path.join(root, 'extension')),
    subscriptions: [],
  } as unknown as vscode.ExtensionContext;
}

function makePanel(): vscode.WebviewPanel {
  const webview = {
    options: {},
    html: '',
    cspSource: 'test-source',
    asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: () => ({ dispose() {} }),
    postMessage: async () => true,
  } as unknown as vscode.Webview;
  return {
    webview,
    onDidDispose: () => ({ dispose() {} }),
    reveal() {},
  } as unknown as vscode.WebviewPanel;
}

/** A webview panel (or view) whose host message handler the test calls, as the webview would. */
function interactivePanel() {
  let handler: ((msg: unknown) => Promise<void>) | undefined;
  const posted: Array<{ type: string }> = [];
  const webview = {
    options: {},
    html: '',
    cspSource: 'test-source',
    asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (fn: (msg: unknown) => Promise<void>) => {
      handler = fn;
      return { dispose() {} };
    },
    postMessage: async (msg: { type: string }) => {
      posted.push(msg);
      return true;
    },
  };
  const panel = {
    webview,
    active: false,
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeViewState: () => ({ dispose() {} }),
    reveal() {},
  };
  return { panel, posted, send: async (msg: unknown) => handler?.(msg) };
}

/** An open text document; `save` writes it and tells the extension, as VS Code does. */
function textDocument(fsPath: string) {
  const doc = {
    uri: vscode.Uri.file(fsPath),
    fileName: fsPath,
    isDirty: false,
    saves: 0,
    text: fs.readFileSync(fsPath, 'utf8'),
    getText: () => doc.text,
    save: async () => {
      fs.writeFileSync(fsPath, doc.text);
      doc.isDirty = false;
      doc.saves += 1;
      for (const handler of vscodeState.saveHandlers) handler(doc);
      return true;
    },
  };
  vscodeState.textDocuments.push(doc);
  vscodeState.openableDocuments.set(fsPath, doc);
  return doc;
}

/** Type into an open document without saving it. */
function editUnsaved(doc: ReturnType<typeof textDocument>, text: string): void {
  doc.text = text;
  doc.isDirty = true;
  vscodeState.changeHandler?.({ document: doc });
}

/**
 * Activate on an initialized project and open its three views as VS Code would: Document View
 * on `document`, PDF View on a compiled main.pdf (with SyncTeX data) and the review sidebar.
 */
async function openViews(root: string, document: ReturnType<typeof textDocument>) {
  const context = makeContext(root);
  contexts.push(context);
  activate(context);
  const doc = interactivePanel();
  const docProvider = vscodeState.customEditors.get(
    'palimtex.documentView',
  ) as vscode.CustomTextEditorProvider;
  await docProvider.resolveCustomTextEditor(document as never, doc.panel as never, {} as never);
  fs.writeFileSync(path.join(root, 'main.pdf'), '%PDF-1.4\n%%EOF\n');
  fs.writeFileSync(path.join(root, 'main.synctex.gz'), 'synctex');
  const pdf = interactivePanel();
  const pdfManager = vscodeState.customEditors.get('palimtex.pdfView') as PalimtexPdfViewManager;
  await pdfManager.resolveCustomEditor(
    pdfManager.openCustomDocument(vscode.Uri.file(path.join(root, 'main.pdf'))),
    pdf.panel as never,
  );
  const sidebar = interactivePanel();
  /** Each `show(preserveFocus)` call on the sidebar view. */
  const sidebarShows: unknown[] = [];
  const onVisibility: Array<() => void> = [];
  const onClosed: Array<() => void> = [];
  const sidebarView = {
    webview: sidebar.panel.webview,
    visible: true,
    show: (preserveFocus?: boolean) => sidebarShows.push(preserveFocus),
    onDidChangeVisibility: (listener: () => void) => {
      onVisibility.push(listener);
      return { dispose() {} };
    },
    onDidDispose: (listener: () => void) => {
      onClosed.push(listener);
      return { dispose() {} };
    },
  };
  (
    vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
  ).resolveWebviewView(sidebarView as never);
  /** The sidebar hidden, or another view in its place. */
  const setSidebarVisible = (visible: boolean) => {
    sidebarView.visible = visible;
    for (const listener of onVisibility) listener();
  };
  /** The sidebar's view thrown away, as when its container is moved or closed for good. */
  const closeSidebar = () => {
    for (const listener of onClosed) listener();
  };
  return { doc, pdf, sidebar, sidebarShows, setSidebarVisible, closeSidebar };
}

beforeEach(() => {
  vscodeState.workspaceRoot = '';
  vscodeState.prompts.length = 0;
  vscodeState.commands.clear();
  vscodeState.customEditors.clear();
  vscodeState.customEditorOptions.clear();
  vscodeState.executed.length = 0;
  vscodeState.changeHandler = undefined;
  vscodeState.changeHandlers.length = 0;
  vscodeState.saveHandlers.length = 0;
  vscodeState.textDocuments.length = 0;
  vscodeState.openableDocuments.clear();
  vscodeState.viewProviders.clear();
  vscodeState.shownDocuments.length = 0;
  vscodeState.infos.length = 0;
  vscodeState.errors.length = 0;
  vscodeState.executedWith.length = 0;
  vscodeState.onOpenWith = undefined;
  vscodeState.activeTabInput = undefined;
  vscodeState.progress.length = 0;
  vscodeState.outputLines.length = 0;
  vscodeState.dictations = 0;
  vscodeState.inputAnswers.length = 0;
  vscodeState.warnings.length = 0;
  vscodeState.errorChoices.length = 0;
  vscodeState.quickPicks.length = 0;
  vscodeState.quickPickChoices.length = 0;
});

afterEach(() => {
  while (contexts.length > 0) {
    for (const item of contexts.pop()!.subscriptions) item.dispose();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('extension initialization boundary', () => {
  it('does not create project state during activation or ordinary dirty-buffer tracking', () => {
    const root = makeWorkspace();
    vscodeState.workspaceRoot = root;

    activate(makeContext(root));
    vscodeState.changeHandler?.({
      document: {
        uri: vscode.Uri.file(path.join(root, 'main.tex')),
        isDirty: true,
        getText: () => 'dirty source',
      },
    });

    expect(fs.existsSync(path.join(root, 'palimtex'))).toBe(false);
    expect(vscodeState.commands.has('palimtex.initializeProject')).toBe(true);
  });

  it('shows setup-required PDF content when first-open initialization is declined', async () => {
    const root = makeWorkspace();
    const pdfPath = path.join(root, 'main.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n', 'utf8');
    // A compiled output (it has SyncTeX data) belongs to a project, so it asks for setup.
    fs.writeFileSync(path.join(root, 'main.synctex.gz'), 'synctex', 'utf8');
    let gateCalls = 0;
    const manager = new PalimtexPdfViewManager(makeContext(root), {
      ensureInitialized: async () => {
        gateCalls += 1;
        return false;
      },
      resolveAuthor: () => ({ kind: 'human', name: 'tester' }),
      resolveOutputDir: () => root,
      onStateMutated() {},
      revealInDocumentView: async () => undefined,
      jumpToSourceOffset: async () => undefined,
    });
    const panel = makePanel();

    await manager.resolveCustomEditor(manager.openCustomDocument(vscode.Uri.file(pdfPath)), panel);

    expect(gateCalls).toBe(1);
    expect(panel.webview.html).toContain('not initialized');
    expect(fs.existsSync(path.join(root, 'palimtex'))).toBe(false);
    manager.dispose();
  });

  it('blocks stateful sidebar actions when initialization is declined', async () => {
    const root = makeWorkspace();
    let gateCalls = 0;
    const provider = new PalimtexSidebarProvider(makeContext(root), {
      resolveProjectRoot: () => root,
      ensureInitialized: async () => {
        gateCalls += 1;
        return false;
      },
      resolveAuthor: () => ({ kind: 'human', name: 'tester' }),
      onStateMutated() {},
      openPdfView: async () => undefined,
      importPdfAnnotations: async () => undefined,
      revealInDocumentView: async () => undefined,
      revealInPdfView: async () => undefined,
      jumpToSourceOffset: async () => undefined,
      locateComment: async () => undefined,
    });
    let receive!: (message: { type: 'round.start'; name: string }) => Promise<void>;
    const panel = makePanel();
    const view = {
      webview: {
        ...panel.webview,
        onDidReceiveMessage: (handler: typeof receive) => {
          receive = handler;
          return { dispose() {} };
        },
      },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as unknown as vscode.WebviewView;
    provider.resolveWebviewView(view);

    await receive({ type: 'round.start', name: 'Must not start' });

    expect(gateCalls).toBe(1);
    expect(fs.existsSync(path.join(root, 'palimtex'))).toBe(false);
  });

  it('does not recover an incomplete transaction during an ordinary command', async () => {
    const root = makeWorkspace();
    initProject(root);
    const journalPath = path.join(root, 'palimtex', 'state', 'tx-journal.json');
    fs.writeFileSync(
      journalPath,
      JSON.stringify({
        txId: 'TX-live',
        state: 'committed',
        revisionIds: [],
        sourceTargets: [],
        assetTargets: [],
        startedAt: '2026-11-30T00:00:00.000Z',
      }),
      'utf8',
    );
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));

    await vscodeState.commands.get('palimtex.runVerification')?.();

    expect(fs.existsSync(journalPath)).toBe(true);
  });

  it('leaves the paper as it is when an older record of an accept was put back, and says what to do', async () => {
    const root = makeWorkspace();
    const file = path.join(root, 'main.tex');
    fs.writeFileSync(file, 'Words to change here, and others there.\n');
    initProject(root, { rootTex: 'main.tex' });
    const suggest = (find: string, by: string) => {
      const text = fs.readFileSync(file, 'utf8');
      const at = text.indexOf(find);
      const sourceOps = [makeOp(text, 'main.tex', at, at + find.length, by, 'replace')];
      return proposeRevisions(
        root,
        { kind: 'agent', name: 'agent' },
        { revisions: [{ sourceOps, explanation: by }] },
      ).revisions[0]!.revisionId;
    };
    const person = { kind: 'human' as const, name: 'tester' };
    const first = suggest('Words to change', 'Words changed');
    expect(() =>
      acceptRevisions(root, person, [first], { failAfterStep: 'sources_applied' }),
    ).toThrow();
    const state = path.join(root, 'palimtex', 'state');
    const older = path.join(root, '..', `${path.basename(root)}-older-state`);
    tempDirs.push(older);
    fs.cpSync(state, older, { recursive: true });
    recoverIncompleteTransaction(root);
    acceptRevisions(root, person, [first]);
    fs.appendFileSync(file, 'Written after the accept.\n');
    const second = suggest('others there', 'more there');
    fs.cpSync(older, state, { recursive: true });
    const now = fs.readFileSync(file, 'utf8');

    vscodeState.workspaceRoot = root;
    const views = await openViews(root, textDocument(file));
    await vscodeState.commands.get('palimtex.runVerification')?.();
    await views.sidebar.send({ type: 'revision.accept', revisionIds: [second] });

    expect(fs.readFileSync(file, 'utf8')).toBe(now);
    expect(readCurrentState(root).revisions.get(second)!.status).toBe('pending');
    expect(views.sidebar.posted.filter((msg) => msg.type === 'sidebar.error')).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(/^An earlier accept was cut off .* unless they were/),
      }),
    ]);
  });

  it("renders the document a file belongs to, found from the file's project, not the workspace folder", async () => {
    const root = makeWorkspace();
    const project = path.join(root, 'paper');
    const doc = (body: string) =>
      `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
    fs.mkdirSync(path.join(project, 'sections'), { recursive: true });
    fs.mkdirSync(path.join(project, 'supp'));
    fs.writeFileSync(path.join(project, 'main.tex'), doc('\\input{sections/intro}'));
    fs.writeFileSync(path.join(project, 'sections', 'intro.tex'), 'Intro.\n');
    fs.writeFileSync(path.join(project, 'sections', 'extra.tex'), 'Extra.\n');
    fs.writeFileSync(
      path.join(project, 'supp', 'supplement.tex'),
      doc('\\input{../sections/extra}'),
    );
    initProject(project, { rootTex: 'main.tex' });
    setProjectRoots(project, [
      { path: 'main.tex', role: 'main' },
      { path: 'supp/supplement.tex', role: 'supplement' },
    ]);
    const extraPath = path.join(project, 'sections', 'extra.tex');
    const uri = vscode.Uri.file(extraPath);
    vscodeState.openableDocuments.set(extraPath, {
      uri,
      fileName: extraPath,
      isDirty: false,
      getText: () => fs.readFileSync(extraPath, 'utf8'),
    });
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));

    await vscodeState.commands.get('palimtex.renderPdf')!(uri);

    expect(vi.mocked(renderPdfAsync)).toHaveBeenCalledWith(
      project,
      expect.objectContaining({
        compileRoot: path.join(project, 'supp'),
        rootTex: 'supplement.tex',
      }),
    );
  });

  it("KF-D39 v4: Render PDF records its build as VS Code's, not as the CLI's", async () => {
    const root = makeWorkspace();
    const texPath = path.join(root, 'main.tex');
    fs.writeFileSync(texPath, '\\documentclass{article}\n\\begin{document}\nA.\n\\end{document}\n');
    initProject(root, { rootTex: 'main.tex' });
    const uri = vscode.Uri.file(texPath);
    vscodeState.openableDocuments.set(texPath, {
      uri,
      fileName: texPath,
      isDirty: false,
      getText: () => fs.readFileSync(texPath, 'utf8'),
    });
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));

    await vscodeState.commands.get('palimtex.renderPdf')!(uri);

    expect(vi.mocked(renderPdfAsync)).toHaveBeenCalledWith(
      root,
      expect.objectContaining({ actor: { kind: 'system', name: 'palimtex-vscode' } }),
    );
  });

  it('tracks nested-project dirty buffers in the nested initialized store', () => {
    const root = makeWorkspace();
    const nested = path.join(root, 'paper');
    fs.mkdirSync(nested);
    const texPath = path.join(nested, 'main.tex');
    fs.writeFileSync(texPath, '\\documentclass{article}\n', 'utf8');
    initProject(nested);
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));

    vscodeState.changeHandler?.({
      document: {
        uri: vscode.Uri.file(texPath),
        isDirty: true,
        getText: () => 'dirty nested source',
      },
    });

    expect(checkUnsavedBuffers(nested, ['main.tex'])).toEqual({
      blocked: true,
      dirtyPaths: ['main.tex'],
    });
    expect(fs.existsSync(path.join(root, 'palimtex'))).toBe(false);
  });

  it('seeds documents that were already dirty when explicit initialization begins', async () => {
    const root = makeWorkspace();
    const texPath = path.join(root, 'main.tex');
    vscodeState.workspaceRoot = root;
    vscodeState.textDocuments.push({
      uri: vscode.Uri.file(texPath),
      isDirty: true,
      getText: () => 'unsaved before initialization',
    });
    activate(makeContext(root));

    await vscodeState.commands.get('palimtex.initializeProject')?.();

    expect(checkUnsavedBuffers(root, ['main.tex'])).toEqual({
      blocked: true,
      dirtyPaths: ['main.tex'],
    });
    // VS Code keeps the text when it is quit: its note is never one of a program that has ended.
    const note = path.join(root, 'palimtex', 'state', 'editor-buffers.json');
    expect(JSON.parse(fs.readFileSync(note, 'utf8'))).not.toHaveProperty('writtenBy');
  });

  it('keeps a no-op consolidation command write-free', async () => {
    const root = makeWorkspace();
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));

    await vscodeState.commands.get('palimtex.consolidateStores')?.();

    expect(fs.existsSync(path.join(root, 'palimtex'))).toBe(false);
  });

  describe('a PalimTeX folder further down in the project', () => {
    const withInner = () => {
      const root = makeWorkspace();
      initProject(root);
      const inner = path.join(root, 'papers', 'harbour');
      fs.mkdirSync(inner, { recursive: true });
      fs.copyFileSync(path.join(root, 'main.tex'), path.join(inner, 'main.tex'));
      initProject(inner, { rootTex: 'main.tex' });
      for (const project of [root, inner]) {
        createComment(
          project,
          { kind: 'human', name: 'mira' },
          {
            body: `On ${path.basename(project)}`,
            anchor: { relPath: 'main.tex', from: 0, to: 5 },
          },
        );
      }
      vscodeState.workspaceRoot = root;
      return { root, inner };
    };
    const bodies = (root: string) =>
      [...readCurrentState(root).comments.values()].map(({ body }) => body).sort();

    it('is asked about when the window opens, and nothing is merged before the person has seen what changes', async () => {
      const { root, inner } = withInner();
      vscodeState.prompts.push('Consolidate Now', undefined);
      activate(makeContext(root));
      await vi.waitFor(() => expect(vscodeState.infos.length).toBeGreaterThanOrEqual(2));
      expect(vscodeState.infos[0]).toBe(
        'PalimTeX: papers/harbour/ has a PalimTeX folder of its own, whose comments do not show in this project. They can be merged into it; you see what changes first.',
      );
      expect(vscodeState.infos[1]).toBe(
        'Merge the PalimTeX folder of papers/harbour/ into this project’s?',
      );
      expect(bodies(root)).toEqual([`On ${path.basename(root)}`]);
      expect(fs.existsSync(path.join(inner, 'palimtex'))).toBe(true);
    });

    it('is merged on the person’s word, and the new numbers and the place of the old folder are said', async () => {
      const { root, inner } = withInner();
      activate(makeContext(root));
      vscodeState.infos.length = 0;
      vscodeState.prompts.push('Merge');
      await vscodeState.commands.get('palimtex.consolidateStores')?.();
      expect(bodies(root)).toEqual([`On ${path.basename(root)}`, 'On harbour'].sort());
      expect(fs.existsSync(path.join(inner, 'palimtex'))).toBe(false);
      expect(vscodeState.infos.at(-1)).toMatch(
        /^PalimTeX: Merged papers\/harbour\/palimtex\/ into this project: 1 comment\. The old folder was not deleted\. It is in palimtex\/merged-folders\/papers-harbour-[\d-]+\/\.$/,
      );
    });

    it('is merged into a project that is only set up for it, with a session left on another computer', async () => {
      const { root, inner } = withInner();
      fs.rmSync(path.join(root, 'palimtex'), { recursive: true });
      const { stagingDir } = startSession(
        inner,
        { kind: 'agent', name: 'claude' },
        { name: 'Pass on the ferry', staging: 'temp' },
      );
      fs.rmSync(stagingDir, { recursive: true });
      activate(makeContext(root));
      vscodeState.infos.length = 0;
      vscodeState.prompts.push('Merge', 'Initialize Project');
      await vscodeState.commands.get('palimtex.consolidateStores')?.();
      expect(vscodeState.errors).toEqual([]);
      expect(bodies(root)).toEqual(['On harbour']);
      expect(vscodeState.infos.at(-1)).toContain('Reload the window');
    });

    it('that is a copy of this project is not offered when the window opens', async () => {
      const { root, inner } = withInner();
      fs.rmSync(path.join(inner, 'palimtex'), { recursive: true });
      fs.cpSync(path.join(root, 'palimtex'), path.join(inner, 'palimtex'), { recursive: true });
      activate(makeContext(root));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(vscodeState.infos.filter((text) => text.includes('PalimTeX folder'))).toEqual([]);
    });

    it('that is a copy of this project somebody went on in is said, and how to read what was added', async () => {
      const { root, inner } = withInner();
      fs.rmSync(path.join(inner, 'palimtex'), { recursive: true });
      const alone = makeWorkspace();
      fs.cpSync(path.join(root, 'palimtex'), path.join(alone, 'palimtex'), { recursive: true });
      createComment(
        alone,
        { kind: 'human', name: 'mira' },
        { body: 'Added in the copy', anchor: { relPath: 'main.tex', from: 0, to: 9 } },
      );
      fs.cpSync(path.join(alone, 'palimtex'), path.join(inner, 'palimtex'), { recursive: true });
      activate(makeContext(root));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(vscodeState.infos.filter((text) => text.includes('papers/harbour'))).toEqual([
        'PalimTeX: papers/harbour/ is a copy of this project. One entry was added in it (comments, replies, decisions and the like) that this project does not have. To read it, copy papers/harbour/ to a place outside this project and open it there.',
      ]);
    });

    it('is left alone when it cannot be merged, and the person is told why', async () => {
      const { root, inner } = withInner();
      fs.writeFileSync(path.join(inner, 'palimtex', 'config.json'), '{');
      activate(makeContext(root));
      await vscodeState.commands.get('palimtex.consolidateStores')?.();
      expect(vscodeState.errors.at(-1)).toMatch(
        /^PalimTeX: papers\/harbour\/palimtex\/ cannot be merged into this project: the settings in .* cannot be read .*Nothing was changed\.$/,
      );
      expect(fs.existsSync(path.join(inner, 'palimtex'))).toBe(true);
      expect(bodies(root)).toEqual([`On ${path.basename(root)}`]);
    });
  });

  it('turns on find (Cmd/Ctrl+F) in Document View and PDF View, with a right-click Find…', async () => {
    const root = makeWorkspace();
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));
    for (const viewType of ['palimtex.documentView', 'palimtex.pdfView']) {
      expect(vscodeState.customEditorOptions.get(viewType)).toMatchObject({
        webviewOptions: { enableFindWidget: true },
      });
    }
    await vscodeState.commands.get('palimtex.findInView')!();
    expect(vscodeState.executed).toContain('editor.action.webvieweditor.showFind');
    const manifest = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { contributes: { menus: Record<string, Array<{ command: string; when?: string }>> } };
    expect(manifest.contributes.menus['webview/context']).toContainEqual(
      expect.objectContaining({
        command: 'palimtex.findInView',
        when: "webviewId == 'palimtex.documentView'",
      }),
    );
  });
});

/** VS Code's tab in front is the custom editor of `viewType` on `file`. */
function frontTab(viewType: string, file: string): void {
  vscodeState.activeTabInput = new vscode.TabInputCustom(vscode.Uri.file(file), viewType);
}

describe('jumping to the LaTeX source from each view', () => {
  it("opens the file beside Document View, and in place from the sidebar's cards (PDF View's since D5)", async () => {
    const root = makeWorkspace();
    const mainPath = path.join(root, 'main.tex');
    fs.writeFileSync(
      mainPath,
      '\\documentclass{article}\n\\begin{document}\nSome invented text.\n\\end{document}\n',
    );
    initProject(root, { rootTex: 'main.tex' });
    vscodeState.workspaceRoot = root;
    const main = textDocument(mainPath);
    const views = await openViews(root, main);
    const offset = main.text.indexOf('invented');

    await views.doc.send({ type: 'source.jumpToOffset', relPath: 'main.tex', offset });
    // A card's Source with PDF View in front, then with nothing custom in front.
    frontTab('palimtex.pdfView', path.join(root, 'main.pdf'));
    await views.sidebar.send({ type: 'jump.source', relPath: 'main.tex', offset });
    vscodeState.activeTabInput = undefined;
    await views.sidebar.send({ type: 'jump.source', relPath: 'main.tex', offset });

    const cursor = { line: 2, character: 'Some '.length };
    expect(vscodeState.shownDocuments).toEqual([
      { fsPath: mainPath, column: vscode.ViewColumn.Beside, cursor },
      { fsPath: mainPath, column: vscode.ViewColumn.Active, cursor },
      { fsPath: mainPath, column: vscode.ViewColumn.Active, cursor },
    ]);
  });
});

describe('a card that opens Document View shows its comment there', () => {
  it('keeps the comment to show until the new Document View has loaded its text, however long it takes', async () => {
    const root = makeWorkspace();
    const mainPath = path.join(root, 'main.tex');
    fs.writeFileSync(
      mainPath,
      '\\documentclass{article}\n\\begin{document}\nSome invented text.\n\\end{document}\n',
    );
    initProject(root, { rootTex: 'main.tex' });
    vscodeState.workspaceRoot = root;
    const main = textDocument(mainPath);
    const context = makeContext(root);
    contexts.push(context);
    activate(context);
    const provider = vscodeState.customEditors.get('palimtex.documentView') as unknown as {
      resolveCustomTextEditor(document: never, panel: never, token: never): Promise<void>;
      revealInDocumentView(
        root: string,
        relPath: string,
        from?: number,
        to?: number,
        commentId?: string,
      ): Promise<void>;
    };
    // VS Code opens the custom editor; its webview starts, slowly, and says ready later.
    const view = interactivePanel();
    vscodeState.onOpenWith = () =>
      provider.resolveCustomTextEditor(main as never, view.panel as never, {} as never);
    const from = main.text.indexOf('invented');

    await provider.revealInDocumentView(root, 'main.tex', from, from + 8, 'C001');
    await new Promise((resolve) => setTimeout(resolve, 400));
    // A webview drops a reveal that comes before its text (the todos scenario's timeout).
    expect(view.posted.filter((msg) => msg.type === 'reveal.range')).toEqual([]);

    await view.send({ type: 'ready' });
    await vi.waitFor(() =>
      expect(view.posted.some((msg) => msg.type === 'reveal.range')).toBe(true),
    );
    const types = view.posted.map((msg) => msg.type);
    expect(types.indexOf('document.load')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('reveal.range')).toBeGreaterThan(types.indexOf('document.load'));
    expect(view.posted.find((msg) => msg.type === 'reveal.range')).toEqual({
      type: 'reveal.range',
      relPath: 'main.tex',
      from,
      to: from + 8,
      commentId: 'C001',
    });
  });
});

describe("accepting a batch from the sidebar's cards (PDF View's since D5, Document View's since D6)", () => {
  const MAIN = 'main.tex';
  const INTRO = 'sections/intro.tex';

  function makeBatchProject(): string {
    const root = makeWorkspace();
    fs.writeFileSync(
      path.join(root, MAIN),
      '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\nBody W0 text.\n\\end{document}\n',
    );
    fs.mkdirSync(path.join(root, 'sections'));
    fs.writeFileSync(path.join(root, INTRO), 'Opening W0 text.\n');
    initProject(root, { rootTex: MAIN });
    vscodeState.workspaceRoot = root;
    return root;
  }

  /** One batch changing both files: marker W{n-1} becomes W{n}. */
  function proposeBatch(root: string, n: number): string {
    const ops = [MAIN, INTRO].map((rel) => {
      const text = fs.readFileSync(path.join(root, rel), 'utf8');
      const at = text.indexOf(`W${n - 1}`);
      return makeOp(text, rel, at, at + 2, `W${n}`, 'replace');
    });
    return proposeRevisions(
      root,
      { kind: 'agent', name: 'agent' },
      {
        batchName: `Round ${n}`,
        revisions: ops.map((op) => ({ sourceOps: [op], explanation: `Marker ${n}` })),
      },
    ).batch.batchId;
  }

  it("saves the batch's unsaved files first, so each view accepts the whole batch", async () => {
    const root = makeBatchProject();
    const main = textDocument(path.join(root, MAIN));
    const intro = textDocument(path.join(root, INTRO));
    const views = await openViews(root, main);
    const accepts = [
      (batchId: string) => {
        frontTab('palimtex.documentView', path.join(root, MAIN));
        return views.sidebar.send({ type: 'batch.accept', batchId });
      },
      (batchId: string) => {
        frontTab('palimtex.pdfView', path.join(root, 'main.pdf'));
        return views.sidebar.send({ type: 'batch.accept', batchId });
      },
      (batchId: string) => {
        vscodeState.activeTabInput = undefined;
        return views.sidebar.send({ type: 'batch.accept', batchId });
      },
    ];
    for (const [index, accept] of accepts.entries()) {
      const n = index + 1;
      const batchId = proposeBatch(root, n);
      // The open intro file has an unsaved note; Document View shows main.tex, not this file.
      editUnsaved(intro, `${fs.readFileSync(path.join(root, INTRO), 'utf8')}% unsaved note ${n}\n`);
      await accept(batchId);
      const state = readCurrentState(root);
      expect(
        state.batches.get(batchId)!.revisionIds.map((id) => state.revisions.get(id)!.status),
      ).toEqual(['accepted', 'accepted']);
      expect(fs.readFileSync(path.join(root, INTRO), 'utf8')).toBe(
        `Opening W${n} text.\n${Array.from({ length: n }, (_, i) => `% unsaved note ${i + 1}\n`).join('')}`,
      );
      expect(fs.readFileSync(path.join(root, MAIN), 'utf8')).toContain(`Body W${n} text.`);
      expect(intro.saves).toBe(n);
    }
    expect(main.saves).toBe(0);
    expect(vscodeState.errors).toEqual([]);
    expect(views.sidebar.posted.filter((msg) => msg.type === 'sidebar.error')).toEqual([]);
  });

  it('says there is nothing to accept when the batch has nothing pending', async () => {
    const root = makeBatchProject();
    const views = await openViews(root, textDocument(path.join(root, MAIN)));
    const batchId = proposeBatch(root, 1);
    await views.sidebar.send({ type: 'batch.accept', batchId });
    expect(vscodeState.infos).toEqual([]);

    frontTab('palimtex.documentView', path.join(root, MAIN));
    await views.sidebar.send({ type: 'batch.accept', batchId });
    frontTab('palimtex.pdfView', path.join(root, 'main.pdf'));
    await views.sidebar.send({ type: 'batch.accept', batchId });
    vscodeState.activeTabInput = undefined;
    await views.sidebar.send({ type: 'batch.accept', batchId });
    await views.sidebar.send({ type: 'batch.accept', batchId: 'BATCH-404' });
    expect(vscodeState.infos).toEqual([
      ...Array(3).fill('PalimTeX: Batch “Round 1” has no pending revisions.'),
      'PalimTeX: Batch not found: Batch 404',
    ]);
    expect(vscodeState.errors).toEqual([]);
  });
});

describe('the review sidebar is the single list; PDF pins point to it (owner, 2026-12-01)', () => {
  function sidebarProject(): { root: string; main: ReturnType<typeof textDocument> } {
    const root = makeWorkspace();
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nSome invented text to review.\n\\end{document}\n',
    );
    initProject(root, { rootTex: 'main.tex' });
    vscodeState.workspaceRoot = root;
    return { root, main: textDocument(path.join(root, 'main.tex')) };
  }
  const human = { kind: 'human' as const, name: 'tester' };
  const span = (root: string, words: string) => {
    const at = fs.readFileSync(path.join(root, 'main.tex'), 'utf8').indexOf(words);
    return { relPath: 'main.tex', from: at, to: at + words.length };
  };

  it("a source comment's card opens Document View at it once the view has loaded, however long that takes", async () => {
    const { root, main } = sidebarProject();
    const context = makeContext(root);
    contexts.push(context);
    activate(context);
    const sidebar = interactivePanel();
    (
      vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
    ).resolveWebviewView({
      webview: sidebar.panel.webview,
      visible: true,
      show: () => undefined,
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as never);
    const comment = createComment(root, human, {
      body: 'Shown from its card.',
      anchor: span(root, 'invented text'),
    });
    const reveals = (posted: Array<{ type: string }>) =>
      posted.filter((msg) => msg.type === 'reveal.range');

    // The click opens Document View, whose page then takes a while to load (a busy machine).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await sidebar.send({ type: 'comment.locate', commentId: comment.commentId });
      await vi.advanceTimersByTimeAsync(5000);
    } finally {
      vi.useRealTimers();
    }
    expect(vscodeState.executedWith).toContainEqual({
      id: 'vscode.openWith',
      args: [main.uri.fsPath, 'palimtex.documentView', { viewColumn: vscode.ViewColumn.Active }],
    });
    const doc = interactivePanel();
    const docProvider = vscodeState.customEditors.get(
      'palimtex.documentView',
    ) as vscode.CustomTextEditorProvider;
    await docProvider.resolveCustomTextEditor(main as never, doc.panel as never, {} as never);
    // Before its page has the document, a reveal would be dropped: it waits.
    expect(reveals(doc.posted)).toEqual([]);
    await doc.send({ type: 'ready' });
    await vi.waitFor(() => expect(reveals(doc.posted)).toHaveLength(1));
    const types = doc.posted.map((msg) => msg.type);
    expect(types.indexOf('reveal.range')).toBeGreaterThan(types.indexOf('document.load'));
    expect(reveals(doc.posted)).toEqual([
      { type: 'reveal.range', ...span(root, 'invented text'), commentId: comment.commentId },
    ]);

    // Clicked again with the view loaded: shown at once, and no second view opened.
    doc.posted.length = 0;
    const opened = vscodeState.executedWith.filter((call) => call.id === 'vscode.openWith').length;
    await sidebar.send({ type: 'comment.locate', commentId: comment.commentId });
    await vi.waitFor(() => expect(reveals(doc.posted)).toHaveLength(1));
    expect(vscodeState.executedWith.filter((call) => call.id === 'vscode.openWith')).toHaveLength(
      opened,
    );
  });

  it('a pin click shows the sidebar without taking focus and reveals its card there', async () => {
    const { root, main } = sidebarProject();
    const views = await openViews(root, main);
    views.sidebar.posted.length = 0;
    await views.pdf.send({ type: 'pdf.revealCard', id: 'C001', kind: 'comment', edit: true });
    expect(views.sidebarShows).toEqual([true]);
    expect(views.sidebar.posted.map((msg) => msg.type)).toEqual([
      'sidebar.snapshot',
      'sidebar.reveal',
    ]);
    expect(views.sidebar.posted.at(-1)).toEqual({
      type: 'sidebar.reveal',
      kind: 'comment',
      id: 'C001',
      edit: true,
    });
  });

  it('a highlight or suggestion clicked in Document View shows its sidebar card, the focus staying there (KF D6)', async () => {
    const { root, main } = sidebarProject();
    const views = await openViews(root, main);
    views.sidebar.posted.length = 0;
    await views.doc.send({ type: 'sidebar.revealCard', kind: 'comment', id: 'C001' });
    await views.doc.send({
      type: 'sidebar.revealCard',
      kind: 'revision',
      id: 'REV-001',
      edit: true,
    });
    expect(views.sidebarShows).toEqual([true, true]);
    expect(views.sidebar.posted.filter((msg) => msg.type === 'sidebar.reveal')).toEqual([
      { type: 'sidebar.reveal', kind: 'comment', id: 'C001' },
      { type: 'sidebar.reveal', kind: 'revision', id: 'REV-001', edit: true },
    ]);
  });

  it('KF-D98: tells the PDF whether Review is in sight, so it knows when to say a comment itself', async () => {
    const { root, main } = sidebarProject();
    const views = await openViews(root, main);
    const told = () =>
      views.pdf.posted
        .filter((msg) => msg.type === 'pdf.reviewShown')
        .map((msg) => (msg as { shown?: boolean }).shown);
    expect(told().at(-1)).toBe(true);
    views.setSidebarVisible(false);
    expect(told().at(-1)).toBe(false);
    // A view that starts (again) while it is hidden is told so too.
    const before = told().length;
    await views.pdf.send({ type: 'pdf.ready' });
    expect(told().slice(before)).toEqual([false]);
    views.setSidebarVisible(true);
    expect(told().at(-1)).toBe(true);
  });

  it('KF-D127 v19: both views light the places of the open cards, also one drawn again, until none is open', async () => {
    const { root, main } = sidebarProject();
    // Resolved before the views open, so that no update of its own follows (below).
    const box = { page: 1, rects: [{ x: 80, y: 400, w: 180, h: 90 }] };
    const pdfBuildHash = sha256('%PDF-1.4\n%%EOF\n'); // What openViews puts in main.pdf.
    const resolved = createComment(root, human, {
      body: 'Label the axes.',
      anchor: { kind: 'pdf_only', pdf: { ...box, pdfBuildHash } },
    }).commentId;
    resolveComment(root, human, resolved);
    const views = await openViews(root, main);
    const lit = (posted: Array<{ type: string }>) =>
      posted
        .filter((msg) => msg.type === 'review.lit' || msg.type === 'pdf.lit')
        .map((msg) => (msg as { places?: Array<{ id: string }> }).places!.map(({ id }) => id));
    const both = () => [lit(views.doc.posted).at(-1), lit(views.pdf.posted).at(-1)];
    await views.sidebar.send({ type: 'sidebar.ready' });
    expect(both()).toEqual([undefined, undefined]);

    // A resolved comment has no mark on the PDF: its place is sent when its card is opened. The
    // one update that opening the project brings comes first: after it, only the card sends any.
    const updates = () => views.pdf.posted.filter((msg) => msg.type === 'pdf.stateUpdate');
    await views.pdf.send({ type: 'pdf.ready' });
    await vi.waitFor(() => expect(updates()).toHaveLength(1), { timeout: 5000 });
    const unmarked = () =>
      updates()
        .flatMap((msg) => (msg as unknown as { overlays: PdfOverlayPin[] }).overlays)
        .filter((pin) => pin.unmarked)
        .map((pin) => ({ id: pin.id, page: pin.page, rects: pin.rects }));
    expect(unmarked()).toEqual([]);
    await views.sidebar.send({
      type: 'review.lit',
      projectRoot: root,
      places: [{ kind: 'comment', id: resolved }],
    });
    await vi.waitFor(() => expect(unmarked()).toEqual([{ id: resolved, ...box }]));

    const comment = createComment(root, human, { body: 'Which?', anchor: span(root, 'invented') });
    const place = { kind: 'comment', id: comment.commentId, ...span(root, 'invented') };
    const change = { kind: 'revision', id: 'REV-001', ...span(root, 'review') };
    const open = (...places: unknown[]) =>
      views.sidebar.send({ type: 'review.lit', projectRoot: root, places });
    await open(place);
    await vi.waitFor(() => expect(both()).toEqual([[comment.commentId], [comment.commentId]]));
    await open(place, change);
    await vi.waitFor(() =>
      expect(both()).toEqual([
        [comment.commentId, 'REV-001'],
        [comment.commentId, 'REV-001'],
      ]),
    );
    // A view that starts again (a reload, its tab closed and opened) is told what is open.
    views.doc.posted.length = 0;
    views.pdf.posted.length = 0;
    await views.doc.send({ type: 'ready' });
    await views.pdf.send({ type: 'pdf.ready' });
    await vi.waitFor(() =>
      expect(both()).toEqual([
        [comment.commentId, 'REV-001'],
        [comment.commentId, 'REV-001'],
      ]),
    );
    // Another project's cards are not this one's, nor is a note stored in a PDF.
    await views.sidebar.send({ type: 'review.lit', projectRoot: '/elsewhere', places: [place] });
    await vi.waitFor(() => expect(both()).toEqual([[], []]));
    await open({ kind: 'comment', id: 'n1', pdfNote: true }, change);
    await vi.waitFor(() => expect(both()).toEqual([['REV-001'], ['REV-001']]));
    await open();
    await vi.waitFor(() => expect(both()).toEqual([[], []]));
    // The list itself started again: no card is open in it.
    await open(change);
    await vi.waitFor(() => expect(both()).toEqual([['REV-001'], ['REV-001']]));
    await views.sidebar.send({ type: 'sidebar.ready' });
    await vi.waitFor(() => expect(both()).toEqual([[], []]));

    // The sidebar closed for good: nothing is open anywhere.
    await open(change);
    await vi.waitFor(() => expect(both()).toEqual([['REV-001'], ['REV-001']]));
    views.closeSidebar();
    await vi.waitFor(() => expect(both()).toEqual([[], []]));
  });

  it('KF-D127 v27: a note of a PDF outside the project is lit while its card is open, whichever folder the PDF is in', async () => {
    const { root, main } = sidebarProject();
    const views = await openViews(root, main);
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const paper = path.join(makeWorkspace(), 'paper.pdf');
    fs.writeFileSync(paper, await doc.save());
    const reader = interactivePanel();
    reader.panel.active = true;
    const pdfManager = vscodeState.customEditors.get('palimtex.pdfView') as PalimtexPdfViewManager;
    // The workspace's first folder is another one than the project the sidebar lists.
    vscodeState.workspaceRoot = makeWorkspace();
    await pdfManager.resolveCustomEditor(
      pdfManager.openCustomDocument(vscode.Uri.file(paper)),
      reader.panel as never,
    );
    vscodeState.workspaceRoot = root;
    await reader.send({ type: 'pdf.ready' });
    const lit = (posted: Array<{ type: string }>) =>
      posted
        .filter((msg) => msg.type === 'pdf.lit')
        .map((msg) => (msg as unknown as { places: Array<{ id: string }> }).places)
        .at(-1);
    const note = { kind: 'comment', id: 'note-1', pdfNote: true };
    await views.sidebar.send({ type: 'review.lit', projectRoot: root, places: [note] });
    expect(lit(reader.posted)).toEqual([note]);
    expect(lit(views.pdf.posted)).toEqual([]);
    await views.sidebar.send({ type: 'review.lit', projectRoot: root, places: [] });
    expect(lit(reader.posted)).toEqual([]);
  });

  it('opens the sidebar when it was never shown, and reveals the card once it is ready', async () => {
    const { root } = sidebarProject();
    activate(makeContext(root));
    fs.writeFileSync(path.join(root, 'main.pdf'), '%PDF-1.4\n%%EOF\n');
    fs.writeFileSync(path.join(root, 'main.synctex.gz'), 'synctex');
    const pdf = interactivePanel();
    const pdfManager = vscodeState.customEditors.get('palimtex.pdfView') as PalimtexPdfViewManager;
    await pdfManager.resolveCustomEditor(
      pdfManager.openCustomDocument(vscode.Uri.file(path.join(root, 'main.pdf'))),
      pdf.panel as never,
    );
    await pdf.send({ type: 'pdf.revealCard', id: 'REV-001', kind: 'revision' });
    expect(vscodeState.executed).toContain('workbench.view.extension.palimtex');

    const sidebar = interactivePanel();
    (
      vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
    ).resolveWebviewView({
      webview: sidebar.panel.webview,
      visible: true,
      show: () => {},
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as never);
    await sidebar.send({ type: 'sidebar.ready' });
    expect(sidebar.posted.map((msg) => msg.type)).toEqual(['sidebar.snapshot', 'sidebar.reveal']);
    expect(sidebar.posted.at(-1)).toEqual({
      type: 'sidebar.reveal',
      kind: 'revision',
      id: 'REV-001',
    });
  });

  it("runs the cards' edit, reply, highlight, bulk and dictation actions through core", async () => {
    const { root, main } = sidebarProject();
    const views = await openViews(root, main);
    const one = createComment(root, human, { body: 'First remark.', anchor: span(root, 'Some') });
    const two = createComment(root, human, { body: 'Second remark.', anchor: span(root, 'text') });
    const mark = createComment(root, human, {
      body: '',
      annotationKind: 'highlight',
      anchor: span(root, 'review'),
    });

    await views.sidebar.send({ type: 'comment.edit', commentId: one.commentId, body: 'Edited.' });
    await views.sidebar.send({ type: 'comment.reply', commentId: one.commentId, body: 'Agreed.' });
    await views.sidebar.send({
      type: 'comment.promote',
      commentId: mark.commentId,
      body: 'Define review here.',
    });
    await views.sidebar.send({
      type: 'bulk',
      action: 'resolveComments',
      ids: [one.commentId, two.commentId],
    });
    await views.sidebar.send({ type: 'dictate' });

    const comments = readCurrentState(root).comments;
    expect(comments.get(one.commentId)).toMatchObject({
      body: 'Edited.',
      status: 'resolved',
      replies: [expect.objectContaining({ body: 'Agreed.' })],
    });
    expect(comments.get(two.commentId)!.status).toBe('resolved');
    expect(comments.get(mark.commentId)).toMatchObject({
      body: 'Define review here.',
      annotationKind: 'comment',
    });
    expect(vscodeState.dictations).toBe(1);
    expect(views.sidebar.posted.filter((msg) => msg.type === 'sidebar.error')).toEqual([]);
    // Each change is shown at once (the sidebar gets a new snapshot).
    expect(
      views.sidebar.posted.filter((msg) => msg.type === 'sidebar.snapshot').length,
    ).toBeGreaterThanOrEqual(4);
  });

  it("edits a suggestion's text and explanation from its card through core (KF D6)", async () => {
    const { root, main } = sidebarProject();
    const views = await openViews(root, main);
    const at = main.text.indexOf('invented');
    const {
      revisions: [rev],
    } = proposeRevisions(
      root,
      { kind: 'agent', name: 'helper-agent' },
      {
        batchName: 'Wording',
        revisions: [
          {
            sourceOps: [makeOp(main.text, 'main.tex', at, at + 8, 'made-up', 'replace')],
            explanation: 'Plainer',
          },
        ],
      },
    );
    await views.sidebar.send({
      type: 'revision.amend',
      revisionId: rev!.revisionId,
      replacement: 'imagined',
      explanation: 'Plainer still',
    });
    const state = readCurrentState(root);
    expect(state.revisions.get(rev!.revisionId)!.status).toBe('superseded');
    const amended = [...state.revisions.values()].filter((r) => r.status === 'pending');
    expect(amended).toHaveLength(1);
    expect(amended[0]).toMatchObject({
      explanation: 'Plainer still',
      sourceOps: [expect.objectContaining({ from: at, to: at + 8, replacement: 'imagined' })],
    });
    // Nothing was written to the file: it is still a suggestion.
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('invented');
    expect(views.sidebar.posted.filter((msg) => msg.type === 'sidebar.error')).toEqual([]);
    // Document View shows the amended suggestion at once.
    expect(views.doc.posted.at(-1)).toMatchObject({ type: 'state.update' });
  });

  it('a $ alone typed in the Edit box is a dollar sign, and two are a formula (KF-D144 v9)', async () => {
    const { root, main } = sidebarProject();
    const views = await openViews(root, main);
    const at = main.text.indexOf('invented');
    const sourceOps = [makeOp(main.text, 'main.tex', at, at + 8, 'made-up', 'replace')];
    proposeRevisions(
      root,
      { kind: 'agent', name: 'helper-agent' },
      { batchName: 'Wording', revisions: [{ sourceOps, explanation: 'Plainer' }] },
    );
    const open = () =>
      [...readCurrentState(root).revisions.values()].find(({ status }) => status === 'pending')!;
    for (const [typed, stored] of [
      ['a $5', 'a \\$5'],
      ['a \\$5 or $x$', 'a \\$5 or $x$'],
    ]) {
      const { revisionId } = open();
      await views.sidebar.send({ type: 'revision.amend', revisionId, replacement: typed! });
      expect(open().sourceOps[0]!.replacement).toBe(stored);
    }
  });

  it("accepting from a card or Accept all saves the suggestion's unsaved file first, as Document View's cards did (KF D6)", async () => {
    const { root, main } = sidebarProject();
    const views = await openViews(root, main);
    const propose = (find: string, replacement: string) => {
      const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
      const at = text.indexOf(find);
      return proposeRevisions(
        root,
        { kind: 'agent', name: 'helper-agent' },
        {
          batchName: find,
          revisions: [
            {
              sourceOps: [makeOp(text, 'main.tex', at, at + find.length, replacement, 'replace')],
              explanation: find,
            },
          ],
        },
      ).revisions[0]!.revisionId;
    };
    const one = propose('invented', 'made-up');
    editUnsaved(main, `${fs.readFileSync(path.join(root, 'main.tex'), 'utf8')}% unsaved note 1\n`);
    await views.sidebar.send({ type: 'revision.accept', revisionIds: [one] });
    expect(readCurrentState(root).revisions.get(one)!.status).toBe('accepted');
    expect(main.saves).toBe(1);

    const two = propose('review', 'read');
    editUnsaved(main, `${fs.readFileSync(path.join(root, 'main.tex'), 'utf8')}% unsaved note 2\n`);
    vscodeState.prompts.length = 0;
    await views.sidebar.send({ type: 'bulk', action: 'acceptSuggestions', ids: [two] });
    expect(main.saves).toBe(2);
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('% unsaved note 2');
    expect(views.sidebar.posted.filter((msg) => msg.type === 'sidebar.error')).toEqual([]);
  });

  it('starts dictation from a reply or edit box without asking to set up the project', async () => {
    const root = makeWorkspace();
    let gateCalls = 0;
    const provider = new PalimtexSidebarProvider(makeContext(root), {
      resolveProjectRoot: () => root,
      ensureInitialized: async () => {
        gateCalls += 1;
        return false;
      },
      resolveAuthor: () => ({ kind: 'human', name: 'tester' }),
      onStateMutated() {},
      openPdfView: async () => undefined,
      importPdfAnnotations: async () => undefined,
      revealInDocumentView: async () => undefined,
      revealInPdfView: async () => undefined,
      jumpToSourceOffset: async () => undefined,
      locateComment: async () => undefined,
    });
    const sidebar = interactivePanel();
    provider.resolveWebviewView({
      webview: sidebar.panel.webview,
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as never);
    await sidebar.send({ type: 'dictate' });
    expect(vscodeState.dictations).toBe(1);
    expect(gateCalls).toBe(0);
    expect(sidebar.posted).toEqual([]);
  });

  it("lists the active reader-mode PDF's notes and saves the group's actions into that PDF", async () => {
    const { root, main } = sidebarProject();
    const views = await openViews(root, main);
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const paper = path.join(root, 'reading', 'paper.pdf');
    fs.mkdirSync(path.dirname(paper));
    fs.writeFileSync(paper, await doc.save());
    await addNativePdfNote(paper, {
      page: 1,
      rects: [{ x: 300, y: 300, w: 12, h: 12 }],
      kind: 'note',
      contents: 'Where does this number come from?',
      author: 'Colleague',
    });
    const reader = interactivePanel();
    reader.panel.active = true;
    const pdfManager = vscodeState.customEditors.get('palimtex.pdfView') as PalimtexPdfViewManager;
    await pdfManager.resolveCustomEditor(
      pdfManager.openCustomDocument(vscode.Uri.file(paper)),
      reader.panel as never,
    );
    await reader.send({ type: 'pdf.ready' });
    const snapshot = views.sidebar.posted
      .filter((msg) => msg.type === 'sidebar.snapshot')
      .at(-1) as unknown as {
      snapshot: {
        pdfNotes?: { fileName: string; notes: Array<{ commentId: string; body: string }> };
      };
    };
    expect(snapshot.snapshot.pdfNotes?.fileName).toBe('paper.pdf');
    const [note] = snapshot.snapshot.pdfNotes!.notes;
    expect(note!.body).toBe('Where does this number come from?');

    await views.sidebar.send({
      type: 'comment.reply',
      commentId: note!.commentId,
      body: 'From table 2.',
      pdfNote: true,
    });
    await views.sidebar.send({
      type: 'comment.resolve',
      commentId: note!.commentId,
      pdfNote: true,
    });
    const { notes } = await listNativePdfNotes(paper);
    expect(notes[0]).toMatchObject({ resolved: true, replies: [{ contents: 'From table 2.' }] });
    // Nothing went into the project's review log.
    expect(readCurrentState(root).comments.size).toBe(0);
    await views.sidebar.send({ type: 'comment.locate', commentId: note!.commentId, pdfNote: true });
    expect(reader.posted.at(-1)).toMatchObject({
      type: 'pdf.scrollTo',
      page: 1,
      commentId: note!.commentId,
    });
    expect(views.sidebar.posted.filter((msg) => msg.type === 'sidebar.error')).toEqual([]);
  });
});

describe("Document View's suggestion syncs get their own reply (KF D9)", () => {
  type Reply = {
    type: 'suggest.synced';
    syncId: string;
    created: Array<{ revisionId: string; sourceOps: Array<{ replacement: string }> }>;
    settled: Array<{ revisionId: string; status: string }>;
  };
  const replies = (posted: Array<{ type: string }>) =>
    posted.filter((msg): msg is Reply => msg.type === 'suggest.synced');

  it('answers each sync after its state update, naming what it stored, also when it fails', async () => {
    const root = makeWorkspace();
    const text =
      '\\documentclass{article}\n\\begin{document}\nThe first layout cut the wait.\n\\end{document}\n';
    fs.writeFileSync(path.join(root, 'main.tex'), text);
    initProject(root, { rootTex: 'main.tex' });
    vscodeState.workspaceRoot = root;
    const views = await openViews(root, textDocument(path.join(root, 'main.tex')));
    const at = text.indexOf('cut');
    const insert = (replacement: string) => ({
      sourceOps: [makeOp(text, 'main.tex', at, at, replacement, 'insert')],
      explanation: 'Suggested insert in main.tex',
    });
    views.doc.posted.length = 0;

    await views.doc.send({
      type: 'suggest.sync',
      syncId: 'sync-1',
      ops: [{ action: 'propose', batchName: 'Suggesting edit #1', revisions: [insert('here')] }],
    });
    const types = views.doc.posted.map((msg) => msg.type);
    expect(types.indexOf('suggest.synced')).toBeGreaterThan(types.indexOf('state.update'));
    const [first] = replies(views.doc.posted);
    expect(first).toMatchObject({ syncId: 'sync-1', settled: [] });
    expect(first!.created.map((rev) => rev.sourceOps[0]!.replacement)).toEqual(['here']);
    const firstId = first!.created[0]!.revisionId;

    await views.doc.send({
      type: 'suggest.sync',
      syncId: 'sync-2',
      ops: [
        {
          action: 'supersede',
          oldRevisionIds: [firstId],
          batchName: 'Suggesting edit',
          revisions: [insert('here ')],
          reason: 'Updated in Suggesting mode',
        },
      ],
    });
    const second = replies(views.doc.posted)[1]!;
    expect(second.syncId).toBe('sync-2');
    expect(second.settled).toEqual([{ revisionId: firstId, status: 'superseded' }]);
    const secondId = second.created[0]!.revisionId;

    await views.doc.send({
      type: 'suggest.sync',
      syncId: 'sync-3',
      ops: [{ action: 'reject', revisionId: secondId, reason: 'Reverted in Suggesting mode' }],
    });
    expect(replies(views.doc.posted)[2]).toEqual({
      type: 'suggest.synced',
      syncId: 'sync-3',
      created: [],
      settled: [{ revisionId: secondId, status: 'rejected' }],
    });

    // A sync the store refuses (its text is not in the file) is still answered.
    const stale = {
      sourceOps: [
        { ...makeOp(text, 'main.tex', at, at + 3, 'cuts', 'replace'), expectedOriginal: 'xyz' },
      ],
      explanation: 'Suggested replace in main.tex',
    };
    await views.doc.send({
      type: 'suggest.sync',
      syncId: 'sync-4',
      ops: [{ action: 'propose', batchName: 'Suggesting edit #2', revisions: [stale] }],
    });
    expect(replies(views.doc.posted)[3]).toMatchObject({ syncId: 'sync-4', created: [] });
    expect(
      [...readCurrentState(root).revisions.values()].filter((rev) => rev.status === 'pending'),
    ).toEqual([]);
  });
});

describe('a name that another computer has in the paper', () => {
  const computer = process.env[MACHINE_DIR_ENV];
  afterEach(() => {
    process.env[MACHINE_DIR_ENV] = computer;
  });
  const TEXT =
    '\\documentclass{article}\n\\begin{document}\nThe first layout cut the wait.\n\\end{document}\n';
  const at = TEXT.indexOf('cut');
  /** From here on it is another computer, whose person is called Ann too. */
  const onAnotherComputer = () => {
    process.env[MACHINE_DIR_ENV] = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-computer-'));
    tempDirs.push(process.env[MACHINE_DIR_ENV]!);
    setDisplayName('Ann');
  };
  const comment = (root: string, body: string) =>
    createComment(
      root,
      { kind: 'human', name: 'Ann' },
      { body, anchor: { relPath: 'main.tex', from: at, to: at + 3 } },
    );
  /** A paper in which another Ann has written a comment. */
  function annsPaper(): string {
    const root = makeWorkspace();
    fs.writeFileSync(path.join(root, 'main.tex'), TEXT);
    initProject(root, { rootTex: 'main.tex' });
    vscodeState.workspaceRoot = root;
    onAnotherComputer();
    comment(root, 'At the desk.');
    onAnotherComputer();
    return root;
  }

  it('two that met while the paper was closed: told as it opens, once, before anything is written', async () => {
    const root = annsPaper();
    const users = path.join(root, 'palimtex', 'history', 'users');
    const [theirs] = fs.readdirSync(users) as [string];
    fs.renameSync(path.join(users, theirs), path.join(root, theirs));
    comment(root, 'On the laptop.');
    fs.renameSync(path.join(root, theirs), path.join(users, theirs));
    const written = () =>
      fs.readdirSync(users).map((name) => fs.readFileSync(path.join(users, name), 'utf8').length);
    const before = written();
    const views = await openViews(root, textDocument(path.join(root, 'main.tex')));
    await views.sidebar.send({ type: 'sidebar.ready' });
    await vi.waitFor(() => expect(vscodeState.warnings).toHaveLength(1));
    expect(vscodeState.warnings[0]).toMatch(
      /^PalimTeX: Two computers write as “Ann” in this paper/,
    );
    expect(written()).toEqual(before);
    await views.sidebar.send({ type: 'sidebar.refresh' });
    expect(vscodeState.warnings).toHaveLength(1);
  });

  it('typed in Suggesting and no other name chosen: Document View says why, and stores it once there is one', async () => {
    const root = annsPaper();
    const views = await openViews(root, textDocument(path.join(root, 'main.tex')));
    views.doc.posted.length = 0;
    const type = (syncId: string) =>
      views.doc.send({
        type: 'suggest.sync',
        syncId,
        ops: [
          {
            action: 'propose',
            batchName: 'Suggesting edit #1',
            revisions: [
              {
                sourceOps: [makeOp(TEXT, 'main.tex', at, at, 'soon ', 'insert')],
                explanation: 'Suggested insert in main.tex',
              },
            ],
          },
        ],
      });
    const replies = () =>
      views.doc.posted.filter(
        (msg) => msg.type === 'suggest.synced',
      ) as unknown as Array<SuggestSyncReply>;
    // Escape on the question.
    vscodeState.inputAnswers.push(undefined);
    await type('sync-1');
    expect(replies()[0]).toMatchObject({ created: [], refused: [0] });
    expect(replies()[0]).not.toHaveProperty('isFailed');
    expect(replies()[0]!.why).toBe(
      'The last change is not stored yet: “Ann” is already used in this paper from another computer. Choose another name, such as “Ann 2”, under Display name in PalimTeX Settings. What you typed is on this page, and is stored by itself once you have.',
    );
    expect(readCurrentState(root).revisions.size).toBe(0);
    // Sent again as it is while nothing changes, and not asked about again.
    await type('sync-2');
    expect(replies()[1]!.why).toBe(replies()[0]!.why);
    expect(vscodeState.errors).toEqual([]);
    chooseNameHere(root, 'Ann 2');
    await type('sync-3');
    expect(replies()[2]!.created).toHaveLength(1);
    expect(replies()[2]).not.toHaveProperty('why');
  });

  it('a box of Document View that closes as it is sent: its words are written once a name is chosen after all', async () => {
    const root = annsPaper();
    const views = await openViews(root, textDocument(path.join(root, 'main.tex')));
    // Escape on the question; then the button of what is said about it, and a name.
    vscodeState.inputAnswers.push(undefined, 'Ann 2');
    vscodeState.errorChoices.push('Choose Another Name…');
    await views.doc.send({
      type: 'suggest.propose',
      batchName: 'Equation in main.tex',
      revisions: [
        {
          sourceOps: [makeOp(TEXT, 'main.tex', at, at + 3, 'shortened', 'replace')],
          explanation: 'Equation',
        },
      ],
    });
    await vi.waitFor(() => expect(readCurrentState(root).revisions.size).toBe(1));
    expect(vscodeState.errors).toEqual([expect.stringContaining('Nothing was written.')]);
    const state = readCurrentState(root);
    expect([...state.batches.values()].map(({ provenance }) => provenance.author)).toEqual([
      'Ann 2',
    ]);
  });
});

describe('Render PDF progress and Cancel (KF-D4 "Rendering canonical PDF (…)… stuck")', () => {
  /** What follows a command without being waited for. */
  const settled = async () => {
    for (let n = 0; n < 5; n += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  function renderProject() {
    const root = makeWorkspace();
    initProject(root, { rootTex: 'main.tex' });
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));
    return { root, main: textDocument(path.join(root, 'main.tex')) };
  }

  it('shows each step with the seconds elapsed, logs step times, and Cancel stops the render', async () => {
    const { root, main } = renderProject();
    let signal: AbortSignal | undefined;
    vi.mocked(renderPdfAsync).mockImplementationOnce(async (_root, opts = {}) => {
      signal = opts.signal;
      opts.onProgress?.({ step: 'copying', done: 0, total: 2 });
      opts.onProgress?.({ step: 'copying', done: 2, total: 2 });
      opts.onProgress?.({ step: 'compiling', engine: 'pdflatex', pass: 2, workDir: '/w' });
      await new Promise((resolve) => opts.signal?.addEventListener('abort', resolve));
      return {
        ok: false,
        hasWarnings: true,
        compileRoot: root,
        rootTex: 'main.tex',
        mode: 'proposed',
        engine: 'pdflatex',
        outputDir: '',
        outDir: '',
        exitCode: 1,
        durationMs: 0,
        logTail: 'Build cancelled.',
        cancelled: true,
      };
    });

    const rendering = vscodeState.commands.get('palimtex.renderPdf')!(main.uri);
    await vi.waitFor(() =>
      expect(vscodeState.progress[0]?.messages.at(-1)).toMatch(
        /^Compiling \(pdflatex, pass 2\) · \d+ s$/,
      ),
    );
    expect(vscodeState.progress[0]!.options).toMatchObject({
      title: 'PalimTeX: Rendering proposed PDF (main.tex)...',
      cancellable: true,
    });
    expect(vscodeState.progress[0]!.messages).toContain('Copying files (2 of 2) · 0 s');
    vscodeState.progress[0]!.cancel();
    await rendering;

    expect(signal?.aborted).toBe(true);
    expect(vscodeState.infos).toEqual(['PalimTeX: Render cancelled; nothing was saved.']);
    expect(vscodeState.errors).toEqual([]);
    expect(vscodeState.outputLines).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^ {2}copying 2 files: \d+\.\d s$/),
        expect.stringMatching(/^ {2}compiling \(pdflatex, 2 passes\): \d+\.\d s$/),
        '  cancelled',
      ]),
    );
  });

  it('what the cleanup after a render could not check is told once, in words, its files in the log', async () => {
    const { root, main } = renderProject();
    const day = (n: number) => `palimtex/snapshots/daily/main/2026-11-${n}.json`;
    const note =
      'Could not check 12 daily text versions (not downloaded), so everything that may still be needed was kept.';
    const render = async (noteIsNew: boolean) => {
      vi.mocked(renderPdfAsync).mockImplementationOnce(async () => ({
        ok: true,
        hasWarnings: false,
        compileRoot: root,
        rootTex: 'main.tex',
        mode: 'proposed',
        engine: 'pdflatex',
        outputDir: root,
        outDir: root,
        exitCode: 0,
        durationMs: 5,
        logTail: '',
        recorded: true,
      }));
      vi.mocked(cleanUpArchiveAfterRenderAsync).mockResolvedValueOnce({
        removedBuildIds: [],
        removedBytes: 0,
        notChecked: Array.from({ length: 12 }, (_, i) => ({
          what: 'daily_version' as const,
          path: day(10 + i),
          why: 'not downloaded',
        })),
        note,
        ...(noteIsNew ? { noteIsNew: true as const } : {}),
      });
      await vscodeState.commands.get('palimtex.renderPdf')!(main.uri);
      await settled();
    };
    const told = () => vscodeState.infos.filter((info) => info.includes('Could not check'));
    const logged = () =>
      vscodeState.outputLines.filter((line) => /could not check|more$/i.test(line));

    await render(true);
    expect(told()).toEqual([`PalimTeX: ${note} The PalimTeX log names the files.`]);
    expect(logged()).toHaveLength(11);
    expect(logged()[0]).toBe(`Cleanup could not check ${day(10)}: not downloaded`);
    expect(logged().at(-1)).toBe('… and 2 more');
    // Noted as told: the next cleanup knows (`noteIsNew`).
    const notes = path.join(root, 'palimtex', 'state', 'cleanup-memory.json');
    expect(JSON.parse(fs.readFileSync(notes, 'utf8'))).toMatchObject({
      said: 'daily_version: not downloaded',
    });
    // The same after the next renders: nothing more is said.
    await render(false);
    await render(false);
    expect(told()).toHaveLength(1);
    expect(logged()).toHaveLength(11);
  });

  it('a cleanup after a render that removed much says so each time; what came back is for the log', async () => {
    const { root, main } = renderProject();
    const render = async (archiveCleanup: RenderPdfResult['archiveCleanup']) => {
      vi.mocked(renderPdfAsync).mockImplementationOnce(async () => ({
        ok: true,
        hasWarnings: false,
        compileRoot: root,
        rootTex: 'main.tex',
        mode: 'proposed',
        engine: 'pdflatex',
        outputDir: root,
        outDir: root,
        exitCode: 0,
        durationMs: 5,
        logTail: '',
        recorded: true,
      }));
      vi.mocked(cleanUpArchiveAfterRenderAsync).mockResolvedValueOnce(archiveCleanup);
      await vscodeState.commands.get('palimtex.renderPdf')!(main.uri);
      await settled();
    };
    const told = () => vscodeState.infos.filter((info) => info.includes('after this render'));
    const removedBuildIds = Array.from({ length: 9 }, (_, i) => `BLD-00000${i + 1}`);
    const much = { removedBuildIds, removedBytes: 42_991_616, removedMuch: true as const };
    await render({ ...much, removedDailyVersions: 0 });
    await render({ ...much, removedDailyVersions: 7 });
    await render({ removedBuildIds: ['BLD-000010'], removedBytes: 1024 });
    expect(told()).toEqual([
      'PalimTeX: The cleanup after this render removed 9 PDFs (41.0 MB). They can be put back for about a month, in Settings.',
      'PalimTeX: The cleanup after this render removed 9 PDFs (41.0 MB) and 7 daily text versions. They can be put back for about a month, in Settings.',
    ]);

    const shown = vscodeState.infos.length;
    await render({
      removedBuildIds: [],
      removedBytes: 0,
      cameBack: {
        buildIds: ['BLD-000001', 'BLD-000002', 'BLD-000003'],
        snapshotIds: [],
        dailyVersions: [],
        versions: 12,
        files: 4,
      },
      notBack: [{ what: 'pdf', path: 'palimtex/build/archive/x/BLD-000004', why: 'damaged' }],
      deletedForGood: { pdfs: 2, versions: 1, bytes: 2_097_152 },
    });
    expect(vscodeState.infos.slice(shown).join()).not.toMatch(/needed after all|for good/);
    expect(vscodeState.outputLines).toEqual(
      expect.arrayContaining([
        '3 PDFs and 12 text versions that were removed earlier are needed after all, and are back.',
        'Needed again and could not be put back: palimtex/build/archive/x/BLD-000004 (damaged)',
        'Deleted for good, a month after it was removed: 2 PDFs and 1 text version. 2.0 MB are free now.',
      ]),
    );
  });

  it('KF-D139 v15: the PDF of a render is there before the cleanup after it, which holds nothing up', async () => {
    const { root, main } = renderProject();
    vi.mocked(cleanUpArchiveAfterRenderAsync).mockClear();
    vi.mocked(renderPdfAsync).mockImplementation(async (_root, opts = {}) => {
      // It is not waited for with the render.
      expect(opts.withoutCleanup).toBe(true);
      return {
        ok: true,
        hasWarnings: false,
        compileRoot: root,
        rootTex: 'main.tex',
        mode: 'proposed',
        engine: 'pdflatex',
        outputDir: root,
        outDir: root,
        exitCode: 0,
        durationMs: 5,
        logTail: '',
        recorded: true,
      };
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const ends: Array<(done: RenderPdfResult['archiveCleanup']) => void> = [];
      vi.mocked(cleanUpArchiveAfterRenderAsync).mockImplementation(
        () => new Promise((resolve) => ends.push(resolve)),
      );
      const cleaning = () =>
        vscodeState.progress.filter(({ options }) => /Cleaning up/.test(JSON.stringify(options)))
          .length;
      const render = () => vscodeState.commands.get('palimtex.renderPdf')!(main.uri);
      // The render is done, its cleanup only begun.
      await render();
      expect(ends).toHaveLength(1);
      // Two more renders meanwhile: not one cleanup each beside it, but one more after it.
      await render();
      await render();
      expect(ends).toHaveLength(1);
      // Nothing is said of it at first; when it takes long, for as long as it does.
      expect(cleaning()).toBe(0);
      vi.advanceTimersByTime(1_000);
      expect(cleaning()).toBe(1);
      ends[0]!({ removedBuildIds: ['BLD-000001'], removedBytes: 2048 });
      await settled();
      expect(vscodeState.infos.at(-1)).toBe(
        'PalimTeX: The cleanup after this render removed 1 PDF (2 KB). It can be put back for about a month, in Settings.',
      );
      expect(ends).toHaveLength(2);
      const told = vscodeState.infos.length;
      ends[1]!({ removedBuildIds: ['BLD-000002'], removedBytes: 2048 });
      await settled();
      vi.advanceTimersByTime(5_000);
      // A short one that removed little says nothing, as before.
      expect([vscodeState.infos.length, cleaning(), ends.length]).toEqual([told, 1, 2]);
    } finally {
      vi.useRealTimers();
      vi.mocked(cleanUpArchiveAfterRenderAsync).mockReset();
      vi.mocked(cleanUpArchiveAfterRenderAsync).mockResolvedValue(undefined);
    }
  });

  it('Put Back Removed Versions… puts back what the person chooses from the list', async () => {
    const { root } = renderProject();
    await vscodeState.commands.get('palimtex.putBackRemoved')!();
    expect(vscodeState.infos.at(-1)).toBe(
      'PalimTeX: There is nothing to put back: no cleanup removed anything lately.',
    );
    expect(fs.existsSync(path.join(root, 'palimtex', 'held'))).toBe(false);
  });

  it('says why a render stopped before TeX ran, naming the file whose copy stalled', async () => {
    const { main } = renderProject();
    vi.mocked(renderPdfAsync).mockImplementationOnce(async () => {
      throw new Error('Copying figures/plot.pdf into the build folder stalled');
    });

    await vscodeState.commands.get('palimtex.renderPdf')!(main.uri);

    expect(vscodeState.errors).toHaveLength(1);
    expect(vscodeState.errors[0]).toContain('figures/plot.pdf');
    expect(vscodeState.outputLines.join('\n')).toContain('figures/plot.pdf');
  });
});

describe('Jump to Raw LaTeX Source from the Command Palette', () => {
  it('opens the file of the Document View in front when no text editor is active', async () => {
    const root = makeWorkspace();
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));
    const mainPath = path.join(root, 'main.tex');
    vscodeState.activeTabInput = new vscode.TabInputCustom(
      vscode.Uri.file(mainPath),
      'palimtex.documentView',
    );

    await vscodeState.commands.get('palimtex.openRawSource')!();

    expect(vscodeState.executedWith).toContainEqual({
      id: 'vscode.openWith',
      args: [mainPath, 'default'],
    });
  });
});

describe('checkpoints from activation and the palette (text versions A2)', () => {
  /** A set-up two-document project as the workspace folder. */
  function checkpointWorkspace(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-activation-checkpoints-'));
    tempDirs.push(root);
    fs.cpSync(TWO_DOC_PAPER, root, { recursive: true });
    initProject(root, { rootTex: 'src/article.tex' });
    setProjectRoots(root, [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ]);
    vscodeState.workspaceRoot = root;
    return root;
  }

  it('activation takes the automatic checkpoint of a set-up workspace project and says so', async () => {
    const root = checkpointWorkspace();
    const away = new Date();
    away.setDate(away.getDate() - 9);
    recordDailyTextVersions(root, { now: away });
    const [left] = listDailyTextVersions(root);
    const context = makeContext(root);
    contexts.push(context);
    activate(context);
    // Taken during activation itself, before anything else can change the project.
    expect(listCheckpoints(root)).toEqual([
      expect.objectContaining({
        kind: 'automatic',
        name: `Automatic: as left on ${left!.date} (back after 9 days)`,
      }),
    ]);
    await vi.waitFor(() =>
      expect(vscodeState.infos).toContain(
        `PalimTeX saved your text as you left it on ${left!.date} as the checkpoint “Automatic: as left on ${left!.date} (back after 9 days)”.`,
      ),
    );
    // Its PDFs are tried in the background (rendering is replaced here and fails).
    await vi.waitFor(() =>
      expect(listCheckpoints(root)[0]!.documents.map((doc) => doc.pdf)).toEqual([
        'failed',
        'failed',
      ]),
    );
  });

  it('opening the review sidebar on a project activation did not reach takes its checkpoint', async () => {
    // The workspace folder is not a project; the set-up project is a folder inside it.
    const workspace = makeWorkspace();
    const root = path.join(workspace, 'paper');
    fs.cpSync(TWO_DOC_PAPER, root, { recursive: true });
    initProject(root, { rootTex: 'src/article.tex' });
    const away = new Date();
    away.setDate(away.getDate() - 8);
    recordDailyTextVersions(root, { now: away });
    vscodeState.workspaceRoot = workspace;
    const context = makeContext(workspace);
    contexts.push(context);
    activate(context);
    expect(listCheckpoints(root)).toEqual([]);

    vscodeState.activeTabInput = new vscode.TabInputCustom(
      vscode.Uri.file(path.join(root, 'src', 'article.tex')),
      'palimtex.documentView',
    );
    const sidebar = interactivePanel();
    (
      vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
    ).resolveWebviewView({
      webview: sidebar.panel.webview,
      visible: true,
      show: () => {},
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as never);
    await sidebar.send({ type: 'sidebar.ready' });
    expect(listCheckpoints(root)).toEqual([expect.objectContaining({ kind: 'automatic' })]);
    await vi.waitFor(() => expect(vscodeState.infos).toHaveLength(1));
    await vi.waitFor(() =>
      expect(listCheckpoints(root)[0]!.documents.every((doc) => doc.pdf === 'failed')).toBe(true),
    );
  });

  it("right-click Add Checkpoint… saves into the project of the view right-clicked, not the workspace's", async () => {
    const workspace = checkpointWorkspace();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-activation-other-'));
    tempDirs.push(other);
    fs.cpSync(TWO_DOC_PAPER, other, { recursive: true });
    initProject(other, { rootTex: 'src/article.tex' });
    const context = makeContext(workspace);
    contexts.push(context);
    activate(context);
    const addHere = vscodeState.commands.get('palimtex.addCheckpointHere')!;
    // From PDF View's page menu: the host passes its PDF's project.
    vscodeState.inputAnswers.push('Sent out', '');
    await addHere(vscode.Uri.file(other));
    expect(listCheckpoints(other).map((checkpoint) => checkpoint.name)).toEqual(['Sent out']);
    // From VS Code's own menu (it passes the webview's context): the view in front.
    vscodeState.activeTabInput = new vscode.TabInputCustom(
      vscode.Uri.file(path.join(other, 'src', 'supplement.tex')),
      'palimtex.documentView',
    );
    vscodeState.inputAnswers.push('Revised', '');
    await addHere({ webview: 'palimtex.documentView' });
    expect(
      listCheckpoints(other)
        .map((checkpoint) => checkpoint.name)
        .sort(),
    ).toEqual(['Revised', 'Sent out']);
    expect(listCheckpoints(workspace)).toEqual([]);
  });

  it('PalimTeX: Add Checkpoint… saves every document under the name given, as the person', async () => {
    const root = checkpointWorkspace();
    const context = makeContext(root);
    contexts.push(context);
    activate(context);
    vscodeState.inputAnswers.push('Before submission', 'Final check done');
    await vscodeState.commands.get('palimtex.addCheckpoint')!();
    expect(listCheckpoints(root)).toEqual([
      expect.objectContaining({
        name: 'Before submission',
        note: 'Final check done',
        documents: [
          expect.objectContaining({ rootTex: 'src/article.tex' }),
          expect.objectContaining({ rootTex: 'src/supplement.tex' }),
        ],
      }),
    ]);
    expect(
      readEvents(root).events.find((event) => event.type === 'checkpoint.created')!.actor.kind,
    ).toBe('human');
    await vi.waitFor(() =>
      expect(listCheckpoints(root)[0]!.documents.every((doc) => doc.pdf === 'failed')).toBe(true),
    );
  });
});

describe('PalimTeX: Redline Against Earlier Version… (B)', () => {
  it("compares a document's current text with a version picked from the list, or with the copy passed to it", async () => {
    const root = makeWorkspace();
    const doc = (body: string) =>
      `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
    fs.writeFileSync(path.join(root, 'main.tex'), doc('Main text.'));
    fs.mkdirSync(path.join(root, 'supp'));
    fs.writeFileSync(path.join(root, 'supp', 'supplement.tex'), doc('Supplement.'));
    initProject(root, { rootTex: 'main.tex' });
    setProjectRoots(root, [
      { path: 'main.tex', role: 'main' },
      { path: 'supp/supplement.tex', role: 'supplement' },
    ]);
    recordDailyTextVersions(root, { now: new Date(2026, 10, 20, 10, 0, 0) });
    // (A version that old would also give an automatic return checkpoint: not this test's subject.)
    updateCheckpointSettings(root, { automaticAfterDays: 0 });
    const sent = path.join(root, 'as-sent');
    fs.mkdirSync(sent);
    fs.writeFileSync(path.join(sent, 'supplement.tex'), doc('Supplement as sent.'));
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));
    const redlineAgainst = vscodeState.commands.get('palimtex.redlineAgainst')!;
    const renders = () =>
      vi
        .mocked(renderPdfAsync)
        .mock.calls.filter(([, opts]) => opts?.mode === 'redline')
        .map(([, opts]) => opts);

    // From the palette with no file open: which document, then which earlier version.
    vscodeState.quickPickChoices.push('supp/supplement.tex', '2026-11-20');
    await redlineAgainst();
    expect(vscodeState.quickPicks[1]!.map((item) => [item.label, item.description])).toEqual([
      ['2026-11-20', 'Daily text version'],
      ['Choose folder or file…', 'An earlier copy: its folder or its .tex file'],
    ]);
    const [supplementVersion] = listDailyTextVersions(root, 'supp/supplement.tex');
    expect(renders()).toEqual([
      expect.objectContaining({
        compileRoot: path.join(root, 'supp'),
        rootTex: 'supplement.tex',
        against: {
          kind: 'version',
          label: '2026-11-20',
          snapshotId: supplementVersion!.snapshotId,
          date: '2026-11-20',
        },
      }),
    ]);

    // Dismissed: nothing is built.
    await redlineAgainst();
    expect(renders()).toHaveLength(1);

    // With a file of the document and the earlier copy passed (no list shown).
    const shown = vscodeState.quickPicks.length;
    await redlineAgainst(vscode.Uri.file(path.join(root, 'supp', 'supplement.tex')), sent);
    expect(vscodeState.quickPicks).toHaveLength(shown);
    expect(renders()[1]).toMatchObject({
      rootTex: 'supplement.tex',
      against: { kind: 'path', label: 'as-sent', path: sent },
    });
  });

  it('a text kept of one file is compared in a Redline as any version; the app’s own view of it is not asked for', async () => {
    const root = makeWorkspace();
    initProject(root, { rootTex: 'main.tex' });
    const now = new Date(2026, 10, 20, 9, 5);
    const name = keptTextName('main.tex', 'other-program', now);
    const kept = await keepFileText(
      root,
      { kind: 'system', name: 'palimtex' },
      { file: path.join(root, 'main.tex'), data: Buffer.from('Theirs.\n'), name, now },
    );
    updateCheckpointSettings(root, { automaticAfterDays: 0 });
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));
    vi.mocked(renderPdfAsync).mockClear();
    vscodeState.quickPickChoices.push(name);
    await vscodeState.commands.get('palimtex.redlineAgainst')!(
      vscode.Uri.file(path.join(root, 'main.tex')),
    );
    expect(vi.mocked(renderPdfAsync).mock.calls.map(([, opts]) => opts?.against)).toEqual([
      expect.objectContaining({
        kind: 'version',
        snapshotId: kept!.documents[0]!.snapshotId,
      }),
    ]);
    expect(vscodeState.executed.filter((id) => id.startsWith('palimtex.app.'))).toEqual([]);
  });

  it('KF-D158 v11: a picture kept before it was replaced opens as a copy and goes back, no Redline', async () => {
    const root = makeWorkspace();
    initProject(root, { rootTex: 'main.tex' });
    const plot = path.join(root, 'plot.png');
    fs.writeFileSync(plot, 'the person’s picture');
    const now = new Date(2026, 10, 20, 9, 5);
    const name = keptTextName('plot.png', 'replaced-file', now);
    const me = { kind: 'human', name: 'mira' } as const;
    keepWholeFile(root, me, { file: plot, name, now });
    fs.writeFileSync(plot, 'the suggested picture');
    updateCheckpointSettings(root, { automaticAfterDays: 0 });
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));
    vi.mocked(renderPdfAsync).mockClear();
    const opened = vi.spyOn(vscode.env, 'openExternal');
    vscodeState.quickPickChoices.push(name);
    vscodeState.prompts.push('Put It Back');
    await vscodeState.commands.get('palimtex.redlineAgainst')!(
      vscode.Uri.file(path.join(root, 'main.tex')),
    );
    const [copy] = opened.mock.calls.map(([uri]) => uri.fsPath);
    opened.mockRestore();
    expect(path.basename(copy!)).toBe('plot.png');
    expect(fs.readFileSync(copy!, 'utf8')).toBe('the person’s picture');
    expect(vscodeState.infos.at(-1)).toMatch(/Put it back to have it as plot\.png again/);
    expect(fs.readFileSync(plot, 'utf8')).toBe('the person’s picture');
    expect(vi.mocked(renderPdfAsync)).not.toHaveBeenCalled();
    fs.rmSync(path.dirname(copy!), { recursive: true, force: true });
  });

  it('lists the checkpoints and stored versions, then Original and Proposed builds (no Redline), then a folder or file', () => {
    const row = { bytes: 1, files: 1, figures: 0, figuresChanged: null };
    const build = (
      buildId: string,
      buildType: 'canonical' | 'proposed' | 'redline',
      at: string,
    ) => ({
      ...row,
      buildId,
      buildType,
      publishedAt: at,
      snapshotId: `SRC-${buildId}`,
      available: true,
    });
    const choices = redlineAgainstChoices({
      rootTex: 'main.tex',
      dailyVersions: [
        { ...row, date: '2026-11-22', savedAt: '', snapshotId: 'SRC-b', available: true },
        { ...row, date: '2026-11-20', savedAt: '', snapshotId: 'SRC-a', available: false },
      ],
      builds: [
        build('BLD-000003', 'redline', '2026-11-30T10:00:00.000Z'),
        build('BLD-000002', 'proposed', '2026-11-29T09:30:00.000Z'),
        build('BLD-000001', 'canonical', '2026-11-28T08:15:00.000Z'),
        { ...build('BLD-000000', 'canonical', '2026-11-27T08:15:00.000Z'), available: false },
      ],
      checkpoints: [
        {
          ...row,
          checkpointId: 'CKP-002',
          name: 'Automatic: as left on 2026-11-26 (back after 8 days)',
          kind: 'automatic',
          createdAt: '2026-12-04T07:45:00.000Z',
          snapshotId: 'SRC-c',
          pdf: 'pending',
          available: true,
        },
        {
          ...row,
          checkpointId: 'CKP-001',
          name: 'Sent to the journal',
          kind: 'manual',
          createdAt: '2026-11-25T16:20:00.000Z',
          snapshotId: 'SRC-d',
          pdf: 'ready',
          available: true,
        },
        {
          ...row,
          checkpointId: 'CKP-000',
          name: 'Text no longer stored',
          kind: 'manual',
          createdAt: '2026-11-24T16:20:00.000Z',
          snapshotId: 'SRC-e',
          pdf: 'missing',
          available: false,
        },
      ],
    });
    expect(choices.map((choice) => [choice.label, choice.description, choice.against])).toEqual([
      [
        'Automatic: as left on 2026-11-26 (back after 8 days)',
        'Automatic checkpoint saved 2026-12-04 07:45 UTC',
        'CKP-002',
      ],
      ['Sent to the journal', 'Checkpoint saved 2026-11-25 16:20 UTC', 'CKP-001'],
      ['2026-11-22', 'Daily text version', '2026-11-22'],
      ['BLD-000002', 'Proposed PDF built 2026-11-29 09:30 UTC', 'BLD-000002'],
      ['BLD-000001', 'Original PDF built 2026-11-28 08:15 UTC', 'BLD-000001'],
      ['Choose folder or file…', 'An earlier copy: its folder or its .tex file', undefined],
    ]);
  });
});

describe('PalimTeX: Export Submission Copy…', () => {
  const journal = {
    ...DEFAULT_SUBMISSION_PROFILE,
    name: 'Journal-C',
    singleTex: false,
    bibliography: 'bib' as const,
    figures: {
      types: ['tif'],
      minDpi: 600,
      color: 'cmyk' as const,
      naming: 'Fig{n}',
      placement: 'separate' as const,
    },
  };
  function twoDocuments(): string {
    const root = makeWorkspace();
    const doc = (body: string) =>
      `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
    fs.writeFileSync(path.join(root, 'main.tex'), doc('Main text.'));
    fs.mkdirSync(path.join(root, 'supp'));
    fs.writeFileSync(path.join(root, 'supp', 'supplement.tex'), doc('Supplement.'));
    initProject(root, { rootTex: 'main.tex' });
    setProjectRoots(root, [
      { path: 'main.tex', role: 'main' },
      { path: 'supp/supplement.tex', role: 'supplement' },
    ]);
    updateCheckpointSettings(root, { automaticAfterDays: 0 });
    return root;
  }
  const report = (root: string): SubmissionReport => ({
    profile: journal,
    rootTex: 'supp/supplement.tex',
    folder: path.join(root, 'submission', 'Journal-C-2026-12-01', 'supplement'),
    mainFile: 'supplement.tex',
    files: ['Fig1.png', 'supplement.bib', 'supplement.tex', 'upload/Fig1.png'],
    figures: [
      {
        n: 1,
        file: 'upload/Fig1.png',
        inTex: 'Fig1.png',
        source: 'supp/curve.png',
        type: 'png',
        vector: false,
        width: 60,
        height: 60,
        dpi: 150,
        color: 'rgb',
        status: 'fail',
        checks: [
          { check: 'type', status: 'fail', required: 'tif', found: 'png' },
          {
            check: 'dpi',
            status: 'fail',
            required: 'at least 600 dpi',
            found: '150 dpi (60 × 60 px)',
          },
          { check: 'color', status: 'fail', required: 'cmyk', found: 'rgb' },
          { check: 'name', status: 'pass', required: 'Fig1.*', found: 'Fig1.png' },
        ],
      },
    ],
    figureSummary: { pass: 0, fail: 1, unknown: 0 },
    otherImages: [],
    unresolvedFigures: [],
    proof: {
      status: 'same',
      original: { pdf: path.join(root, 'rendered_pdfs', 'supplement.pdf') },
      compile: { exitCode: 0, durationMs: 900 },
      pages: { original: 1, copy: 1 },
      extractor: 'pdftotext',
      differingPages: [],
    },
    warnings: [],
  });

  it('asks for the profile and the document, shows progress, then the report with Open Folder', async () => {
    const root = twoDocuments();
    setSubmissionProfiles(root, [DEFAULT_SUBMISSION_PROFILE, journal]);
    vscodeState.workspaceRoot = root;
    vi.mocked(exportSubmission).mockReset();
    vi.mocked(exportSubmission).mockImplementation(async (_root, opts) => {
      opts.onProgress?.({ step: 'proof', pass: 1 });
      return report(root);
    });
    activate(makeContext(root));
    const exportCopy = vscodeState.commands.get('palimtex.exportSubmission')!;

    vscodeState.quickPickChoices.push('Journal-C', 'supp/supplement.tex');
    vscodeState.prompts.push('Open Folder');
    await exportCopy();

    expect(vscodeState.quickPicks[0]!.map((item) => item.label)).toEqual(['default', 'Journal-C']);
    expect(vscodeState.quickPicks[1]!.map((item) => item.label)).toEqual([
      'main.tex',
      'supp/supplement.tex',
    ]);
    expect(vi.mocked(exportSubmission).mock.calls).toEqual([
      [
        root,
        expect.objectContaining({
          profile: 'Journal-C',
          rootTex: 'supp/supplement.tex',
          actor: { kind: 'human', name: expect.any(String) },
          signal: expect.any(AbortSignal),
        }),
      ],
    ]);
    expect(vscodeState.progress).toHaveLength(1);
    expect(vscodeState.progress[0]!.options).toMatchObject({
      title: 'PalimTeX: Exporting supp/supplement.tex for Journal-C',
      cancellable: true,
    });
    expect(vscodeState.progress[0]!.messages.some((m) => m.startsWith('Compiling the copy'))).toBe(
      true,
    );
    const lines = vscodeState.outputLines.join('\n');
    expect(lines).toContain('upload/Fig1.png (in the .tex: Fig1.png, from supp/curve.png): fail');
    expect(lines).toContain('dpi: fail, needs at least 600 dpi, found 150 dpi (60 × 60 px)');
    expect(lines).toContain('Proof: same');
    expect(vscodeState.infos.at(-1)).toBe(
      'PalimTeX: Exported supp/supplement.tex to submission/Journal-C-2026-12-01/supplement. Figures: 1 fail (the venue’s files in upload/). Proof: the copy’s PDF has the Original’s 1 page and words. Details in the PalimTeX output.',
    );
    expect(vscodeState.executedWith.at(-1)).toEqual({
      id: 'revealFileInOS',
      args: [path.join(root, 'submission', 'Journal-C-2026-12-01', 'supplement')],
    });
  });

  it('takes the project and the profile it is given (the Settings page’s Export…), and shows a refusal', async () => {
    const root = twoDocuments();
    setProjectRoots(root, [{ path: 'main.tex', role: 'main' }]);
    vscodeState.workspaceRoot = root;
    vi.mocked(exportSubmission).mockReset();
    vi.mocked(exportSubmission).mockRejectedValue(
      new SubmissionError('ORIGINAL_NOT_BUILT', 'The Original PDF of main.tex could not be built.'),
    );
    activate(makeContext(root));
    await vscodeState.commands.get('palimtex.exportSubmission')!(vscode.Uri.file(root), 'default');
    expect(vscodeState.quickPicks).toEqual([]);
    expect(vi.mocked(exportSubmission).mock.calls[0]![1]).toMatchObject({
      profile: 'default',
      rootTex: 'main.tex',
    });
    expect(vscodeState.errors).toEqual([
      'PalimTeX: Export Submission Copy: The Original PDF of main.tex could not be built.',
    ]);
  });
});
