import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type PdfBuildRecord,
  type PdfBuildType,
  type RenderPdfResult,
  captureSourceSnapshot,
  createComment,
  initProject,
  makeOp,
  planPdfArchiveCleanup,
  proposeRevisions,
  publishPdfBuild,
  readCurrentState,
  rejectRevision,
} from '@palimtex/core';
import type { PdfHostToWebviewMessage, PdfWebviewToHostMessage } from '@palimtex/webview-pdf';
import type { ShadowBuildRunner } from '../src/compile-manager.js';
import { EventLogTailer } from '../src/event-watcher.js';

interface RecordingPanel {
  posted: PdfHostToWebviewMessage[];
  /** How many times the host replaced `webview.options` (each replacement can reset the webview). */
  optionAssignments: () => number;
  options: () => Record<string, unknown>;
  send(msg: PdfWebviewToHostMessage): Promise<void>;
  last<T extends PdfHostToWebviewMessage['type']>(
    type: T,
  ): Extract<PdfHostToWebviewMessage, { type: T }>;
  dispose(): void;
}

const vscodeState = vi.hoisted(() => ({
  panels: [] as RecordingPanel[],
  settings: {} as Record<string, number>,
  warningAnswers: [] as Array<string | undefined>,
  warnings: [] as string[],
  infos: [] as string[],
  errors: [] as string[],
  executed: [] as Array<{ command: string; fsPath?: string }>,
  dictations: 0,
}));

vi.mock('../src/dictation.js', () => ({
  triggerOsDictation: async () => {
    vscodeState.dictations += 1;
    return { ok: true };
  },
}));

vi.mock('vscode', () => {
  const fileUri = (fsPath: string) => ({
    fsPath,
    path: fsPath.replaceAll('\\', '/'),
    scheme: 'file',
    toString: () => `file:///${fsPath.replaceAll('\\', '/')}`,
  });
  const createWebviewPanel = (
    _viewType: string,
    _title: string,
    _show: unknown,
    initialOptions: unknown = {},
  ) => {
    let handler: ((msg: unknown) => Promise<void>) | undefined;
    let onDispose: (() => void) | undefined;
    const posted: PdfHostToWebviewMessage[] = [];
    let options: unknown = initialOptions;
    let optionAssignments = 0;
    const panel = {
      title: '',
      webview: {
        get options() {
          return options;
        },
        set options(next: unknown) {
          optionAssignments += 1;
          options = next;
        },
        html: '',
        cspSource: 'test-source',
        asWebviewUri: (uri: { fsPath: string }) => fileUri(uri.fsPath),
        onDidReceiveMessage: (fn: (msg: unknown) => Promise<void>) => {
          handler = fn;
          return { dispose() {} };
        },
        postMessage: async (msg: PdfHostToWebviewMessage) => {
          posted.push(msg);
          return true;
        },
      },
      onDidDispose: (fn: () => void) => {
        onDispose = fn;
        return { dispose() {} };
      },
      reveal() {},
    };
    vscodeState.panels.push({
      posted,
      optionAssignments: () => optionAssignments,
      options: () => options as Record<string, unknown>,
      send: async (msg) => {
        await handler?.(msg);
      },
      last: (type) => {
        const found = [...posted].reverse().find((msg) => msg.type === type);
        if (!found) throw new Error(`No ${type} message posted`);
        return found as never;
      },
      dispose: () => onDispose?.(),
    });
    return panel;
  };
  return {
    workspace: {
      workspaceFolders: undefined,
      isTrusted: true,
      getConfiguration: () => ({
        get: <T>(_key: string, fallback?: T) => fallback,
        inspect: (key: string) =>
          key in vscodeState.settings ? { globalValue: vscodeState.settings[key] } : undefined,
      }),
    },
    window: {
      createWebviewPanel,
      showWarningMessage: async (message: string) => {
        vscodeState.warnings.push(message);
        return vscodeState.warningAnswers.shift();
      },
      showInformationMessage: async (message: string) => {
        vscodeState.infos.push(message);
        return undefined;
      },
      showErrorMessage: async (message: string) => {
        vscodeState.errors.push(message);
        return undefined;
      },
    },
    commands: {
      executeCommand: async (command: string, uri?: { fsPath: string }) => {
        vscodeState.executed.push({ command, fsPath: uri?.fsPath });
      },
    },
    env: { openExternal: async () => true },
    Uri: {
      file: fileUri,
      joinPath: (base: { fsPath: string }, ...segments: string[]) =>
        fileUri([base.fsPath, ...segments].join('/')),
    },
    ViewColumn: { Active: 1 },
  };
});

import { PalimtexPdfViewManager } from '../src/pdf-view.js';

const tempDirs: string[] = [];
const managers: PalimtexPdfViewManager[] = [];
let buildCounter = 0;

function makeProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pdf-history-'));
  tempDirs.push(root);
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n',
  );
  initProject(root, { rootTex: 'main.tex' });
  return root;
}

function publish(root: string, buildType: PdfBuildType, publishedAt: string): PdfBuildRecord {
  buildCounter += 1;
  const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
  const pdfPath = path.join(root, 'compiled', `build-${buildCounter}.pdf`);
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(
    pdfPath,
    `%PDF-1.4\n% build ${buildCounter}\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
  );
  return publishPdfBuild(
    root,
    { kind: 'system', name: 'test' },
    {
      rootTex: 'main.tex',
      buildType,
      compiledAt: publishedAt,
      publishedAt,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: '.',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      pdfPath,
    },
  );
}

function archivedPdf(root: string, build: PdfBuildRecord): string {
  return path.join(root, ...build.artifacts.pdfRelPath!.split('/'));
}

function resultFor(root: string, build: PdfBuildRecord): RenderPdfResult {
  return {
    ok: true,
    hasWarnings: false,
    compileRoot: root,
    rootTex: 'main.tex',
    mode: build.buildType,
    engine: 'pdflatex',
    outputDir: path.join(root, 'rendered_pdfs'),
    outDir: path.join(root, 'rendered_pdfs'),
    pdfPath: archivedPdf(root, build),
    pdfBuildHash: build.pdfSha256,
    buildId: build.buildId,
    sourceSnapshotId: build.sourceSnapshotId,
    exitCode: 0,
    durationMs: 1,
    logTail: '',
  };
}

function makeManager(root: string, runner: ShadowBuildRunner): PalimtexPdfViewManager {
  const manager = new PalimtexPdfViewManager(
    { extensionUri: vscode.Uri.file(path.join(root, 'ext')) } as unknown as vscode.ExtensionContext,
    {
      ensureInitialized: async () => true,
      resolveAuthor: () => ({ kind: 'human', name: 'tester' }),
      resolveOutputDir: (projectRoot) => path.join(projectRoot, 'palimtex', 'rendered'),
      onStateMutated: () => {},
      revealInDocumentView: async () => {},
      jumpToSourceOffset: async () => {},
    },
  );
  (manager.buildManager as unknown as { runner: ShadowBuildRunner }).runner = runner;
  managers.push(manager);
  return manager;
}

function reasons(root: string, buildId: string): string[] {
  return planPdfArchiveCleanup(root)
    .builds.find((item) => item.buildId === buildId)!
    .reasons.map((reason) => reason.kind);
}

beforeEach(() => {
  vscodeState.panels.length = 0;
  vscodeState.settings = {};
  vscodeState.warningAnswers.length = 0;
  vscodeState.warnings.length = 0;
  vscodeState.infos.length = 0;
  vscodeState.errors.length = 0;
  vscodeState.executed.length = 0;
});

afterEach(() => {
  for (const panel of vscodeState.panels) panel.dispose();
  while (managers.length > 0) managers.pop()!.dispose();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PDF View version history host (Task 5)', () => {
  it('keeps a historical build through background builds and mode switches until Open Latest', async () => {
    const root = makeProject();
    const p1 = publish(root, 'proposed', '2026-11-28T09:00:00.000Z');
    const p2 = publish(root, 'proposed', '2026-11-29T09:00:00.000Z');
    const published: PdfBuildRecord[] = [];
    const manager = makeManager(root, async (_projectRoot, opts) => {
      const build = publish(root, opts.mode ?? 'proposed', new Date().toISOString());
      published.push(build);
      return resultFor(root, build);
    });

    await manager.openRenderedPdf(root, resultFor(root, p2));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    expect(panel.last('pdf.versionState')).toMatchObject({
      enabled: true,
      mode: 'proposed',
      followLatest: true,
      displayedBuildId: p2.buildId,
    });
    expect(panel.last('pdf.versionState').builds.map((build) => build.buildId)).toEqual([
      p2.buildId,
      p1.buildId,
    ]);

    await panel.send({ type: 'pdf.openBuild', buildId: p1.buildId });
    expect(panel.last('pdf.load').pdfUrl).toContain(p1.artifacts.pdfRelPath);
    expect(panel.last('pdf.versionState')).toMatchObject({
      followLatest: false,
      displayedBuildId: p1.buildId,
      status: { buildId: p1.buildId, isLatestForStream: false },
    });
    expect(reasons(root, p1.buildId)).toContain('viewer_lease');

    // A background Proposed rebuild publishes p3 but must not replace the historical view.
    manager.scheduleProposedAutoRefresh(root);
    await vi.waitFor(
      () => expect(panel.last('pdf.versionState').builds[0]?.buildId).toBe(published[0]?.buildId),
      { timeout: 4000 },
    );
    const p3 = published[0]!;
    expect(panel.last('pdf.load').pdfUrl).toContain(p1.artifacts.pdfRelPath);
    expect(panel.last('pdf.versionState')).toMatchObject({
      followLatest: false,
      displayedBuildId: p1.buildId,
    });

    // Other mode streams follow their own latest; coming back restores the historical choice.
    await panel.send({ type: 'pdf.switchMode', mode: 'canonical' });
    expect(panel.last('pdf.versionState')).toMatchObject({ mode: 'canonical', followLatest: true });
    await panel.send({ type: 'pdf.switchMode', mode: 'proposed' });
    expect(panel.last('pdf.load').pdfUrl).toContain(p1.artifacts.pdfRelPath);
    expect(panel.last('pdf.versionState').followLatest).toBe(false);

    await panel.send({ type: 'pdf.openLatest' });
    expect(panel.last('pdf.load').pdfUrl).toContain(p3.artifacts.pdfRelPath);
    expect(panel.last('pdf.versionState')).toMatchObject({
      followLatest: true,
      displayedBuildId: p3.buildId,
    });
    expect(reasons(root, p1.buildId)).not.toContain('viewer_lease');
    expect(vscodeState.errors).toEqual([]);
  });

  it('pins builds, cleans up with confirmation using explicit settings, and reveals the archive', async () => {
    const root = makeProject();
    const c1 = publish(root, 'canonical', '2026-11-27T09:00:00.000Z');
    const c2 = publish(root, 'canonical', '2026-11-28T09:00:00.000Z');
    const c3 = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const c4 = publish(root, 'canonical', '2026-11-30T09:00:00.000Z');
    const manager = makeManager(root, async () => {
      throw new Error('no compile expected');
    });
    await manager.openRenderedPdf(root, resultFor(root, c4));
    const panel = vscodeState.panels[0]!;

    await panel.send({ type: 'pdf.pinBuild', buildId: c1.buildId, pinned: true });
    expect(readCurrentState(root).pdfBuilds.get(c1.buildId)?.pinned).toBe(true);
    expect(
      panel.last('pdf.versionState').builds.find((build) => build.buildId === c1.buildId)?.pinned,
    ).toBe(true);

    vscodeState.settings = { pdfArchiveRecentBuilds: 1, pdfArchiveDailyCanonicalDays: 0 };
    vscodeState.warningAnswers.push(undefined);
    await panel.send({ type: 'pdf.cleanupArchive' });
    expect(vscodeState.warnings[0]).toContain('Remove 2 old archived PDF build(s)');
    expect(readCurrentState(root).pdfBuilds.get(c2.buildId)?.artifactLifecycle).toBe('retained');

    vscodeState.warningAnswers.push('Remove');
    await panel.send({ type: 'pdf.cleanupArchive' });
    const builds = readCurrentState(root).pdfBuilds;
    expect([c1, c2, c3, c4].map((build) => builds.get(build.buildId)?.artifactLifecycle)).toEqual([
      'retained',
      'removed',
      'removed',
      'retained',
    ]);
    const config = JSON.parse(
      fs.readFileSync(path.join(root, 'palimtex', 'config.json'), 'utf8'),
    ) as { retention: unknown };
    expect(config.retention).toEqual({ recentBuilds: 1, dailyCanonicalDays: 0 });
    expect(
      panel
        .last('pdf.versionState')
        .builds.filter((build) => build.availability === 'removed')
        .map((build) => build.buildId),
    ).toEqual([c3.buildId, c2.buildId]);

    await panel.send({ type: 'pdf.openArchiveFolder' });
    expect(vscodeState.executed).toEqual([
      { command: 'revealFileInOS', fsPath: path.join(root, 'palimtex', 'rendered', 'archive') },
    ]);
    expect(vscodeState.errors).toEqual([]);
  });

  it('turns history off for projects without a PalimTeX archive', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pdf-history-plain-'));
    tempDirs.push(root);
    const pdfPath = path.join(root, 'paper.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    const manager = makeManager(root, async () => {
      throw new Error('no compile expected');
    });
    await manager.openRenderedPdf(root, {
      ok: true,
      hasWarnings: false,
      compileRoot: root,
      rootTex: 'paper.tex',
      mode: 'canonical',
      engine: 'pdflatex',
      outputDir: root,
      outDir: root,
      pdfPath,
      pdfBuildHash: 'unarchived',
      exitCode: 0,
      durationMs: 1,
      logTail: '',
    });
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    expect(panel.last('pdf.versionState')).toMatchObject({ enabled: false, builds: [] });
    vscodeState.warningAnswers.push('Remove');
    await panel.send({ type: 'pdf.cleanupArchive' });
    await panel.send({ type: 'pdf.pinBuild', buildId: 'BLD-0001', pinned: true });
    await panel.send({ type: 'pdf.openLatest' });
    expect(fs.existsSync(path.join(root, 'palimtex'))).toBe(false);
    expect(vscodeState.errors).toEqual([]);
  });

  it('offers Redline only while pending changes exist and leaves it when they are gone', async () => {
    const root = makeProject();
    const c1 = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    let builds = 0;
    const manager = makeManager(root, async (_projectRoot, opts) => {
      builds += 1;
      return resultFor(root, publish(root, opts.mode ?? 'proposed', new Date().toISOString()));
    });
    await manager.openRenderedPdf(root, resultFor(root, c1));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    expect(panel.last('pdf.load')).toMatchObject({
      availableModes: ['canonical', 'proposed'],
      redlineDisabledReason: expect.stringMatching(/no pending changes/i),
    });

    // Redline cannot be built without changes.
    await panel.send({ type: 'pdf.switchMode', mode: 'redline' });
    expect(builds).toBe(0);

    const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    const at = text.indexOf('Text.');
    const { revisions } = proposeRevisions(
      root,
      { kind: 'human', name: 'tester' },
      {
        batchName: 'Wording',
        origin: 'manual_suggesting',
        revisions: [
          {
            sourceOps: [makeOp(text, 'main.tex', at, at + 5, 'Words.', 'replace')],
            explanation: 'x',
          },
        ],
      },
    );
    manager.broadcastState(root);
    expect(panel.last('pdf.stateUpdate').availableModes).toEqual([
      'canonical',
      'proposed',
      'redline',
    ]);

    await panel.send({ type: 'pdf.switchMode', mode: 'redline' });
    expect(builds).toBe(1);
    expect(panel.last('pdf.load').mode).toBe('redline');

    rejectRevision(root, { kind: 'human', name: 'tester' }, revisions[0]!.revisionId);
    manager.broadcastState(root);
    await vi.waitFor(() => expect(panel.last('pdf.load').mode).toBe('canonical'));
    await vi.waitFor(() =>
      expect(panel.last('pdf.stateUpdate').nonFatalError).toMatch(/no pending changes/i),
    );
    expect(panel.last('pdf.stateUpdate').availableModes).toEqual(['canonical', 'proposed']);
    expect(vscodeState.errors).toEqual([]);
  });
});

describe('Proposed PDF auto-refresh (P4)', () => {
  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('rebuilds once per suggestion change and never in response to its own builds or comments', async () => {
    const root = makeProject();
    const p1 = publish(root, 'proposed', '2026-11-29T09:00:00.000Z');
    let builds = 0;
    const manager = makeManager(root, async (_projectRoot, opts) => {
      builds += 1;
      return resultFor(root, publish(root, opts.mode ?? 'proposed', new Date().toISOString()));
    });
    await manager.openRenderedPdf(root, resultFor(root, p1));
    // Wired like the extension host: every newly tailed batch of events reaches the manager.
    const tailer = new EventLogTailer(root, (events) =>
      manager.scheduleProposedAutoRefresh(root, events),
    );
    tailer.start();
    try {
      const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
      const at = text.indexOf('Text.');
      proposeRevisions(
        root,
        { kind: 'human', name: 'tester' },
        {
          batchName: 'Wording',
          origin: 'manual_suggesting',
          revisions: [
            {
              sourceOps: [makeOp(text, 'main.tex', at, at + 5, 'Words.', 'replace')],
              explanation: 'x',
            },
          ],
        },
      );
      tailer.poll();
      await vi.waitFor(() => expect(builds).toBe(1), { timeout: 4000 });

      // The build's own pdf.build_reserved/pdf.build_published events must not start another.
      tailer.poll();
      await settle(1500);
      expect(builds).toBe(1);

      createComment(
        root,
        { kind: 'human', name: 'tester' },
        { body: 'Is this clearer?', anchor: { relPath: 'main.tex', from: at, to: at + 5 } },
      );
      tailer.poll();
      await settle(1500);
      expect(builds).toBe(1);
    } finally {
      tailer.dispose();
    }
    expect(vscodeState.errors).toEqual([]);
  }, 15000);

  it('does not reload the panel when the displayed build is shown again', async () => {
    const root = makeProject();
    const p1 = publish(root, 'proposed', '2026-11-29T09:00:00.000Z');
    const manager = makeManager(root, async () => {
      throw new Error('no compile expected');
    });
    await manager.openRenderedPdf(root, resultFor(root, p1));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    const loads = () => panel.posted.filter((msg) => msg.type === 'pdf.load').length;
    const loadsBefore = loads();

    // "Show in PDF" for the build already on screen: no reload, no webview reset.
    await manager.openRenderedPdf(root, resultFor(root, p1));
    expect(loads()).toBe(loadsBefore);
    expect(panel.optionAssignments()).toBe(0);

    // A new build still loads, inside the same resource roots.
    const p2 = publish(root, 'proposed', '2026-11-30T09:00:00.000Z');
    await manager.openRenderedPdf(root, resultFor(root, p2));
    expect(loads()).toBe(loadsBefore + 1);
    expect(panel.last('pdf.load').pdfUrl).toContain(p2.artifacts.pdfRelPath);
    expect(panel.optionAssignments()).toBe(0);
    expect(vscodeState.errors).toEqual([]);
  });

  it('enables find in the PDF panel and opens it from the right-click menu', async () => {
    const root = makeProject();
    const p1 = publish(root, 'proposed', '2026-11-29T09:00:00.000Z');
    const manager = makeManager(root, async () => {
      throw new Error('no compile expected');
    });
    await manager.openRenderedPdf(root, resultFor(root, p1));
    const panel = vscodeState.panels[0]!;
    expect(panel.options()).toMatchObject({ enableFindWidget: true });
    await panel.send({ type: 'pdf.find' });
    expect(vscodeState.executed).toContainEqual({
      command: 'editor.action.webvieweditor.showFind',
      fsPath: undefined,
    });
  });
});

describe('PDF comment records (P13, P14)', () => {
  it('saves the PDF file, nearby text and build with a point comment', async () => {
    const root = makeProject();
    const p1 = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const manager = makeManager(root, async () => {
      throw new Error('no compile expected');
    });
    await manager.openRenderedPdf(root, resultFor(root, p1));
    const panel = vscodeState.panels[0]!;
    await panel.send({
      type: 'pdf.createComment',
      page: 1,
      rects: [{ x: 182.4, y: 245.2, w: 12, h: 12 }],
      isRegionSelection: false,
      isPointSelection: true,
      point: { x: 188.4, y: 251.2 },
      nearbyText: 'Figure 1 legend',
      body: 'The legend overlaps the plot.',
    });
    const [comment] = [...readCurrentState(root).comments.values()];
    expect(comment!.anchor.historical.pdf).toMatchObject({
      pdfRelPath: p1.artifacts.pdfRelPath,
      nearbyText: 'Figure 1 legend',
      buildId: p1.buildId,
      buildAssociation: 'exact',
      isPoint: true,
    });
    expect(comment!.anchor.current.confidence).toBe(0);
    expect(vscodeState.errors).toEqual([]);
  });
});

describe('PDF View review shortcuts (#10, #15)', () => {
  it('starts dictation from the PDF comment box', async () => {
    const root = makeProject();
    const p1 = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const manager = makeManager(root, async () => {
      throw new Error('no compile expected');
    });
    await manager.openRenderedPdf(root, resultFor(root, p1));
    vscodeState.dictations = 0;
    await vscodeState.panels[0]!.send({ type: 'pdf.dictate' });
    expect(vscodeState.dictations).toBe(1);
  });

  it('resolves, deletes, accepts and rejects the listed items in one go', async () => {
    const root = makeProject();
    const p1 = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const manager = makeManager(root, async (_projectRoot, opts) =>
      resultFor(root, publish(root, opts.mode ?? 'proposed', new Date().toISOString())),
    );
    await manager.openRenderedPdf(root, resultFor(root, p1));
    const panel = vscodeState.panels[0]!;
    const human = { kind: 'human' as const, name: 'tester' };
    const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    const at = text.indexOf('Text.');
    const c1 = createComment(root, human, {
      body: 'One',
      anchor: { relPath: 'main.tex', from: at, to: at + 4 },
    });
    const c2 = createComment(root, human, {
      body: 'Two',
      anchor: { relPath: 'main.tex', from: at, to: at + 5 },
    });

    await panel.send({ type: 'pdf.bulk', action: 'resolveComments', ids: [c1.commentId] });
    expect(readCurrentState(root).comments.get(c1.commentId)!.status).toBe('resolved');
    expect(vscodeState.warnings).toEqual([]);

    vscodeState.warningAnswers.push('Delete');
    await panel.send({ type: 'pdf.bulk', action: 'deleteComments', ids: [c2.commentId] });
    expect(vscodeState.warnings[0]).toBe('Delete 1 comment?');
    expect(readCurrentState(root).comments.get(c2.commentId)!.status).toBe('deleted');

    const { revisions } = proposeRevisions(root, human, {
      batchName: 'Wording',
      origin: 'manual_suggesting',
      revisions: [
        {
          sourceOps: [makeOp(text, 'main.tex', at, at + 5, 'Words.', 'replace')],
          explanation: 'x',
        },
      ],
    });
    vscodeState.warningAnswers.push(undefined);
    await panel.send({
      type: 'pdf.bulk',
      action: 'acceptSuggestions',
      ids: [revisions[0]!.revisionId],
    });
    expect(readCurrentState(root).revisions.get(revisions[0]!.revisionId)!.status).toBe('pending');
    vscodeState.warningAnswers.push('Accept');
    await panel.send({
      type: 'pdf.bulk',
      action: 'acceptSuggestions',
      ids: [revisions[0]!.revisionId],
    });
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('Words.');
    expect(vscodeState.errors).toEqual([]);
  });
});
