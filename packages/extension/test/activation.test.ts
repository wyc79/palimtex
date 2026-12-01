import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkUnsavedBuffers, initProject, renderPdfAsync, setProjectRoots } from '@palimtex/core';

const vscodeState = vi.hoisted(() => ({
  workspaceRoot: '',
  prompts: [] as Array<string | undefined>,
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  customEditors: new Map<string, unknown>(),
  customEditorOptions: new Map<string, unknown>(),
  executed: [] as string[],
  changeHandler: undefined as ((event: unknown) => void) | undefined,
  textDocuments: [] as unknown[],
  /** Documents `openTextDocument` can open, by file path (none unless a test adds them). */
  openableDocuments: new Map<string, unknown>(),
}));

// Only rendering is replaced, so a test can see which document a render was asked for.
vi.mock('@palimtex/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@palimtex/core')>()),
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
      vscodeState.changeHandler = handler;
      return disposable();
    },
    onDidSaveTextDocument: () => disposable(),
    onDidCloseTextDocument: () => disposable(),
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
    registerWebviewViewProvider: () => disposable(),
    showInformationMessage: async () => vscodeState.prompts.shift(),
    showWarningMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    showInputBox: async () => undefined,
    showOpenDialog: async () => undefined,
    showTextDocument: async () => undefined,
    withProgress: async (_options: unknown, task: () => Promise<unknown>) => task(),
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  };
  return {
    workspace,
    window,
    commands: {
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        vscodeState.commands.set(id, handler);
        return disposable();
      },
      executeCommand: async (id: string) => {
        vscodeState.executed.push(id);
        return undefined;
      },
    },
    env: { openExternal: async () => true },
    Uri: {
      file: fileUri,
      joinPath: (base: { fsPath: string }, ...segments: string[]) =>
        fileUri([base.fsPath, ...segments].join('/')),
    },
    ViewColumn: { Active: 1 },
    ProgressLocation: { Notification: 15 },
    ConfigurationTarget: { Workspace: 2 },
    Position: class {},
    Range: class {},
    Selection: class {},
  };
});

import { activate } from '../src/extension.js';
import { PalimtexPdfViewManager } from '../src/pdf-view.js';
import { PalimtexSidebarProvider } from '../src/sidebar-provider.js';

const tempDirs: string[] = [];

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

beforeEach(() => {
  vscodeState.workspaceRoot = '';
  vscodeState.prompts.length = 0;
  vscodeState.commands.clear();
  vscodeState.customEditors.clear();
  vscodeState.customEditorOptions.clear();
  vscodeState.executed.length = 0;
  vscodeState.changeHandler = undefined;
  vscodeState.textDocuments.length = 0;
  vscodeState.openableDocuments.clear();
});

afterEach(() => {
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
      onDidDispose: () => ({ dispose() {} }),
    } as unknown as vscode.WebviewView;
    provider.resolveWebviewView(view);

    await receive({ type: 'round.start', name: 'Must not start' });

    expect(gateCalls).toBe(1);
    expect(fs.existsSync(path.join(root, 'palimtex'))).toBe(false);
  });

  it('does not recover an incomplete transaction during an ordinary command', async () => {
    const root = makeWorkspace();
    initProject(root, { historyMode: 'per-user' });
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

  it('tracks nested-project dirty buffers in the nested initialized store', () => {
    const root = makeWorkspace();
    const nested = path.join(root, 'paper');
    fs.mkdirSync(nested);
    const texPath = path.join(nested, 'main.tex');
    fs.writeFileSync(texPath, '\\documentclass{article}\n', 'utf8');
    initProject(nested, { historyMode: 'per-user' });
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
  });

  it('keeps a no-op consolidation command write-free', async () => {
    const root = makeWorkspace();
    vscodeState.workspaceRoot = root;
    activate(makeContext(root));

    await vscodeState.commands.get('palimtex.consolidateStores')?.();

    expect(fs.existsSync(path.join(root, 'palimtex'))).toBe(false);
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
