/**
 * Known failures, replayed the way they were reported: through the VS Code extension host
 * (PDF View, setup) on a project shaped like the one they came from
 * (tests/fixtures/two-doc-paper), each with variations of the original conditions.
 * Catalog: docs/known-failures.md.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vscode from 'vscode';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  describeDamagedLines,
  type Comment,
  type EventActor,
  type PdfBuildRecord,
  type RenderPdfResult,
  acceptBatch,
  type Revision,
  acceptRevisions,
  agentRequestPrompt,
  anchorPdfSelectionToSource,
  answerAgentRequest,
  answerCheck,
  anchorSpan,
  captureSession,
  captureSourceSnapshot,
  checkRevisionsAgainstDisk,
  createComment,
  createCommentQuoting,
  getPdfBuildStatus,
  initProject,
  listKeptTexts,
  listNativePdfNotes,
  MACHINE_DIR_ENV,
  makeOp,
  proposeRevisions,
  publishPdfBuild,
  readCurrentState,
  listDailyTextVersions,
  readEvents,
  recordDailyTextVersions,
  rejectRevision,
  renderPdfAsync,
  replyComment,
  requestAgent,
  resolveSourceOffsetsToPdfBoxes,
  resolveComment,
  setPdfBuildPinned,
  setProjectRoots,
  sha256,
  stageAsset,
  startSession,
  supersedeRevisions,
  transact,
  untrackedPdfRecordOf,
  untrackedPdfVersionPath,
  verifyProject,
  updateCheckpointSettings,
  usualName,
} from '@palimtex/core';
import { idNamePartOf } from '../../core/src/events/ids.js';
import { withoutComputer } from '../../core/src/events/names.js';
import {
  atComputer,
  damageLine,
  filesOfComputers,
  ownFile,
} from '../../core/test/support/history.js';
import { putPdf } from '../../core/test/support/invented-pdfs.js';
import { nth } from '../../core/test/support/numbers.js';
import {
  type PdfCommentDraft,
  type PdfHostToWebviewMessage,
  type PdfOverlayPin,
  describeBuildFailure,
  describeMakeOriginal,
  localTimeLabel,
} from '@palimtex/webview-pdf';
import type { ShadowBuildRunner } from '../src/compile-manager.js';
import { runBulkReview } from '../src/bulk-review.js';
import { asShown } from '../src/shown.js';
import { EventLogTailer } from '../src/event-watcher.js';
import { describeChanges, projectFiles } from '../src/project-updates.js';
import { calmNotice } from '../src/sidebar/calm-list.js';
import { resetVscodeState, vscodeState } from './support/vscode-pdf-host.js';

vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);
/**
 * Files in a synced folder that are not on this computer (KF-D4 v7–v8): a stream from a
 * `stalled-…` file never delivers data, and a synchronous read of one only returns after 3 s
 * (standing in for a read stuck until the cloud delivers); a `cloud-only-…` file fails with
 * ECANCELED, as macOS File Provider placeholders do. Everything else is the real file system.
 */
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { Readable } = await import('node:stream');
  const canceled = () =>
    Object.assign(new Error('ECANCELED: operation canceled, read'), { code: 'ECANCELED' });
  const readFileSync = ((file: fs.PathOrFileDescriptor, options?: unknown) => {
    const name = String(file);
    if (name.includes('cloud-only-')) throw canceled();
    if (name.includes('stalled-'))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    return actual.readFileSync(file, options as Parameters<typeof actual.readFileSync>[1]);
  }) as typeof actual.readFileSync;
  const createReadStream = ((file: string, options?: unknown) => {
    const name = String(file);
    if (name.includes('stalled-')) return new Readable({ read() {} });
    if (name.includes('cloud-only-')) {
      const failing = new Readable({ read() {} });
      setImmediate(() => failing.destroy(canceled()));
      return failing;
    }
    return actual.createReadStream(file, options as Parameters<typeof actual.createReadStream>[1]);
  }) as typeof actual.createReadStream;
  const patched = { readFileSync, createReadStream };
  return { ...actual, ...patched, default: { ...actual, ...patched } };
});
vi.mock(
  '../src/dictation.js',
  async () => (await import('./support/vscode-pdf-host.js')).dictationModule,
);
/**
 * SyncTeX on a build file that does not download (KF-D8): `synctex` given a `stalled-…` file
 * never answers when run asynchronously, and a synchronous run only returns after 3 s.
 */
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const stalled = (command: string, args: unknown) =>
    command === 'synctex' &&
    Array.isArray(args) &&
    args.some((a) => String(a).includes('stalled-'));
  const spawnSync = ((command: string, args?: readonly string[], options?: unknown) => {
    if (!stalled(command, args)) {
      return actual.spawnSync(
        command,
        args ?? [],
        options as Parameters<typeof actual.spawnSync>[2],
      );
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    return { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: 'SIGTERM' };
  }) as typeof actual.spawnSync;
  const spawn = ((command: string, args?: readonly string[], options?: unknown) => {
    if (!stalled(command, args)) {
      return actual.spawn(command, args ?? [], options as Parameters<typeof actual.spawn>[2]);
    }
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      kill: () => {
        setImmediate(() => child.emit('close', null, 'SIGTERM'));
        return true;
      },
    });
    return child;
  }) as unknown as typeof actual.spawn;
  const patched = { spawnSync, spawn };
  return { ...actual, ...patched, default: { ...actual, ...patched } };
});
/** Include graphs built (a graph served again from the same reader is not counted). */
const graphBuilds = vi.hoisted(() => [] as string[]);
vi.mock('../../core/src/project/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/src/project/index.js')>();
  const seen = new WeakSet<object>();
  return {
    ...actual,
    buildTexGraph: (dir: string, rootTex: string, readText?: (file: string) => string) => {
      const graph = actual.buildTexGraph(dir, rootTex, readText);
      if (!seen.has(graph)) {
        seen.add(graph);
        graphBuilds.push(rootTex);
      }
      return graph;
    },
  };
});

import { activate } from '../src/extension.js';
import { resolvePdfOverlaysForState } from '../src/pdf-overlays.js';
import { PalimtexPdfViewManager } from '../src/pdf-view.js';
import { ProjectInitializationGate } from '../src/project-initialization.js';
import type { PalimtexSidebarProvider } from '../src/sidebar-provider.js';
import type { SendDestination, SidebarSnapshot } from '../src/sidebar/protocol.js';
import { DailyTextVersionScheduler } from '../src/text-versions.js';
import { buildSidebarSnapshot, historyOf } from '../src/sidebar/model.js';
import { openSidebar } from './support/sidebar-view.js';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const HUMAN = { kind: 'human' as const, name: 'reviewer' };
const tempDirs: string[] = [];
const managers: PalimtexPdfViewManager[] = [];
const tailers: EventLogTailer[] = [];
const contexts: Array<{ subscriptions: Array<{ dispose(): unknown }> }> = [];

beforeEach(resetVscodeState);
afterEach(() => {
  for (const context of contexts.splice(0)) {
    for (const item of context.subscriptions) item.dispose();
  }
  for (const tailer of tailers.splice(0)) tailer.dispose();
  for (const panel of vscodeState.panels) panel.dispose();
  for (const manager of managers.splice(0)) manager.dispose();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function copyFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-ext-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

function project(): string {
  const dir = copyFixture();
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [
    { path: MAIN, role: 'main' },
    { path: SUPP, role: 'supplement' },
  ]);
  return dir;
}

let builds = 0;
/** Record a build of `buildType` as the render pipeline would (a stand-in PDF). */
function publish(
  dir: string,
  buildType: 'canonical' | 'proposed',
  document: string = MAIN,
): PdfBuildRecord {
  builds += 1;
  const snapshot = captureSourceSnapshot(dir, { rootTex: document });
  const pdfPath = path.join(dir, 'compiled', `build-${builds}.pdf`);
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% build ${builds}\ntrailer\n<<>>\n%%EOF\n`);
  return publishPdfBuild(
    dir,
    { kind: 'system', name: 'test' },
    {
      rootTex: path.posix.basename(document),
      buildType,
      compiledAt: new Date().toISOString(),
      publishedAt: new Date().toISOString(),
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: 'src',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      pdfPath,
    },
  );
}

function resultFor(dir: string, build: PdfBuildRecord): RenderPdfResult {
  return {
    ok: true,
    hasWarnings: false,
    compileRoot: path.join(dir, build.compileRootRelPath ?? '.'),
    rootTex: build.rootTex,
    mode: build.buildType,
    engine: 'pdflatex',
    outputDir: path.join(dir, ...path.posix.dirname(build.artifacts.pdfRelPath!).split('/')),
    outDir: path.join(dir, ...path.posix.dirname(build.artifacts.pdfRelPath!).split('/')),
    pdfPath: path.join(dir, ...build.artifacts.pdfRelPath!.split('/')),
    pdfBuildHash: build.pdfSha256,
    buildId: build.buildId,
    sourceSnapshotId: build.sourceSnapshotId,
    exitCode: 0,
    durationMs: 1,
    logTail: '',
  };
}

function manager(dir: string, runner: ShadowBuildRunner): PalimtexPdfViewManager {
  const m = new PalimtexPdfViewManager(
    { extensionUri: vscode.Uri.file(path.join(dir, 'ext')) } as unknown as vscode.ExtensionContext,
    {
      ensureInitialized: async () => true,
      resolveAuthor: () => HUMAN,
      resolveOutputDir: (root) => path.join(root, 'rendered_pdfs'),
      onStateMutated: () => {},
      revealInDocumentView: async () => {},
      jumpToSourceOffset: async () => {},
    },
  );
  (m.buildManager as unknown as { runner: ShadowBuildRunner }).runner = runner;
  managers.push(m);
  return m;
}

function suggest(dir: string, rel: string, find: string, replacement: string): string {
  const text = fs.readFileSync(path.join(dir, rel), 'utf8');
  const at = text.indexOf(find);
  return proposeRevisions(dir, HUMAN, {
    batchName: find,
    origin: 'manual_suggesting',
    revisions: [
      {
        sourceOps: [makeOp(text, rel, at, at + find.length, replacement, 'replace')],
        explanation: find,
      },
    ],
  }).revisions[0]!.revisionId;
}

/** The last message of a type the sidebar was sent. */
const lastPosted = (posted: Array<{ type: string }>, type: string) =>
  posted.filter((msg) => msg.type === type).at(-1) as Record<string, unknown> | undefined;

function comment(dir: string, rel: string, find: string, annotationKind?: 'highlight'): string {
  const text = fs.readFileSync(path.join(dir, rel), 'utf8');
  const at = text.indexOf(find);
  return createComment(dir, HUMAN, {
    body: annotationKind ? '' : `About: ${find}`,
    ...(annotationKind ? { annotationKind } : {}),
    anchor: { relPath: rel, from: at, to: at + find.length },
  }).commentId;
}
/** Where Send to Agent's list, opened last, says a send can go, the usual one first. */
const destinationsIn = (sidebar: { posted: Array<{ type: string }> }) =>
  (
    lastPosted(sidebar.posted, 'sidebar.sendPanel') as unknown as {
      destinations: SendDestination[];
    }
  ).destinations;

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('KF-P4 "the manuscript.pdf preview keeps reloading and its scroll position jumps"', () => {
  /**
   * A Proposed panel wired to the event tailer exactly like the extension host, with automatic
   * Proposed rebuilds turned on (off by default since KF D8).
   */
  async function openProposed() {
    vscodeState.settings.autoRefreshProposedPdf = true;
    const dir = project();
    const first = publish(dir, 'proposed');
    let rebuilds = 0;
    const m = manager(dir, async () => {
      rebuilds += 1;
      return resultFor(dir, publish(dir, 'proposed'));
    });
    await m.openRenderedPdf(dir, resultFor(dir, first));
    const tailer = new EventLogTailer(dir, (events) => m.scheduleProposedAutoRefresh(dir, events));
    tailer.start();
    tailers.push(tailer);
    return { dir, m, tailer, first, rebuilds: () => rebuilds };
  }

  it("v1: one suggestion rebuilds once, and the rebuild's own events do not start another", async () => {
    const { dir, tailer, rebuilds } = await openProposed();
    suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    tailer.poll();
    await vi.waitFor(() => expect(rebuilds()).toBe(1), { timeout: 4000 });
    tailer.poll();
    await settle(1500);
    expect(rebuilds()).toBe(1);
  }, 15000);

  it.each([
    [
      'v2: adding, resolving and deleting comments',
      (dir: string) => {
        const id = comment(dir, 'src/sections/findings.tex', 'shortened');
        resolveComment(dir, HUMAN, id);
      },
    ],
    [
      'v3: a reading highlight',
      (dir: string) => {
        comment(dir, 'src/sections/introduction.tex', 'station layouts', 'highlight');
      },
    ],
    [
      'v4: pinning the displayed build',
      (dir: string) => {
        const [build] = [...readCurrentState(dir).pdfBuilds.values()];
        setPdfBuildPinned(dir, HUMAN, build!.buildId, true);
      },
    ],
  ])(
    '%s never rebuilds',
    async (_label, act) => {
      const { dir, tailer, rebuilds } = await openProposed();
      act(dir);
      tailer.poll();
      await settle(1500);
      expect(rebuilds()).toBe(0);
    },
    15000,
  );

  it('v5: two quick suggestions rebuild once', async () => {
    const { dir, tailer, rebuilds } = await openProposed();
    suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    tailer.poll();
    suggest(dir, 'src/sections/introduction.tex', 'balance work', 'spread work');
    tailer.poll();
    await vi.waitFor(() => expect(rebuilds()).toBe(1), { timeout: 4000 });
    await settle(1500);
    expect(rebuilds()).toBe(1);
  }, 15000);

  it('v6: rejecting a suggestion rebuilds once', async () => {
    const { dir, tailer, rebuilds } = await openProposed();
    const id = suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    tailer.poll();
    await vi.waitFor(() => expect(rebuilds()).toBe(1), { timeout: 4000 });
    rejectRevision(dir, HUMAN, id);
    tailer.poll();
    await vi.waitFor(() => expect(rebuilds()).toBe(2), { timeout: 4000 });
    await settle(1500);
    expect(rebuilds()).toBe(2);
  }, 20000);

  it('v7: "Show in PDF" on the PDF already on screen never reloads it', async () => {
    const { dir, m, first } = await openProposed();
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    const loads = () => panel.posted.filter((msg) => msg.type === 'pdf.load').length;
    const before = loads();
    for (let i = 0; i < 3; i += 1) await m.openRenderedPdf(dir, resultFor(dir, first));
    expect(loads()).toBe(before);
    expect(panel.optionAssignments()).toBe(0);
  });
});

/** Open a PDF from the Explorer (the PDF View custom editor). */
async function openFromExplorer(dir: string, rel: string) {
  const m = manager(dir, async () => {
    throw new Error('no compile expected');
  });
  vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
  const panel = (
    vscode.window as unknown as {
      createWebviewPanel: (...args: unknown[]) => vscode.WebviewPanel;
    }
  ).createWebviewPanel('palimtex.pdfView', rel, {}, {});
  await m.resolveCustomEditor(m.openCustomDocument(vscode.Uri.file(path.join(dir, rel))), panel);
  return vscodeState.panels.at(-1)!;
}

describe('KF-P12–P14 "C-013 was saved as a 12×12 point / no selected text / no file name"', () => {
  const lastComment = (dir: string) => [...readCurrentState(dir).comments.values()].at(-1)!;

  // Since #11, a PDF PalimTeX did not build keeps its comments in the PDF file itself.
  async function exportedPdf(dir: string): Promise<string> {
    const { PDFDocument, StandardFonts } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 2; i += 1) {
      doc
        .addPage([612, 792])
        .drawText(`Page ${i + 1} of an exported appendix.`, { x: 72, y: 700, size: 10, font });
    }
    fs.mkdirSync(path.join(dir, 'exports'), { recursive: true });
    const file = path.join(dir, 'exports', 'appendix.pdf');
    fs.writeFileSync(file, await doc.save());
    return file;
  }

  it('v1: a point on a PDF PalimTeX did not build is saved in that PDF with its nearby text', async () => {
    const dir = project();
    const pdf = await exportedPdf(dir);
    const panel = await openFromExplorer(dir, 'exports/appendix.pdf');
    await panel.send({ type: 'pdf.ready' });
    await panel.send({
      type: 'pdf.createComment',
      page: 2,
      rects: [{ x: 180, y: 240, w: 12, h: 12 }],
      isRegionSelection: false,
      isPointSelection: true,
      point: { x: 186, y: 246 },
      nearbyText: 'Figure 2. Error rate by shift.',
      body: 'Axis labels are too small.',
    });
    const { notes } = await listNativePdfNotes(pdf);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      page: 2,
      kind: 'note',
      contents: 'Axis labels are too small.',
      quote: 'Figure 2. Error rate by shift.',
    });
    expect([...readCurrentState(dir).comments.values()]).toEqual([]);
  });

  it('v2: a box drawn over a figure is saved as a box with its size, not a point', async () => {
    const dir = project();
    const pdf = await exportedPdf(dir);
    const panel = await openFromExplorer(dir, 'exports/appendix.pdf');
    await panel.send({ type: 'pdf.ready' });
    await panel.send({
      type: 'pdf.createComment',
      page: 1,
      rects: [{ x: 150, y: 170, w: 300, h: 200 }],
      isRegionSelection: true,
      nearbyText: 'Figure 1. Assembly time per station.',
      body: 'Regenerate this figure.',
    });
    const { notes } = await listNativePdfNotes(pdf);
    expect(notes[0]).toMatchObject({ kind: 'highlight' });
    expect(notes[0]!.rects[0]).toMatchObject({ x: 150, y: 170, w: 300, h: 200 });
  });

  it("v3: the render folder's latest copy opened from the Explorer is matched to its build", async () => {
    const dir = project();
    const build = publish(dir, 'canonical');
    const latest = path.join(dir, 'rendered_pdfs', 'article.pdf');
    fs.mkdirSync(path.dirname(latest), { recursive: true });
    fs.copyFileSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')), latest);
    const panel = await openFromExplorer(dir, 'rendered_pdfs/article.pdf');
    await panel.send({
      type: 'pdf.createComment',
      page: 1,
      rects: [{ x: 72, y: 300, w: 300, h: 12 }],
      selectedText: 'The second layout shortened the slowest station',
      isRegionSelection: false,
      body: 'Say by how much.',
    });
    expect(lastComment(dir).anchor.historical.pdf).toMatchObject({
      pdfRelPath: 'rendered_pdfs/article.pdf',
      pdfBuildHash: sha256(fs.readFileSync(latest)),
      buildId: build.buildId,
      buildAssociation: 'hash_unique',
      selectedText: 'The second layout shortened the slowest station',
    });
  });
});

describe('KF-#15 "a button to approve all / delete all comments and suggestions"', () => {
  // The buttons are the review sidebar's since D5 (PDF View) and D6 (Document View).
  const open = async (dir: string) => openSidebar(dir, HUMAN);

  it('v1: Resolve all skips comments that are already resolved or are highlights', async () => {
    const dir = project();
    const sidebar = await open(dir);
    const open1 = comment(dir, 'src/sections/findings.tex', 'shortened');
    const done = comment(dir, 'src/sections/findings.tex', 'Error rates');
    resolveComment(dir, HUMAN, done);
    const highlight = comment(dir, 'src/sections/introduction.tex', 'station layouts', 'highlight');
    await sidebar.send({
      type: 'bulk',
      action: 'resolveComments',
      ids: [open1, done, highlight],
    });
    const comments = readCurrentState(dir).comments;
    expect([comments.get(open1)!.status, comments.get(highlight)!.status]).toEqual([
      'resolved',
      'open',
    ]);
    expect(vscodeState.warnings).toEqual([]);
  });

  it('v2: cancelling Delete all changes nothing', async () => {
    const dir = project();
    const sidebar = await open(dir);
    const id = comment(dir, 'src/sections/findings.tex', 'shortened');
    vscodeState.warningAnswers.push(undefined);
    await sidebar.send({ type: 'bulk', action: 'deleteComments', ids: [id] });
    expect(readCurrentState(dir).comments.get(id)!.status).toBe('open');
  });

  it('v3: Accept all accepts only what is still pending, across both documents', async () => {
    const dir = project();
    const sidebar = await open(dir);
    const inMain = suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    const inSupp = suggest(dir, SUPP, 'Error rate by shift.', 'Errors by shift.');
    const rejected = suggest(dir, 'src/sections/introduction.tex', 'balance work', 'spread work');
    rejectRevision(dir, HUMAN, rejected);
    vscodeState.warningAnswers.push('Accept');
    await sidebar.send({
      type: 'bulk',
      action: 'acceptSuggestions',
      ids: [inMain, inSupp, rejected],
    });
    expect(vscodeState.warnings).toEqual(['Accept 2 suggestions?']);
    expect(fs.readFileSync(path.join(dir, 'src/sections/findings.tex'), 'utf8')).toContain(
      'layout cut the',
    );
    expect(fs.readFileSync(path.join(dir, SUPP), 'utf8')).toContain('Errors by shift.');
    expect(fs.readFileSync(path.join(dir, 'src/sections/introduction.tex'), 'utf8')).toContain(
      'balance work',
    );
  });

  it('v4: after Reject all, Accept all has nothing to do and asks nothing', async () => {
    const dir = project();
    const sidebar = await open(dir);
    const id = suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    vscodeState.warningAnswers.push('Reject');
    await sidebar.send({ type: 'bulk', action: 'rejectSuggestions', ids: [id] });
    await sidebar.send({ type: 'bulk', action: 'acceptSuggestions', ids: [id] });
    expect(vscodeState.warnings).toEqual(['Reject 1 suggestion?']);
    expect(readCurrentState(dir).revisions.get(id)!.status).toBe('rejected');
  });
});

describe('KF-P5/#9 "when initializing: ask which .tex files are main and which are supplementary"', () => {
  it('v1: a two-document folder asks once, with the backup copy marked to ignore', async () => {
    const dir = copyFixture();
    const asked: string[][] = [];
    const gate = new ProjectInitializationGate(async (_root, candidates) => {
      asked.push(candidates.map((c) => `${c.path}:${c.suggestedRole}`));
      return [
        { path: MAIN, role: 'main' },
        { path: SUPP, role: 'supplement' },
      ];
    });
    expect(await gate.ensure(dir, async () => 'initialize')).toBe(true);
    expect(asked).toEqual([
      [`${MAIN}:main`, 'src/backup_old/article_old.tex:ignore', `${SUPP}:supplement`],
    ]);
    const config = JSON.parse(
      fs.readFileSync(path.join(dir, 'palimtex', 'config.json'), 'utf8'),
    ) as {
      rootTex: string;
      roots: unknown[];
    };
    expect(config.rootTex).toBe(MAIN);
    expect(config.roots).toHaveLength(2);
  });

  it('v2: cancelling the question sets nothing up', async () => {
    const dir = copyFixture();
    const gate = new ProjectInitializationGate(async () => undefined);
    expect(await gate.ensure(dir, async () => 'initialize')).toBe(false);
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
  });

  it('v3: a single document in a subfolder needs no question', async () => {
    const dir = copyFixture();
    fs.rmSync(path.join(dir, SUPP));
    let asked = 0;
    const gate = new ProjectInitializationGate(async () => {
      asked += 1;
      return undefined;
    });
    expect(await gate.ensure(dir, async () => 'initialize')).toBe(true);
    expect(asked).toBe(0);
    expect(
      (
        JSON.parse(fs.readFileSync(path.join(dir, 'palimtex', 'config.json'), 'utf8')) as {
          rootTex: string;
        }
      ).rootTex,
    ).toBe(MAIN);
  });

  it('v4: a folder without any document fails clearly and leaves nothing behind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-empty-'));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'no LaTeX here\n');
    const gate = new ProjectInitializationGate(async () => undefined);
    await expect(gate.ensure(dir, async () => 'initialize')).rejects.toThrow(/No root \.tex/);
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
  });
});

describe('KF-D1 "Reject all skips conflicting suggestions and those on non-.tex files, so it can\'t clear a whole stale batch"', () => {
  // Reject all and Accept all are the review sidebar's buttons since D5 and D6.
  const open = async (dir: string) => openSidebar(dir, HUMAN);
  /** One batch with a suggestion per [file, find, replacement]. */
  function batch(dir: string, name: string, items: Array<[string, string, string]>) {
    const proposed = proposeRevisions(dir, HUMAN, {
      batchName: name,
      origin: 'agent_structured',
      revisions: items.map(([rel, find, replacement]) => {
        const text = fs.readFileSync(path.join(dir, rel), 'utf8');
        const at = text.indexOf(find);
        return {
          sourceOps: [makeOp(text, rel, at, at + find.length, replacement, 'replace')],
          explanation: find,
        };
      }),
    });
    return { batchId: proposed.batch.batchId, ids: proposed.revisions.map((r) => r.revisionId) };
  }
  /** A suggestion's text edited on disk, and found so: it conflicts. */
  function markConflicting(dir: string, revisionId: string) {
    const [op] = readCurrentState(dir).revisions.get(revisionId)!.sourceOps;
    const file = path.join(dir, op!.relPath);
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, `${text.slice(0, op!.from)}Edited by hand.${text.slice(op!.to)}`);
    checkRevisionsAgainstDisk(dir, { relPaths: [op!.relPath] });
    expect(readCurrentState(dir).revisions.get(revisionId)?.status).toBe('conflicting');
  }
  const FINDINGS = 'src/sections/findings.tex';

  it('v1: Reject all clears the whole stale batch, including its conflicting suggestion and its .bib change', async () => {
    const dir = project();
    const sidebar = await open(dir);
    const {
      batchId,
      ids: [tex, stale, bib],
    } = batch(dir, 'Stale batch', [
      [FINDINGS, 'shortened', 'cut'],
      [SUPP, 'Error rate by shift.', 'Errors by shift.'],
      ['src/refs.bib', 'Balancing Assembly Lines', 'Balancing Assembly Lines Revisited'],
    ]);
    markConflicting(dir, stale!);
    vscodeState.warningAnswers.push('Reject');
    // The list shows only the .tex suggestions; the rest of the batch comes along.
    await sidebar.send({ type: 'bulk', action: 'rejectSuggestions', ids: [tex!, stale!] });
    const state = readCurrentState(dir);
    expect([tex, stale, bib].map((id) => state.revisions.get(id!)!.status)).toEqual([
      'rejected',
      'rejected',
      'rejected',
    ]);
    expect(state.batches.get(batchId)!.status).toBe('settled');
    expect(vscodeState.warnings).toEqual(['Reject 3 suggestions?']);
    expect(vscodeState.warningDetails[0]).toContain('src/refs.bib');
  });

  it('v2: Reject all leaves batches the view does not list alone', async () => {
    const dir = project();
    const sidebar = await open(dir);
    const listed = batch(dir, 'Listed', [[FINDINGS, 'shortened', 'cut']]);
    const other = batch(dir, 'Other', [[SUPP, 'Timing settings.', 'Timing parameters.']]);
    vscodeState.warningAnswers.push('Reject');
    await sidebar.send({ type: 'bulk', action: 'rejectSuggestions', ids: listed.ids });
    const state = readCurrentState(dir);
    expect(state.revisions.get(listed.ids[0]!)!.status).toBe('rejected');
    expect(state.revisions.get(other.ids[0]!)!.status).toBe('pending');
  });

  it('v3: Accept all accepts what is still pending and says it skipped the conflicting one', async () => {
    const dir = project();
    const sidebar = await open(dir);
    const {
      ids: [ok, stale],
    } = batch(dir, 'Mixed', [
      [FINDINGS, 'shortened', 'cut'],
      [SUPP, 'Error rate by shift.', 'Errors by shift.'],
    ]);
    markConflicting(dir, stale!);
    vscodeState.warningAnswers.push('Accept');
    await sidebar.send({ type: 'bulk', action: 'acceptSuggestions', ids: [ok!, stale!] });
    expect(vscodeState.warnings).toEqual(['Accept 1 suggestion?']);
    expect(vscodeState.warningDetails[0]).toMatch(/1 conflicting suggestion/);
    const state = readCurrentState(dir);
    expect(state.revisions.get(ok!)!.status).toBe('accepted');
    expect(state.revisions.get(stale!)!.status).toBe('conflicting');
  });
});

describe('KF-D163 Accept all accepts nothing when one suggestion of a group is out of date', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const AGENT = { kind: 'agent' as const, name: 'review-agent' };
  interface Change {
    find: string;
    instead: string;
    group?: string;
    after?: string;
    file?: string;
  }
  /** An agent's suggestions, or somebody else's, one after the other; the numbers of all. */
  function suggested(dir: string, changes: Change[], by: EventActor = AGENT): string[] {
    return changes.reduce<string[]>((ids, { find, instead, group, after, file = FINDINGS }) => {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      const at = text.indexOf(find);
      const before = changes.findIndex((one) => one.find === after);
      const { revisions } = proposeRevisions(dir, by, {
        batchName: find,
        revisions: [
          {
            sourceOps: [makeOp(text, file, at, at + find.length, instead, 'replace')],
            explanation: find,
            ...(group ? { groupId: group } : {}),
            ...(after ? { dependsOnRevisionIds: [ids[before]!] } : {}),
          },
        ],
      });
      return [...ids, revisions[0]!.revisionId];
    }, []);
  }
  /** The person changes these words in the file themselves: a suggestion on them is out of date. */
  function change(dir: string, words: string, instead: string, relPath = FINDINGS) {
    const file = path.join(dir, relPath);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(words, instead));
  }
  const textOf = (dir: string, relPath = FINDINGS) =>
    fs.readFileSync(path.join(dir, relPath), 'utf8');
  const statuses = (dir: string, ids: string[]) =>
    ids.map((id) => readCurrentState(dir).revisions.get(id)!.status);
  const acceptAll = async (dir: string, ids: string[]) => {
    vscodeState.warningAnswers.push('Accept');
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'bulk', action: 'acceptSuggestions', ids });
    return sidebar;
  };
  const CUT = { find: 'shortened', instead: 'cut' };
  const GROUP = [
    { find: 'second layout', instead: 'later layout', group: 'layouts' },
    { find: 'slowest station', instead: 'longest station', group: 'layouts' },
    { find: 'Error rates', instead: 'Error counts', group: 'layouts' },
  ];
  const REJECT_IT = '1 conflicting suggestion is skipped: reject it or suggest the change again.';

  it('original: the group is left out, the question says so, and everything else is accepted', async () => {
    const dir = project();
    const ids = suggested(dir, [...GROUP, CUT]);
    change(dir, 'slowest station', 'station on the left');
    const sidebar = await acceptAll(dir, ids);
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeUndefined();
    expect(vscodeState.warnings).toEqual(['Accept 1 suggestion?']);
    expect(vscodeState.warningDetails[0]).toContain(
      `${REJECT_IT} 2 suggestions that can only be accepted together with it are left out too.`,
    );
    expect(statuses(dir, ids)).toEqual(['pending', 'conflicting', 'pending', 'accepted']);
    expect(textOf(dir)).toContain('second layout');
    expect(textOf(dir)).not.toContain('shortened');
  });

  it('v1: so are those made one on top of another, when one of them is out of date', async () => {
    const dir = project();
    const ids = suggested(dir, [
      { find: 'second layout', instead: 'later layout' },
      { find: 'slowest station', instead: 'longest station', after: 'second layout' },
      { find: 'Error rates', instead: 'Error counts', after: 'slowest station' },
      { find: 'Error rate by shift.', instead: 'Errors by shift.', file: SUPP },
    ]);
    change(dir, 'slowest station', 'station on the left');
    const before = textOf(dir);
    await acceptAll(dir, ids);
    expect(vscodeState.warnings).toEqual(['Accept 1 suggestion?']);
    // Whether it fits is not known before the first is in the file: it is asked of the text then.
    expect(vscodeState.warningDetails[0]).toContain(
      '2 suggestions made one on top of another do not fit the text as it is now and are skipped: decide on them one by one, on their cards. 1 suggestion that can only be accepted together with one of them is left out too.',
    );
    expect(statuses(dir, ids)).toEqual(['pending', 'pending', 'pending', 'accepted']);
    expect(textOf(dir)).toBe(before);
  });

  /** The steps of a staged copy, each captured on top of the one before. */
  function steps(dir: string, ...changes: Array<[words: string, instead: string]>): string[] {
    const { session, stagingDir } = startSession(dir, AGENT);
    return changes.map(([words, instead]) => {
      const staged = path.join(stagingDir, FINDINGS);
      fs.writeFileSync(staged, fs.readFileSync(staged, 'utf8').replace(words, instead));
      const captured = captureSession(dir, AGENT, session.sessionId, { incremental: true });
      return captured.revisions[0]!.revisionId;
    });
  }

  it('v7: a longer or shorter change higher up, listed before the steps of a staged copy, goes in with them', async () => {
    for (const instead of ['The second and by far the better', 'A']) {
      const dir = project();
      const above = suggested(dir, [{ find: 'The second', instead }], HUMAN);
      const [first, second] = [
        ['slowest station', 'longest station'],
        ['Error rates by shift', 'Counts'],
      ] as const;
      const ids = [...above, ...steps(dir, [...first], [...second])];
      vscodeState.warnings.length = 0;
      const sidebar = await acceptAll(dir, ids);
      expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeUndefined();
      expect(vscodeState.warnings).toEqual(['Accept 3 suggestions?']);
      expect(statuses(dir, ids)).toEqual(['accepted', 'accepted', 'accepted']);
      expect(textOf(dir)).toContain(`${instead} layout shortened the longest station`);
      expect(textOf(dir)).toContain('Counts are reported');
    }
  });

  it('v8: two that wait on the same words are left to the person, and the rest goes in', async () => {
    const dir = project();
    const ids = suggested(dir, [{ find: 'slowest station', instead: 'longest station' }, CUT]);
    const [other] = suggested(dir, [{ find: 'slowest', instead: 'last' }], HUMAN);
    const sidebar = await acceptAll(dir, [...ids, other!]);
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeUndefined();
    expect(vscodeState.warnings).toEqual(['Accept 1 suggestion?']);
    expect(vscodeState.warningDetails[0]).toContain(
      `2 suggestions change the same words and are skipped: ${asShown(dir, ids[0]!)} and ${asShown(dir, other!)}. Choose between them on their cards.`,
    );
    expect(statuses(dir, [...ids, other!])).toEqual(['pending', 'accepted', 'pending']);
  });

  it('v9: what the question says is what is done: one of a group that the list does not show is named', async () => {
    const dir = project();
    const ids = suggested(dir, [
      { find: 'second layout', instead: 'later layout', group: 'both' },
      { find: 'Error rate by shift.', instead: 'Errors by shift.', group: 'both', file: SUPP },
    ]);
    await acceptAll(dir, [ids[0]!]);
    expect(vscodeState.warnings).toEqual(['Accept 1 suggestion?']);
    expect(vscodeState.warningDetails[0]).toContain(
      `This includes 1 more suggestion that can only be accepted together with them: ${SUPP} (1).`,
    );
    expect(statuses(dir, ids)).toEqual(['accepted', 'accepted']);
  });

  it('v10: text put in while the question is open: nothing goes in half, and it is said in words', async () => {
    const dir = project();
    const ids = steps(
      dir,
      ['second layout', 'later layout'],
      ['slowest station', 'longest station'],
    );
    const before = 'A sentence came in first. The second layout';
    await expect(
      runBulkReview(dir, HUMAN, { action: 'acceptSuggestions', ids }, async (message) => {
        expect(message).toBe('Accept 2 suggestions?');
        change(dir, 'The second layout', before);
        return true;
      }),
    ).rejects.toThrow(/^The text was changed while you were asked, so nothing was accepted\./);
    expect(statuses(dir, ids)).toEqual(['pending', 'pending']);
    expect(textOf(dir)).toContain(`${before} shortened the slowest station`);
  });

  it('v6: so are the steps of a staged copy when text came in above them, and none of them is lost', async () => {
    const dir = project();
    const [other] = suggested(dir, [
      { find: 'Error rate by shift.', instead: 'Errors by shift.', file: SUPP },
    ]);
    const chain = steps(
      dir,
      ['second layout', 'later layout'],
      ['slowest station', 'longest station'],
    );
    change(dir, 'The second layout', 'A sentence came in first. The second layout');
    await acceptAll(dir, [...chain, other!]);
    expect(vscodeState.warnings).toEqual(['Accept 1 suggestion?']);
    expect(vscodeState.warningDetails[0]).toContain('2 suggestions made one on top of another');
    // Accepted without the second, the first could take away the words that one is found by.
    expect(statuses(dir, [...chain, other!])).toEqual(['pending', 'pending', 'accepted']);
    expect(textOf(dir)).toContain('first. The second layout shortened the slowest station');
  });

  it('v2: also when the list does not show the one out of date, as with one document chosen', async () => {
    const dir = project();
    const ids = suggested(dir, [
      { find: 'second layout', instead: 'later layout', group: 'both' },
      { find: 'Error rate by shift.', instead: 'Errors by shift.', group: 'both', file: SUPP },
      CUT,
    ]);
    change(dir, 'Error rate by shift.', 'Mistakes by shift.', SUPP);
    // The page has not heard of the change yet either.
    const sidebar = await acceptAll(dir, [ids[0]!, ids[2]!]);
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeUndefined();
    expect(vscodeState.warningDetails[0]).toContain(
      `${REJECT_IT} 1 suggestion that can only be accepted together with it is left out too.`,
    );
    expect(statuses(dir, ids)).toEqual(['pending', 'conflicting', 'accepted']);
  });

  it('v3: with nothing else to accept it is said why, and nobody is asked', async () => {
    const dir = project();
    const ids = suggested(dir, GROUP);
    change(dir, 'slowest station', 'station on the left');
    const before = textOf(dir);
    const sidebar = await acceptAll(dir, ids);
    expect(vscodeState.warnings).toEqual([]);
    expect(lastPosted(sidebar.posted, 'sidebar.error')?.message).toBe(
      `Nothing here can be accepted now. ${REJECT_IT} 2 suggestions that can only be accepted together with it are left out too.`,
    );
    expect(textOf(dir)).toBe(before);
  });

  it('v4: one of the group whose words are in the file already holds nobody back', async () => {
    const dir = project();
    const ids = suggested(dir, [...GROUP, CUT]);
    change(dir, 'slowest station', 'longest station');
    await acceptAll(dir, ids);
    expect(vscodeState.warnings).toEqual(['Accept 3 suggestions?']);
    expect(vscodeState.warningDetails[0]).toContain('1 suggestion already in the file is skipped');
    expect(vscodeState.warningDetails[0]).not.toContain('left out');
    expect(statuses(dir, ids)).toEqual(['accepted', 'already_applied', 'accepted', 'accepted']);
  });

  const LAYOUT = 'src/figures/main/diagram.png';
  const CURVE = 'src/figures/supp/curve_a.png';
  /** Another picture suggested for one of the paper's; `isOld`: by 0.1, which did not note over which. */
  function picture(
    dir: string,
    relPath: string,
    bytes: string,
    { by = AGENT, group, isOld }: { by?: EventActor; group?: string; isOld?: true } = {},
  ): string {
    const drawn = path.join(dir, 'drawn.png');
    fs.writeFileSync(drawn, bytes);
    const { replacesSha256, ...op } = stageAsset(dir, drawn, relPath, 'replace_asset');
    fs.rmSync(drawn);
    const { revisions } = proposeRevisions(dir, by, {
      revisions: [
        {
          assetOps: [{ ...op, ...(isOld ? {} : { replacesSha256 }) }],
          explanation: 'Larger labels',
          ...(group ? { groupId: group } : {}),
        },
      ],
    });
    return revisions[0]!.revisionId;
  }
  const put = (dir: string, relPath: string, bytes: string) =>
    fs.writeFileSync(path.join(dir, relPath), bytes);
  /** Every file of the folder with what it holds: the paper, the history, staged copies, kept texts. */
  const everything = (dir: string) =>
    Object.fromEntries(
      (fs.readdirSync(dir, { recursive: true }) as string[])
        .filter((name) => fs.statSync(path.join(dir, name)).isFile())
        .map((name) => [name, sha256(fs.readFileSync(path.join(dir, name)))]),
    );
  /** What the question says when it is answered No, which must leave everything as it was. */
  async function askedInVain(dir: string, ids: string[]): Promise<string> {
    const before = everything(dir);
    let said = '';
    await runBulkReview(dir, HUMAN, { action: 'acceptSuggestions', ids }, async (...words) => {
      said = words.join(' ');
      return false;
    });
    expect(everything(dir)).toEqual(before);
    return said;
  }

  it('v13: a picture changed since is left out with its group, the rest goes in, and nothing is kept for it', async () => {
    const dir = project();
    const ids = [
      ...suggested(dir, [CUT, { ...GROUP[0]!, group: 'drawn' }]),
      picture(dir, LAYOUT, 'by the agent', { group: 'drawn' }),
      picture(dir, CURVE, 'by the agent too'),
    ];
    put(dir, LAYOUT, 'by the person');
    await askedInVain(dir, ids);
    const sidebar = await acceptAll(dir, ids);
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeUndefined();
    expect(vscodeState.warnings).toEqual(['Accept 2 suggestions?']);
    expect(vscodeState.warningDetails[0]).toContain(
      `1 suggestion is skipped, as ${LAYOUT} was changed after it was suggested: decide on it on its card. 1 suggestion that can only be accepted together with it is left out too.`,
    );
    expect(statuses(dir, ids)).toEqual(['accepted', 'pending', 'pending', 'accepted']);
    expect([textOf(dir, LAYOUT), textOf(dir, CURVE)]).toEqual([
      'by the person',
      'by the agent too',
    ]);
    expect(listKeptTexts(dir)).toEqual([]);

    // With nothing else to accept nobody is asked, and its card says from then on what it is about.
    await acceptAll(dir, ids);
    expect(vscodeState.warnings).toHaveLength(1);
    const again = openSidebar(dir, HUMAN);
    await again.send({ type: 'bulk', action: 'acceptSuggestions', ids: [ids[2]!] });
    expect(lastPosted(again.posted, 'sidebar.error')?.message).toBe(
      `Nothing here can be accepted now. 1 suggestion is skipped, as ${LAYOUT} was changed after it was suggested: decide on it on its card.`,
    );
    const card = () =>
      again.posted
        .filter((msg) => msg.type === 'sidebar.snapshot')
        .at(-1)
        ?.snapshot.pendingBatches.flatMap((batch) => batch.revisions)
        .find(({ revisionId }) => revisionId === ids[2]);
    await vi.waitFor(() => expect(card()?.changedFiles).toMatchObject([{ relPath: LAYOUT }]));
  });

  it('v14: what changes a locked file is left out, also behind a link, and the rest goes in', async () => {
    const dir = project();
    const linked = 'src/sections/linked.tex';
    fs.symlinkSync('findings.tex', path.join(dir, linked));
    const ids = [
      ...suggested(dir, [
        { ...CUT, file: linked },
        { find: 'Error rate by shift.', instead: 'Errors by shift.', file: SUPP },
      ]),
      picture(dir, LAYOUT, 'by the agent'),
    ];
    for (const relPath of [FINDINGS, LAYOUT]) fs.chmodSync(path.join(dir, relPath), 0o444);
    const before = textOf(dir);
    await askedInVain(dir, ids);
    const sidebar = await acceptAll(dir, ids);
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeUndefined();
    expect(vscodeState.warnings).toEqual(['Accept 1 suggestion?']);
    expect(vscodeState.warningDetails[0]).toContain(
      `2 suggestions are skipped, as ${linked} and ${LAYOUT} are locked and cannot be changed: allow changes to the files, then accept them.`,
    );
    expect(statuses(dir, ids)).toEqual(['pending', 'accepted', 'pending']);
    expect(textOf(dir)).toBe(before);
    fs.chmodSync(path.join(dir, FINDINGS), 0o644);
    await acceptAll(dir, ids);
    expect(statuses(dir, ids)).toEqual(['accepted', 'accepted', 'pending']);
  });

  it('v15: of one file under two names the changes under its own name go in, the others are left for afterwards', async () => {
    const linked = 'src/sections/linked.tex';
    const paper = () => {
      const dir = project();
      fs.symlinkSync('findings.tex', path.join(dir, linked));
      return dir;
    };
    const dir = paper();
    const ids = suggested(dir, [
      { find: 'slowest station', instead: 'longest station', file: linked },
      CUT,
      { find: 'Error rate by shift.', instead: 'Errors by shift.', file: SUPP },
    ]);
    await askedInVain(dir, ids);
    const sidebar = await acceptAll(dir, ids);
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeUndefined();
    expect(vscodeState.warnings).toEqual(['Accept 2 suggestions?']);
    expect(vscodeState.warningDetails[0]).toContain(
      `1 suggestion is skipped, as it changes ${FINDINGS} under another name, ${linked}: accept it on its card once the others are in the file.`,
    );
    expect(statuses(dir, ids)).toEqual(['pending', 'accepted', 'accepted']);
    expect(fs.lstatSync(path.join(dir, linked)).isSymbolicLink()).toBe(true);
    await acceptAll(dir, ids);
    expect(statuses(dir, ids)).toEqual(['accepted', 'accepted', 'accepted']);
    expect(textOf(dir)).toContain('cut the longest station');

    // The same change under both is one change, and both go in.
    const same = paper();
    const both = suggested(same, [CUT, { ...CUT, file: linked }]);
    vscodeState.warnings.length = 0;
    await acceptAll(same, both);
    expect(vscodeState.warnings).toEqual(['Accept 2 suggestions?']);
    expect(statuses(same, both)).toEqual(['accepted', 'accepted']);
  });

  it('v16: two pictures for one place are left to the person, but not those one was made from the other', async () => {
    const dir = project();
    const [cut] = suggested(dir, [CUT]);
    const two = [
      picture(dir, LAYOUT, 'by the agent'),
      picture(dir, LAYOUT, 'by another', { by: { kind: 'agent', name: 'other-agent' } }),
    ];
    // One session that draws the other picture twice.
    const { session, stagingDir } = startSession(dir, AGENT);
    const twice = ['a first try', 'a better one'].map((bytes) => {
      fs.writeFileSync(path.join(stagingDir, CURVE), bytes);
      const step = captureSession(dir, AGENT, session.sessionId, { incremental: true });
      return step.revisions[0]!.revisionId;
    });
    const ids = [cut!, ...two, ...twice];
    await askedInVain(dir, ids);
    const sidebar = await acceptAll(dir, ids);
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeUndefined();
    expect(vscodeState.warnings).toEqual(['Accept 3 suggestions?']);
    expect(vscodeState.warningDetails[0]).toContain(
      `2 suggestions are skipped, as each has another version of ${LAYOUT}: ${asShown(dir, two[0]!)} and ${asShown(dir, two[1]!)}. Choose between them on their cards.`,
    );
    expect(statuses(dir, ids)).toEqual(['accepted', 'pending', 'pending', 'accepted', 'accepted']);
    expect(textOf(dir, CURVE)).toBe('a better one');
  });

  it('v17: a file of which nobody can tell is kept first, which is said; one that cannot be kept is left out', async () => {
    const dir = project();
    const ids = [...suggested(dir, [CUT]), picture(dir, LAYOUT, 'by the agent', { isOld: true })];
    put(dir, LAYOUT, 'by the person');
    const snapshots = path.join(dir, 'palimtex', 'snapshots');
    fs.mkdirSync(snapshots, { recursive: true });
    // It could be kept, and is not before the person says yes.
    expect(await askedInVain(dir, ids)).toContain('Accept 2 suggestions?');
    fs.chmodSync(snapshots, 0o555);
    try {
      expect(await askedInVain(dir, ids)).toContain('Accept 1 suggestion?');
      await acceptAll(dir, ids);
    } finally {
      fs.chmodSync(snapshots, 0o755);
    }
    expect(vscodeState.warnings).toEqual(['Accept 1 suggestion?']);
    expect(vscodeState.warningDetails[0]).toContain(
      `1 suggestion is skipped, as ${LAYOUT} cannot be kept as an earlier version before it is replaced: decide on it on its card.`,
    );
    expect(statuses(dir, ids)).toEqual(['accepted', 'pending']);
    expect(textOf(dir, LAYOUT)).toBe('by the person');

    vscodeState.infos.length = 0;
    vscodeState.infoAnswers.push('Put It Back');
    await acceptAll(dir, ids);
    expect(statuses(dir, ids)).toEqual(['accepted', 'accepted']);
    expect(vscodeState.infos).toEqual([
      expect.stringMatching(
        /^PalimTeX: The src\/figures\/main\/diagram\.png that was replaced is kept/,
      ),
    ]);
    await vi.waitFor(() => expect(textOf(dir, LAYOUT)).toBe('by the person'));
  });

  it('v18: whatever else an accept is refused for is said before the question, not after it', async () => {
    const dir = project();
    const ids = [...suggested(dir, [CUT]), picture(dir, LAYOUT, 'by the agent')];
    fs.rmSync(path.join(dir, 'palimtex', 'staging'), { recursive: true });
    const sidebar = await acceptAll(dir, ids);
    expect(vscodeState.warnings).toEqual([]);
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeDefined();
    expect(statuses(dir, ids)).toEqual(['pending', 'pending']);
  });

  it('v20: with a line of the history that cannot be read the question says so; an agent is refused before it', async () => {
    const dir = project();
    const ids = suggested(dir, [CUT, GROUP[0]!]);
    comment(dir, FINDINGS, 'slowest station');
    const file = ownFile(dir);
    const whole = fs.readFileSync(file);
    damageLine(file, -1);
    const LINE_OUT =
      'A line of this paper’s history cannot be read: one of these may have been decided on it, or belong together with one that does not show.';
    expect(await askedInVain(dir, ids)).toMatch(
      new RegExp(`^Accept 2 suggestions\\?.*${LINE_OUT}`),
    );

    const agent = { ...AGENT, onBehalfOf: 'Ann', instruction: 'accept all of them' };
    const before = everything(dir);
    const asked = vi.fn(async () => true);
    await expect(
      runBulkReview(dir, agent, { action: 'acceptSuggestions', ids }, asked),
    ).rejects.toThrow(/It cannot be told whether agents may decide in this paper/);
    expect(asked).not.toHaveBeenCalled();
    expect(everything(dir)).toEqual(before);

    await acceptAll(dir, ids);
    expect(statuses(dir, ids)).toEqual(['accepted', 'accepted']);
    fs.writeFileSync(file, whole);
    expect(vscodeState.warningDetails[0]).toContain(LINE_OUT);
  });

  it('v5: two out of date, one of them in a group: another group goes in whole', async () => {
    const dir = project();
    const ids = suggested(dir, [
      ...GROUP.slice(0, 2),
      { find: 'Error rates', instead: 'Error counts', group: 'errors' },
      { ...CUT, group: 'errors' },
      { find: 'Error rate by shift.', instead: 'Errors by shift.', file: SUPP },
    ]);
    change(dir, 'slowest station', 'station on the left');
    change(dir, 'Error rate by shift.', 'Mistakes by shift.', SUPP);
    await acceptAll(dir, ids);
    expect(vscodeState.warnings).toEqual(['Accept 2 suggestions?']);
    expect(vscodeState.warningDetails[0]).toContain(
      '2 conflicting suggestions are skipped: reject them or suggest the change again. 1 suggestion that can only be accepted together with one of them is left out too.',
    );
    expect(statuses(dir, ids)).toEqual([
      ...['pending', 'conflicting', 'accepted', 'accepted'],
      'conflicting',
    ]);
  });
});

describe('KF-D2 "the main PDF View shows and draws comments made on the supplement\'s PDF"', () => {
  const BOX = { x: 90, y: 120, w: 200, h: 14 };
  /** A PDF-only comment as older versions saved it: page, box, hash and quote, no PDF file or document. */
  function legacyComment(dir: string, commentId: string, pdfBuildHash: string): void {
    const pdf = { page: 2, rects: [BOX], pdfBuildHash };
    transact(dir, HUMAN, () => [
      {
        type: 'comment.created',
        payload: {
          comment: {
            commentId,
            anchor: {
              anchorId: `ANC-${commentId}`,
              kind: 'pdf_only',
              historical: {
                pdf: {
                  ...pdf,
                  buildAssociation: 'legacy_unknown',
                  mappingConfidence: 0,
                  selectedText: 'Error rate by shift.',
                },
              },
              current: { status: 'pdf_only', confidence: 0, pdf },
            },
            body: `Older comment ${commentId}`,
            author: HUMAN,
            status: 'open',
            replies: [],
            linkedRevisionIds: [],
            conflictsWithCommentIds: [],
            createdAt: '2026-11-01T09:00:00.000Z',
            updatedAt: '2026-11-01T09:00:00.000Z',
          },
        },
      },
    ]);
  }
  /** A PDF somewhere in the project, outside any build record. */
  function loosePdf(dir: string, rel: string, label: string): string {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `%PDF-1.4\n% ${label}\ntrailer\n<<>>\n%%EOF\n`);
    return sha256(fs.readFileSync(file));
  }
  /**
   * What a PDF View panel draws once its webview is ready, and what the review sidebar lists
   * for its document (the sidebar's document filter): the PDF View itself lists nothing.
   */
  async function shown(dir: string, document: string, panel: (typeof vscodeState.panels)[number]) {
    await panel.send({ type: 'pdf.ready' });
    const load = panel.last('pdf.load');
    const sidebar = buildSidebarSnapshot(dir, { includeVerify: false }).openComments;
    return {
      listed: sidebar
        .filter((c) => c.documents.includes(document))
        .map((c) => c.commentId)
        .sort(),
      drawn: load.overlays.filter((o) => o.kind !== 'revision').map((o) => o.id),
      fromOtherPdf: sidebar.filter((c) => c.fromOtherPdf).map((c) => c.commentId),
      sidebar,
      load,
    };
  }
  /** The PDF View on a build, opened the way Render PDF opens it (each in its own panel). */
  async function openBuild(dir: string, build: PdfBuildRecord) {
    const m = manager(dir, async () => {
      throw new Error('no compile expected');
    });
    await m.openRenderedPdf(dir, resultFor(dir, build));
    return vscodeState.panels.at(-1)!;
  }
  const inferred = (dir: string) =>
    readEvents(dir).events.filter((e) => e.type === 'comment.pdf_document_inferred');

  it('v1: an older comment made on an old supplement PDF with no build record shows only in the supplement', async () => {
    const dir = project();
    const old = loosePdf(dir, 'rendered_supplementary/draft_v1.pdf', 'old supplement');
    legacyComment(dir, 'C001', old);
    const mainView = await shown(dir, MAIN, await openBuild(dir, publish(dir, 'canonical')));
    expect(mainView.listed).toEqual([]);
    expect(mainView.drawn).toEqual([]);
    expect(mainView.fromOtherPdf).toEqual([]);

    const suppView = await shown(dir, SUPP, await openBuild(dir, publish(dir, 'canonical', SUPP)));
    expect(suppView.listed).toEqual(['C001']);
    // Drawn where it was made: the supplement's rebuilds keep the stored position.
    expect(suppView.load.overlays.find((o) => o.id === 'C001')).toMatchObject({
      page: 2,
      rects: [BOX],
    });
    // Recorded once, as its own event.
    expect(inferred(dir).map((e) => e.payload)).toEqual([
      {
        commentId: 'C001',
        document: SUPP,
        pdfRelPath: 'rendered_supplementary/draft_v1.pdf',
        source: 'folder',
      },
    ]);
  });

  it('v2: an older comment whose PDF is nowhere is listed apart, with its page and quote, and not drawn', async () => {
    const dir = project();
    legacyComment(dir, 'C001', 'a'.repeat(64));
    for (const [document, build] of [
      [MAIN, publish(dir, 'canonical')],
      [SUPP, publish(dir, 'canonical', SUPP)],
    ] as const) {
      const view = await shown(dir, document, await openBuild(dir, build));
      expect(view.listed).toEqual([]);
      expect(view.drawn).toEqual([]);
      expect(view.fromOtherPdf).toEqual(['C001']);
      expect(view.sidebar.find((c) => c.commentId === 'C001')).toMatchObject({
        page: 2,
        quote: 'Error rate by shift.',
      });
    }
    expect(inferred(dir)).toEqual([]);
  });

  it("v3: a comment made on the supplement's PDF records that PDF and document, and the main PDF leaves it out", async () => {
    const dir = project();
    const suppBuild = publish(dir, 'canonical', SUPP);
    const suppPanel = await openBuild(dir, suppBuild);
    await suppPanel.send({
      type: 'pdf.createComment',
      page: 1,
      rects: [BOX],
      isRegionSelection: true,
      body: 'Regenerate this curve.',
    });
    const [made] = [...readCurrentState(dir).comments.values()];
    expect(made!.anchor.historical.pdf).toMatchObject({
      pdfRelPath: suppBuild.artifacts.pdfRelPath,
      document: SUPP,
    });
    expect((await shown(dir, SUPP, suppPanel)).drawn).toEqual([made!.commentId]);
    const mainView = await shown(dir, MAIN, await openBuild(dir, publish(dir, 'canonical')));
    expect(mainView.listed).toEqual([]);
    expect(mainView.drawn).toEqual([]);
  });

  it("v4: the main text's own PDF comment stays on its rebuilt PDF, at its stored position", async () => {
    const dir = project();
    const first = await openBuild(dir, publish(dir, 'canonical'));
    await first.send({
      type: 'pdf.createComment',
      page: 1,
      rects: [BOX],
      isRegionSelection: true,
      body: 'Widen this table.',
    });
    const [made] = [...readCurrentState(dir).comments.values()];
    const rebuilt = await shown(dir, MAIN, await openBuild(dir, publish(dir, 'canonical')));
    expect(rebuilt.listed).toEqual([made!.commentId]);
    expect(rebuilt.load.overlays.find((o) => o.id === made!.commentId)).toMatchObject({
      page: 1,
      rects: [BOX],
    });
  });

  it('v5: comments on source files show in each document that includes the file', async () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, 'src/sections/notation.tex'), 'Let $t$ be a time.\n');
    for (const doc of [MAIN, SUPP]) {
      const file = path.join(dir, doc);
      fs.writeFileSync(
        file,
        fs
          .readFileSync(file, 'utf8')
          .replace('\\begin{document}', '\\begin{document}\n\\input{sections/notation}'),
      );
    }
    const inMain = comment(dir, 'src/sections/findings.tex', 'shortened');
    const inSupp = comment(dir, SUPP, 'Error rate by shift.');
    const shared = comment(dir, 'src/sections/notation.tex', 'a time');
    const mainView = await shown(dir, MAIN, await openBuild(dir, publish(dir, 'canonical')));
    expect(mainView.listed).toEqual([inMain, shared].sort());
    const suppView = await shown(dir, SUPP, await openBuild(dir, publish(dir, 'canonical', SUPP)));
    expect(suppView.listed).toEqual([inSupp, shared].sort());
  });

  it("v6: PDFs in PalimTeX's internal build folder are never read to place an older comment", async () => {
    const dir = project();
    const internal = loosePdf(dir, 'palimtex/build/archive/loose/supplement.pdf', 'internal');
    legacyComment(dir, 'C001', internal);
    const mainView = await shown(dir, MAIN, await openBuild(dir, publish(dir, 'canonical')));
    expect(mainView.drawn).toEqual([]);
    expect(mainView.fromOtherPdf).toEqual(['C001']);
    expect(inferred(dir)).toEqual([]);
  });

  it('v7: a comment on the supplement PDF opened from the Explorer is matched by its file name', async () => {
    const dir = project();
    loosePdf(dir, 'src/supplement.pdf', 'LaTeX Workshop build of the supplement');
    fs.writeFileSync(path.join(dir, 'src/supplement.synctex.gz'), '');
    const explorer = await openFromExplorer(dir, 'src/supplement.pdf');
    await explorer.send({
      type: 'pdf.createComment',
      page: 1,
      rects: [BOX],
      isRegionSelection: true,
      body: 'Label the axes.',
    });
    const [made] = [...readCurrentState(dir).comments.values()];
    expect(made!.anchor.historical.pdf).toMatchObject({
      pdfRelPath: 'src/supplement.pdf',
      document: SUPP,
    });
    expect((await shown(dir, SUPP, explorer)).listed).toEqual([made!.commentId]);
    const mainView = await shown(dir, MAIN, await openBuild(dir, publish(dir, 'canonical')));
    expect(mainView.listed).toEqual([]);
  });
});

describe('KF-D4 "Rendering canonical PDF (…)… stuck" in PDF View', () => {
  /** A build that reports its steps, then runs until it is cancelled. */
  const runsUntilCancelled =
    (seen: { signal?: AbortSignal }): ShadowBuildRunner =>
    async (_root, opts) => {
      seen.signal = opts.signal;
      opts.onProgress?.({ step: 'copying', done: 0, total: 3 });
      opts.onProgress?.({ step: 'copying', done: 3, total: 3 });
      opts.onProgress?.({ step: 'compiling', engine: 'pdflatex', pass: 1, workDir: '/w' });
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) resolve();
        opts.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return {
        ok: false,
        hasWarnings: true,
        compileRoot: path.join(_root, 'src'),
        rootTex: 'article.tex',
        mode: opts.mode ?? 'proposed',
        engine: 'pdflatex',
        outputDir: '',
        outDir: '',
        exitCode: 1,
        durationMs: 0,
        logTail: 'Build cancelled.',
        cancelled: true,
      };
    };

  it('v5: a PDF View build shows its steps with the seconds elapsed, and Cancel stops it', async () => {
    const dir = project();
    const seen: { signal?: AbortSignal } = {};
    const m = manager(dir, runsUntilCancelled(seen));

    const opening = m.openOrCompileProjectPdf(dir, 'canonical');
    await vi.waitFor(() =>
      expect(vscodeState.progress[0]?.messages.at(-1)).toMatch(
        /^Compiling \(pdflatex, pass 1\) · \d+ s$/,
      ),
    );
    const progress = vscodeState.progress[0]!;
    expect(progress).toMatchObject({ cancellable: true });
    expect(progress.title).toContain('Original');
    expect(progress.messages).toContain('Copying files (3 of 3) · 0 s');

    progress.cancel();
    await opening;
    expect(seen.signal?.aborted).toBe(true);
    const panel = vscodeState.panels[0]!;
    expect(panel.last('pdf.compileStatus')).toMatchObject({ message: 'Build cancelled' });
    expect(vscodeState.outputLines).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^ {2}copying 3 files: \d+\.\d s$/),
        expect.stringMatching(/^ {2}compiling \(pdflatex, 1 pass\): \d+\.\d s$/),
        '  cancelled',
      ]),
    );
    expect(vscodeState.errors).toEqual([]);
  });

  it('v6: a build that stops before TeX runs (a copy that stalled) says why in PDF View', async () => {
    const dir = project();
    const m = manager(dir, async () => {
      throw new Error('Copying src/figures/main/plot.pdf into the build folder stalled');
    });
    await m.openOrCompileProjectPdf(dir, 'canonical');
    const panel = vscodeState.panels[0]!;
    expect(panel.last('pdf.compileStatus')).toMatchObject({
      status: 'error',
      message: expect.stringContaining('src/figures/main/plot.pdf'),
    });
    expect(vscodeState.outputLines.join('\n')).toContain('src/figures/main/plot.pdf');
  });
});

describe('KF-D4 "… stuck" when taking daily text versions on save (cloud-only table files)', () => {
  /** The main text inputs a table file that is not on this computer. */
  const withTableInput = (dir: string, file: string) => {
    fs.mkdirSync(path.join(dir, 'src', 'tables'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'tables', file), 'Station & Time \\\\\n');
    const article = path.join(dir, MAIN);
    fs.writeFileSync(
      article,
      fs
        .readFileSync(article, 'utf8')
        .replace(
          '\\input{sections/findings}',
          `\\input{sections/findings}\n\\input{tables/${file}}`,
        ),
    );
  };
  const manifests = (dir: string) =>
    fs
      .readdirSync(path.join(dir, 'palimtex', 'snapshots'))
      .filter((name) => name.startsWith('SRC-'));

  it('v7: a table input that never downloads: the check gives up after the timeout, the host keeps running, nothing is written', async () => {
    const dir = project();
    withTableInput(dir, 'stalled-results.tex');
    const lines: string[] = [];
    const scheduler = new DailyTextVersionScheduler({
      delayMs: 10,
      stallMs: 500,
      log: (line) => lines.push(line),
    });
    let ticks = 0;
    const ticker = setInterval(() => (ticks += 1), 20);
    const started = Date.now();
    try {
      scheduler.saved(dir);
      await scheduler.flush();
    } finally {
      clearInterval(ticker);
    }
    expect(Date.now() - started).toBeLessThan(2500);
    expect(ticks).toBeGreaterThan(10);
    // No version of the main text, not even part of one; the supplement's is taken.
    expect(listDailyTextVersions(dir, MAIN)).toEqual([]);
    expect(listDailyTextVersions(dir, SUPP)).toHaveLength(1);
    expect(manifests(dir)).toEqual([listDailyTextVersions(dir, SUPP)[0]!.snapshotId]);
    expect(lines.filter((line) => line.includes('src/tables/stalled-results.tex'))).toHaveLength(1);
    expect(lines.join('\n')).toMatch(/src\/article\.tex/);
  }, 20000);

  it('v8: a cloud-only table input (ECANCELED): no version of that document this time, and the file is named', async () => {
    const dir = project();
    withTableInput(dir, 'cloud-only-settings.tex');
    const lines: string[] = [];
    const scheduler = new DailyTextVersionScheduler({
      delayMs: 10,
      log: (line) => lines.push(line),
    });
    scheduler.saved(dir);
    await scheduler.flush();
    expect(listDailyTextVersions(dir, MAIN)).toEqual([]);
    expect(listDailyTextVersions(dir, SUPP)).toHaveLength(1);
    expect(
      lines.filter((line) => line.includes('src/tables/cloud-only-settings.tex')),
    ).toHaveLength(1);
  });
});

describe('KF-D3 "palimtex/build/ held 606 MB in 48 work folders" in PDF View', () => {
  it('v10: Clean Up Old PDFs offers the leftover build folders, removes them and says how much', async () => {
    const dir = project();
    const leftover = path.join(
      dir,
      'palimtex',
      'build',
      'work',
      'a1111111-1111-4111-8111-111111111111',
    );
    fs.mkdirSync(path.join(leftover, 'canonical'), { recursive: true });
    fs.writeFileSync(path.join(leftover, 'canonical', 'article.tex'), 'x'.repeat(2048));
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const entry of [
      path.join(leftover, 'canonical', 'article.tex'),
      path.join(leftover, 'canonical'),
      leftover,
    ]) {
      fs.utimesSync(entry, twoHoursAgo, twoHoursAgo);
    }
    const build = publish(dir, 'canonical');
    const m = manager(dir, async () => {
      throw new Error('no compile expected');
    });
    await m.openRenderedPdf(dir, resultFor(dir, build));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });

    vscodeState.warningAnswers.push('Remove');
    await panel.send({ type: 'pdf.cleanupArchive' });

    expect(vscodeState.warnings).toEqual(['Remove 1 leftover build folder (2 KB)?']);
    expect(vscodeState.warningDetails[0]).toMatch(
      /builds which stopped left in palimtex\/build\/work/,
    );
    expect(vscodeState.infos).toEqual(['PalimTeX removed 1 leftover build folder (2 KB).']);
    expect(fs.existsSync(leftover)).toBe(false);
  });
});

describe('KF-D8 "the entire performance now is pretty slow … I click save comments, it doesn\'t show up for a while"', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const STALLED = 'src/sections/stalled-appendix.tex';
  type Panel = (typeof vscodeState.panels)[number];
  type Posted = { type: string; [key: string]: unknown };
  const all = (panel: Panel, type: string) =>
    (panel.posted as unknown as Posted[]).filter((msg) => msg.type === type);
  const lastSnapshot = (sidebar: Panel) =>
    (all(sidebar, 'sidebar.snapshot').at(-1) as unknown as { snapshot: SidebarSnapshot }).snapshot;

  /** The main text inputs a section that never downloads (a synced file not on this computer). */
  function withStalledInput(dir: string): void {
    fs.writeFileSync(path.join(dir, STALLED), '\\section{Appendix}\nMore stations.\n');
    const article = path.join(dir, MAIN);
    fs.writeFileSync(
      article,
      fs
        .readFileSync(article, 'utf8')
        .replace(
          '\\input{sections/findings}',
          '\\input{sections/findings}\n\\input{sections/stalled-appendix}',
        ),
    );
  }

  /** The longest the host's event loop went without turning while `work` ran (ms). */
  async function longestBlock(work: () => Promise<unknown>): Promise<number> {
    let last = performance.now();
    let longest = 0;
    const ticker = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 10);
    try {
      await work();
    } finally {
      clearInterval(ticker);
    }
    return Math.max(longest, performance.now() - last);
  }

  /**
   * The extension activated on the project with its three views open, as the owner had them:
   * Document View on the findings section, PDF View on the main text's latest `mode` build, and
   * the review sidebar.
   */
  async function openViews(dir: string, build: PdfBuildRecord) {
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
    const pdfManager = vscodeState.customEditors.get('palimtex.pdfView') as PalimtexPdfViewManager;
    let builds = 0;
    (pdfManager.buildManager as unknown as { runner: ShadowBuildRunner }).runner = async (
      _root,
      opts,
    ) => {
      builds += 1;
      return resultFor(dir, publish(dir, opts.mode === 'canonical' ? 'canonical' : 'proposed'));
    };
    const create = (
      vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown }
    ).createWebviewPanel;

    const file = path.join(dir, FINDINGS);
    const document = {
      uri: vscode.Uri.file(file),
      fileName: file,
      isDirty: false,
      getText: () => fs.readFileSync(file, 'utf8'),
      save: async () => true,
    };
    create('palimtex.documentView', 'findings.tex', {}, {});
    const doc = vscodeState.panels.at(-1)!;
    await (
      vscodeState.customEditors.get('palimtex.documentView') as vscode.CustomTextEditorProvider
    ).resolveCustomTextEditor(document as never, doc.panel as never, {} as never);
    await doc.send({ type: 'ready' } as never);

    await pdfManager.openRenderedPdf(dir, resultFor(dir, build));
    const pdf = vscodeState.panels.at(-1)!;
    await pdf.send({ type: 'pdf.ready' });

    create('palimtex.reviewSidebar', 'Review', {}, {});
    const sidebar = vscodeState.panels.at(-1)!;
    (
      vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
    ).resolveWebviewView({
      webview: (sidebar.panel as { webview: unknown }).webview,
      visible: true,
      show() {},
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as never);
    await sidebar.send({ type: 'sidebar.ready' } as never);
    await vi.waitFor(() => expect(all(sidebar, 'sidebar.snapshot').length).toBeGreaterThan(0), {
      timeout: 8000,
    });
    await vi.waitFor(() => expect(all(doc, 'document.load').length).toBeGreaterThan(0), {
      timeout: 8000,
    });
    await vi.waitFor(() => expect(all(pdf, 'pdf.load').length).toBeGreaterThan(0), {
      timeout: 8000,
    });
    return { doc, pdf, sidebar, pdfManager, builds: () => builds };
  }

  type Views = Awaited<ReturnType<typeof openViews>>;
  const counts = (views: Views) => ({
    docUpdates: all(views.doc, 'state.update').length,
    snapshots: all(views.sidebar, 'sidebar.snapshot').length,
    pdfUpdates: all(views.pdf, 'pdf.stateUpdate').length,
    versionStates: all(views.pdf, 'pdf.versionState').length,
  });

  const spanOf = (dir: string, rel: string, words: string) => {
    const text = fs.readFileSync(path.join(dir, rel), 'utf8');
    const from = text.indexOf(words);
    return { text, from, to: from + words.length };
  };

  it('v1 (original): saving a comment while an input does not download keeps the host running, and the comment reaches every view', async () => {
    const dir = project();
    const build = publish(dir, 'proposed');
    withStalledInput(dir);
    const views = await openViews(dir, build);
    const { from, to } = spanOf(dir, FINDINGS, 'slowest station');
    const before = counts(views);
    const longest = await longestBlock(async () => {
      await views.doc.send({
        type: 'comment.create',
        requestId: 'save-1',
        relPath: FINDINGS,
        from,
        to,
        body: 'Which station was it?',
      } as never);
      await vi.waitFor(
        () =>
          expect(lastSnapshot(views.sidebar).openComments.map((c) => c.body)).toContain(
            'Which station was it?',
          ),
        { timeout: 8000 },
      );
      await vi.waitFor(() => expect(counts(views).pdfUpdates).toBeGreaterThan(before.pdfUpdates), {
        timeout: 8000,
      });
    });
    expect(longest).toBeLessThan(1000);
    expect(all(views.doc, 'comment.saved')).toEqual([
      { type: 'comment.saved', requestId: 'save-1' },
    ]);
    const update = all(views.doc, 'state.update').at(-1) as unknown as {
      comments: Array<{ body: string }>;
    };
    expect(update.comments.map((c) => c.body)).toContain('Which station was it?');
    // The file that did not download is named once, as delayed.
    expect(vscodeState.outputLines.filter((line) => line.includes(STALLED))).toHaveLength(1);
  }, 30000);

  it('v2: a keystroke in Suggesting while an input does not download keeps the host running', async () => {
    const dir = project();
    const build = publish(dir, 'proposed');
    withStalledInput(dir);
    const views = await openViews(dir, build);
    const { text, from, to } = spanOf(dir, FINDINGS, 'shortened');
    const longest = await longestBlock(async () => {
      await views.doc.send({
        type: 'suggest.sync',
        ops: [
          {
            action: 'propose',
            batchName: 'Typing',
            revisions: [
              {
                sourceOps: [makeOp(text, FINDINGS, from, to, 'cut', 'replace')],
                explanation: 'Typing',
              },
            ],
          },
        ],
      } as never);
      await vi.waitFor(
        () =>
          expect(lastSnapshot(views.sidebar).pendingBatches.map((b) => b.name)).toContain('Typing'),
        { timeout: 8000 },
      );
    });
    expect(longest).toBeLessThan(1000);
    const update = all(views.doc, 'state.update').at(-1) as unknown as {
      revisions: Array<{ explanation: string }>;
    };
    expect(update.revisions.map((r) => r.explanation)).toContain('Typing');
  }, 30000);

  it('v3: deleting a comment from the sidebar while an input does not download keeps the host running', async () => {
    const dir = project();
    const build = publish(dir, 'proposed');
    const id = comment(dir, FINDINGS, 'shortened');
    withStalledInput(dir);
    const views = await openViews(dir, build);
    const longest = await longestBlock(async () => {
      await views.sidebar.send({
        type: 'comment.delete',
        commentId: id,
        requestId: 'del-1',
      } as never);
      await vi.waitFor(
        () =>
          expect(lastSnapshot(views.sidebar).openComments.map((c) => c.commentId)).not.toContain(
            id,
          ),
        { timeout: 8000 },
      );
    });
    expect(longest).toBeLessThan(1000);
    expect(readCurrentState(dir).comments.get(id)!.status).toBe('deleted');
    expect(all(views.sidebar, 'sidebar.done')).toContainEqual({
      type: 'sidebar.done',
      requestId: 'del-1',
    });
  }, 30000);

  it('v4: PDF View showing a new build whose SyncTeX does not download keeps the host running', async () => {
    const dir = project();
    const first = publish(dir, 'proposed');
    const next = publish(dir, 'proposed');
    comment(dir, FINDINGS, 'shortened');
    const views = await openViews(dir, first);
    // The new build's files, just written into the synced folder, do not download yet.
    const pdfPath = path.join(dir, 'compiled', 'stalled-latest.pdf');
    fs.copyFileSync(path.join(dir, ...next.artifacts.pdfRelPath!.split('/')), pdfPath);
    const synctexPath = path.join(dir, 'compiled', 'stalled-latest.synctex.gz');
    fs.writeFileSync(synctexPath, 'SyncTeX Version:1\n');
    const loads = all(views.pdf, 'pdf.load').length;
    const longest = await longestBlock(async () => {
      await views.pdfManager.openRenderedPdf(dir, {
        ...resultFor(dir, next),
        pdfPath,
        synctexPath,
      });
      await vi.waitFor(() => expect(all(views.pdf, 'pdf.load').length).toBe(loads + 1), {
        timeout: 8000,
      });
    });
    expect(longest).toBeLessThan(1000);
    expect(views.pdf.last('pdf.versionState')).toMatchObject({ displayedBuildId: next.buildId });
  }, 30000);

  it('v14: saving a comment in PDF View on a build whose SyncTeX does not download keeps the host running', async () => {
    const dir = project();
    const first = publish(dir, 'proposed');
    const next = publish(dir, 'proposed');
    const views = await openViews(dir, first);
    const pdfPath = path.join(dir, 'compiled', 'stalled-latest.pdf');
    fs.copyFileSync(path.join(dir, ...next.artifacts.pdfRelPath!.split('/')), pdfPath);
    const synctexPath = path.join(dir, 'compiled', 'stalled-latest.synctex.gz');
    fs.writeFileSync(synctexPath, 'SyncTeX Version:1\n');
    await views.pdfManager.openRenderedPdf(dir, { ...resultFor(dir, next), pdfPath, synctexPath });
    const longest = await longestBlock(async () => {
      await views.pdf.send({
        type: 'pdf.createComment',
        requestId: 'on-stalled-synctex',
        page: 1,
        rects: [{ x: 90, y: 120, w: 200, h: 14 }],
        selectedText: 'The second layout shortened the slowest station',
        isRegionSelection: false,
        body: 'By how much?',
      } as never);
    });
    expect(longest).toBeLessThan(1000);
    expect(all(views.pdf, 'pdf.commentSaved')).toEqual([
      { type: 'pdf.commentSaved', requestId: 'on-stalled-synctex' },
    ]);
    expect([...readCurrentState(dir).comments.values()].map((c) => c.body)).toEqual([
      'By how much?',
    ]);
  }, 30000);

  it('v16: events recorded in another project do not switch the sidebar away from the project in front, so its buttons stay', async () => {
    const front = project();
    const other = project();
    vscodeState.workspaceFolders = [{ uri: { fsPath: front } }, { uri: { fsPath: other } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(front, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
    const create = (
      vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown }
    ).createWebviewPanel;
    // Document View on the other project's section: that project's event log is watched.
    const file = path.join(other, FINDINGS);
    create('palimtex.documentView', 'findings.tex', {}, {});
    const doc = vscodeState.panels.at(-1)!;
    await (
      vscodeState.customEditors.get('palimtex.documentView') as vscode.CustomTextEditorProvider
    ).resolveCustomTextEditor(
      {
        uri: vscode.Uri.file(file),
        fileName: file,
        isDirty: false,
        getText: () => fs.readFileSync(file, 'utf8'),
        save: async () => true,
      } as never,
      doc.panel as never,
      {} as never,
    );
    await doc.send({ type: 'ready' } as never);
    // The sidebar on the project in front, listing a batch with its Accept Batch.
    create('palimtex.reviewSidebar', 'Review', {}, {});
    const sidebar = vscodeState.panels.at(-1)!;
    (
      vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
    ).resolveWebviewView({
      webview: (sidebar.panel as { webview: unknown }).webview,
      visible: true,
      show() {},
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as never);
    suggest(front, FINDINGS, 'shortened', 'cut');
    await sidebar.send({ type: 'sidebar.ready' } as never);
    await vi.waitFor(() => expect(lastSnapshot(sidebar).pendingBatches).toHaveLength(1));
    expect(lastSnapshot(sidebar).projectRoot).toBe(front);

    // An agent (or a build) records something in the other project meanwhile.
    suggest(other, FINDINGS, 'Error rates', 'Errors');
    await vi.waitFor(
      () => {
        const update = all(doc, 'state.update').at(-1) as unknown as
          { revisions: Array<{ explanation: string }> } | undefined;
        expect(update?.revisions.map((r) => r.explanation)).toContain('Error rates');
      },
      { timeout: 8000 },
    );
    await settle(200);
    expect(lastSnapshot(sidebar).projectRoot).toBe(front);
    expect(lastSnapshot(sidebar).pendingBatches.map((b) => b.name)).toEqual(['shortened']);
  }, 30000);

  it('v15: Show in PDF for a comment, with no PDF built this session, shows the latest Proposed PDF and builds nothing', async () => {
    const dir = project();
    const build = publish(dir, 'proposed');
    let builds = 0;
    const m = manager(dir, async () => {
      builds += 1;
      return resultFor(dir, publish(dir, 'proposed'));
    });
    const { from } = spanOf(dir, FINDINGS, 'shortened');
    await m.showSourceOffsetInPdf(dir, FINDINGS, from, comment(dir, FINDINGS, 'shortened'));
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    expect(builds).toBe(0);
    expect(vscodeState.progress).toEqual([]);
    expect(panel.last('pdf.load').pdfUrl).toContain(build.artifacts.pdfRelPath);
    // The same again with the panel open: still nothing built.
    await m.openOrCompileProjectPdf(dir, 'proposed');
    expect(builds).toBe(0);
  });

  it('v5: opening Document View, PDF View and the sidebar while an input does not download keeps the host running', async () => {
    const dir = project();
    const build = publish(dir, 'proposed');
    comment(dir, FINDINGS, 'shortened');
    withStalledInput(dir);
    let views: Views | undefined;
    const longest = await longestBlock(async () => {
      views = await openViews(dir, build);
    });
    expect(longest).toBeLessThan(1000);
    expect(lastSnapshot(views!.sidebar).openComments).toHaveLength(1);
    expect(views!.pdf.last('pdf.load').mode).toBe('proposed');
  }, 30000);

  it('v6: one comment saved is one update of each view, with nothing read or rebuilt again', async () => {
    const dir = project();
    // Comments already listed: each document's inputs were worked out when the views opened.
    comment(dir, FINDINGS, 'shortened');
    const views = await openViews(dir, publish(dir, 'proposed'));
    await settle(300);
    const before = counts(views);
    graphBuilds.length = 0;
    const { from, to } = spanOf(dir, FINDINGS, 'slowest station');
    await views.doc.send({
      type: 'comment.create',
      requestId: 'once',
      relPath: FINDINGS,
      from,
      to,
      body: 'Once.',
    } as never);
    await vi.waitFor(
      () => expect(lastSnapshot(views.sidebar).openComments.map((c) => c.body)).toContain('Once.'),
      { timeout: 8000 },
    );
    // Long enough for the event log watcher to see the same event.
    await settle(500);
    const after = counts(views);
    expect({
      docUpdates: after.docUpdates - before.docUpdates,
      snapshots: after.snapshots - before.snapshots,
      pdfUpdates: after.pdfUpdates - before.pdfUpdates,
      versionStates: after.versionStates - before.versionStates,
    }).toEqual({ docUpdates: 1, snapshots: 1, pdfUpdates: 1, versionStates: 0 });
    // Nothing changed on disk, so no document's inputs were worked out again.
    expect(graphBuilds).toEqual([]);

    // A changed file: each document's inputs once, however many comments and views use them.
    for (const words of ['second layout', 'Error rates']) comment(dir, FINDINGS, words);
    fs.appendFileSync(path.join(dir, FINDINGS), '\nOne more sentence.\n');
    graphBuilds.length = 0;
    const marks = counts(views);
    await views.doc.send({
      type: 'comment.create',
      requestId: 'after-edit',
      relPath: FINDINGS,
      from,
      to,
      body: 'After the edit.',
    } as never);
    await vi.waitFor(
      () =>
        expect(lastSnapshot(views.sidebar).openComments.map((c) => c.body)).toContain(
          'After the edit.',
        ),
      { timeout: 8000 },
    );
    await settle(500);
    expect(counts(views).snapshots - marks.snapshots).toBe(1);
    const perDocument = new Map<string, number>();
    for (const root of graphBuilds) perDocument.set(root, (perDocument.get(root) ?? 0) + 1);
    expect([...perDocument.values()].every((n) => n === 1)).toBe(true);
  }, 30000);

  it('v7: several suggestion changes in one message are one update', async () => {
    const dir = project();
    const views = await openViews(dir, publish(dir, 'proposed'));
    await settle(300);
    const before = counts(views);
    const ops = (['shortened', 'Error rates', 'slowest'] as const).map((words) => {
      const { text, from, to } = spanOf(dir, FINDINGS, words);
      return {
        action: 'propose',
        batchName: words,
        revisions: [
          {
            sourceOps: [makeOp(text, FINDINGS, from, to, words.toUpperCase(), 'replace')],
            explanation: words,
          },
        ],
      };
    });
    await views.doc.send({ type: 'suggest.sync', ops } as never);
    await vi.waitFor(() => expect(lastSnapshot(views.sidebar).pendingBatches).toHaveLength(3), {
      timeout: 8000,
    });
    await settle(500);
    const after = counts(views);
    expect([after.docUpdates - before.docUpdates, after.snapshots - before.snapshots]).toEqual([
      1, 1,
    ]);
  }, 30000);

  it('v8: with PDF View on Proposed, a suggestion builds nothing; PDF View says the PDF is outdated and one click rebuilds it once', async () => {
    const dir = project();
    const views = await openViews(dir, publish(dir, 'proposed'));
    const { text, from, to } = spanOf(dir, FINDINGS, 'shortened');
    await views.doc.send({
      type: 'suggest.propose',
      batchName: 'Wording',
      revisions: [
        { sourceOps: [makeOp(text, FINDINGS, from, to, 'cut', 'replace')], explanation: 'x' },
      ],
    } as never);
    await vi.waitFor(
      () =>
        expect(views.pdf.last('pdf.versionState').status).toMatchObject({
          matchesCurrentSource: false,
        }),
      { timeout: 8000 },
    );
    await settle(1500);
    expect(views.builds()).toBe(0);
    expect(vscodeState.progress).toEqual([]);

    await views.pdf.send({ type: 'pdf.refresh' });
    expect(views.builds()).toBe(1);
    await settle(1500);
    expect(views.builds()).toBe(1);
  }, 30000);

  it('v9: a repeated save, delete, resolve or Start round records one item', async () => {
    const dir = project();
    const views = await openViews(dir, publish(dir, 'canonical'));
    const { from, to } = spanOf(dir, FINDINGS, 'slowest station');
    const save = {
      type: 'comment.create',
      requestId: 'same',
      relPath: FINDINGS,
      from,
      to,
      body: 'Saved twice?',
    };
    await views.doc.send(save as never);
    await views.doc.send(save as never);
    const pdfSave = {
      type: 'pdf.createComment',
      requestId: 'same-pdf',
      page: 1,
      rects: [{ x: 90, y: 120, w: 200, h: 14 }],
      isRegionSelection: true,
      body: 'Boxed twice?',
    };
    await views.pdf.send(pdfSave as never);
    await views.pdf.send(pdfSave as never);
    const bodies = () =>
      [...readCurrentState(dir).comments.values()].map((c) => c.body).filter(Boolean);
    expect(bodies()).toEqual(['Saved twice?', 'Boxed twice?']);
    expect(all(views.doc, 'comment.saved')).toHaveLength(2);
    expect(all(views.pdf, 'pdf.commentSaved')).toHaveLength(2);

    const [first, second] = [...readCurrentState(dir).comments.keys()];
    for (const msg of [
      { type: 'comment.resolve', commentId: first, requestId: 'resolve-1' },
      { type: 'comment.delete', commentId: second, requestId: 'delete-1' },
      { type: 'round.start', name: 'Round 2', requestId: 'round-1' },
    ]) {
      await views.sidebar.send(msg as never);
      await views.sidebar.send(msg as never);
    }
    const types = readEvents(dir).events.map((e) => e.type);
    expect(types.filter((t) => t === 'comment.status_changed')).toHaveLength(1);
    expect(types.filter((t) => t === 'comment.deleted')).toHaveLength(1);
    expect(types.filter((t) => t === 'round.started')).toHaveLength(1);
    expect(all(views.sidebar, 'sidebar.done')).toHaveLength(6);
  }, 30000);

  it('v10: a host step that blocks for over a second is named in the PalimTeX log', async () => {
    const dir = project();
    const build = publish(dir, 'proposed');
    withStalledInput(dir);
    const views = await openViews(dir, build);
    // The comment is on the file that does not download: core reads it to anchor the comment.
    await views.doc.send({
      type: 'comment.create',
      requestId: 'on-stalled',
      relPath: STALLED,
      from: 0,
      to: 8,
      body: 'On the appendix.',
    } as never);
    expect(vscodeState.outputLines.filter((line) => line.startsWith('slow: '))).toEqual([
      expect.stringMatching(/^slow: Document View comment\.create \d+\.\d s$/),
    ]);
  }, 30000);
});

/**
 * The fontspec project (tests/fixtures/xelatex-preamble: fontspec only in a preamble the root
 * `\input`s) opened in the activated extension, with the given settings (LaTeX Workshop's and
 * PalimTeX's). PDF View's builds are real: latexmk in a scratch folder, recorded in the copy.
 */
const XELATEX_FIXTURE = fileURLToPath(
  new URL('../../../tests/fixtures/xelatex-preamble', import.meta.url),
);
const FONTSPEC_LINES =
  '\\usepackage{fontspec}\n\\setmainfont{texgyretermes-regular.otf}[\n  BoldFont = texgyretermes-bold.otf,\n  ItalicFont = texgyretermes-italic.otf,\n  BoldItalicFont = texgyretermes-bolditalic.otf]\n';
/** LaTeX Workshop's own default tool: latexmk with `-pdf`, which makes latexmk run pdflatex. */
const LATEX_WORKSHOP_DEFAULT = {
  recipes: [{ name: 'latexmk', tools: ['latexmk'] }],
  tools: [
    {
      name: 'latexmk',
      command: 'latexmk',
      args: [
        '-synctex=1',
        '-interaction=nonstopmode',
        '-file-line-error',
        '-pdf',
        '-outdir=%OUTDIR%',
        '%DOC%',
      ],
    },
  ],
};

function fontspecProjectInExtension(settings: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-ext-'));
  tempDirs.push(dir);
  fs.cpSync(XELATEX_FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: 'main.tex' });
  Object.assign(vscodeState.settings, settings);
  vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
  const context = {
    extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
    subscriptions: [] as Array<{ dispose(): unknown }>,
  };
  activate(context as unknown as vscode.ExtensionContext);
  contexts.push(context);
  const pdfView = vscodeState.customEditors.get('palimtex.pdfView') as PalimtexPdfViewManager;
  /** PDF View's build of `mode` (built when there is none yet) and the panel showing it. */
  const build = async (mode: 'canonical' | 'proposed') => {
    await pdfView.openOrCompileProjectPdf(dir, mode);
    return {
      result: pdfView.buildManager.getLatestResult(dir, mode)!,
      panel: vscodeState.panels.at(-1)!,
    };
  };
  return { dir, build };
}

describe('KF-D15 "Engine detection misses fontspec loaded through \\input" in PDF View', () => {
  it("v15: LaTeX Workshop's default recipe (latexmk -pdf -outdir=%OUTDIR% %DOC%) meets a fontspec preamble: PDF View builds the Original with xelatex", async () => {
    const { build } = fontspecProjectInExtension(LATEX_WORKSHOP_DEFAULT);
    const { result, panel } = await build('canonical');
    expect(result).toMatchObject({
      ok: true,
      engine: 'xelatex',
      engineSource: 'packages',
      engineReason: 'XeTeX or LuaTeX package fontspec in preamble.tex, line 1',
    });
    expect(result.engineRetry).toBeUndefined();
    // The recipe runs (with latexmk's -f, which PalimTeX adds), made to run xelatex, with its
    // placeholders filled in.
    expect(result.command).toEqual([
      'latexmk',
      '-xelatex',
      '-f',
      '-synctex=1',
      '-interaction=nonstopmode',
      '-file-line-error',
      '-outdir=.',
      'main',
    ]);
    expect(fs.existsSync(result.pdfPath!)).toBe(true);
    expect(panel.last('pdf.load')).toMatchObject({ title: path.basename(result.pdfPath!) });
    expect(panel.last('pdf.load')?.nonFatalError).toBeUndefined();
  });

  it("v16: the palimtex.engine setting is the engine of PDF View's builds, over a recipe that runs pdflatex", async () => {
    const { build } = fontspecProjectInExtension({
      engine: 'xelatex',
      recipes: [{ name: 'pdflatex', tools: ['pdflatex'] }],
      tools: [
        {
          name: 'pdflatex',
          command: 'pdflatex',
          args: ['-synctex=1', '-interaction=nonstopmode', '%DOC%'],
        },
      ],
    });
    const { result } = await build('canonical');
    expect(result).toMatchObject({
      ok: true,
      engine: 'xelatex',
      engineSource: 'option',
      command: ['xelatex', '-synctex=1', '-interaction=nonstopmode', 'main'],
    });
  });

  it('v17: palimtex.engine set to pdflatex on the fontspec document: the build is retried with xelatex and PDF View says so', async () => {
    const { build } = fontspecProjectInExtension({ ...LATEX_WORKSHOP_DEFAULT, engine: 'pdflatex' });
    const { result, panel } = await build('canonical');
    expect(result).toMatchObject({
      ok: true,
      engine: 'xelatex',
      engineSource: 'option',
      engineRetry: { from: 'pdflatex', to: 'xelatex' },
    });
    expect(result.engineRetry?.reason).toMatch(/fontspec/);
    expect(panel.last('pdf.load')?.nonFatalError).toMatch(
      /pdflatex stopped \(.*fontspec.*\), so the build was retried with xelatex/s,
    );
  });
});

describe('KF-D16 "The three build paths choose the engine differently" in PDF View', () => {
  it("v5: a suggestion that removes fontspec: PDF View's Proposed and verify both choose pdflatex, the Original stays xelatex", async () => {
    const { dir, build } = fontspecProjectInExtension(LATEX_WORKSHOP_DEFAULT);
    const revisionId = suggest(dir, 'preamble.tex', FONTSPEC_LINES, '\\usepackage[T1]{fontenc}\n');
    const proposed = (await build('proposed')).result;
    // Nothing in the Proposed text asks for another engine, so LaTeX Workshop's recipe decides.
    expect(proposed).toMatchObject({
      ok: true,
      engine: 'pdflatex',
      engineSource: 'recipe',
      engineReason: 'the LaTeX Workshop recipe runs pdflatex',
    });
    expect(proposed.command).toContain('-pdf');
    const verify = verifyProject(dir, { revisionIds: [revisionId], shadowCompile: true });
    expect(verify.summary.shadowCompile).toMatchObject({
      ok: true,
      engine: 'pdflatex',
      engineSource: 'default',
    });
    const original = (await build('canonical')).result;
    expect(original).toMatchObject({ ok: true, engine: 'xelatex', engineSource: 'packages' });
  });
});

describe('KF-D17 "When the Proposed build failed, PDF View kept showing the last good Original PDF with only \'compilation failed\'"', () => {
  /** A failed build as core reports it: pdfLaTeX, its first LaTeX error, its kept log. */
  function failedBuild(
    dir: string,
    mode: 'canonical' | 'proposed' | 'redline',
    extra: Partial<RenderPdfResult> = {},
  ): RenderPdfResult {
    const logPath = path.join(
      dir,
      'palimtex',
      'build',
      'latest',
      `article-${mode}`,
      'failed-build.log',
    );
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, 'This is pdfTeX\n! Fatal Package fontspec Error\n');
    return {
      ok: false,
      hasWarnings: true,
      compileRoot: path.join(dir, 'src'),
      rootTex: 'article.tex',
      mode,
      engine: 'pdflatex',
      outputDir: '',
      outDir: '',
      exitCode: 12,
      durationMs: 5,
      logTail: 'Latexmk: Errors, so I did not complete making targets',
      latexErrors: [
        './sections/setup.tex:3: Fatal Package fontspec Error: The fontspec package requires either XeTeX or LuaTeX.\nl.3 \\usepackage{fontspec}',
      ],
      logPath,
      ...(mode === 'redline' ? { isRedline: true, nonFatal: true } : {}),
      ...extra,
    };
  }

  /** PDF View on the main text's Original, its builds answered by `runner`. */
  async function onOriginal(runner: ShadowBuildRunner) {
    const dir = project();
    const original = publish(dir, 'canonical');
    const calls: Array<Parameters<ShadowBuildRunner>[1]> = [];
    const m = manager(dir, async (root, opts) => {
      calls.push(opts);
      return runner(root, opts);
    });
    await m.openRenderedPdf(dir, resultFor(dir, original));
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    return { dir, original, m, panel, calls };
  }

  it('v1 (original): a Proposed build fails with the Original on screen: the banner names the build, engine, error and the Original shown', async () => {
    const { original, panel } = await onOriginal(async (root, opts) =>
      failedBuild(root, opts.mode ?? 'proposed'),
    );
    await panel.send({ type: 'pdf.switchMode', mode: 'proposed' });
    const { failure } = panel.last('pdf.buildFailure');
    expect(failure).toMatchObject({
      mode: 'proposed',
      engine: 'pdflatex',
      error: { file: 'sections/setup.tex', line: 3, message: expect.stringContaining('fontspec') },
      shown: { mode: 'canonical', publishedAt: original.publishedAt },
      canRetryXelatex: true,
      hasLog: true,
    });
    expect(describeBuildFailure(failure!).stale).toBe(
      `Showing Original from ${localTimeLabel(original.publishedAt)} — Proposed build failed`,
    );
    // The toolbar names the PDF on screen, not the build that failed.
    expect(panel.last('pdf.stateUpdate').mode).toBe('canonical');
    expect(panel.last('pdf.compileStatus')).toMatchObject({
      status: 'error',
      message: 'Proposed build failed',
    });
  });

  it('v2: a Redline build fails: the banner names the Redline', async () => {
    const { dir, panel } = await onOriginal(async (root, opts) =>
      failedBuild(root, opts.mode ?? 'proposed'),
    );
    suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    await panel.send({ type: 'pdf.switchMode', mode: 'redline' });
    expect(panel.last('pdf.buildFailure').failure).toMatchObject({
      mode: 'redline',
      shown: { mode: 'canonical' },
      error: { file: 'sections/setup.tex', line: 3 },
    });
    expect(panel.last('pdf.stateUpdate').mode).toBe('canonical');
  });

  it('v3: an Original build fails with an older Original on screen: labelled with its time', async () => {
    const { original, panel } = await onOriginal(async (root, opts) =>
      failedBuild(root, opts.mode ?? 'proposed'),
    );
    await panel.send({ type: 'pdf.refresh' });
    const { failure } = panel.last('pdf.buildFailure');
    expect(failure).toMatchObject({
      mode: 'canonical',
      shown: { mode: 'canonical', publishedAt: original.publishedAt },
    });
    expect(describeBuildFailure(failure!).stale).toBe(
      `Showing Original from ${localTimeLabel(original.publishedAt)} — Original build failed`,
    );
  });

  it('v4: Retry with XeLaTeX builds that mode with XeLaTeX as the palimtex.engine setting would (the recipe made to run it), for that build only, and the banner clears', async () => {
    vscodeState.settings.recipes = [{ name: 'latexmk', tools: ['latexmk'] }];
    vscodeState.settings.tools = [
      { name: 'latexmk', command: 'latexmk', args: ['-pdf', '-synctex=1', '%DOC%'] },
    ];
    const { dir, panel, calls } = await onOriginal(async (root, opts) =>
      opts.engine === 'xelatex'
        ? resultFor(root, publish(root, 'proposed'))
        : failedBuild(root, opts.mode ?? 'proposed'),
    );
    /** A build's options without its cancel signal and progress callback. */
    const asked = (opts: (typeof calls)[number] | undefined) =>
      Object.fromEntries(
        Object.entries(opts ?? {}).filter(([key]) => key !== 'signal' && key !== 'onProgress'),
      );
    await panel.send({ type: 'pdf.switchMode', mode: 'proposed' });
    const failed = asked(calls.at(-1));
    expect(failed.customCommand).toBeDefined();
    expect(failed.engine).toBeUndefined();
    expect(panel.last('pdf.buildFailure').failure).toBeDefined();

    // The same build with an explicit engine, the option the palimtex.engine setting gives.
    await panel.send({ type: 'pdf.retryBuild', mode: 'proposed', engine: 'xelatex' });
    expect(asked(calls.at(-1))).toEqual({ ...failed, engine: 'xelatex' });
    expect(panel.last('pdf.buildFailure').failure).toBeUndefined();
    expect(panel.last('pdf.load')).toMatchObject({ mode: 'proposed' });
    expect(panel.last('pdf.load').nonFatalError).toMatch(
      /Built with XeLaTeX, as asked for this build\. To build with it every time, set palimtex\.engine to xelatex\./,
    );
    // The next build is the document's own choice again (or the setting's).
    await panel.send({ type: 'pdf.refresh' });
    expect(asked(calls.at(-1)).engine).toBeUndefined();
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('v5: a build stopped before TeX ran (a copy that stalled) still names the build that failed', async () => {
    const { panel } = await onOriginal(async () => {
      throw new Error('Copying src/figures/main/diagram.png into the build folder stalled');
    });
    await panel.send({ type: 'pdf.switchMode', mode: 'proposed' });
    expect(panel.last('pdf.buildFailure').failure).toMatchObject({
      mode: 'proposed',
      stoppedBeforeTex: expect.stringContaining('src/figures/main/diagram.png'),
      shown: { mode: 'canonical' },
      hasLog: false,
    });
    expect(panel.last('pdf.stateUpdate').mode).toBe('canonical');
  });

  it('v6: a build that already retried with XeLaTeX by itself says so, failed or not', async () => {
    const retry = { from: 'pdflatex', to: 'xelatex', reason: 'fontspec needs XeTeX or LuaTeX' };
    let succeed = false;
    const { panel } = await onOriginal(async (root, opts) =>
      succeed
        ? ({
            ...resultFor(root, publish(root, 'proposed')),
            engine: 'xelatex',
            engineRetry: retry,
          } as RenderPdfResult)
        : failedBuild(root, opts.mode ?? 'proposed', {
            engine: 'xelatex',
            engineRetry: retry,
          } as Partial<RenderPdfResult>),
    );
    await panel.send({ type: 'pdf.switchMode', mode: 'proposed' });
    const { failure } = panel.last('pdf.buildFailure');
    expect(failure).toMatchObject({
      engine: 'xelatex',
      engineRetry: retry,
      canRetryXelatex: false,
    });
    expect(describeBuildFailure(failure!).lines[0]).toContain('Retried with XeLaTeX');

    succeed = true;
    await panel.send({ type: 'pdf.refresh' });
    expect(panel.last('pdf.load').nonFatalError).toMatch(/Retried with XeLaTeX/);
  });

  it('v7: Open log opens the failed build’s kept log; without one, the PalimTeX output', async () => {
    let fail: () => RenderPdfResult = () => {
      throw new Error('unset');
    };
    const { dir, panel } = await onOriginal(async () => fail());
    fail = () => failedBuild(dir, 'proposed');
    await panel.send({ type: 'pdf.switchMode', mode: 'proposed' });
    await panel.send({ type: 'pdf.openBuildLog' });
    expect(vscodeState.shownDocuments).toEqual([failedBuild(dir, 'proposed').logPath]);
    // The PalimTeX output carries the failure too, not only a toast.
    expect(vscodeState.outputLines.join('\n')).toMatch(/Proposed build failed/);

    fail = () => failedBuild(dir, 'proposed', { logPath: undefined });
    await panel.send({ type: 'pdf.switchMode', mode: 'proposed' });
    await panel.send({ type: 'pdf.openBuildLog' });
    expect(vscodeState.shownDocuments).toHaveLength(1);
    expect(vscodeState.outputShown).toBe(1);
  });
});

/**
 * The event log tailer as the extension wires it: what others appended (the CLI, an agent)
 * reaches every PDF View of the project as one update not asked for by a host action.
 */
function tailEvents(dir: string, m: PalimtexPdfViewManager) {
  const seen: Array<{ events: Parameters<PalimtexPdfViewManager['applyUpdate']>[0]['events'] }> =
    [];
  const tailer = new EventLogTailer(dir, (events) => seen.push({ events }));
  tailer.start();
  tailers.push(tailer);
  return async () => {
    tailer.poll();
    const events = seen.splice(0).flatMap((batch) => batch.events);
    if (events.length === 0) return;
    await m.applyUpdate({
      projectRoot: dir,
      state: readCurrentState(dir),
      events,
      full: false,
      changes: describeChanges(events),
      resyncDocs: false,
      requested: false,
      files: projectFiles(dir),
    });
  };
}

describe('KF-D18 "the CLI rendered a new Original, but PDF View kept showing the old one"', () => {
  const loads = (panel: (typeof vscodeState.panels)[number]) =>
    panel.posted.filter((msg) => msg.type === 'pdf.load');
  const noCompile = async (): Promise<RenderPdfResult> => {
    throw new Error('no compile expected');
  };

  /** The managed PDF View on the main text's Original, with the event tailer. */
  async function onOriginal() {
    const dir = project();
    const original = publish(dir, 'canonical');
    const m = manager(dir, noCompile);
    await m.openRenderedPdf(dir, resultFor(dir, original));
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    return { dir, original, m, panel, update: tailEvents(dir, m) };
  }

  it('v1 (original): a CLI render with PDF View open on the Original: the view loads the new build', async () => {
    const { dir, panel, update } = await onOriginal();
    const before = loads(panel).length;
    const cli = publish(dir, 'canonical');
    await update();
    expect(loads(panel)).toHaveLength(before + 1);
    expect(panel.last('pdf.load')).toMatchObject({
      mode: 'canonical',
      pdfBuildHash: cli.pdfSha256,
    });
    expect(panel.last('pdf.versionState')).toMatchObject({
      followLatest: true,
      displayedBuildId: cli.buildId,
    });
  });

  // Since 2026-12-08 (project shape) rendered_pdfs/ is the render folder, and palimtex/rendered/
  // the older one a project keeps until it is tidied.
  it('v2: an Explorer-opened copy in rendered_pdfs/ follows the next CLI render', async () => {
    const dir = project();
    const old = publish(dir, 'canonical');
    const copy = path.join(dir, 'rendered_pdfs', 'article.pdf');
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(dir, ...old.artifacts.pdfRelPath!.split('/')), copy);
    const m = manager(dir, noCompile);
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const opened = (
      vscode.window as unknown as {
        createWebviewPanel: (...args: unknown[]) => vscode.WebviewPanel;
      }
    ).createWebviewPanel('palimtex.pdfView', 'article.pdf', {}, {});
    await m.resolveCustomEditor(m.openCustomDocument(vscode.Uri.file(copy)), opened);
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    const update = tailEvents(dir, m);
    const cli = publish(dir, 'canonical');
    await update();
    expect(panel.last('pdf.load')).toMatchObject({
      mode: 'canonical',
      pdfBuildHash: cli.pdfSha256,
    });
  });

  /** A PDF opened from the Explorer, as VS Code opens it in PDF View. */
  async function openCopy(dir: string, m: PalimtexPdfViewManager, file: string) {
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const opened = (
      vscode.window as unknown as {
        createWebviewPanel: (...args: unknown[]) => vscode.WebviewPanel;
      }
    ).createWebviewPanel('palimtex.pdfView', path.basename(file), {}, {});
    await m.resolveCustomEditor(m.openCustomDocument(vscode.Uri.file(file)), opened);
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    return panel;
  }

  it('v2c: an older-folder copy left behind by a later build opens on that build, and says so', async () => {
    const dir = project();
    const old = publish(dir, 'canonical');
    const copy = path.join(dir, 'rendered_pdfs', 'article.pdf');
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(dir, ...old.artifacts.pdfRelPath!.split('/')), copy);
    const written = new Date(Date.now() - 60_000);
    fs.utimesSync(copy, written, written);
    const cli = publish(dir, 'canonical');
    const panel = await openCopy(dir, manager(dir, noCompile), copy);
    expect(loads(panel)).toHaveLength(1);
    expect(panel.last('pdf.load').pdfBuildHash).toBe(cli.pdfSha256);
    expect(panel.last('pdf.load').nonFatalError).toMatch(
      /rendered_pdfs\/article\.pdf is an older copy: showing the latest Original/,
    );
  });

  it('v2d: a copy written after the latest build (another tool built it) opens as it is', async () => {
    const dir = project();
    publish(dir, 'canonical');
    const copy = path.join(dir, 'rendered_pdfs', 'article.pdf');
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, '%PDF-1.4\n% built by another tool\ntrailer\n<<>>\n%%EOF\n');
    const panel = await openCopy(dir, manager(dir, noCompile), copy);
    expect(panel.last('pdf.load').pdfBuildHash).toBe(sha256(fs.readFileSync(copy)));
  });

  it("v2b: the older render folder's top copy (palimtex/rendered/, in a project set up by an older version) opened from the Explorer follows too", async () => {
    const dir = project();
    // Set up before the render folder was named in the config, not yet tidied.
    const configPath = path.join(dir, 'palimtex', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    delete config.renderDir;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    const old = publish(dir, 'canonical');
    const copy = path.join(dir, 'palimtex', 'rendered', 'article.pdf');
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(dir, ...old.artifacts.pdfRelPath!.split('/')), copy);
    const m = manager(dir, noCompile);
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const opened = (
      vscode.window as unknown as {
        createWebviewPanel: (...args: unknown[]) => vscode.WebviewPanel;
      }
    ).createWebviewPanel('palimtex.pdfView', 'article.pdf', {}, {});
    await m.resolveCustomEditor(m.openCustomDocument(vscode.Uri.file(copy)), opened);
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    const update = tailEvents(dir, m);
    const cli = publish(dir, 'canonical');
    await update();
    expect(panel.last('pdf.load')).toMatchObject({ pdfBuildHash: cli.pdfSha256 });
    // A supplement build later leaves the main text's copy alone.
    const before = loads(panel).length;
    publish(dir, 'canonical', SUPP);
    await update();
    expect(loads(panel)).toHaveLength(before);
  });

  it('v3: an older build opened from History stays on screen when a new one is published', async () => {
    const { dir, original, panel, update } = await onOriginal();
    publish(dir, 'canonical');
    await update();
    await panel.send({ type: 'pdf.openBuild', buildId: original.buildId });
    expect(panel.last('pdf.load').pdfBuildHash).toBe(original.pdfSha256);
    const before = loads(panel).length;
    publish(dir, 'canonical');
    await update();
    expect(loads(panel)).toHaveLength(before);
    expect(panel.last('pdf.versionState')).toMatchObject({
      followLatest: false,
      displayedBuildId: original.buildId,
    });
  });

  it('v4: a CLI Proposed render does not replace the Original on screen', async () => {
    const { dir, original, panel, update } = await onOriginal();
    const before = loads(panel).length;
    publish(dir, 'proposed');
    await update();
    expect(loads(panel)).toHaveLength(before);
    expect(panel.last('pdf.load')).toMatchObject({
      mode: 'canonical',
      pdfBuildHash: original.pdfSha256,
    });
  });

  it("v5: the supplement's build does not replace the main text's Original", async () => {
    const { dir, original, panel, update } = await onOriginal();
    const before = loads(panel).length;
    publish(dir, 'canonical', SUPP);
    await update();
    expect(loads(panel)).toHaveLength(before);
    expect(panel.last('pdf.load').pdfBuildHash).toBe(original.pdfSha256);
  });

  it("v6: PDF View's own build is loaded once, not again when its event comes back", async () => {
    const dir = project();
    const original = publish(dir, 'canonical');
    const m = manager(dir, async () => resultFor(dir, publish(dir, 'canonical')));
    await m.openRenderedPdf(dir, resultFor(dir, original));
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    const update = tailEvents(dir, m);
    const before = loads(panel).length;
    await panel.send({ type: 'pdf.refresh' });
    await update();
    expect(loads(panel)).toHaveLength(before + 1);
  });

  it('v7: a comment draft on an Explorer-opened copy stays through the next CLI render and the Proposed toggle (D21)', async () => {
    const dir = project();
    const old = publish(dir, 'canonical');
    const copy = path.join(dir, 'rendered_pdfs', 'article.pdf');
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(dir, ...old.artifacts.pdfRelPath!.split('/')), copy);
    // Its SyncTeX beside it: the copy can show the Proposed PDF too.
    fs.writeFileSync(path.join(dir, 'rendered_pdfs', 'article.synctex.gz'), '');
    const m = manager(dir, async (root) => resultFor(root, publish(root, 'proposed')));
    const panel = await openCopy(dir, m, copy);
    const { scope } = panel.last('pdf.drafts');
    const typed: PdfCommentDraft = {
      anchor: {
        page: 1,
        rects: [{ x: 72, y: 80, w: 120, h: 10 }],
        selectedText: 'the slowest station',
        isRegionSelection: false,
      },
      body: 'Say which station.',
      updatedAt: 1,
    };
    await panel.send({ type: 'pdf.draftsChanged', scope, drafts: [typed] });
    const mark = panel.posted.length;
    const update = tailEvents(dir, m);
    const cli = publish(dir, 'canonical');
    await update();
    expect(panel.last('pdf.load').pdfBuildHash).toBe(cli.pdfSha256);
    await panel.send({ type: 'pdf.switchMode', mode: 'proposed' });
    expect(panel.last('pdf.load').mode).toBe('proposed');
    // The view is never handed another list in place of the drafts it has.
    expect(panel.posted.slice(mark).filter((msg) => msg.type === 'pdf.drafts')).toEqual([]);
    // Opened again from the Explorer, the copy gets its draft back.
    const again = await openCopy(dir, m, copy);
    expect(again.last('pdf.drafts')).toMatchObject({ scope, drafts: [typed] });
  });
});

describe('KF-D22 "the agent changed the paper, and PDF View did not show what it changed"', () => {
  const AGENT = { kind: 'agent' as const, name: 'review-agent' };
  const FINDINGS = 'src/sections/findings.tex';
  const APPROACH = 'src/sections/approach.tex';
  const SENTENCE = 'shortened the slowest station';
  const LOG_LINES = Array.from(
    { length: 110 },
    (_, i) => `Shift ${i + 1} logged a cycle time of ${40 + (i % 7)} seconds at the press station.`,
  );
  const kept: string[] = [];
  afterAll(() => {
    for (const dir of kept) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The two-doc paper with invented additions: a TikZ diagram, and a quoted log that runs over pages. */
  function markedProject(keep = false): string {
    const dir = keep ? fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-marks-')) : copyFixture();
    if (keep) {
      kept.push(dir);
      fs.cpSync(FIXTURE, dir, { recursive: true });
    }
    const edit = (rel: string, change: (text: string) => string) => {
      const file = path.join(dir, rel);
      fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
    };
    edit(MAIN, (text) =>
      text.replace('\\usepackage{amsmath}\n', '\\usepackage{amsmath}\n\\usepackage{tikz}\n'),
    );
    edit(
      APPROACH,
      (text) =>
        `${text}\n\\begin{center}\n\\begin{tikzpicture}\n\\node (a) at (0,0) {Station A};\n\\node (b) at (5,0) {Station B};\n\\draw[->] (a) -- (b);\n\\end{tikzpicture}\n\\end{center}\n`,
    );
    edit(FINDINGS, (text) => `${text}\n\\begin{quote}\n${LOG_LINES.join('\n')}\n\\end{quote}\n`);
    initProject(dir, { rootTex: MAIN });
    setProjectRoots(dir, [
      { path: MAIN, role: 'main' },
      { path: SUPP, role: 'supplement' },
    ]);
    return dir;
  }

  const span = (dir: string, rel: string, from: string, to?: string) => {
    const text = fs.readFileSync(path.join(dir, rel), 'utf8');
    const at = text.indexOf(from);
    const end = to === undefined ? at + from.length : text.indexOf(to, at) + to.length;
    return { text, at, end };
  };

  /** One agent batch: a sentence, the title's size, the quoted log removed, a diagram label. */
  function agentBatch(dir: string) {
    const commentId = comment(dir, FINDINGS, SENTENCE);
    const sentence = span(dir, FINDINGS, SENTENCE);
    const title = span(dir, MAIN, '\\title{');
    const log = span(dir, FINDINGS, '\\begin{quote}', '\\end{quote}\n');
    const label = span(dir, APPROACH, 'Station B');
    const out = proposeRevisions(dir, AGENT, {
      batchName: 'Answers to the second round',
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [
            makeOp(
              sentence.text,
              FINDINGS,
              sentence.at,
              sentence.end,
              'cut the slowest station by a fifth',
              'replace',
            ),
          ],
          explanation: 'Say by how much',
          commentIds: [commentId],
        },
        {
          sourceOps: [makeOp(title.text, MAIN, title.end, title.end, '\\LARGE ', 'insert')],
          explanation: 'A larger title',
        },
        {
          sourceOps: [makeOp(log.text, FINDINGS, log.at, log.end, '', 'delete')],
          explanation: 'Drop the shift log',
        },
        {
          sourceOps: [makeOp(label.text, APPROACH, label.at, label.end, 'Station C', 'replace')],
          explanation: 'Name the second station',
        },
      ],
    });
    const [sentenceId, titleId, logId, labelId] = out.revisions.map((r) => r.revisionId);
    return {
      commentId,
      sentenceId: sentenceId!,
      titleId: titleId!,
      logId: logId!,
      labelId: labelId!,
    };
  }

  /** A manager whose agent-change wait is over at once, counting the builds it runs. */
  function counted(dir: string, runner: ShadowBuildRunner) {
    const runs: Array<Parameters<ShadowBuildRunner>[1]> = [];
    const m = manager(dir, async (root, opts) => {
      runs.push(opts);
      return runner(root, opts);
    });
    (m as unknown as { agentSettleMs: number }).agentSettleMs = 0;
    return { m, runs };
  }
  const realBuild: ShadowBuildRunner = (root, opts) => renderPdfAsync(root, opts);
  const standIn =
    (dir: string): ShadowBuildRunner =>
    async (_root, opts) =>
      resultFor(dir, publish(dir, opts.mode === 'canonical' ? 'canonical' : 'proposed'));
  const opened = async (count = 1) => {
    await vi.waitFor(() => expect(vscodeState.panels).toHaveLength(count), {
      timeout: 90_000,
      interval: 50,
    });
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    return panel;
  };
  const pinsOf = (overlays: PdfOverlayPin[], id: string) =>
    overlays.filter((pin) => pin.id === id && pin.kind === 'revision');

  /** Real builds: the Original as Render PDF left it, then one agent batch seen by the tailer. */
  let shared:
    | Promise<{
        batch: ReturnType<typeof agentBatch>;
        shownWith: unknown;
        proposed: Extract<PdfHostToWebviewMessage, { type: 'pdf.load' }>;
        original: Extract<PdfHostToWebviewMessage, { type: 'pdf.load' }>;
        runs: number;
      }>
    | undefined;
  function agentChangesShown() {
    shared ??= (async () => {
      const dir = markedProject(true);
      const built = await renderPdfAsync(dir, {
        mode: 'canonical',
        compileRoot: path.join(dir, 'src'),
        rootTex: 'article.tex',
      });
      expect(built.ok, built.logTail).toBe(true);
      const { m, runs } = counted(dir, realBuild);
      const update = tailEvents(dir, m);
      const batch = agentBatch(dir);
      await update();
      const panel = await opened();
      const proposed = panel.last('pdf.load');
      const proposedRuns = runs.length;
      await panel.send({ type: 'pdf.switchMode', mode: 'canonical' });
      const original = panel.last('pdf.load');
      return { batch, shownWith: panel.shownWith, proposed, original, runs: proposedRuns };
    })();
    return shared;
  }

  it('v1 (original): an agent batch replacing a sentence: PDF View opens beside, without focus, on the Proposed PDF with the change marked', async () => {
    const { batch, shownWith, proposed, runs } = await agentChangesShown();
    expect(shownWith).toMatchObject({ viewColumn: vscode.ViewColumn.Beside, preserveFocus: true });
    expect(runs).toBe(1);
    expect(proposed.mode).toBe('proposed');
    const [mark] = pinsOf(proposed.overlays, batch.sentenceId);
    expect(mark?.rects.length).toBeGreaterThan(0);
    expect(mark?.change).toMatchObject({
      kind: 'replace',
      inserted: 'cut the slowest station by a fifth',
      deleted: SENTENCE,
      answers: [
        {
          commentId: batch.commentId,
          shown: `${HUMAN.name} · ${Number(batch.commentId.slice(-3))}`,
          body: `About: ${SENTENCE}`,
        },
      ],
    });
  }, 120_000);

  it('v2: a title font size change is marked at the title on the first page', async () => {
    const { batch, proposed } = await agentChangesShown();
    const [mark] = pinsOf(proposed.overlays, batch.titleId);
    expect(mark).toMatchObject({ page: 1, change: { kind: 'insert', inserted: '\\LARGE ' } });
    expect(mark!.rects[0]!.y).toBeLessThan(250);
  }, 120_000);

  it('v3: a removed environment spanning pages: a margin mark where it was, and a mark on each Original page it covered', async () => {
    const { batch, proposed, original } = await agentChangesShown();
    const [mark] = pinsOf(proposed.overlays, batch.logId);
    expect(mark?.change?.kind).toBe('delete');
    expect(mark?.change?.deleted).toContain(LOG_LINES[0]);
    expect(mark!.rects).toHaveLength(1);
    expect(mark!.rects[0]!.w).toBeLessThanOrEqual(10);
    const pages = new Set(pinsOf(original.overlays, batch.logId).map((pin) => pin.page));
    expect(pages.size).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it('v4: a TikZ label change is marked in the diagram', async () => {
    const { batch, proposed } = await agentChangesShown();
    const [mark] = pinsOf(proposed.overlays, batch.labelId);
    expect(mark?.change).toMatchObject({
      kind: 'replace',
      inserted: 'Station C',
      deleted: 'Station B',
    });
    expect(mark!.rects.length).toBeGreaterThan(0);
  }, 120_000);

  it('v5: a human Suggesting edit builds nothing and opens nothing', async () => {
    const dir = project();
    const { m, runs } = counted(dir, standIn(dir));
    const update = tailEvents(dir, m);
    suggest(dir, FINDINGS, 'shortened', 'cut');
    await update();
    await settle(100);
    expect(runs).toHaveLength(0);
    expect(vscodeState.panels).toHaveLength(0);
    expect(vscodeState.infos).toEqual([]);
  });

  it('v6: with showAgentChanges "notify", it says what the agent changed and builds only on Show in PDF', async () => {
    vscodeState.settings.showAgentChanges = 'notify';
    const dir = project();
    const { m, runs } = counted(dir, standIn(dir));
    const update = tailEvents(dir, m);
    agentSuggestion(dir);
    await update();
    await vi.waitFor(() => expect(vscodeState.infos).toHaveLength(1));
    expect(vscodeState.infos[0]).toMatch(/review-agent proposed 1 change to src\/article\.tex/);
    expect(runs).toHaveLength(0);
    expect(vscodeState.panels).toHaveLength(0);

    vscodeState.infoAnswers.push('Show in PDF');
    agentSuggestion(dir, 'Error rates', 'Error counts');
    await update();
    const panel = await opened();
    expect(runs).toHaveLength(1);
    expect(panel.last('pdf.load').mode).toBe('proposed');
  });

  it('v7: with showAgentChanges "off", nothing is built, opened or said', async () => {
    vscodeState.settings.showAgentChanges = 'off';
    const dir = project();
    const { m, runs } = counted(dir, standIn(dir));
    const update = tailEvents(dir, m);
    agentSuggestion(dir);
    await update();
    await settle(100);
    expect(runs).toHaveLength(0);
    expect(vscodeState.panels).toHaveLength(0);
    expect(vscodeState.infos).toEqual([]);
  });

  it('v8: Accept on a mark accepts only that suggestion; Reject rejects only its own', async () => {
    const dir = project();
    const { m } = counted(dir, standIn(dir));
    const update = tailEvents(dir, m);
    const first = agentSuggestion(dir);
    const second = agentSuggestion(dir, 'Error rates', 'Error counts');
    await update();
    const panel = await opened();
    await panel.send({ type: 'pdf.reviewSuggestion', revisionId: first, action: 'accept' });
    let state = readCurrentState(dir);
    expect(state.revisions.get(first)?.status).toBe('accepted');
    expect(state.revisions.get(second)?.status).toBe('pending');
    expect(fs.readFileSync(path.join(dir, FINDINGS), 'utf8')).toContain('cut the slowest station');
    await panel.send({ type: 'pdf.reviewSuggestion', revisionId: second, action: 'reject' });
    state = readCurrentState(dir);
    expect(state.revisions.get(second)?.status).toBe('rejected');
  });

  it('v9: with PDF View already open on the Original, it turns to the marked Proposed PDF there, without focus', async () => {
    const dir = project();
    const original = publish(dir, 'canonical');
    const { m, runs } = counted(dir, standIn(dir));
    await m.openRenderedPdf(dir, resultFor(dir, original));
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    const update = tailEvents(dir, m);
    agentSuggestion(dir);
    await update();
    await vi.waitFor(() => expect(panel.last('pdf.load').mode).toBe('proposed'));
    expect(runs).toHaveLength(1);
    expect(vscodeState.panels).toHaveLength(1);
    expect(panel.reveals.at(-1)).toMatchObject({ preserveFocus: true });
  });

  it('KF-D126 v6: Accept and Reject on a mark are for all decided together, and the mark says there are others', async () => {
    const dir = project();
    const { m } = counted(dir, realBuild);
    const update = tailEvents(dir, m);
    const together = (...edits: Array<[string, string]>) => {
      const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
      return proposeRevisions(dir, AGENT, {
        batchName: 'One idea',
        origin: 'agent_structured',
        revisions: edits.map(([find, replacement]) => {
          const at = text.indexOf(find);
          return {
            groupId: edits[0]![0],
            explanation: 'The same word everywhere',
            sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
          };
        }),
      }).revisions.map((rev) => rev.revisionId) as [string, string];
    };
    const [first, second] = together(['second layout', 'later layout'], ['slowest', 'longest']);
    const alone = agentSuggestion(dir, 'Error rates', 'Error counts');
    await update();
    const panel = await opened();
    const { overlays } = panel.last('pdf.load');
    const says = (id: string) => pinsOf(overlays, id)[0]?.change?.alsoOthers;
    expect([says(first), says(second), says(alone)]).toEqual([true, true, undefined]);

    const statusOf = (id: string) => readCurrentState(dir).revisions.get(id)?.status;
    await panel.send({ type: 'pdf.reviewSuggestion', revisionId: second, action: 'reject' });
    expect([first, second, alone].map(statusOf)).toEqual(['rejected', 'rejected', 'pending']);
    const [third, fourth] = together(['shift', 'day'], ['are reported', 'are given']);
    await panel.send({ type: 'pdf.reviewSuggestion', revisionId: fourth, action: 'accept' });
    expect([third, fourth, alone].map(statusOf)).toEqual(['accepted', 'accepted', 'pending']);
  });

  it('v10: a suggestion the person already typed in (D25) gets no mark and no Accept; a stale Accept on it is refused', async () => {
    const dir = project();
    const { m } = counted(dir, realBuild);
    const update = tailEvents(dir, m);
    const typed = agentSuggestion(dir);
    const other = agentSuggestion(dir, 'Error rates', 'Error counts');
    const file = path.join(dir, FINDINGS);
    fs.writeFileSync(
      file,
      fs.readFileSync(file, 'utf8').replace(SENTENCE, 'cut the slowest station'),
    );
    checkRevisionsAgainstDisk(dir);
    expect(readCurrentState(dir).revisions.get(typed)?.status).toBe('already_applied');
    await update();
    const panel = await opened();
    const proposed = panel.last('pdf.load');
    expect(proposed.mode).toBe('proposed');
    expect(pinsOf(proposed.overlays, typed)).toEqual([]);
    const [mark] = pinsOf(proposed.overlays, other);
    expect(mark?.change).toMatchObject({ kind: 'replace', inserted: 'Error counts' });
    expect(mark?.rects.length).toBeGreaterThan(0);

    // A card left open from before the change: its Accept is refused, nothing is accepted.
    await panel.send({ type: 'pdf.reviewSuggestion', revisionId: typed, action: 'accept' });
    expect(vscodeState.errors.join('\n')).toMatch(/already/i);
    const state = readCurrentState(dir);
    expect(state.revisions.get(typed)?.status).toBe('already_applied');
    expect(state.revisions.get(other)?.status).toBe('pending');
  }, 60_000);

  /** One agent suggestion on the findings, alone in its batch. */
  function agentSuggestion(dir: string, find = SENTENCE, replacement = 'cut the slowest station') {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(find);
    return proposeRevisions(dir, AGENT, {
      batchName: find,
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
          explanation: find,
        },
      ],
    }).revisions[0]!.revisionId;
  }
});

describe('KF-D23 "the agent had already built the Proposed PDF, and PDF View built it again"', () => {
  it('v1 (original): the Proposed PDF the agent rendered after its batch is shown, not built again', async () => {
    const dir = project();
    const runs: unknown[] = [];
    const m = manager(dir, async () => {
      runs.push(1);
      throw new Error('no compile expected');
    });
    (m as unknown as { agentSettleMs: number }).agentSettleMs = 0;
    const update = tailEvents(dir, m);
    const text = fs.readFileSync(path.join(dir, 'src/sections/findings.tex'), 'utf8');
    const at = text.indexOf('shortened');
    proposeRevisions(
      dir,
      { kind: 'agent', name: 'review-agent' },
      {
        batchName: 'One change',
        origin: 'agent_structured',
        revisions: [
          {
            sourceOps: [makeOp(text, 'src/sections/findings.tex', at, at + 9, 'cut', 'replace')],
            explanation: 'Shorter',
          },
        ],
      },
    );
    const cli = await renderPdfAsync(dir, {
      mode: 'proposed',
      compileRoot: path.join(dir, 'src'),
      rootTex: 'article.tex',
      actor: { kind: 'agent', name: 'review-agent' },
    });
    expect(cli.ok, cli.logTail).toBe(true);
    await update();
    await vi.waitFor(() => expect(vscodeState.panels).toHaveLength(1), { timeout: 30_000 });
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    expect(panel.last('pdf.load')).toMatchObject({
      mode: 'proposed',
      pdfBuildHash: cli.pdfBuildHash,
    });
    expect(runs).toHaveLength(0);
  }, 60_000);
});

describe('KF-D24 "accept the rest directly" … "The only way to do that was `batch accept --human-confirm --author <human>`, which records a human actor" (the review sidebar)', () => {
  const INTRO = 'src/sections/introduction.tex';
  const WORDS = 'accept the rest directly';

  it("v6: the Resolved card of a suggestion an agent accepted on the person's instruction says so, quoted", () => {
    const dir = project();
    const text = fs.readFileSync(path.join(dir, INTRO), 'utf8');
    const find = 'balance work across stations';
    const at = text.indexOf(find);
    const agent = { kind: 'agent' as const, name: 'review-agent' };
    const { batch, revisions } = proposeRevisions(dir, agent, {
      batchName: 'Wording',
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [
            makeOp(text, INTRO, at, at + find.length, 'spread work over stations', 'replace'),
          ],
          explanation: 'Shorter',
        },
      ],
    });
    acceptBatch(dir, { ...agent, onBehalfOf: 'reviewer', instruction: WORDS }, batch.batchId);
    const card = buildSidebarSnapshot(dir, { includeVerify: false }).historicalRevisions.find(
      (r) => r.revisionId === revisions[0]!.revisionId,
    );
    expect(card).toMatchObject({
      status: 'accepted',
      decisionActor: 'review-agent',
      decided: `accepted by review-agent on behalf of reviewer: "${WORDS}"`,
    });
  });
});

describe('KF-D25 "The passage it inserts is already in …" (the review sidebar)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const AFTER = 'the slowest station (Supplementary Figure S1).';
  const PASSAGE = ' Station four gained the most, since it no longer waited for parts.';
  const agent = { kind: 'agent' as const, name: 'review-agent' };

  /** A batch: the passage inserted after AFTER, and optionally one wording change. */
  function suggest(dir: string, withWording = false) {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(AFTER) + AFTER.length;
    const word = text.indexOf('second layout');
    const { revisions } = proposeRevisions(dir, agent, {
      batchName: 'Findings',
      origin: 'agent_structured',
      revisions: [
        { sourceOps: [makeOp(text, FINDINGS, at, at, PASSAGE, 'insert')], explanation: 'Say why' },
        ...(withWording
          ? [
              {
                sourceOps: [makeOp(text, FINDINGS, word, word + 13, 'new layout', 'replace')],
                explanation: 'Name it',
              },
            ]
          : []),
      ],
    });
    return revisions.map((r) => r.revisionId);
  }
  /** The person types the passage in and saves, as in the editor. */
  function typeInAndSave(
    dir: string,
    typeIn = (text: string) => text.replace(AFTER, `${AFTER}${PASSAGE}`),
  ) {
    const abs = path.join(dir, FINDINGS);
    const typed = typeIn(fs.readFileSync(abs, 'utf8'));
    fs.writeFileSync(abs, typed);
    for (const listener of vscodeState.saveListeners) {
      listener({ uri: vscode.Uri.file(abs), getText: () => typed });
    }
  }
  function activated(dir: string) {
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
  }
  const cardOf = (dir: string, id: string) =>
    buildSidebarSnapshot(dir, { includeVerify: false })
      .pendingBatches.flatMap((b) => b.revisions)
      .find((r) => r.revisionId === id);

  it('original: typed in and saved, the sidebar lists it as already in the file, not a conflict, and Close closes it', async () => {
    const dir = project();
    activated(dir);
    const sidebar = openSidebar(dir, HUMAN);
    const [id] = suggest(dir);
    typeInAndSave(dir);
    const snap = buildSidebarSnapshot(dir, { includeVerify: false });
    expect(snap.conflicts).toEqual([]);
    expect(cardOf(dir, id!)).toMatchObject({
      status: 'already_applied',
      appliedReason: `The passage it inserts is already in ${FINDINGS}.`,
    });
    expect(cardOf(dir, id!)!.conflictReasons).toBeUndefined();
    await sidebar.send({ type: 'revision.close', revisionId: id! });
    expect(readCurrentState(dir).revisions.get(id!)!.status).toBe('closed_as_applied');
    expect(
      buildSidebarSnapshot(dir, { includeVerify: false }).historicalRevisions.find(
        (r) => r.revisionId === id,
      ),
    ).toMatchObject({
      status: 'closed_as_applied',
      decided: `closed as already applied by reviewer: The passage it inserts is already in ${FINDINGS}.`,
    });
    expect(fs.readFileSync(path.join(dir, FINDINGS), 'utf8').split(PASSAGE.trim())).toHaveLength(2);
  });

  it.each<[string, 'end' | 'start', string]>([
    ['end', 'end', '\nMore trials follow.\n'],
    ['start', 'start', 'More trials follow.\n\n'],
  ])(
    'KF-D142 v1: a few words suggested at the very %s of a file, typed there and saved: the card says they are in the file, and Close closes it',
    async (_name, where, words) => {
      const dir = project();
      activated(dir);
      const sidebar = openSidebar(dir, HUMAN);
      const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
      const at = where === 'end' ? text.length : 0;
      const [rev] = proposeRevisions(dir, agent, {
        batchName: 'Findings',
        revisions: [
          { sourceOps: [makeOp(text, FINDINGS, at, at, words, 'insert')], explanation: 'Go on' },
        ],
      }).revisions;
      const id = rev!.revisionId;
      expect(cardOf(dir, id)).toMatchObject({ status: 'pending' });
      const typed = where === 'end' ? text + words : words + text;
      typeInAndSave(dir, () => typed);
      expect(cardOf(dir, id)).toMatchObject({
        status: 'already_applied',
        appliedReason: `Its insertion is already in ${FINDINGS}.`,
      });
      await sidebar.send({ type: 'revision.close', revisionId: id });
      expect(readCurrentState(dir).revisions.get(id)!.status).toBe('closed_as_applied');
      expect(fs.readFileSync(path.join(dir, FINDINGS), 'utf8')).toBe(typed);
    },
  );

  it('v1: Accept all accepts the rest and says the one already in the file is skipped', async () => {
    const dir = project();
    activated(dir);
    const sidebar = openSidebar(dir, HUMAN);
    const [applied, wording] = suggest(dir, true);
    typeInAndSave(dir);
    vscodeState.warningAnswers.push('Accept');
    await sidebar.send({ type: 'bulk', action: 'acceptSuggestions', ids: [applied!, wording!] });
    expect(vscodeState.warnings).toEqual(['Accept 1 suggestion?']);
    expect(vscodeState.warningDetails[0]).toContain('1 suggestion already in the file is skipped');
    const state = readCurrentState(dir);
    expect(state.revisions.get(wording!)!.status).toBe('accepted');
    expect(state.revisions.get(applied!)!.status).toBe('already_applied');
    expect(fs.readFileSync(path.join(dir, FINDINGS), 'utf8').split(PASSAGE.trim())).toHaveLength(2);
  });

  it('v2: accepting the batch from the sidebar names the one already in the file', async () => {
    const dir = project();
    activated(dir);
    const sidebar = openSidebar(dir, HUMAN);
    const [applied] = suggest(dir, true);
    typeInAndSave(dir);
    const batchId = readCurrentState(dir).revisions.get(applied!)!.batchId;
    await sidebar.send({ type: 'batch.accept', batchId });
    expect(vscodeState.infos).toContain(
      `PalimTeX: ${asShown(dir, applied!)} is already in the file and was not accepted: close it on its card.`,
    );
  });
});

describe('KF-D27 "when it\'s still ambiguous, let the user choose between the candidates" (the review sidebar)', () => {
  type Panel = (typeof vscodeState.panels)[number];
  type Posted = { type: string; [key: string]: unknown };
  const all = (panel: Panel, type: string) =>
    (panel.posted as unknown as Posted[]).filter((msg) => msg.type === type);
  const lastSnapshot = (sidebar: Panel) =>
    (all(sidebar, 'sidebar.snapshot').at(-1) as unknown as { snapshot: SidebarSnapshot }).snapshot;

  /** A PDF comment on a title whose words are in the source twice, made as PDF View makes it. */
  function ambiguousComment(dir: string): string {
    const article = path.join(dir, MAIN);
    fs.writeFileSync(
      article,
      fs
        .readFileSync(article, 'utf8')
        .replace(
          '\\maketitle\n',
          '\\maketitle\n{\\Huge Lantern\\\\[2pt]Harbor Survey\\par}\nThe Lantern Harbor Survey counts boats.\n',
        ),
    );
    const { anchor } = anchorPdfSelectionToSource({
      projectRoot: dir,
      page: 1,
      rects: [
        { x: 200, y: 120, w: 160, h: 30 },
        { x: 180, y: 152, w: 200, h: 30 },
      ],
      selectedText: 'Lantern\nHarbor Survey',
      document: MAIN,
    });
    expect(anchor.current).toMatchObject({ status: 'ambiguous', candidateCount: 2 });
    return createComment(dir, HUMAN, {
      body: 'Make the title one line.',
      anchor: { kind: 'prebuilt', anchor: { ...anchor, anchorId: 'ANC-PENDING' } },
    }).commentId;
  }

  /** The extension activated on the project, with Document View on the main text and the sidebar. */
  async function openViews(dir: string): Promise<{ doc: Panel; sidebar: Panel }> {
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
    const create = (
      vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown }
    ).createWebviewPanel;
    const file = path.join(dir, MAIN);
    create('palimtex.documentView', 'article.tex', {}, {});
    const doc = vscodeState.panels.at(-1)!;
    await (
      vscodeState.customEditors.get('palimtex.documentView') as vscode.CustomTextEditorProvider
    ).resolveCustomTextEditor(
      {
        uri: vscode.Uri.file(file),
        fileName: file,
        isDirty: false,
        getText: () => fs.readFileSync(file, 'utf8'),
        save: async () => true,
      } as never,
      doc.panel as never,
      {} as never,
    );
    await doc.send({ type: 'ready' } as never);
    create('palimtex.reviewSidebar', 'Review', {}, {});
    const sidebar = vscodeState.panels.at(-1)!;
    (
      vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
    ).resolveWebviewView({
      webview: (sidebar.panel as { webview: unknown }).webview,
      visible: true,
      show() {},
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as never);
    await sidebar.send({ type: 'sidebar.ready' } as never);
    await vi.waitFor(() => expect(all(sidebar, 'sidebar.snapshot').length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(all(doc, 'document.load').length).toBeGreaterThan(0));
    return { doc, sidebar };
  }

  it('v7: the card lists the passages; choosing one in the sidebar re-anchors the comment, its badge says Anchored and Document View highlights the passage', async () => {
    const dir = project();
    const id = ambiguousComment(dir);
    const { doc, sidebar } = await openViews(dir);
    const card = () => lastSnapshot(sidebar).openComments.find((c) => c.commentId === id)!;
    const lineOf = (find: string) =>
      fs
        .readFileSync(path.join(dir, MAIN), 'utf8')
        .split('\n')
        .findIndex((l) => l.includes(find)) + 1;
    expect(card().anchorLabel).toBe('Ambiguous (2+ matches)');
    expect(card().anchorCandidates).toEqual([
      {
        candidate: 1,
        relPath: MAIN,
        line: lineOf('{\\Huge Lantern'),
        from: expect.any(Number),
        to: expect.any(Number),
        context: '{\\Huge Lantern\\\\[2pt]Harbor Survey\\par}',
      },
      {
        candidate: 2,
        relPath: MAIN,
        line: lineOf('The Lantern'),
        from: expect.any(Number),
        to: expect.any(Number),
        context: 'The Lantern Harbor Survey counts boats.',
      },
    ]);
    // Before a choice Document View has no passage to highlight.
    const docComment = () =>
      (all(doc, 'state.update').at(-1)?.comments as Comment[] | undefined)?.find(
        (c) => c.commentId === id,
      );
    expect(anchorSpan(readCurrentState(dir).comments.get(id)!.anchor).relPath).toBeUndefined();

    // A choice made on a list the text has since changed under is refused; nothing is recorded.
    const title = card().anchorCandidates![0]!;
    const before = readEvents(dir).events.length;
    await sidebar.send({
      type: 'comment.chooseAnchor',
      commentId: id,
      candidate: 1,
      relPath: MAIN,
      from: title.from + 1,
      requestId: 'choose-stale',
    } as never);
    expect(all(sidebar, 'sidebar.error').map((m) => m.message)).toEqual([
      expect.stringMatching(/changed since the candidates were listed/),
    ]);
    expect(readEvents(dir).events).toHaveLength(before);

    await sidebar.send({
      type: 'comment.chooseAnchor',
      commentId: id,
      candidate: 1,
      relPath: title.relPath,
      from: title.from,
      requestId: 'choose-title',
    } as never);
    expect(all(sidebar, 'sidebar.done').map((m) => m.requestId)).toEqual([
      'choose-stale',
      'choose-title',
    ]);
    expect(readEvents(dir).events.at(-1)).toMatchObject({
      type: 'comment.reanchored',
      // The person using VS Code (the extension's configured author).
      actor: { kind: 'human' },
      payload: {
        commentId: id,
        chosen: { candidate: 1, of: 2, relPath: MAIN, line: title.line },
      },
    });
    await vi.waitFor(() => expect(card().anchorLabel).toBe('Anchored'));
    expect(card().anchorCandidates).toBeUndefined();
    expect(card()).toMatchObject({
      surface: 'pdf',
      anchorStatus: 'valid',
      relPath: MAIN,
      from: title.from,
      to: title.to,
    });
    await vi.waitFor(() =>
      expect(anchorSpan(docComment()!.anchor)).toMatchObject({
        relPath: MAIN,
        from: title.from,
        to: title.to,
      }),
    );
  });
});

describe('KF-D30 "clicking a comment in the sidebar always opens the source text" (the review sidebar)', () => {
  type Panel = (typeof vscodeState.panels)[number];
  type Posted = { type: string; [key: string]: unknown };
  const FINDINGS = 'src/sections/findings.tex';
  const WORDS = 'shortened the slowest station';
  const kept: string[] = [];
  afterAll(() => {
    for (const dir of kept) fs.rmSync(dir, { recursive: true, force: true });
  });
  const all = (panel: Panel, type: string) =>
    (panel.posted as unknown as Posted[]).filter((msg) => msg.type === type);

  /** The two-doc paper with its Original built once by real latexmk (PDF and SyncTeX). */
  let shared: Promise<{ dir: string; pdfPath: string }> | undefined;
  function builtProject() {
    shared ??= (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-front-'));
      kept.push(dir);
      fs.cpSync(FIXTURE, dir, { recursive: true });
      initProject(dir, { rootTex: MAIN });
      setProjectRoots(dir, [
        { path: MAIN, role: 'main' },
        { path: SUPP, role: 'supplement' },
      ]);
      const built = await renderPdfAsync(dir, {
        mode: 'canonical',
        compileRoot: path.join(dir, 'src'),
        rootTex: 'article.tex',
      });
      expect(built.ok, built.logTail).toBe(true);
      return { dir, pdfPath: built.pdfPath! };
    })();
    return shared;
  }

  /**
   * The extension activated on the project with Document View on the findings section and PDF
   * View on the built Original side by side (Document View in the first group, PDF View in the
   * second), and the review sidebar; nothing is in front until a test says so. PDF View is the
   * project's (Open PDF View), or `fromExplorer`: the render folder's latest copy opened there.
   */
  async function splitPanes(dir: string, { fromExplorer = false } = {}) {
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
    const create = (
      vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown }
    ).createWebviewPanel;
    const file = path.join(dir, FINDINGS);
    create('palimtex.documentView', 'findings.tex', {}, {});
    const doc = vscodeState.panels.at(-1)!;
    await (
      vscodeState.customEditors.get('palimtex.documentView') as vscode.CustomTextEditorProvider
    ).resolveCustomTextEditor(
      {
        uri: vscode.Uri.file(file),
        fileName: file,
        isDirty: false,
        getText: () => fs.readFileSync(file, 'utf8'),
        save: async () => true,
      } as never,
      doc.panel as never,
      {} as never,
    );
    await doc.send({ type: 'ready' } as never);
    const pdfManager = vscodeState.customEditors.get('palimtex.pdfView') as PalimtexPdfViewManager;
    if (fromExplorer) {
      create('palimtex.pdfView', 'article.pdf', {}, {});
      const copy = path.join(dir, 'rendered_pdfs', 'article.pdf');
      await pdfManager.resolveCustomEditor(
        pdfManager.openCustomDocument(vscode.Uri.file(copy)),
        vscodeState.panels.at(-1)!.panel as never,
      );
    } else {
      // The latest recorded Original, shown without building.
      await pdfManager.openOrCompileProjectPdf(dir, 'canonical');
    }
    const pdf = vscodeState.panels.at(-1)!;
    await pdf.send({ type: 'pdf.ready' });
    create('palimtex.reviewSidebar', 'Review', {}, {});
    const sidebar = vscodeState.panels.at(-1)!;
    (
      vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
    ).resolveWebviewView({
      webview: (sidebar.panel as { webview: unknown }).webview,
      visible: true,
      show() {},
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as never);
    await sidebar.send({ type: 'sidebar.ready' } as never);
    await vi.waitFor(() => expect(all(doc, 'document.load').length).toBeGreaterThan(0));
    // Side by side: Document View in the first group, PDF View in the second.
    Object.assign(doc.panel as object, { viewColumn: 2 });
    Object.assign(pdf.panel as object, { viewColumn: 3 });
    const front = (view: 'pdf' | 'doc' | 'text' | 'none') => {
      doc.setActive(view === 'doc');
      pdf.setActive(view === 'pdf');
      vscodeState.activeTextEditor =
        view === 'text' ? { document: { uri: vscode.Uri.file(file) } } : undefined;
    };
    front('none');
    /** The pin PDF View draws for a comment, once its overlays have it. */
    const pinOf = async (id: string) => {
      await pdf.send({ type: 'pdf.ready' });
      await vi.waitFor(() =>
        expect(pdf.last('pdf.load').overlays.some((pin) => pin.id === id)).toBe(true),
      );
      return pdf.last('pdf.load').overlays.find((pin) => pin.id === id)!;
    };
    /** Click a card, and what each view did about it. */
    const click = async (commentId: string) => {
      for (const panel of [doc, pdf]) panel.posted.length = 0;
      doc.reveals.length = 0;
      pdf.reveals.length = 0;
      vscodeState.cursors.length = 0;
      vscodeState.executed.length = 0;
      await sidebar.send({ type: 'comment.locate', commentId } as never);
      return {
        inPdf: all(pdf, 'pdf.scrollTo'),
        inDoc: all(doc, 'reveal.range'),
        cursors: [...vscodeState.cursors],
        opened: vscodeState.executed.filter((run) => run.command === 'vscode.openWith'),
      };
    };
    return { doc, pdf, sidebar, front, pinOf, click, file };
  }

  const lineCol = (dir: string, rel: string, words: string) => {
    const text = fs.readFileSync(path.join(dir, rel), 'utf8');
    const before = text.slice(0, text.indexOf(words)).split('\n');
    return { line: before.length - 1, character: before.at(-1)!.length };
  };

  /** A comment made in PDF View on the words of `pin`, as its comment box saves it. */
  async function pdfComment(dir: string, pdf: Panel, pin: PdfOverlayPin, body: string) {
    await pdf.send({
      type: 'pdf.createComment',
      page: pin.page,
      rects: pin.rects,
      selectedText: WORDS,
      isRegionSelection: false,
      body,
    });
    const made = [...readCurrentState(dir).comments.values()].at(-1)!;
    expect(made.body).toBe(body);
    expect(made.anchor.historical.pdf).toBeDefined();
    expect(anchorSpan(made.anchor).relPath).toBe(FINDINGS);
    return made.commentId;
  }

  it('original: with PDF View in front (Document View open beside it), a source comment is shown in PDF View at its pin', async () => {
    const { dir } = await builtProject();
    const id = comment(dir, FINDINGS, WORDS);
    const views = await splitPanes(dir);
    const pin = await views.pinOf(id);
    views.front('pdf');
    const shown = await views.click(id);
    expect(shown.inPdf).toEqual([
      { type: 'pdf.scrollTo', page: pin.page, rects: pin.rects, commentId: id },
    ]);
    expect(shown.inDoc).toEqual([]);
    expect(shown.cursors).toEqual([]);
    expect(shown.opened).toEqual([]);
  }, 120_000);

  it('v1: with Document View in front, a comment made in PDF View is shown in Document View at its words', async () => {
    const { dir } = await builtProject();
    const views = await splitPanes(dir);
    const pin = await views.pinOf(comment(dir, FINDINGS, WORDS));
    const id = await pdfComment(dir, views.pdf, pin, 'Made on the page (v1).');
    views.front('doc');
    const shown = await views.click(id);
    const text = fs.readFileSync(views.file, 'utf8');
    expect(shown.inDoc).toEqual([
      {
        type: 'reveal.range',
        relPath: FINDINGS,
        from: text.indexOf(WORDS),
        to: text.indexOf(WORDS) + WORDS.length,
        commentId: id,
      },
    ]);
    expect(shown.inPdf).toEqual([]);
    expect(shown.opened).toEqual([]);
  }, 120_000);

  it("KF-D58 v8: in the calm list a suggestion's card shows it on the PDF in front, and in Document View otherwise", async () => {
    const { dir } = await builtProject();
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const from = text.indexOf(WORDS);
    const to = from + WORDS.length;
    const { revisionId } = proposeRevisions(dir, HUMAN, {
      batchName: 'Wording (v8)',
      origin: 'manual_suggesting',
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, from, to, 'cut the slowest station', 'replace')],
          explanation: 'Shorter.',
        },
      ],
    }).revisions[0]!;
    const views = await splitPanes(dir);
    const pin = await views.pinOf(revisionId);
    const click = async (inFront: boolean) => {
      for (const panel of [views.doc, views.pdf]) panel.posted.length = 0;
      await views.sidebar.send({
        type: 'reveal.doc',
        relPath: FINDINGS,
        from,
        to,
        revisionId,
        ...(inFront ? { inFront } : {}),
      } as never);
      return [all(views.pdf, 'pdf.scrollTo'), all(views.doc, 'reveal.range')];
    };
    views.front('pdf');
    expect(await click(true)).toEqual([
      [{ type: 'pdf.scrollTo', page: pin.page, rects: pin.rects, revisionId }],
      [],
    ]);
    // Doc on the card (and VS Code's list) still opens Document View.
    expect(await click(false)).toMatchObject([[], [{ relPath: FINDINGS, revisionId }]]);
    views.front('doc');
    expect(await click(true)).toMatchObject([[], [{ relPath: FINDINGS, revisionId }]]);
    rejectRevision(dir, HUMAN, revisionId, 'Only for this test');
  }, 120_000);

  it('v2: with the text editor in front, a source comment and a PDF View comment both put the cursor at their words there', async () => {
    const { dir } = await builtProject();
    const views = await splitPanes(dir);
    const sourceId = comment(dir, FINDINGS, WORDS);
    const pdfId = await pdfComment(
      dir,
      views.pdf,
      await views.pinOf(sourceId),
      'On the page (v2).',
    );
    views.front('text');
    const at = { fsPath: views.file, ...lineCol(dir, FINDINGS, WORDS) };
    for (const id of [sourceId, pdfId]) {
      const shown = await views.click(id);
      expect(shown.cursors).toEqual([at]);
      expect(shown.inDoc).toEqual([]);
      expect(shown.inPdf).toEqual([]);
    }
  }, 120_000);

  it('v3: with PDF View in front, a comment it has no pin for is shown at its source, in Document View in its own group', async () => {
    const { dir } = await builtProject();
    const views = await splitPanes(dir);
    // Resolved: PDF View draws no pin for it.
    const resolved = comment(dir, FINDINGS, 'Error rates by shift');
    resolveComment(dir, HUMAN, resolved);
    views.front('pdf');
    const shown = await views.click(resolved);
    expect(shown.inPdf).toEqual([]);
    expect(shown.inDoc).toHaveLength(1);
    expect(shown.inDoc[0]).toMatchObject({ relPath: FINDINGS, commentId: resolved });
    // Document View is shown where it is, not moved into PDF View's group.
    expect(views.doc.reveals).toEqual([{ viewColumn: 2, preserveFocus: false }]);

    // On the supplement, which the main text's PDF does not include: its own Document View.
    const supplementOnly = comment(dir, SUPP, '\\begin{document}');
    const elsewhere = await views.click(supplementOnly);
    expect(elsewhere.inPdf).toEqual([]);
    expect(elsewhere.opened).toEqual([
      { command: 'vscode.openWith', fsPath: path.join(dir, SUPP) },
    ]);
  }, 120_000);

  it('v4: with the text editor in front, a comment with no source text is shown on its PDF', async () => {
    const { dir, pdfPath } = await builtProject();
    const views = await splitPanes(dir);
    const rects = [{ x: 90, y: 600, w: 120, h: 40 }];
    const id = createComment(dir, HUMAN, {
      body: 'A box drawn in the margin (v4).',
      anchor: {
        kind: 'pdf_only',
        pdf: { page: 1, rects, pdfRelPath: path.relative(dir, pdfPath).split(path.sep).join('/') },
      },
    }).commentId;
    views.front('text');
    const shown = await views.click(id);
    expect(shown.inPdf).toEqual([{ type: 'pdf.scrollTo', page: 1, rects, commentId: id }]);
    expect(shown.cursors).toEqual([]);
    expect(shown.inDoc).toEqual([]);
  }, 120_000);

  it('v5: side by side, the view focused last shows it: PDF View, then the text editor, then PDF View again', async () => {
    const { dir } = await builtProject();
    const views = await splitPanes(dir);
    const id = comment(dir, FINDINGS, WORDS);
    const pin = await views.pinOf(id);
    views.front('pdf');
    expect((await views.click(id)).inPdf).toHaveLength(1);
    views.front('text');
    expect(await views.click(id)).toMatchObject({
      inPdf: [],
      cursors: [{ fsPath: views.file, ...lineCol(dir, FINDINGS, WORDS) }],
    });
    views.front('pdf');
    expect((await views.click(id)).inPdf).toEqual([
      { type: 'pdf.scrollTo', page: pin.page, rects: pin.rects, commentId: id },
    ]);
  }, 120_000);

  it("v7: PDF View opened from the Explorer on the render folder's latest copy (no SyncTeX beside it) shows a source comment at its pin", async () => {
    const { dir } = await builtProject();
    const id = comment(dir, FINDINGS, WORDS);
    const views = await splitPanes(dir, { fromExplorer: true });
    const pin = await views.pinOf(id);
    expect(pin.approximate).toBe(true);
    views.front('pdf');
    const shown = await views.click(id);
    expect(shown.inPdf).toEqual([
      { type: 'pdf.scrollTo', page: pin.page, rects: pin.rects, commentId: id },
    ]);
    expect(shown.inDoc).toEqual([]);
  }, 120_000);

  it('v6 (guard): with no editor in front, a card still goes where its comment was made', async () => {
    const { dir } = await builtProject();
    const views = await splitPanes(dir);
    const sourceId = comment(dir, FINDINGS, WORDS);
    const pdfId = await pdfComment(
      dir,
      views.pdf,
      await views.pinOf(sourceId),
      'Made on the page (v6).',
    );
    views.front('none');
    expect((await views.click(sourceId)).inDoc).toHaveLength(1);
    const onPage = await views.click(pdfId);
    expect(onPage.inPdf).toHaveLength(1);
    expect(onPage.inDoc).toEqual([]);
  }, 120_000);
});

describe('KF-D31 "agree with the two proposed changes" … the agent had to guess what it meant, and the agreement is recorded nowhere (VS Code: Send to Agent)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const agent = { kind: 'agent' as const, name: 'review-agent' };

  /** A comment on `quote` in `relPath`, by `actor`. */
  function comment(
    dir: string,
    relPath: string,
    quote: string,
    body: string,
    actor: EventActor = HUMAN,
  ) {
    const text = fs.readFileSync(path.join(dir, relPath), 'utf8');
    const at = text.indexOf(quote);
    return createComment(dir, actor, {
      body,
      anchor: { relPath, from: at, to: at + quote.length },
    }).commentId;
  }
  /** The agent answers a comment with a suggestion, as the skill does. */
  function suggest(dir: string, commentId: string, from: string, to: string) {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(from);
    return proposeRevisions(dir, agent, {
      batchName: `Answer to ${commentId}`,
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, at, at + from.length, to, 'replace')],
          explanation: `Answers ${commentId}`,
          commentIds: [commentId],
        },
      ],
    }).revisions[0]!.revisionId;
  }
  /** Two comments the agent answered with suggestions; the person agrees on each card. */
  function agreedOnBoth(dir: string) {
    const c1 = comment(dir, FINDINGS, 'shortened the slowest station', 'By how much?');
    const c2 = comment(dir, FINDINGS, 'Error rates by shift', 'Which shifts?');
    suggest(dir, c1, 'shortened the slowest station', 'cut the slowest station by a third');
    suggest(dir, c2, 'Error rates by shift', 'Error rates for the day and night shifts');
    return { c1, c2 };
  }
  const snap = (dir: string) => buildSidebarSnapshot(dir, { includeVerify: false });
  const card = (dir: string, id: string) =>
    [...snap(dir).openComments, ...snap(dir).historicalComments].find((c) => c.commentId === id)!;
  it('original: the person agrees on both cards, Send to Agent lists both replies, and one request starts the agent in a terminal', async () => {
    const dir = project();
    const { c1, c2 } = agreedOnBoth(dir);
    const sidebar = openSidebar(dir, HUMAN, { documentInFront: () => MAIN });
    await sidebar.send({ type: 'comment.reply', commentId: c1, body: 'Agreed, go ahead.' });
    await sidebar.send({ type: 'comment.reply', commentId: c2, body: 'Agreed, go ahead.' });
    // Send to Agent… lists the two replies, each under the comment it answers, all ticked.
    await sidebar.send({ type: 'agent.openSend' });
    expect(lastPosted(sidebar.posted, 'sidebar.sendPanel')).toMatchObject({ frontDocument: MAIN });
    const listed = snap(dir).unsent;
    expect(listed.map((item) => [item.commentId, item.kind, item.body])).toEqual([
      [c1, 'reply', 'Agreed, go ahead.'],
      [c2, 'reply', 'Agreed, go ahead.'],
    ]);
    expect(card(dir, c1)).toMatchObject({ sendState: 'unsent', unsentCount: 1 });
    // The two suggestions are pending: asked whether to accept them first (KF D45); the person
    // leaves them to the agent.
    vscodeState.warningAnswers.push('Send Only');
    await sidebar.send({
      type: 'agent.send',
      items: listed.map((item) => ({ commentId: item.commentId, replyId: item.replyId })),
      requestId: 'send-1',
    });
    expect(vscodeState.warnings).toEqual([
      'Accept the 2 suggestions and make them the Original before sending?',
    ]);
    // One request, recorded, with both replies; the agent started in the project folder.
    const request = readCurrentState(dir).agentRequests.get(nth(dir, 'SEND-001'))!;
    expect(request.items).toEqual(
      listed.map((item) => ({ commentId: item.commentId, replyId: item.replyId })),
    );
    expect(request.requestedBy).toMatchObject(HUMAN);
    expect(vscodeState.terminals).toHaveLength(1);
    expect(vscodeState.terminals[0]).toMatchObject({ name: 'PalimTeX agent', cwd: dir });
    expect(vscodeState.terminals[0]!.sentText).toEqual([
      `claude '${agentRequestPrompt(nth(dir, 'SEND-001'))}'`,
    ]);
    expect(sidebar.posted).toContainEqual({ type: 'sidebar.done', requestId: 'send-1' });
    // Each card's thread says it was sent; nothing is left to send.
    expect(snap(dir).unsent).toEqual([]);
    expect(card(dir, c1).thread!.at(-1)).toMatchObject({
      kind: 'sent',
      who: 'reviewer',
      summary: 'sent a reply to the agent',
    });
    expect(card(dir, c1)).toMatchObject({
      sendState: 'waiting',
      lastRequestId: nth(dir, 'SEND-001'),
    });
    // The agent answers in each thread and says it is done: the cards show it.
    replyComment(dir, agent, c1, 'Applied: the change stands as proposed.');
    answerAgentRequest(dir, agent, nth(dir, 'SEND-001'), 'Both changes kept.');
    const thread = card(dir, c1).thread!;
    expect(thread.slice(-2).map((entry) => [entry.who, entry.byAgent, entry.summary])).toEqual([
      ['review-agent', true, 'replied'],
      ['review-agent', true, 'answered it (summary at the top)'],
    ]);
    // Its note is the summary at the top of the list, not in each thread (KF D52).
    expect(thread.at(-1)!.text).toBeUndefined();
    expect(snap(dir).changeSummaries).toMatchObject([
      { requestId: nth(dir, 'SEND-001'), text: 'Both changes kept.' },
    ]);
    expect(card(dir, c1)).toMatchObject({
      sendState: 'answered',
      lastRequestId: nth(dir, 'SEND-001'),
    });
  });

  it('v1: an unticked reply is left out, the note goes with the request, and the reply is listed next time', async () => {
    const dir = project();
    const { c1, c2 } = agreedOnBoth(dir);
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'comment.reply', commentId: c1, body: 'Agreed.' });
    await sidebar.send({ type: 'comment.reply', commentId: c2, body: 'No, keep the original.' });
    const [first, second] = snap(dir).unsent;
    vscodeState.warningAnswers.push('Send Only');
    await sidebar.send({
      type: 'agent.send',
      items: [{ commentId: first!.commentId, replyId: first!.replyId }],
      note: 'Only the first one for now.',
    });
    expect(readCurrentState(dir).agentRequests.get(nth(dir, 'SEND-001'))).toMatchObject({
      items: [{ commentId: c1, replyId: first!.replyId }],
      note: 'Only the first one for now.',
    });
    expect(snap(dir).unsent).toEqual([second]);
    expect(card(dir, c2)).toMatchObject({ sendState: 'unsent', unsentCount: 1 });
  });

  it("v2: narrowed to the supplement (its PDF View in front), only the supplement's comments go, and the request names it", async () => {
    const dir = project();
    const main = comment(dir, FINDINGS, 'Error rates by shift', 'Which shifts?');
    const supp = comment(dir, SUPP, 'Error rate by shift.', 'Name the shifts here too.');
    const sidebar = openSidebar(dir, HUMAN, { documentInFront: () => SUPP });
    await sidebar.provider.openSendPanel(dir, SUPP);
    expect(lastPosted(sidebar.posted, 'sidebar.sendPanel')).toMatchObject({ frontDocument: SUPP });
    expect(sidebar.shows()).toBe(1);
    const listed = snap(dir).unsent;
    expect(listed.find((item) => item.commentId === main)!.documents).toEqual([MAIN]);
    const inSupplement = listed.filter((item) => item.documents.includes(SUPP));
    expect(inSupplement.map((item) => item.commentId)).toEqual([supp]);
    await sidebar.send({
      type: 'agent.send',
      items: inSupplement.map((item) => ({ commentId: item.commentId })),
      document: SUPP,
    });
    expect(readCurrentState(dir).agentRequests.get(nth(dir, 'SEND-001'))).toMatchObject({
      items: [{ commentId: supp }],
      document: SUPP,
    });
    expect(snap(dir).unsent.map((item) => item.commentId)).toEqual([main]);
  });

  it('v3: Send to Agent on a card with nothing new sends the comment itself again', async () => {
    const dir = project();
    const c1 = comment(dir, FINDINGS, 'shortened the slowest station', 'By how much?');
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'agent.send', items: [{ commentId: c1 }] });
    expect(card(dir, c1).unsentCount).toBe(0);
    await sidebar.send({ type: 'agent.send', items: [{ commentId: c1 }] });
    const requests = [...readCurrentState(dir).agentRequests.values()];
    expect(requests.map((request) => [request.requestId, request.items])).toEqual([
      [nth(dir, 'SEND-001'), [{ commentId: c1 }]],
      [nth(dir, 'SEND-002'), [{ commentId: c1 }]],
    ]);
    // The agent terminal still open gets the second prompt typed in; no second terminal.
    expect(vscodeState.terminals).toHaveLength(1);
    expect(vscodeState.terminals[0]!.sentText).toEqual([
      `claude '${agentRequestPrompt(nth(dir, 'SEND-001'))}'`,
      agentRequestPrompt(nth(dir, 'SEND-002')),
    ]);
  });

  it('v4: with agentLaunch "clipboard" the prompt is copied; with "none" only the request is recorded; a closed agent terminal is not reused', async () => {
    const dir = project();
    const c1 = comment(dir, FINDINGS, 'shortened the slowest station', 'By how much?');
    const sidebar = openSidebar(dir, HUMAN);
    vscodeState.settings['agentLaunch'] = 'clipboard';
    await sidebar.send({ type: 'agent.send', items: [{ commentId: c1 }] });
    expect(vscodeState.clipboard).toEqual([agentRequestPrompt(nth(dir, 'SEND-001'))]);
    expect(vscodeState.terminals).toEqual([]);
    expect(vscodeState.infos.at(-1)).toContain('The prompt is copied');
    vscodeState.settings['agentLaunch'] = 'none';
    await sidebar.send({ type: 'agent.send', items: [{ commentId: c1 }] });
    expect(vscodeState.clipboard).toHaveLength(1);
    expect(vscodeState.terminals).toEqual([]);
    expect(vscodeState.infos.at(-1)).toContain('palimtex requests list --open');
    expect(readCurrentState(dir).agentRequests.size).toBe(2);
    vscodeState.settings['agentLaunch'] = 'terminal';
    vscodeState.settings['agentCommand'] = 'my-agent --resume';
    await sidebar.send({ type: 'agent.send', items: [{ commentId: c1 }] });
    vscodeState.terminals[0]!.dispose();
    await sidebar.send({ type: 'agent.send', items: [{ commentId: c1 }] });
    expect(vscodeState.terminals.map((terminal) => terminal.sentText)).toEqual([
      [`my-agent --resume '${agentRequestPrompt(nth(dir, 'SEND-003'))}'`],
      [`my-agent --resume '${agentRequestPrompt(nth(dir, 'SEND-004'))}'`],
    ]);
  });

  it('KF-D123 v3: comments deleted from their cards are not listed to send, for the whole project or a document, and none comes back when its suggestion is accepted', async () => {
    const dir = project();
    const c1 = comment(dir, FINDINGS, 'Error rates by shift', 'Which shifts?');
    const c2 = comment(dir, SUPP, 'Error rate by shift.', 'Name the shifts here too.');
    const c3 = comment(dir, FINDINGS, 'shortened the slowest station', 'By how much?');
    const rev = suggest(
      dir,
      c3,
      'shortened the slowest station',
      'cut the slowest station by a third',
    );
    const kept = comment(dir, SUPP, 'Error rate', 'Rate per what?');
    const sidebar = openSidebar(dir, HUMAN, { documentInFront: () => SUPP });
    expect(snap(dir).unsent.map((item) => item.commentId)).toEqual([c1, c2, kept]);
    for (const commentId of [c1, c2, c3]) await sidebar.send({ type: 'comment.delete', commentId });
    await sidebar.send({ type: 'revision.accept', revisionIds: [rev] });
    expect(fs.readFileSync(path.join(dir, FINDINGS), 'utf8')).toContain('by a third');
    expect(snap(dir).unsent).toMatchObject([{ commentId: kept, documents: [SUPP] }]);
    expect(snap(dir).openComments.map((c) => c.commentId)).toEqual([kept]);
  });

  it("v5: an agent's own comment, a reading highlight and a resolved comment are not listed; an agent cannot send", async () => {
    const dir = project();
    comment(dir, FINDINGS, 'shortened the slowest station', 'Consider giving the number.', agent);
    const resolved = comment(dir, FINDINGS, 'Error rates by shift', 'Which shifts?');
    resolveComment(dir, HUMAN, resolved);
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf('second layout');
    createComment(dir, HUMAN, {
      body: '',
      annotationKind: 'highlight',
      anchor: { relPath: FINDINGS, from: at, to: at + 13 },
    });
    expect(snap(dir).unsent).toEqual([]);
    const asAgent = openSidebar(dir, agent);
    await asAgent.send({ type: 'agent.send', items: [{ commentId: resolved }] });
    expect(lastPosted(asAgent.posted, 'sidebar.error')).toMatchObject({
      message: 'Only a person sends comments to an agent.',
    });
    expect(readCurrentState(dir).agentRequests.size).toBe(0);
    expect(vscodeState.terminals).toEqual([]);
  });

  describe('KF-D71 "have an approve with default button, and a further instruction button"', () => {
    /** A comment sent, and the agent's reply to it; `offer` is what it will do when approved. */
    function answered(dir: string, offer?: string): string {
      const id = comment(dir, FINDINGS, 'shortened the slowest station', 'A better word?');
      requestAgent(dir, HUMAN, { items: [{ commentId: id }] });
      replyComment(dir, agent, id, '“Cut” or “reduced”? I would take “cut”.', {
        ...(offer ? { ifApproved: offer } : {}),
      });
      answerAgentRequest(dir, agent, nth(dir, 'SEND-001'), 'One question.');
      return id;
    }
    const waits = (dir: string, id: string) => {
      const said = card(dir, id).agentSaid;
      if (said?.kind !== 'waits') throw new Error(`It says ${JSON.stringify(said)}`);
      return said;
    };

    it('original: Approve records what is approved, and it goes with the next send (KF D87)', async () => {
      const dir = project();
      const id = answered(dir, 'I suggest “cut”.');
      expect(waits(dir, id).ifApproved).toBe('I suggest “cut”.');
      expect(card(dir, id).thread!.find((e) => e.kind === 'reply')?.ifApproved).toBe(
        'I suggest “cut”.',
      );
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({
        type: 'agent.answer',
        commentId: id,
        entryId: waits(dir, id).entryId,
        requestId: 'answer-1',
      });
      const state = readCurrentState(dir);
      const reply = state.comments.get(id)!.replies.at(-1)!;
      expect(reply).toMatchObject({ body: 'Approved: I suggest “cut”.', actor: HUMAN });
      expect(sidebar.posted).toContainEqual({ type: 'sidebar.done', requestId: 'answer-1' });
      // Nothing goes out by itself.
      expect([...state.agentRequests.keys()]).toEqual([nth(dir, 'SEND-001')]);
      expect(vscodeState.terminals).toEqual([]);
      expect(snap(dir).unsent.map((item) => [item.commentId, item.replyId])).toEqual([
        [id, reply.replyId],
      ]);
      // The word is the person's now: the buttons go, and so does the offer.
      expect(card(dir, id)).toMatchObject({ sendState: 'unsent', unsentCount: 1 });
      expect(card(dir, id).agentSaid).toBeUndefined();
      expect(card(dir, id).thread!.some((entry) => entry.ifApproved)).toBe(false);
    });

    it('v1: an instruction is kept as the person wrote it, for the next send too', async () => {
      const dir = project();
      const id = answered(dir, 'I suggest “cut”.');
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({ type: 'agent.answer', commentId: id, body: ' Take “reduced”. ' });
      const state = readCurrentState(dir);
      expect(state.comments.get(id)!.replies.at(-1)!.body).toBe('Take “reduced”.');
      expect(state.agentRequests.size).toBe(1);
      expect(card(dir, id)).toMatchObject({ sendState: 'unsent', unsentCount: 1 });
    });

    it('v2: an earlier reply, with no offer in it, can be approved as well', async () => {
      const dir = project();
      const id = answered(dir);
      expect(waits(dir, id).ifApproved).toBeUndefined();
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({
        type: 'agent.answer',
        commentId: id,
        entryId: waits(dir, id).entryId,
      });
      expect(readCurrentState(dir).comments.get(id)!.replies.at(-1)!.body).toBe(
        'Approved. Go ahead with what you propose.',
      );
    });

    it('v3: something newer than the person saw is not approved', async () => {
      const dir = project();
      const id = answered(dir, 'I suggest “cut”.');
      const seen = waits(dir, id).entryId;
      replyComment(dir, agent, id, 'On reflection, delete the sentence.', {
        ifApproved: 'I suggest deleting it.',
      });
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({ type: 'agent.answer', commentId: id, entryId: seen });
      expect(lastPosted(sidebar.posted, 'sidebar.error')).toMatchObject({
        message: `${asShown(dir, id)} has changed since you looked. Read what is there now, then decide.`,
      });
      expect(readCurrentState(dir).agentRequests.size).toBe(1);
      expect(vscodeState.terminals).toEqual([]);
    });

    it('KF-D70 v9: a comment on a picture names the picture, not the code that places it', () => {
      const dir = project();
      const on = (latex: string) => {
        fs.appendFileSync(path.join(dir, FINDINGS), `\n${latex}\n`);
        return card(dir, comment(dir, FINDINGS, latex, 'What is this?'));
      };
      const grid = on('\\includegraphics[width=0.7\\textwidth]{plans/stage-grid.png}');
      expect(grid).toMatchObject({ pictures: ['stage-grid.png'] });
      expect(grid.quote).toBeUndefined();
      const row = on('\\includegraphics{cup-1}\\hfill\n\\includegraphics{cup-2}');
      expect(row.pictures).toEqual(['cup-1', 'cup-2']);
      const figure = on(
        '\\begin{figure}[t]\n\\includegraphics{bars}\n\\caption{Time saved.}\n\\end{figure}',
      );
      expect(figure.pictures).toEqual(['bars']);
      const words = on('See \\includegraphics[height=1em]{icon} for help.');
      expect(words.pictures).toBeUndefined();
      expect(words.quote).toContain('for help');
    });

    it('v4: nothing to approve on a suggestion, a settled comment, a task for the author or an unsent reply', () => {
      const dir = project();
      const id = answered(dir, 'I suggest “cut”.');
      replyComment(dir, HUMAN, id, 'Wait, let me think.');
      expect(card(dir, id).agentSaid).toBeUndefined();
      suggest(dir, id, 'shortened the slowest station', 'cut the slowest station');
      expect(card(dir, id).agentSaid).toBeUndefined();
      const task = createComment(dir, agent, {
        body: 'Check this number.',
        suggestedTodoType: 'verify',
        anchor: { relPath: FINDINGS, from: 0, to: 5 },
      }).commentId;
      expect(card(dir, task).agentSaid).toBeUndefined();
      const asked = comment(dir, FINDINGS, 'Error rates by shift', 'Drop this?', agent);
      expect(card(dir, asked).agentSaid).toMatchObject({ kind: 'waits' });
      resolveComment(dir, HUMAN, asked);
      expect(card(dir, asked).agentSaid).toBeUndefined();
    });

    it('v5: a request finished with nothing said on the comment says so', () => {
      const dir = project();
      const id = comment(dir, FINDINGS, 'shortened the slowest station', 'A better word?');
      requestAgent(dir, HUMAN, { items: [{ commentId: id }] });
      expect(card(dir, id).agentSaid).toBeUndefined();
      answerAgentRequest(dir, agent, nth(dir, 'SEND-001'), 'Recorded two suggestions.');
      expect(card(dir, id).agentSaid).toEqual({ kind: 'nothing' });
      expect(calmNotice(card(dir, id))).toEqual({
        text: 'The agent finished without an answer here',
        warn: true,
      });
    });

    it('v6: only an agent says what it will do', () => {
      const dir = project();
      const id = comment(dir, FINDINGS, 'shortened the slowest station', 'A better word?');
      expect(() => replyComment(dir, HUMAN, id, 'Yes', { ifApproved: 'x' })).toThrow(
        'Only an agent says what it will do',
      );
    });
  });

  describe('KF-D109 "multiple back and forth for this image. How can I make it regenerate?" (no Approve on the card)', () => {
    /** A comment whose suggestion the person accepted: addressed, waiting to be resolved. */
    function accepted(dir: string, quote = 'shortened the slowest station') {
      const id = comment(dir, FINDINGS, quote, 'No dashes, please.');
      requestAgent(dir, HUMAN, { items: [{ commentId: id }] });
      const revisionId = suggest(dir, id, quote, 'cut the slowest station');
      acceptRevisions(dir, HUMAN, [revisionId]);
      expect(readCurrentState(dir).comments.get(id)!.status).toBe('addressed');
      return id;
    }
    /** The person says more about it and sends that. */
    function sayMore(dir: string, id: string) {
      const { replyId } = replyComment(dir, HUMAN, id, 'This is not changed.').replies.at(-1)!;
      return requestAgent(dir, HUMAN, { items: [{ commentId: id, replyId }] }).requestId;
    }
    const OFFER = 'I run figures/build.sh.';

    it('original: what the agent offers after an accepted change can be approved', async () => {
      const dir = project();
      const id = accepted(dir);
      replyComment(dir, agent, id, 'I changed the script.');
      answerAgentRequest(dir, agent, nth(dir, 'SEND-001'), 'Done.');
      const second = sayMore(dir, id);
      expect(card(dir, id).agentSaid).toBeUndefined();
      replyComment(dir, agent, id, 'The picture was never made anew.', { ifApproved: OFFER });
      answerAgentRequest(dir, agent, second, 'One offer.');
      const said = card(dir, id).agentSaid;
      expect(said).toMatchObject({ kind: 'waits', ifApproved: OFFER });
      const sidebar = openSidebar(dir, HUMAN);
      const entryId = said?.kind === 'waits' ? said.entryId : undefined;
      await sidebar.send({ type: 'agent.answer', commentId: id, entryId });
      expect(snap(dir).unsent.map((item) => item.body)).toEqual([`Approved: ${OFFER}`]);
      expect(card(dir, id).agentSaid).toBeUndefined();
    });

    it('v1: an offer right after the accepted change waits too; a closing word does not', () => {
      const dir = project();
      const id = accepted(dir);
      replyComment(dir, agent, id, 'Changed; the dashes are gone.');
      expect(card(dir, id).agentSaid).toBeUndefined();
      expect(calmNotice(card(dir, id))?.text).toBe('Changed. Resolve it if you agree');
      replyComment(dir, agent, id, 'The picture still is the old one.', { ifApproved: OFFER });
      expect(card(dir, id).agentSaid).toMatchObject({ kind: 'waits', ifApproved: OFFER });
    });

    it('v2: an offer from before the accepted change is not brought back', () => {
      const dir = project();
      const id = comment(dir, FINDINGS, 'shortened the slowest station', 'A better word?');
      requestAgent(dir, HUMAN, { items: [{ commentId: id }] });
      replyComment(dir, agent, id, 'I would take “cut”.', { ifApproved: 'I suggest “cut”.' });
      const quote = 'shortened the slowest station';
      const revisionId = suggest(dir, id, quote, 'cut the slowest station');
      acceptRevisions(dir, HUMAN, [revisionId]);
      answerAgentRequest(dir, agent, nth(dir, 'SEND-001'), 'Done.');
      expect(card(dir, id).agentSaid).toBeUndefined();
    });

    it('v3: an answer without an offer, or none at all, waits for the person as on any comment', () => {
      const dir = project();
      const [first, second] = [accepted(dir), accepted(dir, 'Error rates by shift')];
      const sends = [sayMore(dir, first), sayMore(dir, second)];
      replyComment(dir, agent, first, 'I recommend running the build script.');
      for (const requestId of sends) answerAgentRequest(dir, agent, requestId, 'Done.');
      expect(card(dir, first).agentSaid).toMatchObject({ kind: 'waits' });
      expect(card(dir, second).agentSaid).toEqual({ kind: 'nothing' });
    });

    it('v4: the card does not say “Changed” while the person has said otherwise', () => {
      const dir = project();
      const id = accepted(dir);
      expect(calmNotice(card(dir, id))?.text).toBe('Changed. Resolve it if you agree');
      replyComment(dir, HUMAN, id, 'This is not changed.');
      expect(calmNotice(card(dir, id))).toBeUndefined(); // next to send
      const replyId = readCurrentState(dir).comments.get(id)!.replies.at(-1)!.replyId;
      requestAgent(dir, HUMAN, { items: [{ commentId: id, replyId }] });
      expect(calmNotice(card(dir, id))).toBeUndefined(); // with the agent
      replyComment(dir, agent, id, 'It needs a run.', { ifApproved: OFFER });
      expect(calmNotice(card(dir, id))).toBeUndefined(); // an offer to approve
    });
  });

  describe('KF-D87 "let’s make approve by default bundle up to the next send to chat … which is not very efficient"', () => {
    const offerOn = (dir: string, id: string, offer: string) => {
      replyComment(dir, agent, id, 'I would do this.', { ifApproved: offer });
      const said = card(dir, id).agentSaid;
      if (said?.kind !== 'waits') throw new Error('nothing to approve');
      return said.entryId;
    };

    it('original: two approvals, an instruction and a new comment go out as one request, and the agent starts once', async () => {
      const dir = project();
      const c1 = comment(dir, FINDINGS, 'shortened the slowest station', 'A better word?');
      const c2 = comment(dir, FINDINGS, 'Error rates by shift', 'Which shifts?');
      const c3 = comment(dir, FINDINGS, 'second layout', 'Name it.');
      requestAgent(dir, HUMAN, { items: [c1, c2, c3].map((commentId) => ({ commentId })) });
      const first = offerOn(dir, c1, 'I suggest “cut”.');
      const second = offerOn(dir, c2, 'I name both shifts.');
      offerOn(dir, c3, 'I call it Layout B.');
      answerAgentRequest(dir, agent, nth(dir, 'SEND-001'));

      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({ type: 'agent.answer', commentId: c1, entryId: first });
      await sidebar.send({ type: 'agent.answer', commentId: c2, entryId: second });
      await sidebar.send({ type: 'agent.answer', commentId: c3, body: 'Call it the U.' });
      const c4 = comment(dir, FINDINGS, 'the', 'Too many of these.');
      expect(readCurrentState(dir).agentRequests.size).toBe(1);
      expect(vscodeState.terminals).toEqual([]);

      // Send to Agent lists all four, ticked, and sends them together.
      const unsent = snap(dir).unsent;
      expect(unsent.map((item) => [item.commentId, item.body])).toEqual([
        [c1, 'Approved: I suggest “cut”.'],
        [c2, 'Approved: I name both shifts.'],
        [c3, 'Call it the U.'],
        [c4, 'Too many of these.'],
      ]);
      await sidebar.send({
        type: 'agent.send',
        items: unsent.map(({ commentId, replyId }) => ({
          commentId,
          ...(replyId ? { replyId } : {}),
        })),
      });
      expect(readCurrentState(dir).agentRequests.get(nth(dir, 'SEND-002'))!.items).toHaveLength(4);
      expect(vscodeState.terminals).toHaveLength(1);
      expect(vscodeState.terminals[0]!.sentText).toEqual([
        `claude '${agentRequestPrompt(nth(dir, 'SEND-002'))}'`,
      ]);
      expect(snap(dir).unsent).toEqual([]);
    });

    it('v1: what was approved can be said more about before it is sent; both go', async () => {
      const dir = project();
      const id = comment(dir, FINDINGS, 'shortened the slowest station', 'A better word?');
      const entryId = offerOn(dir, id, 'I suggest “cut”.');
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({ type: 'agent.answer', commentId: id, entryId });
      await sidebar.send({ type: 'comment.reply', commentId: id, body: 'And in the title.' });
      expect(snap(dir).unsent.map((item) => item.body)).toEqual([
        'Approved: I suggest “cut”.',
        'And in the title.',
      ]);
    });

    it('v2: the snapshot says whose words are whose, and who is looking', () => {
      const dir = project();
      const mine = comment(dir, FINDINGS, 'shortened the slowest station', 'A better word?');
      const theirs = comment(dir, FINDINGS, 'Error rates by shift', 'Drop this?', agent);
      const shown = buildSidebarSnapshot(dir, { includeVerify: false, me: HUMAN.name });
      expect(shown.me).toBe(HUMAN.name);
      const by = (id: string) => shown.openComments.find((c) => c.commentId === id)!.byAgent;
      expect([by(mine), by(theirs)]).toEqual([undefined, true]);
    });
  });

  const textOf = (dir: string) => fs.readFileSync(path.join(dir, FINDINGS), 'utf8');

  describe('KF-D86 "make a drop-down arrow on the right side of apply and resolve that can choose to apply and instruct"', () => {
    it('original: Accept and resolve changes the paper and closes the comment in one press', async () => {
      const dir = project();
      const { c1 } = agreedOnBoth(dir);
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({
        type: 'revision.accept',
        revisionIds: [nth(dir, 'REV-001')],
        resolve: true,
        requestId: 'accept-1',
      });
      expect(textOf(dir)).toContain('cut the slowest station by a third');
      expect(card(dir, c1)).toMatchObject({ status: 'resolved', canReopen: true });
      expect(sidebar.posted).toContainEqual({ type: 'sidebar.done', requestId: 'accept-1' });
      expect(snap(dir).openComments).toHaveLength(1);
    });

    it('v1: Accept and instruct… leaves a new comment on the new words, for the next send', async () => {
      const dir = project();
      const { c1, c2 } = agreedOnBoth(dir);
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({
        type: 'revision.accept',
        revisionIds: [nth(dir, 'REV-001')],
        resolve: true,
        instruct: 'Say which station.',
      });
      const open = snap(dir).openComments;
      expect(open.map((c) => c.commentId)).toEqual([c2, nth(dir, 'C003')]);
      expect(open[1]).toMatchObject({
        body: 'Say which station.',
        quote: 'cut the slowest station by a third',
        follows: [c1],
        sendState: 'unsent',
      });
      expect(snap(dir).unsent.map((item) => item.commentId)).toEqual([nth(dir, 'C003')]);
      expect(readCurrentState(dir).agentRequests.size).toBe(0);
      expect(vscodeState.terminals).toEqual([]);
    });

    it('v2: refused, it says why and changes nothing: no comment, nothing closed', async () => {
      const dir = project();
      const { c1 } = agreedOnBoth(dir);
      const before = textOf(dir).replace('shortened the slowest station', 'removed a station');
      fs.writeFileSync(path.join(dir, FINDINGS), before);
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({
        type: 'revision.accept',
        revisionIds: [nth(dir, 'REV-001')],
        resolve: true,
        instruct: 'Say which station.',
        requestId: 'accept-2',
      });
      expect(lastPosted(sidebar.posted, 'sidebar.error')).toMatchObject({
        message: expect.stringMatching(
          / does not fit the paper any more\. .* Nothing was changed\. /,
        ),
      });
      expect(sidebar.posted).toContainEqual({ type: 'sidebar.done', requestId: 'accept-2' });
      expect(textOf(dir)).toBe(before);
      expect(readCurrentState(dir).comments.size).toBe(2);
      expect(card(dir, c1).canReopen).toBe(false);
    });

    it('v3 (guard): Accept alone keeps the comment open, with Resolve on it, as in VS Code', async () => {
      const dir = project();
      const { c1 } = agreedOnBoth(dir);
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({ type: 'revision.accept', revisionIds: [nth(dir, 'REV-001')] });
      expect(card(dir, c1)).toMatchObject({ status: 'addressed', canReopen: false });
      expect(card(dir, c1).thread!.at(-1)).toMatchObject({ kind: 'decided', canResolve: true });
    });
  });

  it('KF-D110 v5: "there should also be a reject and instruct": from the card, for the next send', async () => {
    const dir = project();
    const { c1, c2 } = agreedOnBoth(dir);
    const before = textOf(dir);
    const unsentBefore = snap(dir).unsent.length;
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({
      type: 'revision.rejectAndInstruct',
      revisionIds: [nth(dir, 'REV-001')],
      instruct: 'Say which station instead.',
      commentId: c1,
      requestId: 'reject-1',
    });
    expect(sidebar.posted).toContainEqual({ type: 'sidebar.done', requestId: 'reject-1' });
    expect(textOf(dir)).toBe(before);
    expect(snap(dir).openComments.map((c) => c.commentId)).toEqual([c1, c2]);
    expect(card(dir, c1)).toMatchObject({ sendState: 'unsent' });
    expect(snap(dir).unsent).toHaveLength(unsentBefore + 1);
    expect(snap(dir).unsent.map((item) => item.body)).toContain('Say which station instead.');
    expect(snap(dir).pendingBatches.flatMap((b) => b.revisions.map((r) => r.revisionId))).toEqual([
      nth(dir, 'REV-002'),
    ]);
    expect(vscodeState.terminals).toEqual([]);

    // Turned down after its comment was closed: a new one, which does not say it was accepted.
    resolveComment(dir, HUMAN, c2);
    await sidebar.send({
      type: 'revision.rejectAndInstruct',
      revisionIds: [nth(dir, 'REV-002')],
      instruct: 'Nor this one.',
      commentId: c2,
      requestId: 'reject-2',
    });
    const anew = snap(dir).openComments.find((c) => c.body === 'Nor this one.')!;
    expect([anew.sendState, anew.follows]).toEqual(['unsent', undefined]);
  });

  describe('KF-D93 "the history definitely needs to be kept, but if I accept all, that means I accept and resolve all"', () => {
    const acceptAll = { type: 'bulk', action: 'acceptSuggestions', resolve: true } as const;
    const YES = 'Accept and Resolve';

    it('original: Accept and resolve all asks once, then nothing is left to review; the threads are under Resolved', async () => {
      const dir = project();
      const { c1, c2 } = agreedOnBoth(dir);
      const sidebar = openSidebar(dir, HUMAN);
      vscodeState.warningAnswers.push(YES);
      await sidebar.send({ ...acceptAll, ids: [nth(dir, 'REV-001'), nth(dir, 'REV-002')] });
      expect(vscodeState.warnings).toEqual([
        'Accept 2 suggestions and resolve the 2 comments they answer?',
      ]);
      expect(vscodeState.warningDetails[0]).toContain(
        'kept under Resolved, at the end of the list',
      );
      expect(snap(dir)).toMatchObject({ openComments: [], pendingBatches: [], unsent: [] });
      expect(card(dir, c1)).toMatchObject({ status: 'resolved', canReopen: true });
      expect(card(dir, c2).thread!.map((entry) => entry.kind)).toEqual(
        expect.arrayContaining(['proposed', 'decided']),
      );
    });

    it('v1: what the person wrote since is not lost: said in the question, left open, in the next send', async () => {
      const dir = project();
      const { c1, c2 } = agreedOnBoth(dir);
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({ type: 'comment.reply', commentId: c2, body: 'And by line.' });
      vscodeState.warningAnswers.push(YES);
      await sidebar.send({ ...acceptAll, ids: [nth(dir, 'REV-001'), nth(dir, 'REV-002')] });
      expect(vscodeState.warnings).toEqual([
        'Accept 2 suggestions and resolve the comment they answer?',
      ]);
      // By its name on its card, not by its number (KF D164).
      expect(vscodeState.warningDetails[0]).toContain(
        ` ${asShown(dir, c2)} stays open: the agent has not answered what you wrote there.`,
      );
      expect(card(dir, c1).status).toBe('resolved');
      expect(snap(dir).openComments.map((c) => c.commentId)).toEqual([c2]);
      expect(snap(dir).unsent.map((item) => item.body)).toEqual(['And by line.']);
    });

    it('KF-D164 v1: the question calls what stays open what its card calls it, and shows no number of a record', async () => {
      const dir = project();
      const { c1, c2 } = agreedOnBoth(dir);
      const c3 = comment(dir, FINDINGS, 'second layout', 'Which one?');
      suggest(dir, c3, 'second layout', 'later layout');
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({ type: 'comment.reply', commentId: c2, body: 'And by line.' });
      await sidebar.send({ type: 'comment.reply', commentId: c3, body: 'The one of May.' });
      vscodeState.warningAnswers.push(YES);
      const ids = ['REV-001', 'REV-002', 'REV-003'].map((id) => nth(dir, id));
      await sidebar.send({ ...acceptAll, ids });
      const { shown } = snap(dir);
      const [detail] = vscodeState.warningDetails;
      expect(shown[c2]).toMatch(new RegExp(`^${HUMAN.name} · \\d+$`));
      expect(detail).toContain(
        ` ${shown[c2]} and ${shown[c3]} stay open: the agent has not answered what you wrote there.`,
      );
      expect(detail).not.toMatch(/C-?[a-z0-9]*-?\d{3}/);
      expect(card(dir, c1).status).toBe('resolved');
    });

    it('v2: cancelled, nothing is accepted or resolved', async () => {
      const dir = project();
      agreedOnBoth(dir);
      const before = textOf(dir);
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({ ...acceptAll, ids: [nth(dir, 'REV-001'), nth(dir, 'REV-002')] });
      expect(vscodeState.warnings).toHaveLength(1);
      expect(textOf(dir)).toBe(before);
      expect(snap(dir).openComments).toHaveLength(2);
    });

    it('v3: a suggestion that cannot go in is skipped, and its comment stays open', async () => {
      const dir = project();
      const { c1, c2 } = agreedOnBoth(dir);
      fs.writeFileSync(
        path.join(dir, FINDINGS),
        textOf(dir).replace('Error rates by shift', 'Mistakes by shift'),
      );
      const sidebar = openSidebar(dir, HUMAN);
      vscodeState.warningAnswers.push(YES);
      await sidebar.send({ ...acceptAll, ids: [nth(dir, 'REV-001'), nth(dir, 'REV-002')] });
      expect(vscodeState.warnings).toEqual([
        'Accept 1 suggestion and resolve the comment it answers?',
      ]);
      expect(card(dir, c1).status).toBe('resolved');
      expect(snap(dir).openComments.map((c) => c.commentId)).toEqual([c2]);
    });

    it('v4: one set of changes accepted from More resolves what it answers', async () => {
      const dir = project();
      const { c1, c2 } = agreedOnBoth(dir);
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({ type: 'batch.accept', batchId: nth(dir, 'BATCH-001'), resolve: true });
      expect(card(dir, c1).status).toBe('resolved');
      expect(card(dir, c2).canReopen).toBe(false);
    });

    it('v5: Accept and Send resolves what the suggestions answered, not what is being sent', async () => {
      const dir = project();
      const { c1, c2 } = agreedOnBoth(dir);
      const sidebar = openSidebar(dir, HUMAN);
      await sidebar.send({ type: 'comment.reply', commentId: c2, body: 'And by line.' });
      const { replyId } = snap(dir).unsent[0]!;
      vscodeState.warningAnswers.push('Accept and Send');
      await sidebar.send({
        type: 'agent.send',
        items: [{ commentId: c2, replyId }],
        resolve: true,
        requestId: 'send-1',
      });
      expect(vscodeState.warningDetails[0]).toContain('The comment they answer is resolved.');
      expect(card(dir, c1).status).toBe('resolved');
      expect(card(dir, c2)).toMatchObject({ canReopen: false, sendState: 'waiting' });
    });

    it('v6 (guard): VS Code’s Accept all still leaves the comments open, with Resolve on them', async () => {
      const dir = project();
      const { c1 } = agreedOnBoth(dir);
      const sidebar = openSidebar(dir, HUMAN);
      vscodeState.warningAnswers.push('Accept');
      await sidebar.send({
        type: 'bulk',
        action: 'acceptSuggestions',
        ids: [nth(dir, 'REV-001'), nth(dir, 'REV-002')],
      });
      expect(vscodeState.warnings).toEqual(['Accept 2 suggestions?']);
      expect(card(dir, c1)).toMatchObject({ status: 'addressed', canReopen: false });
      expect(snap(dir).openComments).toHaveLength(2);
    });
  });
});

describe('KF-D35 "After a linked revision is accepted, its comment stays addressed until the person resolves it … give the person a one-click Resolve on the accepted entry in the thread" (the review sidebar)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const agent = { kind: 'agent' as const, name: 'review-agent' };
  const FROM = 'shortened the slowest station';

  function answered(dir: string, to = 'cut the slowest station by a third') {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(FROM);
    const commentId = createComment(dir, HUMAN, {
      body: 'By how much?',
      anchor: { relPath: FINDINGS, from: at, to: at + FROM.length },
    }).commentId;
    const { batch, revisions } = proposeRevisions(dir, agent, {
      batchName: 'Numbers',
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, at, at + FROM.length, to, 'replace')],
          explanation: 'Give the number',
          commentIds: [commentId],
        },
      ],
    });
    return { commentId, batchId: batch.batchId, revisionId: revisions[0]!.revisionId };
  }
  const cardOf = (dir: string, id: string) => {
    const s = buildSidebarSnapshot(dir, { includeVerify: false });
    return [...s.openComments, ...s.historicalComments].find((c) => c.commentId === id)!;
  };

  it('original: accepted from its card, the comment stays addressed and the accepted entry offers Resolve, which resolves it', async () => {
    const dir = project();
    const { commentId, revisionId } = answered(dir);
    const sidebar = openSidebar(dir, HUMAN);
    const proposed = cardOf(dir, commentId).thread!.at(-1)!;
    expect(proposed).toMatchObject({
      kind: 'proposed',
      who: 'review-agent',
      byAgent: true,
      summary: `suggested a change (${asShown(dir, revisionId)}) in “Numbers”`,
      text: 'Give the number',
      changes: [
        { relPath: FINDINGS, removed: FROM, inserted: 'cut the slowest station by a third' },
      ],
      revisionStatus: 'pending',
      canDecide: true,
    });
    // Accept on the thread's entry: the sidebar's own accept.
    await sidebar.send({ type: 'revision.accept', revisionIds: [revisionId] });
    const after = cardOf(dir, commentId);
    expect(after.status).toBe('addressed');
    expect(after.thread!.at(-1)).toMatchObject({
      kind: 'decided',
      who: 'reviewer',
      summary: `accepted ${asShown(dir, revisionId)}`,
      canResolve: true,
    });
    expect(after.thread!.find((entry) => entry.kind === 'proposed')).toMatchObject({
      revisionStatus: 'accepted',
    });
    expect(after.thread!.find((entry) => entry.kind === 'proposed')!.canDecide).toBeUndefined();
    await sidebar.send({ type: 'comment.resolve', commentId, requestId: 'resolve-1' });
    expect(readCurrentState(dir).comments.get(commentId)!.status).toBe('resolved');
    expect(cardOf(dir, commentId).thread!.at(-1)).toMatchObject({
      kind: 'status',
      summary: 'resolved it',
    });
    expect(cardOf(dir, commentId).thread!.some((entry) => entry.canResolve)).toBe(false);
  });

  it('v1: a rejected suggestion offers no Resolve (the comment is open again)', () => {
    const dir = project();
    const { commentId, revisionId } = answered(dir);
    rejectRevision(dir, HUMAN, revisionId, 'Keep the original');
    const c = cardOf(dir, commentId);
    expect(c.status).toBe('open');
    expect(c.thread!.at(-1)).toMatchObject({
      kind: 'decided',
      summary: `rejected ${asShown(dir, revisionId)}`,
      text: 'Keep the original',
    });
    expect(c.thread!.some((entry) => entry.canResolve)).toBe(false);
  });

  it('v2: a suggestion closed as already in the text (D25) offers Resolve too', () => {
    const dir = project();
    const { commentId, revisionId } = answered(dir);
    const abs = path.join(dir, FINDINGS);
    fs.writeFileSync(
      abs,
      fs.readFileSync(abs, 'utf8').replace(FROM, 'cut the slowest station by a third'),
    );
    checkRevisionsAgainstDisk(dir);
    expect(readCurrentState(dir).revisions.get(revisionId)!.status).toBe('already_applied');
    const sidebar = openSidebar(dir, HUMAN);
    return sidebar.send({ type: 'revision.close', revisionId }).then(() => {
      const c = cardOf(dir, commentId);
      expect(c.status).toBe('addressed');
      expect(c.thread!.at(-1)).toMatchObject({
        summary: `closed ${asShown(dir, revisionId)}: already in the text`,
        canResolve: true,
      });
    });
  });

  it("v3: accepted by the agent on the person's instruction, the entry says so, quoted, and still offers Resolve", () => {
    const dir = project();
    const { commentId, batchId, revisionId } = answered(dir);
    acceptBatch(dir, { ...agent, onBehalfOf: 'reviewer', instruction: 'accept it' }, batchId);
    expect(cardOf(dir, commentId).thread!.at(-1)).toMatchObject({
      kind: 'decided',
      who: 'review-agent on behalf of reviewer: "accept it"',
      name: 'review-agent',
      summary: `accepted ${asShown(dir, revisionId)}`,
      canResolve: true,
    });
  });

  it('v4: none while a newer suggestion on the comment is pending; then only the latest accepted entry', () => {
    const dir = project();
    const { commentId, batchId } = answered(dir);
    acceptBatch(dir, HUMAN, batchId);
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf('Error rates by shift');
    const more = proposeRevisions(dir, agent, {
      batchName: 'More',
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, at, at + 5, 'Fault', 'replace')],
          explanation: 'Also this',
          commentIds: [commentId],
        },
      ],
    });
    const c = cardOf(dir, commentId);
    expect(c.status).toBe('addressed'); // Core's rule: accepted keeps it addressed.
    expect(c.thread!.filter((entry) => entry.canResolve)).toEqual([]);
    expect(c.thread!.filter((entry) => entry.canDecide).map((entry) => entry.text)).toEqual([
      'Also this',
    ]);
    acceptBatch(dir, HUMAN, more.batch.batchId);
    const decided = cardOf(dir, commentId).thread!.filter((entry) => entry.kind === 'decided');
    expect(decided.map((entry) => [entry.revisionId, entry.canResolve ?? false])).toEqual([
      [nth(dir, 'REV-001'), false],
      [nth(dir, 'REV-002'), true],
    ]);
  });
});

describe('KF-D49 "if you edit the comment, it will show a nested added comment … Just if I\'m editing comments, I\'m just editing comments" (the review sidebar)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const agent = { kind: 'agent' as const, name: 'review-agent' };

  function commentOn(dir: string, quote: string, body: string, annotationKind?: 'highlight') {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(quote);
    return createComment(dir, HUMAN, {
      body,
      ...(annotationKind ? { annotationKind } : {}),
      anchor: { relPath: FINDINGS, from: at, to: at + quote.length },
    }).commentId;
  }
  const snapshot = (dir: string) => buildSidebarSnapshot(dir, { includeVerify: false });
  const cardOf = (dir: string, id: string) =>
    snapshot(dir).openComments.find((c) => c.commentId === id)!;

  it('original: Edit on a card changes its words; its thread gets no entry for the edit', async () => {
    const dir = project();
    const id = commentOn(dir, 'Error rates by shift', 'Which shift?');
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'comment.edit', commentId: id, body: 'Which shifts, and why?' });
    const card = cardOf(dir, id);
    expect(card.body).toBe('Which shifts, and why?');
    expect(card.thread ?? []).toEqual([]);
  });

  it("v1: edited twice after an agent's reply, the thread holds the reply alone and the card the newest words", async () => {
    const dir = project();
    const id = commentOn(dir, 'Error rates by shift', 'Which shift?');
    replyComment(dir, agent, id, 'Night or day?');
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'comment.edit', commentId: id, body: 'Both shifts.' });
    await sidebar.send({ type: 'comment.edit', commentId: id, body: 'Both shifts, please.' });
    const card = cardOf(dir, id);
    expect(card.body).toBe('Both shifts, please.');
    expect(card.thread!.map((entry) => [entry.kind, entry.text])).toEqual([
      ['reply', 'Night or day?'],
    ]);
  });

  it("v2: an edited comment not sent yet is in Send to Agent's list with its newest words", async () => {
    const dir = project();
    const id = commentOn(dir, 'Error rates by shift', 'Which shift?');
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'comment.edit', commentId: id, body: 'Name both shifts.' });
    expect(snapshot(dir).unsent.filter((item) => item.commentId === id)).toMatchObject([
      { kind: 'comment', body: 'Name both shifts.' },
    ]);
  });

  it('v3: a highlight given words (Add Comment) is a comment with those words, and no entry for it', async () => {
    const dir = project();
    const id = commentOn(dir, 'Error rates by shift', '', 'highlight');
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'comment.promote', commentId: id, body: 'Give the rates.' });
    const card = cardOf(dir, id);
    expect(card.isHighlight).toBeFalsy();
    expect(card.body).toBe('Give the rates.');
    expect(card.thread ?? []).toEqual([]);
  });

  it('v4: edited after it was sent, the thread still says it was sent and has no entry for the edit', async () => {
    const dir = project();
    const id = commentOn(dir, 'Error rates by shift', 'Which shift?');
    requestAgent(dir, HUMAN, { items: [{ commentId: id }] });
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'comment.edit', commentId: id, body: 'Which shift, exactly?' });
    const card = cardOf(dir, id);
    expect(card.body).toBe('Which shift, exactly?');
    expect(card.thread!.map((entry) => entry.kind)).toEqual(['sent']);
    expect(card.thread![0]!.summary).toBe('sent it to the agent');
  });
});

describe('KF-D96 "if I want to edit the second response, I was unable to because it is only showing up in the first one" (the review sidebar)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const agent = { kind: 'agent' as const, name: 'review-agent' };

  /** A comment sent, answered, then replied to by the person. */
  function repliedTo(dir: string) {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const from = text.indexOf('Error rates by shift');
    const id = createComment(dir, HUMAN, {
      body: 'Which shift?',
      anchor: { relPath: FINDINGS, from, to: from + 'Error rates by shift'.length },
    }).commentId;
    requestAgent(dir, HUMAN, { items: [{ commentId: id }] });
    replyComment(dir, agent, id, 'Night or day?');
    replyComment(dir, HUMAN, id, 'This is not done.');
    return id;
  }
  const card = (dir: string, id: string) =>
    buildSidebarSnapshot(dir, { includeVerify: false }).openComments.find(
      (c) => c.commentId === id,
    )!;
  const said = (dir: string, id: string) =>
    card(dir, id).thread!.flatMap((entry) => (entry.kind === 'reply' ? [entry.text] : []));

  it('original: Save on a reply changes that reply, and it goes with the next send in its new words', async () => {
    const dir = project();
    const id = repliedTo(dir);
    const reply = card(dir, id).thread!.at(-1)!;
    expect(reply.replyId).toMatch(/^REP-/);
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({
      type: 'comment.edit',
      commentId: id,
      replyId: reply.replyId,
      body: 'Not done: both shifts, please.',
    });
    expect(card(dir, id).body).toBe('Which shift?');
    expect(said(dir, id)).toEqual(['Night or day?', 'Not done: both shifts, please.']);
    const { unsent } = buildSidebarSnapshot(dir, { includeVerify: false });
    expect(unsent.map((item) => item.body)).toEqual(['Not done: both shifts, please.']);
  });

  it("v2: the agent's own reply stays as the agent wrote it", async () => {
    const dir = project();
    const id = repliedTo(dir);
    const [theirs] = card(dir, id).thread!.filter((entry) => entry.kind === 'reply');
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({
      type: 'comment.edit',
      commentId: id,
      replyId: theirs!.replyId,
      body: 'Words it never said.',
    });
    expect(said(dir, id)).toEqual(['Night or day?', 'This is not done.']);
  });
});

describe('KF-D52 "there\'s a thread on the summary … make a separate summary of this change … only for human review, and it is not meant to be changed or comment or anything" (the review sidebar)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const agent = { kind: 'agent' as const, name: 'review-agent' };
  const SUMMARY =
    'Answered all three threads. BATCH-001: REV-001 says by how much (C001); REV-002 names the shifts (C002, C003).';

  function commentOn(dir: string, quote: string, body: string) {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(quote);
    return createComment(dir, HUMAN, {
      body,
      anchor: { relPath: FINDINGS, from: at, to: at + quote.length },
    }).commentId;
  }
  /** Three comments sent in one request, the agent replying in each and finishing it. */
  function answeredRound(dir: string, note?: string) {
    const ids = [
      commentOn(dir, 'shortened the slowest station', 'By how much?'),
      commentOn(dir, 'Error rates by shift', 'Which shifts?'),
      commentOn(dir, 'Error rates', 'Name them here too.'),
    ];
    const { requestId } = requestAgent(dir, HUMAN, {
      items: ids.map((commentId) => ({ commentId })),
    });
    for (const id of ids) replyComment(dir, agent, id, `Answered ${id}.`);
    answerAgentRequest(dir, agent, requestId, note);
    return { ids, requestId };
  }
  const snapshot = (dir: string) => buildSidebarSnapshot(dir, { includeVerify: false });

  it("original: the agent's summary of its changes is in the sidebar once, not a comment; each thread says it is at the top", () => {
    const dir = project();
    const { ids, requestId } = answeredRound(dir, SUMMARY);
    const s = snapshot(dir);
    expect(s.changeSummaries).toEqual([
      {
        requestId,
        at: readCurrentState(dir).agentRequests.get(requestId)!.answeredAt,
        who: 'review-agent',
        text: asShown(dir, SUMMARY),
        commentIds: ids,
      },
    ]);
    // Not a comment: no card, highlight or anything to reply to, and nothing for PDF View to draw.
    expect(s.openComments.map((c) => c.commentId).sort()).toEqual([...ids].sort());
    expect(readCurrentState(dir).comments.size).toBe(3);
    for (const id of ids) {
      const last = s.openComments.find((c) => c.commentId === id)!.thread!.at(-1)!;
      expect(last).toMatchObject({
        kind: 'answered',
        summary: 'answered it (summary at the top)',
      });
      expect(last.text).toBeUndefined();
    }
  });

  it('v1: two finished requests: both summaries, the newest first', () => {
    const dir = project();
    answeredRound(dir, 'First round: three answers.');
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf('Error rates by shift');
    const later = createComment(dir, HUMAN, {
      body: 'And the interval?',
      anchor: { relPath: FINDINGS, from: at, to: at + 5 },
    }).commentId;
    const second = requestAgent(dir, HUMAN, { items: [{ commentId: later }] }).requestId;
    answerAgentRequest(dir, agent, second, 'Second round: the interval.');
    expect(snapshot(dir).changeSummaries.map((x) => [x.requestId, x.text])).toEqual([
      [second, 'Second round: the interval.'],
      [nth(dir, 'SEND-001'), 'First round: three answers.'],
    ]);
  });

  it('v2: a request finished without a note has no summary, and its threads say only that it was answered', () => {
    const dir = project();
    const { ids } = answeredRound(dir);
    const s = snapshot(dir);
    expect(s.changeSummaries).toEqual([]);
    expect(s.openComments.find((c) => c.commentId === ids[0])!.thread!.at(-1)).toMatchObject({
      summary: 'answered it',
    });
  });

  it('v3: the summary stays to read after its comments are resolved', () => {
    const dir = project();
    const { ids } = answeredRound(dir, SUMMARY);
    for (const id of ids) resolveComment(dir, HUMAN, id);
    const s = snapshot(dir);
    expect(s.openComments).toEqual([]);
    expect(s.changeSummaries.map((x) => x.text)).toEqual([asShown(dir, SUMMARY)]);
  });
});

describe('KF-D53 "is it possible to send to the current repo\'s currently opened window when I say send to chat … I don\'t want it to open a separate terminal … at least create a new session in the opened Claude like plugin and then send over" (VS Code: Send to Agent)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const CLAUDE_CODE = 'anthropic.claude-code';
  const OPEN_CHAT = 'claude-vscode.editor.open';
  /** How PalimTeX asks for a new chat: no session, the prompt for its box, where the person keeps Claude Code. */
  const newChat = (prompt: string) => [
    undefined,
    prompt,
    undefined,
    undefined,
    undefined,
    { programmatic: 'honor-preferred-location' },
  ];

  /** Claude Code installed in the window; each chat it is asked to open is recorded. */
  function installClaudeCode(opts: { active?: boolean; fails?: string } = {}) {
    const chats: unknown[][] = [];
    vscodeState.extensions.set(CLAUDE_CODE, {
      isActive: opts.active ?? true,
      activations: 0,
      commands: {
        [OPEN_CHAT]: (...args: unknown[]) => {
          if (opts.fails) throw new Error(opts.fails);
          chats.push(args);
        },
      },
    });
    return chats;
  }
  /** A project open as the window's folder, with a comment ready to send. */
  function sendable() {
    const dir = project();
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const quote = 'shortened the slowest station';
    const at = text.indexOf(quote);
    const commentId = createComment(dir, HUMAN, {
      body: 'By how much?',
      anchor: { relPath: FINDINGS, from: at, to: at + quote.length },
    }).commentId;
    return { dir, commentId, sidebar: openSidebar(dir, HUMAN) };
  }

  it("original: with Claude Code in the window, Send to Agent opens a new Claude Code chat with the request's prompt in its box, and no terminal", async () => {
    const chats = installClaudeCode();
    const { dir, commentId, sidebar } = sendable();
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(readCurrentState(dir).agentRequests.size).toBe(1);
    expect(chats).toEqual([newChat(agentRequestPrompt(nth(dir, 'SEND-001')))]);
    expect(vscodeState.terminals).toEqual([]);
    expect(vscodeState.infos.at(-1)).toBe(
      `PalimTeX: sent 1 item to a new Claude Code chat. Press Enter there to send it to the agent.`,
    );
  });

  it('v1: each Send opens a new chat for its own request, never a terminal', async () => {
    const chats = installClaudeCode();
    const { dir, commentId, sidebar } = sendable();
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(chats).toEqual([
      newChat(agentRequestPrompt(nth(dir, 'SEND-001'))),
      newChat(agentRequestPrompt(nth(dir, 'SEND-002'))),
    ]);
    expect(vscodeState.terminals).toEqual([]);
  });

  it('v2 (guard): without Claude Code installed, the agent starts in the "PalimTeX agent" terminal as before', async () => {
    const { dir, commentId, sidebar } = sendable();
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(vscodeState.terminals.map((terminal) => terminal.sentText)).toEqual([
      [`claude '${agentRequestPrompt(nth(dir, 'SEND-001'))}'`],
    ]);
    expect(vscodeState.infos.at(-1)).toBe(
      `PalimTeX: sent 1 item to the agent in the "PalimTeX agent" terminal.`,
    );
  });

  it('v3: Claude Code installed but not started yet is started first, then the chat opens', async () => {
    const chats = installClaudeCode({ active: false });
    const { dir, commentId, sidebar } = sendable();
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(vscodeState.extensions.get(CLAUDE_CODE)!.activations).toBe(1);
    expect(chats).toEqual([newChat(agentRequestPrompt(nth(dir, 'SEND-001')))]);
    expect(vscodeState.terminals).toEqual([]);
  });

  it('v4: when Claude Code cannot open a chat, the agent starts in the terminal and the message says why', async () => {
    installClaudeCode({ fails: 'the chat could not start' });
    const { dir, commentId, sidebar } = sendable();
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(readCurrentState(dir).agentRequests.size).toBe(1);
    expect(vscodeState.terminals.map((terminal) => terminal.sentText)).toEqual([
      [`claude '${agentRequestPrompt(nth(dir, 'SEND-001'))}'`],
    ]);
    expect(vscodeState.infos.at(-1)).toBe(
      `PalimTeX: sent 1 item to the agent in the "PalimTeX agent" terminal. Claude Code could not open a chat: the chat could not start.`,
    );
    expect(vscodeState.errors).toEqual([]);
  });

  it('v5: agentLaunch "terminal" or "clipboard" is kept with Claude Code installed', async () => {
    const chats = installClaudeCode();
    const { dir, commentId, sidebar } = sendable();
    vscodeState.settings['agentLaunch'] = 'terminal';
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    vscodeState.settings['agentLaunch'] = 'clipboard';
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(chats).toEqual([]);
    expect(vscodeState.terminals).toHaveLength(1);
    expect(vscodeState.clipboard).toEqual([agentRequestPrompt(nth(dir, 'SEND-002'))]);
  });

  it("v6: a project that is not the window's first folder: the chat's prompt names the project's folder for its commands", async () => {
    const chats = installClaudeCode();
    const { dir, commentId, sidebar } = sendable();
    const other = copyFixture();
    vscodeState.workspaceFolders = [{ uri: { fsPath: other } }, { uri: { fsPath: dir } }];
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(chats).toEqual([newChat(agentRequestPrompt(nth(dir, 'SEND-001'), dir))]);
    expect(chats[0]![1]).toBe(
      `Use the palimtex-review skill to answer PalimTeX request ${nth(dir, 'SEND-001')} in the project at "${dir}" (palimtex --project "${dir}" requests show ${nth(dir, 'SEND-001')}).`,
    );
  });
});

describe('KF-D36 "why don\'t I see a button? I don\'t see like make it new original" (PDF View opened from the Explorer, on Proposed)', () => {
  type Panel = (typeof vscodeState.panels)[number];
  const INTRO = 'src/sections/introduction.tex';
  const ACCEPT = 'Accept and make Original';
  const button = (panel: Panel) => describeMakeOriginal(panel.last('pdf.versionState'));

  /**
   * The person's setup: the main document's PDF with its SyncTeX beside it, as LaTeX Workshop
   * leaves them (real latexmk), one suggestion pending, and that PDF opened from the Explorer in
   * PDF View. Clicking Proposed there builds the Proposed PDF for real.
   */
  async function explorerPdfOnProposed() {
    const dir = project();
    const original = await renderPdfAsync(dir, {
      mode: 'canonical',
      compileRoot: path.join(dir, 'src'),
      rootTex: 'article.tex',
    });
    expect(original.ok, original.logTail).toBe(true);
    const pdf = path.join(dir, 'src', 'article.pdf');
    fs.copyFileSync(original.pdfPath!, pdf);
    fs.copyFileSync(original.synctexPath!, path.join(dir, 'src', 'article.synctex.gz'));
    const revisionId = suggest(dir, INTRO, 'three station layouts', 'four station layouts');
    const m = manager(dir, renderPdfAsync);
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const opened = (
      vscode.window as unknown as {
        createWebviewPanel: (...args: unknown[]) => vscode.WebviewPanel;
      }
    ).createWebviewPanel('palimtex.pdfView', 'article.pdf', {}, {});
    await m.resolveCustomEditor(m.openCustomDocument(vscode.Uri.file(pdf)), opened);
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    // On the Original: no History there, and no Make Original… (guard).
    expect(panel.last('pdf.versionState').enabled).toBe(false);
    expect(button(panel).shown).toBe(false);
    await panel.send({ type: 'pdf.switchMode', mode: 'proposed' });
    expect(panel.last('pdf.load').mode).toBe('proposed');
    const proposedId = panel.last('pdf.versionState').displayedBuildId!;
    expect(readCurrentState(dir).pdfBuilds.get(proposedId)?.buildType).toBe('proposed');
    return { dir, m, panel, revisionId, proposedId };
  }

  it('original: Make Original… is offered there; it asks, accepts, and that PDF becomes the Original', async () => {
    const { dir, panel, revisionId, proposedId } = await explorerPdfOnProposed();
    expect(panel.last('pdf.versionState')).toMatchObject({
      enabled: false,
      mode: 'proposed',
      status: { buildId: proposedId, matchesCurrentSource: true, suggestions: 1 },
    });
    expect(button(panel)).toMatchObject({ shown: true, enabled: true, buildId: proposedId });

    vscodeState.warningAnswers.push(ACCEPT);
    await panel.send({ type: 'pdf.makeOriginal', buildId: proposedId });
    expect(vscodeState.warnings).toEqual([
      'Accept the 1 suggestion in this Proposed PDF of src/article.tex?',
    ]);
    const state = readCurrentState(dir);
    expect(state.revisions.get(revisionId)?.status).toBe('accepted');
    expect(fs.readFileSync(path.join(dir, INTRO), 'utf8')).toContain('four station layouts');
    const made = [...state.pdfBuilds.values()].find(
      (build) => build.fromProposed?.buildId === proposedId,
    )!;
    expect(made.buildType).toBe('canonical');
    expect(made.pdfSha256).toBe(state.pdfBuilds.get(proposedId)!.pdfSha256);
    expect(panel.last('pdf.load').mode).toBe('canonical');
    expect(button(panel).shown).toBe(false);
    expect(vscodeState.errors).toEqual([]);
  }, 60000);

  it('v1: a suggestion made elsewhere turns it off, saying to recompile first; deciding it turns it on again', async () => {
    const { dir, m, panel, revisionId, proposedId } = await explorerPdfOnProposed();
    const update = tailEvents(dir, m);
    await update();
    const later = suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    await update();
    expect(button(panel)).toMatchObject({ shown: true, enabled: false });
    expect(button(panel).title).toContain('recompile it first');
    // A click from before (the webview had not heard yet) is refused before asking.
    await panel.send({ type: 'pdf.makeOriginal', buildId: proposedId });
    expect(vscodeState.warnings).toEqual([]);
    expect(vscodeState.errors.at(-1)).toContain('recompile the Proposed PDF first');
    rejectRevision(dir, HUMAN, later);
    await update();
    expect(button(panel)).toMatchObject({ shown: true, enabled: true });
    expect(readCurrentState(dir).revisions.get(revisionId)?.status).toBe('pending');
  }, 60000);

  it('v2: the palette command acts on that PDF View in front (guard)', async () => {
    const { dir, m, panel, revisionId } = await explorerPdfOnProposed();
    panel.setActive(true);
    vscodeState.warningAnswers.push(undefined);
    expect(await m.makeOriginalInFront(dir)).toBe(true);
    expect(vscodeState.warnings).toEqual([
      'Accept the 1 suggestion in this Proposed PDF of src/article.tex?',
    ]);
    expect(readCurrentState(dir).revisions.get(revisionId)?.status).toBe('pending');
    expect(button(panel)).toMatchObject({ shown: true, enabled: true });
  }, 60000);
});

describe('KF-D39 "--no-archive did the opposite of its help text … produced palimtex/build/archive/…/BLD-…/" (the build was PDF View\'s)', () => {
  const INTRO = 'src/sections/introduction.tex';
  it("v3: the Proposed PDF PDF View builds when an agent's suggestions land is recorded as VS Code's", async () => {
    const dir = project();
    const original = await renderPdfAsync(dir, {
      mode: 'canonical',
      compileRoot: path.join(dir, 'src'),
      rootTex: 'article.tex',
    });
    expect(original.ok, original.logTail).toBe(true);
    const m = manager(dir, renderPdfAsync);
    (m as unknown as { agentSettleMs: number }).agentSettleMs = 0;
    const update = tailEvents(dir, m);
    const text = fs.readFileSync(path.join(dir, INTRO), 'utf8');
    const at = text.indexOf('three station layouts');
    proposeRevisions(
      dir,
      { kind: 'agent', name: 'review-agent' },
      {
        batchName: 'Count the layouts',
        origin: 'agent_structured',
        revisions: [
          {
            sourceOps: [makeOp(text, INTRO, at, at + 5, 'four', 'replace')],
            explanation: 'Four layouts were timed',
          },
        ],
      },
    );
    await update();
    await vi.waitFor(() => expect(vscodeState.panels).toHaveLength(1), {
      timeout: 90_000,
      interval: 50,
    });
    const proposed = [...readCurrentState(dir).pdfBuilds.values()].filter(
      (build) => build.buildType === 'proposed',
    );
    expect(proposed).toHaveLength(1);
    expect(withoutComputer(getPdfBuildStatus(dir, proposed[0]!.buildId).builtBy)).toEqual({
      kind: 'system',
      name: 'palimtex-vscode',
    });
    // The Original built outside VS Code keeps the CLI's name (guard).
    expect(withoutComputer(getPdfBuildStatus(dir, original.buildId!).builtBy)).toEqual({
      kind: 'system',
      name: 'palimtex-render',
    });
  }, 120_000);
});

describe('KF-D45 "then user make comments on the proposed PDF, and the previous proposed PDF automatically becomes the original" (VS Code: Send to Agent)', () => {
  const AGENT = { kind: 'agent' as const, name: 'review-agent' };
  const FINDINGS = 'src/sections/findings.tex';
  const ASKED = 'shortened the slowest station';
  const ADDED = 'waiting time at the busiest station';
  const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
  const renderFolder = (dir: string) => path.join(dir, 'rendered_pdfs');
  const fileSha = (file: string) => sha256(fs.readFileSync(file));

  /** A manager whose builds are real and counted. */
  function counted(dir: string) {
    const runs: Array<Parameters<ShadowBuildRunner>[1]> = [];
    const m = manager(dir, async (root, opts) => {
      runs.push(opts);
      return renderPdfAsync(root, opts);
    });
    return { m, runs };
  }

  /**
   * The loop so far: the person asked about a sentence, the agent answered with a suggestion
   * adding ADDED (`extra` more suggestions too) and built the Proposed PDF (its own render, D23).
   */
  async function agentAnswered(dir: string, extra: Array<[string, string]> = []) {
    const asked = comment(dir, FINDINGS, ASKED);
    const text = read(dir, FINDINGS);
    const op = (find: string, replacement: string) => {
      const at = text.indexOf(find);
      return makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace');
    };
    const batch = proposeRevisions(dir, AGENT, {
      batchName: 'Answer to the first round',
      origin: 'agent_structured',
      revisions: [
        { sourceOps: [op(ASKED, `cut the ${ADDED}`)], explanation: 'Name it', commentIds: [asked] },
        ...extra.map(([find, replacement]) => ({
          sourceOps: [op(find, replacement)],
          explanation: find,
        })),
      ],
    });
    const proposed = await renderPdfAsync(dir, { mode: 'proposed', rootTex: MAIN });
    expect(proposed.ok, proposed.logTail).toBe(true);
    return { asked, revisionIds: batch.revisions.map((r) => r.revisionId), proposed };
  }

  /** PDF View on that Proposed PDF, and the person's comment there on the words it added. */
  async function commentOnProposed(
    dir: string,
    m: PalimtexPdfViewManager,
    proposed: RenderPdfResult,
  ) {
    await m.openRenderedPdf(dir, proposed);
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    expect(panel.last('pdf.load').mode).toBe('proposed');
    const proposedText = read(dir, FINDINGS).replace(ASKED, `cut the ${ADDED}`);
    const box = resolveSourceOffsetsToPdfBoxes({
      projectRoot: dir,
      shadowDir: proposed.shadowDir,
      pdfPath: proposed.pdfPath!,
      synctexPath: proposed.synctexPath,
      relPath: FINDINGS,
      offset: proposedText.indexOf(ADDED),
      sourceText: proposedText,
    })!;
    await panel.send({
      type: 'pdf.createComment',
      page: box.page,
      rects: [box.rects[0]!],
      selectedText: ADDED,
      isRegionSelection: false,
      body: 'Is the busiest station the one we measured?',
    });
    const made = [...readCurrentState(dir).comments.values()].at(-1)!;
    expect(made.anchor.current.status).toBe('orphaned');
    return { panel, commentId: made.commentId };
  }

  const send = (
    sidebar: ReturnType<typeof openSidebar>,
    commentIds: string[],
    requestId = 'send-1',
  ) =>
    sidebar.send({
      type: 'agent.send',
      items: commentIds.map((commentId) => ({ commentId })),
      note: 'Second round.',
      requestId,
    });

  it('original: Accept and Send makes the Proposed PDF the Original (nothing compiled), places the comment on its words, then sends', async () => {
    const dir = project();
    const { m, runs } = counted(dir);
    const { revisionIds, proposed } = await agentAnswered(dir);
    const { panel, commentId } = await commentOnProposed(dir, m, proposed);
    const sidebar = openSidebar(dir, HUMAN, { originalViews: m });
    vscodeState.warningAnswers.push('Accept and Send');
    await send(sidebar, [commentId]);

    expect(vscodeState.warnings).toEqual([
      'Accept the 1 suggestion and make it the Original before sending?',
    ]);
    expect(vscodeState.warningDetails[0]).toContain(
      `${MAIN}: 1 suggestion (${asShown(dir, revisionIds[0]!)}). Its Proposed ${asShown(dir, proposed.buildId!)} becomes the Original; nothing is compiled.`,
    );
    const state = readCurrentState(dir);
    expect(state.revisions.get(revisionIds[0]!)?.status).toBe('accepted');
    expect(read(dir, FINDINGS)).toContain(`cut the ${ADDED}`);
    // The Proposed PDF is now the Original: the same PDF, nothing compiled, shown in PDF View.
    const made = [...state.pdfBuilds.values()].find(
      (build) => build.fromProposed?.buildId === proposed.buildId,
    )!;
    expect(made.buildType).toBe('canonical');
    expect(runs).toEqual([]);
    expect(panel.last('pdf.load').mode).toBe('canonical');
    expect(fs.readdirSync(renderFolder(dir)).sort()).toEqual(['article.pdf']);
    expect(fileSha(path.join(renderFolder(dir), 'article.pdf'))).toBe(made.pdfSha256);
    // The comment made on the words only the suggestion had is on them now.
    const placed = state.comments.get(commentId)!.anchor.current;
    expect(placed).toMatchObject({ status: 'valid', relPath: FINDINGS });
    expect(read(dir, FINDINGS).slice(placed.from, placed.to)).toBe(ADDED);
    // Then the request: recorded after the acceptance, and the agent started.
    expect(state.agentRequests.get(nth(dir, 'SEND-001'))).toMatchObject({
      items: [{ commentId }],
      note: 'Second round.',
    });
    const types = readEvents(dir).events.map((event) => event.type);
    expect(types.lastIndexOf('revision.accepted')).toBeLessThan(types.indexOf('agent.requested'));
    expect(vscodeState.terminals).toHaveLength(1);
    expect(sidebar.posted).toContainEqual({ type: 'sidebar.done', requestId: 'send-1' });
    expect(vscodeState.errors).toEqual([]);
  }, 90_000);

  it('v1: Send Only sends with the suggestion still pending and the Proposed PDF as it was', async () => {
    const dir = project();
    const { m, runs } = counted(dir);
    const { revisionIds, proposed } = await agentAnswered(dir);
    const { commentId } = await commentOnProposed(dir, m, proposed);
    const sidebar = openSidebar(dir, HUMAN, { originalViews: m });
    vscodeState.warningAnswers.push('Send Only');
    await send(sidebar, [commentId]);
    expect(vscodeState.warnings).toEqual([
      'Accept the 1 suggestion and make it the Original before sending?',
    ]);
    const state = readCurrentState(dir);
    expect(state.revisions.get(revisionIds[0]!)?.status).toBe('pending');
    expect(state.agentRequests.get(nth(dir, 'SEND-001'))?.items).toEqual([{ commentId }]);
    expect(state.comments.get(commentId)!.anchor.current.status).toBe('orphaned');
    expect(fs.readdirSync(renderFolder(dir))).toContain('article_proposed.pdf');
    expect(runs).toEqual([]);
  }, 90_000);

  it('v2: Cancel accepts and sends nothing, and the list stays open', async () => {
    const dir = project();
    const { m } = counted(dir);
    const { revisionIds, proposed } = await agentAnswered(dir);
    const { commentId } = await commentOnProposed(dir, m, proposed);
    const sidebar = openSidebar(dir, HUMAN, { originalViews: m });
    vscodeState.warningAnswers.push(undefined);
    await send(sidebar, [commentId]);
    const state = readCurrentState(dir);
    expect(state.revisions.get(revisionIds[0]!)?.status).toBe('pending');
    expect(state.agentRequests.size).toBe(0);
    expect(vscodeState.terminals).toEqual([]);
    expect(sidebar.posted).toContainEqual({
      type: 'sidebar.done',
      requestId: 'send-1',
      kept: true,
    });
  }, 90_000);

  it('v3: a suggestion made after the Proposed PDF was built: both accepted and the Original compiled in PDF View, then sent', async () => {
    const dir = project();
    const { m, runs } = counted(dir);
    const { revisionIds, proposed } = await agentAnswered(dir);
    const { panel, commentId } = await commentOnProposed(dir, m, proposed);
    const later = suggest(dir, FINDINGS, 'Error rates by shift', 'Error rates by shift and line');
    const sidebar = openSidebar(dir, HUMAN, { originalViews: m });
    vscodeState.warningAnswers.push('Accept and Send');
    await send(sidebar, [commentId]);
    expect(vscodeState.warnings).toEqual([
      'Accept the 2 suggestions and make them the Original before sending?',
    ]);
    expect(vscodeState.warningDetails[0]).toContain(
      `${MAIN}: 2 suggestions (${asShown(dir, `${revisionIds[0]}, ${later}`)}). The Original is compiled after accepting.`,
    );
    const state = readCurrentState(dir);
    expect([revisionIds[0], later].map((id) => state.revisions.get(id!)?.status)).toEqual([
      'accepted',
      'accepted',
    ]);
    expect(runs.map((run) => run.mode)).toEqual(['canonical']);
    expect(panel.last('pdf.load').mode).toBe('canonical');
    const original = state.pdfBuilds.get(panel.last('pdf.versionState').displayedBuildId!)!;
    expect(original).toMatchObject({ buildType: 'canonical' });
    expect(original.fromProposed).toBeUndefined();
    expect(state.comments.get(commentId)!.anchor.current.status).toBe('valid');
    expect(state.agentRequests.get(nth(dir, 'SEND-001'))?.items).toEqual([{ commentId }]);
  }, 90_000);

  it('v4: no PDF View open and no Proposed PDF built: accepted, and the Original compiled in the background before sending', async () => {
    const dir = project();
    const { m, runs } = counted(dir);
    const asked = comment(dir, FINDINGS, ASKED);
    const revisionId = suggest(dir, FINDINGS, ASKED, `cut the ${ADDED}`);
    const sidebar = openSidebar(dir, HUMAN, { originalViews: m });
    vscodeState.warningAnswers.push('Accept and Send');
    await send(sidebar, [asked]);
    expect(readCurrentState(dir).revisions.get(revisionId)?.status).toBe('accepted');
    expect(runs.map((run) => run.mode)).toEqual(['canonical']);
    expect(vscodeState.progress.map((p) => p.title)).toEqual([
      `PalimTeX: Building the Original PDF of ${MAIN} with the accepted suggestions...`,
    ]);
    expect(vscodeState.panels).toEqual([]);
    expect(fs.readdirSync(renderFolder(dir))).toEqual(['article.pdf']);
    expect(readCurrentState(dir).agentRequests.size).toBe(1);
  }, 90_000);

  it("v5: nothing pending on the document being sent: no question, and the supplement's suggestion is left pending (guard)", async () => {
    const dir = project();
    const { m } = counted(dir);
    const onMain = comment(dir, FINDINGS, ASKED);
    const inSupp = suggest(dir, SUPP, 'Error rate by shift.', 'Error rate by shift and line.');
    const sidebar = openSidebar(dir, HUMAN, { originalViews: m });
    await send(sidebar, [onMain]);
    expect(vscodeState.warnings).toEqual([]);
    const state = readCurrentState(dir);
    expect(state.revisions.get(inSupp)?.status).toBe('pending');
    expect(state.agentRequests.size).toBe(1);
  });

  it('v6: a suggestion the person rejected stays rejected and is not counted (guard)', async () => {
    const dir = project();
    const { m } = counted(dir);
    const asked = comment(dir, FINDINGS, ASKED);
    const rejected = suggest(dir, FINDINGS, 'The second layout', 'The new layout');
    rejectRevision(dir, HUMAN, rejected);
    const pending = suggest(dir, FINDINGS, ASKED, `cut the ${ADDED}`);
    const sidebar = openSidebar(dir, HUMAN, { originalViews: m });
    vscodeState.warningAnswers.push('Accept and Send');
    await send(sidebar, [asked]);
    expect(vscodeState.warnings).toEqual([
      'Accept the 1 suggestion and make it the Original before sending?',
    ]);
    const state = readCurrentState(dir);
    expect(state.revisions.get(rejected)?.status).toBe('rejected');
    expect(state.revisions.get(pending)?.status).toBe('accepted');
    expect(read(dir, FINDINGS)).toContain('The second layout');
  }, 90_000);

  it('v7: comments on both documents, the whole project sent: asked once for both, and each document gets its Original', async () => {
    const dir = project();
    const { m, runs } = counted(dir);
    const onSupp = comment(dir, SUPP, 'Error rate by shift.');
    const inSupp = suggest(dir, SUPP, 'Error rate by shift.', 'Error rate by shift and line.');
    // The main text's Proposed PDF, built with the supplement's suggestion already made.
    const { asked, revisionIds, proposed } = await agentAnswered(dir);
    const sidebar = openSidebar(dir, HUMAN, { originalViews: m });
    vscodeState.warningAnswers.push('Accept and Send');
    await send(sidebar, [asked, onSupp]);
    expect(vscodeState.warnings).toEqual([
      'Accept the 2 suggestions and make them the Original before sending?',
    ]);
    expect(vscodeState.warningDetails[0]).toContain(
      `${MAIN}: 1 suggestion (${asShown(dir, revisionIds[0]!)}). Its Proposed ${asShown(dir, proposed.buildId!)} becomes the Original`,
    );
    expect(vscodeState.warningDetails[0]).toContain(
      `${SUPP}: 1 suggestion (${asShown(dir, inSupp)}). The Original is compiled after accepting.`,
    );
    const state = readCurrentState(dir);
    expect([revisionIds[0], inSupp].map((id) => state.revisions.get(id!)?.status)).toEqual([
      'accepted',
      'accepted',
    ]);
    expect(runs.map((run) => [run.mode, run.rootTex])).toEqual([['canonical', 'supplement.tex']]);
    expect(fs.readdirSync(renderFolder(dir)).sort()).toEqual(['article.pdf', 'supplement.pdf']);
    expect(state.agentRequests.get(nth(dir, 'SEND-001'))?.items).toEqual([
      { commentId: asked },
      { commentId: onSupp },
    ]);
  }, 90_000);
});

describe('KF-D46 "when agent reports back, it should automatically go to the proposed PDF instead of keeping on the original" (PDF View opened from the Explorer)', () => {
  const AGENT = { kind: 'agent' as const, name: 'review-agent' };
  const FINDINGS = 'src/sections/findings.tex';
  const loads = (panel: (typeof vscodeState.panels)[number]) =>
    panel.posted.filter((msg) => msg.type === 'pdf.load');

  /** One agent suggestion on the findings, alone in its batch. */
  function agentSuggestion(dir: string, find = 'shortened', replacement = 'cut') {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(find);
    return proposeRevisions(dir, AGENT, {
      batchName: find,
      origin: 'agent_structured',
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
          explanation: find,
        },
      ],
    }).revisions[0]!.revisionId;
  }

  /** A manager with stand-in builds, counted, whose wait for the agent's batch is over at once. */
  function counted(dir: string) {
    const runs: Array<Parameters<ShadowBuildRunner>[1]> = [];
    const m = manager(dir, async (_root, opts) => {
      runs.push(opts);
      return resultFor(dir, publish(dir, opts.mode === 'canonical' ? 'canonical' : 'proposed'));
    });
    (m as unknown as { agentSettleMs: number }).agentSettleMs = 0;
    return { m, runs };
  }

  /** `build`'s PDF copied to the render folder as `name`, as a render leaves it. */
  function copyToRenderFolder(dir: string, build: PdfBuildRecord, name: string): string {
    const copy = path.join(dir, 'rendered_pdfs', name);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')), copy);
    return copy;
  }

  /** A PDF opened from the Explorer, as VS Code opens it in PDF View. */
  async function openCopy(dir: string, m: PalimtexPdfViewManager, file: string) {
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const opened = (
      vscode.window as unknown as {
        createWebviewPanel: (...args: unknown[]) => vscode.WebviewPanel;
      }
    ).createWebviewPanel('palimtex.pdfView', path.basename(file), {}, {});
    await m.resolveCustomEditor(m.openCustomDocument(vscode.Uri.file(file)), opened);
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    return panel;
  }

  it("original: the Original's copy opened from the Explorer: the agent's batch opens PDF View beside on the Proposed PDF, and the copy stays the Original (checked)", async () => {
    const dir = project();
    const original = publish(dir, 'canonical');
    const { m, runs } = counted(dir);
    const copyPanel = await openCopy(dir, m, copyToRenderFolder(dir, original, 'article.pdf'));
    const update = tailEvents(dir, m);
    agentSuggestion(dir);
    await update();
    await vi.waitFor(() => expect(vscodeState.panels).toHaveLength(2));
    const shown = vscodeState.panels.at(-1)!;
    await shown.send({ type: 'pdf.ready' });
    expect(shown.last('pdf.load').mode).toBe('proposed');
    expect(shown.shownWith).toMatchObject({
      viewColumn: vscode.ViewColumn.Beside,
      preserveFocus: true,
    });
    expect(runs.map((run) => run.mode)).toEqual(['proposed']);
    expect(copyPanel.last('pdf.load')).toMatchObject({
      mode: 'canonical',
      pdfBuildHash: original.pdfSha256,
    });
  });

  it('v1: the Proposed copy opened from the Explorer follows the next Proposed build', async () => {
    const dir = project();
    agentSuggestion(dir);
    const first = publish(dir, 'proposed');
    const { m } = counted(dir);
    const panel = await openCopy(dir, m, copyToRenderFolder(dir, first, 'article_proposed.pdf'));
    expect(panel.last('pdf.load')).toMatchObject({
      mode: 'proposed',
      pdfBuildHash: first.pdfSha256,
    });
    const update = tailEvents(dir, m);
    const next = publish(dir, 'proposed');
    await update();
    expect(panel.last('pdf.load')).toMatchObject({
      mode: 'proposed',
      pdfBuildHash: next.pdfSha256,
    });
  });

  it("v2: with the Proposed copy open from the Explorer, the agent's next batch turns that view to the new Proposed PDF, without focus; no second PDF View", async () => {
    const dir = project();
    agentSuggestion(dir);
    const first = publish(dir, 'proposed');
    const { m, runs } = counted(dir);
    const panel = await openCopy(dir, m, copyToRenderFolder(dir, first, 'article_proposed.pdf'));
    const update = tailEvents(dir, m);
    agentSuggestion(dir, 'Error rates', 'Error counts');
    await update();
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    await vi.waitFor(() => expect(panel.last('pdf.load').pdfBuildHash).not.toBe(first.pdfSha256));
    const latest = readCurrentState(dir).pdfBuildStreams.get(`${MAIN}::proposed`)!.latestBuildId;
    expect(panel.last('pdf.load')).toMatchObject({
      mode: 'proposed',
      pdfBuildHash: readCurrentState(dir).pdfBuilds.get(latest)!.pdfSha256,
    });
    expect(vscodeState.panels).toHaveLength(1);
    expect(panel.reveals.at(-1)).toMatchObject({ preserveFocus: true });
  });

  it('v3: a Proposed copy older than the newest Proposed build opens on that build, and says so', async () => {
    const dir = project();
    agentSuggestion(dir);
    const old = publish(dir, 'proposed');
    const copy = copyToRenderFolder(dir, old, 'article_proposed.pdf');
    const written = new Date(Date.now() - 60_000);
    fs.utimesSync(copy, written, written);
    const newer = publish(dir, 'proposed');
    const panel = await openCopy(dir, counted(dir).m, copy);
    expect(loads(panel)).toHaveLength(1);
    expect(panel.last('pdf.load')).toMatchObject({
      mode: 'proposed',
      pdfBuildHash: newer.pdfSha256,
    });
    expect(panel.last('pdf.load').nonFatalError).toMatch(
      /rendered_pdfs\/article_proposed\.pdf is an older copy: showing the latest Proposed PDF/,
    );
  });

  it("v4: the Original's copy still follows only Originals: a new Proposed build leaves it as it is (guard)", async () => {
    const dir = project();
    const original = publish(dir, 'canonical');
    const { m } = counted(dir);
    const panel = await openCopy(dir, m, copyToRenderFolder(dir, original, 'article.pdf'));
    const update = tailEvents(dir, m);
    const before = loads(panel).length;
    publish(dir, 'proposed');
    await update();
    expect(loads(panel)).toHaveLength(before);
    expect(panel.last('pdf.load')).toMatchObject({
      mode: 'canonical',
      pdfBuildHash: original.pdfSha256,
    });
  });
});

describe('KF-D47, D48 "If a PDF is not tracked in palimtex, then its versions are in machine location … compare it to previous record in case the file was just moved"', () => {
  let machine: string;
  let before: string | undefined;
  beforeEach(() => {
    before = process.env[MACHINE_DIR_ENV];
    machine = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-machine-'));
    tempDirs.push(machine);
    process.env[MACHINE_DIR_ENV] = machine;
  });
  afterEach(() => {
    if (before === undefined) delete process.env[MACHINE_DIR_ENV];
    else process.env[MACHINE_DIR_ENV] = before;
  });

  /** A folder of PDFs being read, outside any project, with one PDF as LaTeX writes it. */
  async function readingFolder(): Promise<string> {
    const { PDFDocument, PDFHexString, StandardFonts } = await import('pdf-lib');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-reading-'));
    tempDirs.push(dir);
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([612, 792]).drawText('A paper being read, with a claim to check.', {
      x: 72,
      y: 700,
      size: 10,
      font,
    });
    const id = PDFHexString.of('FACE000000000001');
    doc.context.trailerInfo.ID = doc.context.obj([id, id]);
    fs.writeFileSync(path.join(dir, 'reading.pdf'), await doc.save({ useObjectStreams: false }));
    return dir;
  }
  const notice = (panel: Awaited<ReturnType<typeof openFromExplorer>>) =>
    (panel.last('pdf.load') as { nonFatalError?: string } | undefined)?.nonFatalError;

  it('original: renamed after it was opened, PDF View opened on it again says where PalimTeX saw it before', async () => {
    const dir = await readingFolder();
    const first = await openFromExplorer(dir, 'reading.pdf');
    await first.send({ type: 'pdf.ready' });
    expect(first.last('pdf.load')).toMatchObject({ readerMode: true });
    expect(notice(first)).toBeUndefined();
    const recordId = untrackedPdfRecordOf(path.join(dir, 'reading.pdf'))!.recordId;

    fs.mkdirSync(path.join(dir, 'sorted'));
    fs.renameSync(path.join(dir, 'reading.pdf'), path.join(dir, 'sorted', 'renamed.pdf'));
    const again = await openFromExplorer(dir, 'sorted/renamed.pdf');
    await again.send({ type: 'pdf.ready' });
    expect(notice(again)).toBe(
      'PalimTeX saw this PDF before at reading.pdf: it was moved or renamed since. Its record and earlier versions moved with it.',
    );
    expect(untrackedPdfRecordOf(path.join(dir, 'sorted', 'renamed.pdf'))!.recordId).toBe(recordId);
  });

  it('v1: a comment saved into it keeps the PDF as it was before in its record on this computer, nothing in the folder', async () => {
    const dir = await readingFolder();
    const pdf = path.join(dir, 'reading.pdf');
    const original = fs.readFileSync(pdf);
    const panel = await openFromExplorer(dir, 'reading.pdf');
    await panel.send({ type: 'pdf.ready' });
    await panel.send({
      type: 'pdf.createComment',
      page: 1,
      rects: [{ x: 72, y: 82, w: 200, h: 12 }],
      selectedText: 'a claim to check',
      isRegionSelection: false,
      body: 'Which study is this from?',
    });
    expect((await listNativePdfNotes(pdf)).notes.map((note) => note.contents)).toEqual([
      'Which study is this from?',
    ]);
    expect(fs.readdirSync(dir)).toEqual(['reading.pdf']);
    const record = untrackedPdfRecordOf(pdf)!;
    expect(record.versions).toHaveLength(1);
    expect(
      fs.readFileSync(untrackedPdfVersionPath(record, record.versions[0]!)).equals(original),
    ).toBe(true);
  });

  it('v2: a copy opened beside it says what it is a copy of', async () => {
    const dir = await readingFolder();
    await (await openFromExplorer(dir, 'reading.pdf')).send({ type: 'pdf.ready' });
    fs.copyFileSync(path.join(dir, 'reading.pdf'), path.join(dir, 'reading copy.pdf'));
    const copy = await openFromExplorer(dir, 'reading copy.pdf');
    await copy.send({ type: 'pdf.ready' });
    expect(notice(copy)).toBe(
      'A copy of reading.pdf, which PalimTeX saw before. This copy keeps a record of its own.',
    );
  });

  it('v3: opened again where it was, nothing is said (guard)', async () => {
    const dir = await readingFolder();
    await (await openFromExplorer(dir, 'reading.pdf')).send({ type: 'pdf.ready' });
    const again = await openFromExplorer(dir, 'reading.pdf');
    await again.send({ type: 'pdf.ready' });
    expect(notice(again)).toBeUndefined();
  });

  it('v4: a PDF PalimTeX does not build inside a project is not recorded on this computer (guard)', async () => {
    const dir = await readingFolder();
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}x\\end{document}\n',
    );
    initProject(dir, { rootTex: 'main.tex' });
    const panel = await openFromExplorer(dir, 'reading.pdf');
    await panel.send({ type: 'pdf.ready' });
    expect(panel.last('pdf.load')).toMatchObject({ readerMode: true });
    expect(untrackedPdfRecordOf(path.join(dir, 'reading.pdf'))).toBeUndefined();
    expect(fs.existsSync(path.join(machine, 'pdfs'))).toBe(false);
  });
});

describe('KF-D56 "one at a time… one window per paper": a place in the paper, in its own document\'s PDF', () => {
  it('v3: the PDF switch shows the PDF of the document the person is in, and keeps the one panel', async () => {
    const dir = project();
    const main = publish(dir, 'proposed');
    const supplement = publish(dir, 'proposed', SUPP);
    let built = 0;
    const m = manager(dir, async () => {
      built += 1;
      return resultFor(dir, publish(dir, 'proposed'));
    });
    expect(await m.showDocumentPdf(dir, SUPP, SUPP, 0)).toBe(true);
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    expect(panel.last('pdf.load').pdfUrl).toContain(supplement.artifacts.pdfRelPath);
    // Back in the main document: its PDF, in the same panel.
    expect(await m.showDocumentPdf(dir, MAIN, 'src/sections/findings.tex', 0)).toBe(true);
    expect(panel.last('pdf.load').pdfUrl).toContain(main.artifacts.pdfRelPath);
    expect(vscodeState.panels).toHaveLength(1);
    expect(built).toBe(0);
  });

  it('v4: a document with no PDF yet says so (the app then renders it) and opens no panel', async () => {
    const dir = project();
    publish(dir, 'proposed');
    const m = manager(dir, async () => resultFor(dir, publish(dir, 'proposed')));
    expect(await m.showDocumentPdf(dir, SUPP, SUPP)).toBe(false);
    expect(vscodeState.panels).toHaveLength(0);
  });
});

describe('KF-D58 "it still feels a lot every time I\'m viewing the review section" (what the sidebar asks for)', () => {
  it('v20: only a sidebar that lists by section is sent them, and keeps getting them', async () => {
    const dir = project();
    const id = comment(dir, 'src/sections/findings.tex', 'shortened the slowest station');
    const sidebar = openSidebar(dir, HUMAN);
    const sections = () => {
      const last = sidebar.posted.filter((msg) => msg.type === 'sidebar.snapshot').at(-1)!;
      return last.snapshot.sections;
    };
    await sidebar.send({ type: 'sidebar.ready' });
    expect(sections()).toBeUndefined();
    await sidebar.send({ type: 'sidebar.ready', sections: true });
    expect(sections()).toEqual([{ ids: [id] }]);
    await sidebar.send({ type: 'comment.resolve', commentId: id });
    await sidebar.send({ type: 'sidebar.refresh' });
    expect(sections()).toEqual([]);
  });
});

describe('KF-D60 "start with the built-in agent" (Send to Agent in the desktop app)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const QUOTE = 'shortened the slowest station';

  /** The desktop app's chat: what it was given, and whether it takes it. */
  function appChat(takes: boolean) {
    const given: unknown[] = [];
    vscodeState.extensions.set('palimtex.app', {
      isActive: true,
      activations: 0,
      commands: {
        'palimtex.app.sendToAgent': (request: unknown) => {
          given.push(request);
          return takes;
        },
      },
    });
    return given;
  }
  function sendable() {
    const dir = project();
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    vscodeState.settings['agentLaunch'] = 'app';
    return { dir, commentId: comment(dir, FINDINGS, QUOTE), sidebar: openSidebar(dir, HUMAN) };
  }

  it('v1: the request goes to the app’s chat, which says the rest: no terminal, no message', async () => {
    const given = appChat(true);
    const { dir, commentId, sidebar } = sendable();
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(given).toEqual([{ projectRoot: dir, requestId: nth(dir, 'SEND-001'), itemCount: 1 }]);
    expect(vscodeState.terminals).toEqual([]);
    expect(vscodeState.infos).toEqual([]);
  });

  it('v2: when the chat does not take it, or there is none, the agent starts in the terminal', async () => {
    const inTerminal = (dir: string) => [[`claude '${agentRequestPrompt(nth(dir, 'SEND-001'))}'`]];
    appChat(false);
    const refused = sendable();
    await refused.sidebar.send({ type: 'agent.send', items: [{ commentId: refused.commentId }] });
    expect(vscodeState.terminals.map((terminal) => terminal.sentText)).toEqual(
      inTerminal(refused.dir),
    );

    vscodeState.extensions.clear();
    vscodeState.terminals.length = 0;
    const alone = sendable();
    await alone.sidebar.send({ type: 'agent.send', items: [{ commentId: alone.commentId }] });
    expect(vscodeState.terminals.map((terminal) => terminal.sentText)).toEqual(
      inTerminal(alone.dir),
    );
  });

  it('KF-D101 "send to a new chat … versus send to a current chat": the list offers it, and it goes with the request', async () => {
    const given = appChat(true);
    const { dir, commentId, sidebar } = sendable();
    const offered = async () => {
      await sidebar.send({ type: 'agent.openSend' });
      return destinationsIn(sidebar)[0]?.chat;
    };
    expect(await offered()).toBe('current');
    await sidebar.provider.openSendPanel(dir);
    expect(destinationsIn(sidebar)[0]?.chat).toBe('current');
    vscodeState.settings['app.agentRounds'] = 'new';
    expect(await offered()).toBe('new');

    await sidebar.send({ type: 'agent.send', items: [{ commentId }], chat: 'current' });
    expect(given).toEqual([
      { projectRoot: dir, requestId: nth(dir, 'SEND-001'), itemCount: 1, chat: 'current' },
    ]);
  });

  it('KF-D101 v3: in the Terminal, New session starts the agent again beside the one at work', async () => {
    const { dir, commentId, sidebar } = sendable();
    vscodeState.settings['agentLaunch'] = 'terminal';
    const offered = async () => {
      await sidebar.send({ type: 'agent.openSend' });
      return destinationsIn(sidebar)[0]?.chat;
    };
    const send = (chat?: 'current' | 'new') =>
      sidebar.send({ type: 'agent.send', items: [{ commentId }], ...(chat ? { chat } : {}) });
    const sent = () => vscodeState.terminals.map((terminal) => terminal.sentText);
    expect(await offered()).toBeUndefined(); // none is open: there is only a new one
    await send();
    expect(await offered()).toBe('current');
    await send('new');
    expect(sent()).toEqual([
      [`claude '${agentRequestPrompt(nth(dir, 'SEND-001'))}'`],
      [`claude '${agentRequestPrompt(nth(dir, 'SEND-002'))}'`],
    ]);
    // From then on the new one is the current one.
    await send('current');
    expect(sent()[1]).toEqual([
      `claude '${agentRequestPrompt(nth(dir, 'SEND-002'))}'`,
      agentRequestPrompt(nth(dir, 'SEND-003')),
    ]);
  });

  it('KF-D101 v4: with Claude Code’s own chats, the clipboard or nothing there is no such choice', async () => {
    const { sidebar } = sendable();
    for (const mode of ['claudeCode', 'clipboard', 'none']) {
      vscodeState.settings['agentLaunch'] = mode;
      await sidebar.send({ type: 'agent.openSend' });
      expect(destinationsIn(sidebar).filter(({ chat }) => chat)).toEqual([]);
    }
  });

  it('v3: an id in the chat shows its comment or suggestion in the paper, as its card does', async () => {
    const dir = project();
    const commentId = comment(dir, FINDINGS, QUOTE);
    const revisionId = suggest(dir, FINDINGS, 'the slowest station', 'the slowest stop');
    const op = readCurrentState(dir).revisions.get(revisionId)!.sourceOps[0]!;
    const shown: unknown[][] = [];
    let pdfInFront = false;
    const { provider } = openSidebar(dir, HUMAN, {
      locateComment: async (...args) => void shown.push(['comment', ...args]),
      revealInDocumentView: async (...args) => void shown.push(['document', ...args]),
      revealSuggestionInFront: async (...args) => {
        if (pdfInFront) shown.push(['pdf', ...args]);
        return pdfInFront;
      },
    });
    expect(await provider.showItem(dir, commentId)).toBe(true);
    expect(await provider.showItem(dir, revisionId)).toBe(true);
    pdfInFront = true;
    expect(await provider.showItem(dir, revisionId)).toBe(true);
    expect(await provider.showItem(dir, 'REV-999')).toBe(false);
    expect(shown).toEqual([
      ['comment', dir, commentId],
      ['document', dir, FINDINGS, op.from, op.to, undefined, revisionId],
      ['pdf', dir, revisionId],
    ]);
  });
});

describe('KF-D128 which agent Send to Agent goes to, the app’s or the Terminal’s, is not clear', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const TERMINAL = 'An agent in the Terminal (claude)';

  /** A paper with a comment to send: in the desktop app (whose own agent is `ready`), or not. */
  function sendable(app?: { ready: boolean }) {
    const told: Array<[string, unknown]> = [];
    if (app) {
      vscodeState.settingDefaults['agentLaunch'] = 'app';
      const command = (name: string, answer: unknown) => ({
        [`palimtex.app.${name}`]: (given: unknown) => {
          told.push([name, given]);
          return answer;
        },
      });
      vscodeState.extensions.set('palimtex.app', {
        isActive: true,
        activations: 0,
        commands: {
          ...command('agentReady', app.ready),
          ...command('sendToAgent', true),
          ...command('takenBack', undefined),
        },
      });
    }
    const dir = project();
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const commentId = comment(dir, FINDINGS, 'shortened the slowest station');
    const sidebar = openSidebar(dir, HUMAN);
    /** Where the list says a send can go, the usual one first. */
    const offered = async () => {
      await sidebar.send({ type: 'agent.openSend' });
      return destinationsIn(sidebar).map(({ id, name }) => [id, name]);
    };
    return { dir, commentId, sidebar, told, offered };
  }

  it('original: the list says where it goes by name, and the other one can take that send alone', async () => {
    const { dir, commentId, sidebar, told, offered } = sendable({ ready: true });
    const inApp = [
      ['app', 'PalimTeX’s agent'],
      ['terminal', TERMINAL],
    ];
    expect(await offered()).toEqual(inApp);
    await sidebar.send({ type: 'agent.send', items: [{ commentId }], to: 'terminal' });
    expect(told).toEqual([]);
    expect(vscodeState.terminals.map((terminal) => terminal.sentText)).toEqual([
      [`claude '${agentRequestPrompt(nth(dir, 'SEND-001'))}'`],
    ]);
    // The next one goes where Settings say again.
    expect(await offered()).toEqual(inApp);
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(told.at(-1)).toEqual([
      'sendToAgent',
      { projectRoot: dir, requestId: nth(dir, 'SEND-002'), itemCount: 1 },
    ]);
    expect(vscodeState.terminals).toHaveLength(1);
  });

  it('v1: with the Terminal chosen in Settings, PalimTeX’s agent is the other one; what it was sent can be taken back', async () => {
    const { dir, commentId, sidebar, told, offered } = sendable({ ready: true });
    vscodeState.settings['agentLaunch'] = 'terminal';
    expect((await offered()).map(([id]) => id)).toEqual(['terminal', 'app']);
    await sidebar.send({ type: 'agent.send', items: [{ commentId }], to: 'app', chat: 'new' });
    expect(told).toEqual([
      ['agentReady', { projectRoot: dir }],
      [
        'sendToAgent',
        { projectRoot: dir, requestId: nth(dir, 'SEND-001'), itemCount: 1, chat: 'new' },
      ],
    ]);
    expect(vscodeState.terminals).toEqual([]);
    await sidebar.send({ type: 'agent.takeBack', commentIds: [commentId] });
    expect(told.at(-1)).toEqual([
      'takenBack',
      { projectRoot: dir, requests: [{ id: nth(dir, 'SEND-001'), items: 0 }] },
    ]);
  });

  it('v2: nobody signed in to PalimTeX’s agent does not hold back a send to the Terminal', async () => {
    const { commentId, sidebar, told } = sendable({ ready: false });
    await sidebar.send({ type: 'agent.send', items: [{ commentId }], to: 'terminal' });
    expect(told).toEqual([]);
    expect(vscodeState.terminals).toHaveLength(1);
  });

  it('v3: the agent in the Terminal goes by the command that starts it', async () => {
    const { offered } = sendable({ ready: true });
    const named = async (command: string) => {
      vscodeState.settings['agentCommand'] = command;
      return (await offered()).at(-1)![1];
    };
    expect(await named('codex --full-auto')).toBe('An agent in the Terminal (codex)');
    expect(await named('/opt/tools/bin/gemini')).toBe('An agent in the Terminal (gemini)');
    expect(await named('"/opt/my tools/helper" -p')).toBe('An agent in the Terminal (helper)');
    expect(await named('  ')).toBe(TERMINAL);
  });

  it('v4: a new session with each send holds in the Terminal too, unless the current one is chosen', async () => {
    const { commentId, sidebar } = sendable({ ready: true });
    vscodeState.settings['agentLaunch'] = 'terminal';
    vscodeState.settings['app.agentRounds'] = 'new';
    const send = (more = {}) =>
      sidebar.send({ type: 'agent.send', items: [{ commentId }], ...more });
    await send();
    await send();
    expect(vscodeState.terminals).toHaveLength(2);
    await sidebar.send({ type: 'agent.openSend' });
    expect(destinationsIn(sidebar).map(({ id, chat }) => [id, chat])).toEqual([
      ['terminal', 'new'],
      ['app', 'new'],
    ]);
    await send({ to: 'terminal', chat: 'current' });
    expect(vscodeState.terminals).toHaveLength(2);
    expect(vscodeState.terminals[1]!.sentText).toHaveLength(2);
  });

  it('v5: in VS Code the list names Claude Code when it is there, and never the app’s agent', async () => {
    const { offered } = sendable();
    expect(await offered()).toEqual([['terminal', TERMINAL]]);
    const claude = { isActive: true, activations: 0, commands: {} };
    vscodeState.extensions.set('anthropic.claude-code', claude);
    expect(await offered()).toEqual([
      ['claudeCode', 'Claude Code, in a new chat'],
      ['terminal', TERMINAL],
    ]);
    vscodeState.settings['agentLaunch'] = 'clipboard';
    expect((await offered()).map(([id]) => id)).toEqual(['clipboard', 'claudeCode', 'terminal']);
  });
});

describe('KF-D81 "it should have some minimal capability of changing and making changes" (a suggested picture in Review)', () => {
  const FIGURE = 'src/figures/layout.png';

  /** A project with a picture, and an agent's suggestion to replace it or to add another. */
  function withPicture(target = FIGURE, kind: 'replace_asset' | 'import_new' = 'replace_asset') {
    const dir = project();
    const png = path.join(dir, FIGURE);
    fs.mkdirSync(path.dirname(png), { recursive: true });
    fs.writeFileSync(png, 'the picture now');
    const drawn = path.join(dir, 'drawn');
    fs.writeFileSync(drawn, 'the picture after');
    const op = stageAsset(dir, drawn, target, kind);
    const { revisionId } = proposeRevisions(
      dir,
      { kind: 'agent', name: 'PalimTeX agent' },
      {
        batchName: 'Thicker lines',
        origin: 'agent_structured',
        revisions: [{ sourceOps: [], assetOps: [op], explanation: 'Thicker lines.' }],
      },
    ).revisions[0]!;
    return { dir, revisionId, staged: op.stagedRelPath! };
  }
  const listed = (dir: string, revisionId: string) => {
    const snapshot = buildSidebarSnapshot(dir);
    return [
      ...snapshot.pendingBatches.flatMap((batch) => batch.revisions),
      ...snapshot.historicalRevisions,
    ].find((rev) => rev.revisionId === revisionId);
  };

  it('v10: a waiting suggestion says where its new picture is, and the list where the project is', async () => {
    const { dir, revisionId, staged } = withPicture();
    expect(listed(dir, revisionId)?.newPictures).toEqual([
      { relPath: FIGURE, staged, replaces: true },
    ]);
    const added = withPicture('src/figures/second.PNG', 'import_new');
    expect(listed(added.dir, added.revisionId)?.newPictures).toMatchObject([{ replaces: false }]);
    // A page of PDF is no picture a list can draw: its name is enough.
    const plot = withPicture('src/figures/plot.pdf', 'import_new');
    expect(listed(plot.dir, plot.revisionId)?.newPictures).toBeUndefined();

    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'sidebar.ready' });
    const last = sidebar.posted.filter((msg) => msg.type === 'sidebar.snapshot').at(-1)!;
    expect(decodeURIComponent(last.projectUri!)).toContain(dir);
  });

  it('KF-D158 v10: drawn again since, Accept says so on its card, and Accept anyway keeps the newer one', async () => {
    const { dir, revisionId, staged } = withPicture();
    const png = path.join(dir, FIGURE);
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'sidebar.ready' });
    const card = () => {
      const last = sidebar.posted.filter((msg) => msg.type === 'sidebar.snapshot').at(-1)!;
      return last.snapshot.pendingBatches
        .flatMap((batch) => batch.revisions)
        .find((rev) => rev.revisionId === revisionId);
    };
    expect(card()).not.toHaveProperty('changedFiles');

    fs.writeFileSync(png, 'drawn again by the person');
    await sidebar.send({ type: 'revision.accept', revisionIds: [revisionId], resolve: true });
    const [refused] = sidebar.posted.filter((msg) => msg.type === 'sidebar.error');
    expect(refused!.message).toMatch(
      /^src\/figures\/layout\.png was changed after its replacement was suggested, .*accept it anyway/,
    );
    expect(fs.readFileSync(png, 'utf8')).toBe('drawn again by the person');
    // The list was told too, so the card says it from now on, with another button.
    await vi.waitFor(() =>
      expect(card()?.changedFiles).toEqual([
        { relPath: FIGURE, sha256: sha256('drawn again by the person') },
      ]),
    );

    // Both can be looked at where the card draws neither.
    const opened = vi.spyOn(vscode.env, 'openExternal');
    await sidebar.send({ type: 'revision.showFiles', revisionId });
    expect(opened.mock.calls.map(([uri]) => uri.fsPath)).toEqual([png, path.join(dir, staged)]);
    opened.mockRestore();

    vscodeState.infos.length = 0;
    vscodeState.infoAnswers.push('Put It Back');
    await sidebar.send({
      type: 'revision.accept',
      revisionIds: [revisionId],
      resolve: true,
      replaceChanged: true,
    });
    expect(readCurrentState(dir).revisions.get(revisionId)!.status).toBe('accepted');
    expect(vscodeState.infos).toEqual([
      expect.stringMatching(
        /^PalimTeX: The src\/figures\/layout\.png that was replaced is kept as an earlier version, “layout\.png as it was before another file took its place, /,
      ),
    ]);
    // Put back at once from that message, and the suggested one is kept in its turn.
    await vi.waitFor(() => expect(fs.readFileSync(png, 'utf8')).toBe('drawn again by the person'));
    expect(listKeptTexts(dir)).toHaveLength(2);
  });

  it('v11: once decided, it is a line in the record: no picture is drawn again', () => {
    const { dir, revisionId } = withPicture();
    rejectRevision(dir, HUMAN, revisionId, 'Too thick.');
    expect(listed(dir, revisionId)).toMatchObject({ assetFiles: [{ relPath: FIGURE }] });
    expect(listed(dir, revisionId)?.newPictures).toBeUndefined();
  });

  it('v12: its id in the chat shows its card in Review: it has no words in the paper to go to', async () => {
    const { dir, revisionId } = withPicture();
    const sidebar = openSidebar(dir, HUMAN);
    expect(await sidebar.provider.showItem(dir, revisionId)).toBe(true);
    expect(sidebar.shows()).toBe(1);
    expect(sidebar.posted.at(-1)).toEqual({
      type: 'sidebar.reveal',
      kind: 'revision',
      id: revisionId,
    });
  });

  it('v13: the list may draw files of the open folder, and nothing from elsewhere', () => {
    const { dir } = withPicture();
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const { page } = openSidebar(dir, HUMAN);
    const roots = page().options.localResourceRoots!.map((uri) => uri.fsPath);
    // The last: pictures added to a comment that is not saved yet, in PalimTeX's own folder.
    const drafts = path.join(process.env.PALIMTEX_MACHINE_DIR!, 'draft-pictures');
    expect(roots).toEqual([path.join(dir, 'ext', 'dist'), dir, drafts]);
    expect(page().html).toContain("default-src 'none'");
    expect(page().html).toContain('img-src test-source data:;');
  });
});

describe('KF-D106 "if there\u2019s no agent available, prompt it explicitly instead of like covertly hide it" (Send to Agent in the desktop app)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const agent = { kind: 'agent' as const, name: 'helper' };

  /** The desktop app's agent: whether it can take a send, and what it was told. */
  function appAgent(ready: boolean) {
    const told: Array<[string, unknown]> = [];
    const command = (name: string, answer: unknown) => ({
      [`palimtex.app.${name}`]: (given: unknown) => {
        told.push([name, given]);
        return answer;
      },
    });
    vscodeState.extensions.set('palimtex.app', {
      isActive: true,
      activations: 0,
      commands: {
        ...command('agentReady', ready),
        ...command('sendToAgent', true),
        ...command('takenBack', undefined),
      },
    });
    return told;
  }
  function sendable() {
    const dir = project();
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    vscodeState.settings['agentLaunch'] = 'app';
    const commentId = comment(dir, FINDINGS, 'shortened the slowest station');
    return { dir, commentId, sidebar: openSidebar(dir, HUMAN) };
  }
  const unsent = (dir: string) =>
    buildSidebarSnapshot(dir, { includeVerify: false }).unsent.map((item) => item.commentId);

  it('v7: with nobody to take it nothing is sent or accepted, and the list stays as it was', async () => {
    const told = appAgent(false);
    const { dir, commentId, sidebar } = sendable();
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf('the slowest station');
    proposeRevisions(dir, agent, {
      batchName: 'Plainer',
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, at, at + 11, 'the longest', 'replace')],
          explanation: 'Plainer',
          commentIds: [commentId],
        },
      ],
    });
    replyComment(dir, HUMAN, commentId, 'Yes, like that.');
    const before = readEvents(dir).events.length;
    const listed = unsent(dir);
    expect(listed).toEqual([commentId]);
    await sidebar.send({ type: 'agent.send', items: [{ commentId }], requestId: 'ui-1' });
    expect(told).toEqual([['agentReady', { projectRoot: dir }]]);
    expect(vscodeState.warnings).toEqual([]); // not asked about the suggestion either
    expect(readEvents(dir).events).toHaveLength(before);
    expect(unsent(dir)).toEqual(listed);
    expect(lastPosted(sidebar.posted, 'sidebar.done')).toMatchObject({
      requestId: 'ui-1',
      kept: true,
    });
    expect(vscodeState.terminals).toEqual([]);
  });

  it('v8: an agent elsewhere is not the app\u2019s to ask about', async () => {
    const told = appAgent(false);
    const { dir, commentId, sidebar } = sendable();
    vscodeState.settings['agentLaunch'] = 'terminal';
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(told).toEqual([]);
    expect(unsent(dir)).toEqual([]);
    expect(vscodeState.terminals).toHaveLength(1);
  });

  it('v9: a comment nobody answered is taken back on its card, and is next to send again', async () => {
    const told = appAgent(true);
    const { dir, commentId, sidebar } = sendable();
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    expect(unsent(dir)).toEqual([]);
    await sidebar.send({
      type: 'agent.takeBack',
      commentIds: [commentId],
      requestId: 'ui-2',
    });
    expect(unsent(dir)).toEqual([commentId]);
    expect(told.at(-1)).toEqual([
      'takenBack',
      { projectRoot: dir, requests: [{ id: nth(dir, 'SEND-001'), items: 0 }] },
    ]);
    expect(lastPosted(sidebar.posted, 'sidebar.done')).toMatchObject({ requestId: 'ui-2' });
  });

  it('v10: one the agent has answered meanwhile is not taken back, and the person is told', async () => {
    appAgent(true);
    const { dir, commentId, sidebar } = sendable();
    await sidebar.send({ type: 'agent.send', items: [{ commentId }] });
    replyComment(dir, agent, commentId, 'Done.');
    const before = readEvents(dir).events.length;
    await sidebar.send({ type: 'agent.takeBack', commentIds: [commentId] });
    expect(readEvents(dir).events).toHaveLength(before);
    expect(lastPosted(sidebar.posted, 'sidebar.error')?.message).toContain('has answered this');
  });

  /** A change the person typed (Suggesting), on no comment. */
  function typed(dir: string, find: string, replacement: string, by: EventActor = HUMAN) {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(find);
    return proposeRevisions(dir, by, {
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
          explanation: 'Typed',
        },
      ],
    }).revisions[0]!.revisionId;
  }
  const checkOf = (dir: string, revisionId: string) =>
    buildSidebarSnapshot(dir, { includeVerify: false, me: HUMAN.name })
      .pendingBatches.flatMap((batch) => batch.revisions)
      .find((rev) => rev.revisionId === revisionId)?.check;

  it('KF-D116 v17: the person’s own changes go with a send to be checked, and are not offered to be accepted first', async () => {
    const told = appAgent(true);
    const { dir, commentId, sidebar } = sendable();
    const mine = typed(dir, 'Error rates by shift', 'Error rates for each shift');
    const agents = typed(dir, 'Supplementary Figure S2', 'Figure S2', agent);
    const others = typed(dir, 'second layout', 'new layout', { kind: 'human', name: 'bob' });
    expect([mine, agents, others].map((id) => checkOf(dir, id))).toEqual([
      { state: 'toSend' },
      undefined,
      undefined,
    ]);
    vscodeState.warningAnswers.push('Send Only');
    await sidebar.send({
      type: 'agent.send',
      items: [{ commentId }],
      checks: [mine],
      requestId: 'ui-1',
    });
    expect(readCurrentState(dir).agentRequests.get(nth(dir, 'SEND-001'))!.checks).toEqual([mine]);
    // Asked about the agent's and the other person's suggestions only.
    expect(vscodeState.warnings).toEqual([
      'Accept the 2 suggestions and make them the Original before sending?',
    ]);
    expect(told.find(([name]) => name === 'sendToAgent')?.[1]).toMatchObject({
      requestId: nth(dir, 'SEND-001'),
      itemCount: 2,
    });
    expect(checkOf(dir, mine)).toEqual({ state: 'sent' });
  });

  it('KF-D116 v18: what the agent said of each shows on its card: right as it is, or its correction with the person’s words', () => {
    appAgent(true);
    const { dir } = sendable();
    const right = typed(dir, 'Error rates by shift', 'Error rates for each shift');
    const wrong = typed(dir, 'second layout', 'secnd layout');
    const { requestId } = requestAgent(dir, HUMAN, { items: [], checks: [right, wrong] });
    answerCheck(dir, agent, requestId, right, 'Reads well.');
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf('second layout');
    const [correction] = supersedeRevisions(
      dir,
      agent,
      [wrong],
      {
        revisions: [
          {
            sourceOps: [makeOp(text, FINDINGS, at, at + 13, 'second design', 'replace')],
            explanation: 'Spelling, and the figure calls it a design.',
          },
        ],
      },
      'Spelling, and the figure calls it a design.',
    ).revisions;
    expect(checkOf(dir, right)).toEqual({ state: 'right', note: 'Reads well.' });
    expect(checkOf(dir, correction!.revisionId)).toEqual({
      state: 'corrected',
      note: 'Spelling, and the figure calls it a design.',
      was: [{ relPath: FINDINGS, removed: 'second layout', inserted: 'secnd layout' }],
      // Their words under the agent's, struck in amber on the card (changed with KF D118).
      yours: ['secnd layout'],
    });
  });

  it('KF-D116 v19: a change taken back is the person’s to send again', async () => {
    const told = appAgent(true);
    const { dir, sidebar } = sendable();
    const mine = typed(dir, 'Error rates by shift', 'Error rates for each shift');
    await sidebar.send({ type: 'agent.send', items: [], checks: [mine] });
    await sidebar.send({ type: 'agent.takeBack', commentIds: [], revisionIds: [mine] });
    expect(checkOf(dir, mine)).toEqual({ state: 'toSend' });
    expect(told.filter(([name]) => name === 'takenBack')).toEqual([
      ['takenBack', { projectRoot: dir, requests: [{ id: nth(dir, 'SEND-001'), items: 0 }] }],
    ]);
  });

  it('KF-D116 v24: the app’s Send to Agent hears how many of the person’s changes wait to be checked', async () => {
    appAgent(true);
    const { dir, commentId, sidebar } = sendable();
    const mine = typed(dir, 'Error rates by shift', 'Error rates for each shift');
    typed(dir, 'second layout', 'secnd layout');
    typed(dir, 'Supplementary Figure S2', 'Figure S2', agent);
    await sidebar.send({ type: 'sidebar.ready' } as never);
    expect(vscodeState.contexts.get('palimtex.unsent')).toBe(1);
    expect(vscodeState.contexts.get('palimtex.toCheck')).toBe(2);
    vscodeState.warningAnswers.push('Send Only');
    await sidebar.send({ type: 'agent.send', items: [{ commentId }], checks: [mine] });
    await sidebar.send({ type: 'sidebar.refresh' } as never);
    expect(vscodeState.contexts.get('palimtex.unsent')).toBe(0);
    expect(vscodeState.contexts.get('palimtex.toCheck')).toBe(1);
  });

  /** The History page, as the app's History tab shows it: its newest list. */
  async function historyPage(sidebar: ReturnType<typeof openSidebar>, dir: string) {
    await sidebar.provider.openHistoryPage(dir);
    const page = vscodeState.panels.at(-1)!;
    const list = () => {
      const posted = page.posted as unknown as Array<{ type: string; snapshot?: SidebarSnapshot }>;
      return posted.filter((msg) => msg.type === 'sidebar.snapshot').at(-1)!.snapshot!.history!;
    };
    return { page, list, send: (msg: unknown) => page.send(msg as never) };
  }

  it('KF-D133 v19: a suggestion taken back with ⌘Z is in no list; one turned down, or deleted by hand, is', async () => {
    appAgent(true);
    const { dir, sidebar } = sendable();
    const reverted = 'Reverted in Suggesting mode';
    // Typed and taken back with ⌘Z once it was stored; then again, with more typed in between.
    const back = { takenBack: true };
    rejectRevision(dir, HUMAN, typed(dir, 'Error rates by shift', 'Error'), reverted, back);
    const more = (id: string, find: string, replacement: string) => {
      const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
      const from = text.indexOf(find);
      const op = makeOp(text, FINDINGS, from, from + find.length, replacement, 'replace');
      const { revisions } = supersedeRevisions(
        dir,
        HUMAN,
        [id],
        {
          batchName: 'Typing',
          origin: 'manual_suggesting',
          revisions: [{ sourceOps: [op], explanation: 'Typed' }],
        },
        'Updated in Suggesting mode',
      );
      return revisions[0]!.revisionId;
    };
    const longer = more(typed(dir, 'by shift', 'by shifts'), 'by shift', 'by all shifts');
    rejectRevision(dir, HUMAN, longer, reverted, back);
    // Turned down: the person's own with Reject or its words deleted by hand, the agent's with
    // Reject, and the agent's by taking its words out of the text, changed first or not. Three
    // agents: one has a single suggestion on the same words (KF D131).
    const [second, third] = ['second', 'third'].map((name) => ({ ...agent, name }));
    const down = [
      [typed(dir, 'Error rates by shift', 'Error rates'), reverted],
      [typed(dir, 'second layout', 'last layout'), undefined],
      [typed(dir, 'second layout', 'new layout', agent), undefined],
      [typed(dir, 'second layout', 'next layout', second), reverted],
      [
        more(typed(dir, 'second layout', 'best layout', third), 'second layout', 'good layout'),
        reverted,
      ],
    ] as const;
    for (const [id, reason] of down) rejectRevision(dir, HUMAN, id, reason);
    const { list } = await historyPage(sidebar, dir);
    const ids = down.map(([id]) => id);
    expect(
      list()
        .map((item) => item.revisionId)
        .sort(),
    ).toEqual([...ids].sort());
    await sidebar.send({ type: 'sidebar.ready' } as never);
    const shown = sidebar.posted.filter((msg) => msg.type === 'sidebar.snapshot').at(-1);
    const resolved = (shown as { snapshot: SidebarSnapshot }).snapshot.historicalRevisions
      .filter((rev) => rev.status === 'rejected')
      .map((rev) => rev.revisionId);
    expect(resolved.sort()).toEqual([...ids].sort());
  });

  it('KF-D118 v11: the History page lists what was accepted and rejected, newest first, with who and where', async () => {
    appAgent(true);
    const { dir, sidebar } = sendable();
    const mine = typed(dir, 'Error rates by shift', 'Error rates for each shift');
    acceptRevisions(dir, HUMAN, [mine]);
    const agents = typed(dir, 'second layout', 'new layout', agent);
    rejectRevision(dir, HUMAN, agents);
    // Until the page is open, the list is not worked out.
    await sidebar.send({ type: 'sidebar.ready' } as never);
    const shown = sidebar.posted.filter((msg) => msg.type === 'sidebar.snapshot').at(-1);
    expect((shown as { snapshot: SidebarSnapshot }).snapshot.history).toBeUndefined();
    const { page, list } = await historyPage(sidebar, dir);
    expect((page.panel as { webview: { html: string } }).webview.html).toContain(
      'data-mode="history"',
    );
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf('for each shift'); // the words it put in
    expect(list()).toEqual([
      expect.objectContaining({
        revisionId: agents,
        outcome: 'rejected',
        suggestedBy: { name: agent.name, agent: true },
        decidedBy: { name: HUMAN.name, agent: false },
        changes: [
          {
            ...{ relPath: FINDINGS, removed: 'second layout', inserted: 'new layout' },
            writers: {
              by: { kind: 'agent', name: agent.name, fromComputer: idNamePartOf(agents) },
            },
          },
        ],
        simple: true,
      }),
      expect.objectContaining({
        revisionId: mine,
        outcome: 'accepted',
        suggestedBy: { name: HUMAN.name, agent: false },
        place: { relPath: FINDINGS, from: at, to: at + 'for each'.length },
        simple: true,
      }),
    ]);
  });

  it('a note on a change of one’s own is on its card and in History, and an empty one takes it away (0.2 plan)', async () => {
    appAgent(true);
    const { dir, sidebar } = sendable();
    const cards = () =>
      buildSidebarSnapshot(dir, { includeVerify: false, me: HUMAN.name }).pendingBatches.flatMap(
        (batch) => batch.revisions,
      );
    const mine = typed(dir, 'second layout', 'last layout');
    expect(cards()[0]).not.toHaveProperty('note');
    let asked = 0;
    const note = (revisionId: string, words: string) => {
      const requestId = `ui-${(asked += 1)}`;
      return sidebar.send({ type: 'revision.note', revisionId, note: words, requestId });
    };
    await note(mine, 'Bo asked for it.');
    const [card] = cards();
    expect(card).toMatchObject({ note: 'Bo asked for it.', check: { state: 'toSend' } });
    // Its card stays the one that is open, under its new number.
    expect(sidebar.posted).toContainEqual({
      type: 'sidebar.reveal',
      kind: 'revision',
      id: card!.revisionId,
    });

    // The Edit box leaves it the person's note, and says one the person writes there is theirs.
    await sidebar.send({
      type: 'revision.amend',
      revisionId: card!.revisionId,
      replacement: 'latest layout',
      explanation: 'Bo asked for it.',
    });
    expect(cards()[0]).toMatchObject({ note: 'Bo asked for it.' });
    await note(cards()[0]!.revisionId, '');
    expect(cards()[0]).not.toHaveProperty('note');
    await note(cards()[0]!.revisionId, 'As Table 1 has it.');
    acceptRevisions(dir, HUMAN, [cards()[0]!.revisionId]);
    const { list } = await historyPage(sidebar, dir);
    expect(list()[0]).toMatchObject({ outcome: 'accepted', note: 'As Table 1 has it.' });

    // An agent's change has its own reason, and takes no note.
    const agents = typed(dir, 'Error rates by shift', 'Error rates for each shift', agent);
    await note(agents, 'Mine now.');
    expect(cards()[0]).not.toHaveProperty('note');
    expect(sidebar.posted).toContainEqual(
      expect.objectContaining({
        message: expect.stringMatching(/of your own/),
        requestId: `ui-${asked}`,
      }),
    );
  });

  it('KF-D118 v12: Revert on the page is the person’s own change, to be checked, and the row says it waits', async () => {
    appAgent(true);
    const { dir, sidebar } = sendable();
    const mine = typed(dir, 'Error rates by shift', 'Error rates for each shift');
    acceptRevisions(dir, HUMAN, [mine]);
    const { list, send } = await historyPage(sidebar, dir);
    await send({ type: 'history.restore', revisionId: mine, requestId: 'ui-7' });
    await sidebar.send({ type: 'sidebar.refresh' } as never);
    const revert = [...readCurrentState(dir).revisions.values()].find((rev) => rev.restores)!;
    expect(revert.restores).toEqual({ revisionId: mine, kind: 'revert' });
    expect(checkOf(dir, revert.revisionId)).toEqual({ state: 'toSend' });
    expect(list().find((item) => item.revisionId === mine)).toMatchObject({
      simple: false,
      restored: { kind: 'revert', state: 'waiting' },
    });
    // Asked again, it is refused with words.
    await send({ type: 'history.restore', revisionId: mine });
    const pagePosted = vscodeState.panels.at(-1)!.posted as unknown as Array<{
      type: string;
      message?: string;
    }>;
    expect(lastPosted(pagePosted, 'sidebar.done')).toMatchObject({ requestId: 'ui-7' });
    expect(lastPosted(pagePosted, 'sidebar.error')?.message).toContain('reverted already');
  });

  it('KF-D118 v18: Document View is given the person’s words under the agent’s correction', async () => {
    const { dir } = sendable();
    const wrong = typed(dir, 'second layout', 'secnd layout');
    const { requestId } = requestAgent(dir, HUMAN, { items: [], checks: [wrong] });
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf('second layout');
    const [correction] = supersedeRevisions(
      dir,
      agent,
      [wrong],
      {
        revisions: [
          {
            sourceOps: [makeOp(text, FINDINGS, at, at + 13, 'second design', 'replace')],
            explanation: 'Spelling, and the figure calls it a design.',
          },
        ],
      },
      'Spelling',
    ).revisions;
    expect(requestId).toBe(nth(dir, 'SEND-001'));
    const context = { extensionUri: vscode.Uri.file(path.join(dir, 'ext')), subscriptions: [] };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
    const create = (
      vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown }
    ).createWebviewPanel;
    const file = path.join(dir, FINDINGS);
    create('palimtex.documentView', 'findings.tex', {}, {});
    const doc = vscodeState.panels.at(-1)!;
    await (
      vscodeState.customEditors.get('palimtex.documentView') as vscode.CustomTextEditorProvider
    ).resolveCustomTextEditor(
      {
        uri: vscode.Uri.file(file),
        fileName: file,
        isDirty: false,
        getText: () => fs.readFileSync(file, 'utf8'),
        save: async () => true,
      } as never,
      doc.panel as never,
      {} as never,
    );
    await doc.send({ type: 'ready' } as never);
    await vi.waitFor(() => expect(lastPosted(doc.posted, 'document.load')).toBeDefined());
    expect(lastPosted(doc.posted, 'document.load')!.corrections).toEqual({
      [correction!.revisionId]: { [correction!.sourceOps[0]!.opId]: 'secnd layout' },
    });
  });

  it('KF-D118 v13: VS Code keeps its menus: History opens from the app only', () => {
    const manifest = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { contributes: { commands: Array<{ command: string }> } };
    expect(manifest.contributes.commands.map((c) => c.command)).not.toContain(
      'palimtex.openHistory',
    );
  });

  it('KF-D108 v2: all are taken back in one press, and the app hears of every request', async () => {
    const told = appAgent(true);
    const { dir, commentId, sidebar } = sendable();
    const [second, third] = ['second layout', 'Supplementary'].map((quote) =>
      comment(dir, FINDINGS, quote),
    );
    await sidebar.send({ type: 'agent.send', items: [{ commentId }, { commentId: second! }] });
    await sidebar.send({ type: 'agent.send', items: [{ commentId: third! }] });
    const commentIds = [commentId, second!, third!];
    await sidebar.send({ type: 'agent.takeBack', commentIds, requestId: 'ui-3' });
    expect(unsent(dir)).toEqual(commentIds);
    expect(told.filter(([name]) => name === 'takenBack')).toEqual([
      [
        'takenBack',
        {
          projectRoot: dir,
          requests: [
            { id: nth(dir, 'SEND-001'), items: 0 },
            { id: nth(dir, 'SEND-002'), items: 0 },
          ],
        },
      ],
    ]);
    expect(lastPosted(sidebar.posted, 'sidebar.done')).toMatchObject({ requestId: 'ui-3' });
  });
});

describe('KF-D120 "my comments will drift after accepting additions or deletions above my comments" (Document View and the review list)', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const WORDS = 'Error rates by shift';
  const agent = { kind: 'agent' as const, name: 'claude' };
  type Shown = { comments: Comment[]; text: string };
  const file = (dir: string) => path.join(dir, FINDINGS);
  const saved = (dir: string) => fs.readFileSync(file(dir), 'utf8');

  function suggest(
    dir: string,
    edits: Array<[find: string, replacement: string]>,
    groupId?: string,
  ) {
    const text = saved(dir);
    return proposeRevisions(dir, agent, {
      batchName: 'Plainer words',
      revisions: edits.map(([find, replacement]) => {
        const at = text.indexOf(find);
        return {
          ...(groupId ? { groupId } : {}),
          explanation: 'Plainer.',
          sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
        };
      }),
    }).revisions.map((rev) => rev.revisionId);
  }

  /** The extension on the project, Document View and the review list open, as the owner has them. */
  async function open(dir: string) {
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
    const create = (
      vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown }
    ).createWebviewPanel;
    let typed: string | undefined;
    const document = {
      uri: vscode.Uri.file(file(dir)),
      fileName: file(dir),
      get isDirty() {
        return typed !== undefined;
      },
      getText: () => typed ?? saved(dir),
      save: async () => {
        if (typed !== undefined) fs.writeFileSync(file(dir), typed);
        typed = undefined;
        return true;
      },
    };
    create('palimtex.documentView', 'findings.tex', {}, {});
    const doc = vscodeState.panels.at(-1)!;
    await (
      vscodeState.customEditors.get('palimtex.documentView') as vscode.CustomTextEditorProvider
    ).resolveCustomTextEditor(document as never, doc.panel as never, {} as never);
    await doc.send({ type: 'ready' } as never);
    create('palimtex.reviewSidebar', 'Review', {}, {});
    const sidebar = vscodeState.panels.at(-1)!;
    (
      vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
    ).resolveWebviewView({
      webview: (sidebar.panel as { webview: unknown }).webview,
      visible: true,
      show() {},
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as never);
    await sidebar.send({ type: 'sidebar.ready' } as never);
    const shown = () => {
      const { text } = lastPosted(doc.posted, 'document.load') as unknown as Shown;
      const last = doc.posted.filter((msg) => 'comments' in msg).at(-1) as unknown as Shown;
      return { text, comments: last.comments };
    };
    /** The words Document View marks for a comment, in the text it shows. */
    const marked = (id: string) => {
      const { text, comments } = shown();
      const { from, to } = comments.find((c) => c.commentId === id)!.anchor.current;
      return text.slice(from, to);
    };
    const listed = (id: string) => {
      const { snapshot } = lastPosted(sidebar.posted, 'sidebar.snapshot') as unknown as {
        snapshot: SidebarSnapshot;
      };
      return [...snapshot.openComments, ...snapshot.historicalComments].find(
        (c) => c.commentId === id,
      )!;
    };
    const type = (text: string) => {
      typed = text;
      const { textDocuments } = vscode.workspace as unknown as { textDocuments: unknown[] };
      textDocuments.splice(0, textDocuments.length, document);
      for (const listener of vscodeState.changeListeners) listener({ document });
    };
    await vi.waitFor(() => expect(lastPosted(doc.posted, 'document.load')).toBeDefined());
    await vi.waitFor(() => expect(lastPosted(sidebar.posted, 'sidebar.snapshot')).toBeDefined());
    return { doc, sidebar, marked, listed, shown, type, document };
  }

  it('v9: accepted from the review list, the comment below is marked on its words, and its card says its line', async () => {
    const dir = project();
    const id = comment(dir, FINDINGS, WORDS);
    const [rev] = suggest(dir, [
      ['The second layout', 'We tried four layouts.\nOf these, the second layout'],
    ]);
    const { sidebar, marked, listed, shown } = await open(dir);
    expect(listed(id).origin).toContain('line 3');
    await sidebar.send({ type: 'revision.accept', revisionIds: [rev!] } as never);
    await vi.waitFor(() => expect(shown().text).toContain('We tried four layouts.'));
    expect(marked(id)).toBe(WORDS);
    await vi.waitFor(() => expect(listed(id).origin).toContain('line 4'));
    const { from, to } = listed(id);
    expect(saved(dir).slice(from, to)).toBe(WORDS);
  });

  it('v10: words typed above a comment: it is marked on its words before the file is saved, and after', async () => {
    const dir = project();
    const id = comment(dir, FINDINGS, WORDS);
    const { marked, shown, type, document } = await open(dir);
    const events = readEvents(dir).events.length;
    type(saved(dir).replace('The second layout', 'By then the second layout'));
    await vi.waitFor(() => expect(shown().text).toContain('By then'));
    expect(marked(id)).toBe(WORDS);
    // Nothing recorded for a text that is not the file's yet.
    expect(readEvents(dir).events).toHaveLength(events);
    await document.save();
    for (const listener of vscodeState.saveListeners) listener(document);
    const { from, to } = readCurrentState(dir).comments.get(id)!.anchor.current;
    expect(saved(dir).slice(from, to)).toBe(WORDS);
  });

  it('v11: comments an earlier version left on other words are back on theirs when the project is opened, also in files not open', async () => {
    const dir = project();
    const other = 'src/sections/approach.tex';
    const here = comment(dir, FINDINGS, WORDS);
    const there = comment(dir, other, 'settings are listed');
    for (const rel of [FINDINGS, other]) {
      const text = fs.readFileSync(path.join(dir, rel), 'utf8');
      fs.writeFileSync(path.join(dir, rel), `% An invented note typed at the top.\n${text}`);
    }
    const { marked } = await open(dir);
    expect(marked(here)).toBe(WORDS);
    await vi.waitFor(() => {
      const { from, to } = readCurrentState(dir).comments.get(there)!.anchor.current;
      expect(fs.readFileSync(path.join(dir, other), 'utf8').slice(from, to)).toBe(
        'settings are listed',
      );
    });
  });

  it('v12: a resolved comment’s card still leads to its words after the text above it changed', async () => {
    const dir = project();
    const id = comment(dir, FINDINGS, WORDS);
    resolveComment(dir, HUMAN, id);
    const [rev] = suggest(dir, [['The second layout', 'Of the four, the second layout']]);
    const { doc, sidebar, listed, shown } = await open(dir);
    await sidebar.send({ type: 'revision.accept', revisionIds: [rev!] } as never);
    await vi.waitFor(() => expect(shown().text).toContain('Of the four'));
    await sidebar.send({ type: 'comment.locate', commentId: id } as never);
    await vi.waitFor(() => expect(lastPosted(doc.posted, 'reveal.range')).toBeDefined());
    const { from, to } = lastPosted(doc.posted, 'reveal.range') as { from: number; to: number };
    expect(saved(dir).slice(from, to)).toBe(WORDS);
    await vi.waitFor(() => expect(listed(id).from).toBe(from));
    // Nothing is left to do about it, so nothing is recorded for it either.
    const moves = readEvents(dir).events.filter((event) => event.type === 'comment.reanchored');
    expect(moves).toEqual([]);
  });

  /** Words the view shows, as it sends them: with the text their place is in. */
  const wordsIn = (text: string, words: string) => ({
    relPath: FINDINGS,
    from: text.indexOf(words),
    to: text.indexOf(words) + words.length,
    baseSha256: sha256(text),
  });
  /** Saved in VS Code, which tells of the change of its unsaved mark too. */
  const saveIn = async (document: { save(): Promise<boolean> }) => {
    await document.save();
    for (const listener of vscodeState.changeListeners) listener({ document, contentChanges: [] });
    for (const listener of vscodeState.saveListeners) listener(document);
  };
  const errorsSaid = () => [...vscodeState.warnings, ...vscodeState.errors];

  it('KF-D135 v18: in VS Code, a comment and a to-do on text not saved are on the words selected, and save nothing', async () => {
    for (const words of [WORDS, 'of April', 'Supplementary Figure S2']) {
      const dir = project();
      const { doc, sidebar, marked, listed, type, document } = await open(dir);
      const before = saved(dir);
      const typed = before
        .replace('The second layout', 'By then the second layout')
        .replace(WORDS, `${WORDS} of April`);
      type(typed);
      const ids: string[] = [];
      for (const todo of [undefined, { type: 'verify' }]) {
        const requestId = `on-typed-${ids.length}`;
        const known = new Set(readCurrentState(dir).comments.keys());
        await doc.send({
          type: 'comment.create',
          requestId,
          body: 'Which one?',
          ...wordsIn(typed, words),
          ...(todo ? { todo } : {}),
        } as never);
        expect(lastPosted(doc.posted, 'comment.saved')).toEqual({
          type: 'comment.saved',
          requestId,
        });
        const id = [...readCurrentState(dir).comments.keys()].find((one) => !known.has(one))!;
        await vi.waitFor(() => expect(marked(id)).toBe(words));
        await vi.waitFor(() => expect(listed(id)).toMatchObject({ quote: words }));
        expect(listed(id).anchorStatus).toBe('valid');
        ids.push(id);
      }
      expect([document.isDirty, saved(dir)]).toEqual([true, before]);
      expect(errorsSaid()).toEqual([]);
      // Another in the place of one, from its card: on the same words.
      const known = new Set(readCurrentState(dir).comments.keys());
      await sidebar.send({
        type: 'comment.supersede',
        commentId: ids[0]!,
        body: 'Which of them?',
      } as never);
      ids[0] = [...readCurrentState(dir).comments.keys()].find((one) => !known.has(one))!;
      await saveIn(document);
      for (const id of ids) {
        const { from, to } = readCurrentState(dir).comments.get(id)!.anchor.current;
        expect(saved(dir).slice(from, to)).toBe(words);
      }
    }
  });

  it('KF-D136 v13: in VS Code, words suggested over text not saved are stored at once, save nothing, and wait as before once it is saved', async () => {
    for (const words of [WORDS, 'of April', 'Supplementary Figure S2']) {
      const dir = project();
      const { doc, type, document } = await open(dir);
      const before = saved(dir);
      const typed = before.replace(WORDS, `${WORDS} of April`);
      type(typed);
      const { from, to } = wordsIn(typed, words);
      const op = makeOp(typed, FINDINGS, from, to, 'Invented words', 'replace');
      await doc.send({
        type: 'suggest.sync',
        syncId: 'sync-1',
        ops: [{ action: 'propose', revisions: [{ explanation: 'Mine', sourceOps: [op] }] }],
      } as never);
      const reply = lastPosted(doc.posted, 'suggest.synced') as unknown as {
        created: { revisionId: string }[];
        refused?: number[];
      };
      expect([reply.created.length, reply.refused]).toEqual([1, undefined]);
      const status = () =>
        readCurrentState(dir).revisions.get(reply.created[0]!.revisionId)!.status;
      expect([document.isDirty, saved(dir)]).toEqual([true, before]);
      const more = typed.replace('The second layout', 'By then the second layout');
      type(more);
      expect(status()).toBe('pending');
      expect(lastPosted(doc.posted, 'external.conflict')).toBeUndefined();
      await saveIn(document);
      expect(status()).toBe('pending');
      expect(errorsSaid()).toEqual([]);
      acceptRevisions(dir, HUMAN, [reply.created[0]!.revisionId]);
      expect(saved(dir)).toBe(more.replace(words, 'Invented words'));
    }
  });

  it('KF-D195 v12: accepted here on a card, as a batch or all at once, the text is not said to be changed by others; accepted by an agent in a terminal, it is', async () => {
    const dir = project();
    const [card, ...all] = suggest(dir, [
      ['The second layout', 'Layout two'],
      ['the slowest station', 'the longest station'],
      ['are reported in', 'are in'],
    ]) as [string, ...string[]];
    const { doc, sidebar, shown } = await open(dir);
    const once = async (words: string) => {
      await vi.waitFor(() => expect(shown().text).toContain(words));
      return (lastPosted(doc.posted, 'document.load') as { changesByOthers?: number })
        .changesByOthers;
    };
    await sidebar.send({ type: 'revision.accept', revisionIds: [card] } as never);
    expect(await once('Layout two')).toBe(0);
    vscodeState.warningAnswers.push('Accept');
    await sidebar.send({ type: 'bulk', action: 'acceptSuggestions', ids: all } as never);
    expect(await once('the longest station')).toBe(0);
    const [batched] = suggest(dir, [['Layout two', 'Our second layout']]);
    const { batchId } = readCurrentState(dir).revisions.get(batched!)!;
    await sidebar.send({ type: 'batch.accept', batchId } as never);
    expect(await once('Our second layout')).toBe(0);
    const [other] = suggest(dir, [['Our second layout', 'The other layout']]);
    const onRequest = { ...agent, onBehalfOf: HUMAN.name, instruction: 'Take it' };
    acceptRevisions(dir, onRequest, [other!]);
    await doc.send({ type: 'ready' } as never);
    expect(await once('The other layout')).toBe(1);
  });

  it('KF-D188: in VS Code, a suggestion and comment on a pasted 20-word paragraph copy never saved or deleted do not move to paragraph 1', async () => {
    const dir = project();
    const para =
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.';
    const oneCopy = `\\section{Findings}\n\n${para}\n\nThe second layout is shown.\n`;
    fs.writeFileSync(path.join(dir, FINDINGS), oneCopy, 'utf8');
    const { doc, sidebar, listed, type, document } = await open(dir);

    const twoCopies = `\\section{Findings}\n\n${para}\n\n${para}\n\nThe second layout is shown.\n`;
    type(twoCopies);
    const secondKappa = twoCopies.lastIndexOf('kappa');
    const op = makeOp(twoCopies, FINDINGS, secondKappa, secondKappa + 5, 'KAPPA', 'replace');
    await doc.send({
      type: 'suggest.sync',
      syncId: 'sync-d188',
      ops: [
        { action: 'propose', revisions: [{ explanation: 'Edit pasted copy', sourceOps: [op] }] },
      ],
    } as never);
    const reply = lastPosted(doc.posted, 'suggest.synced') as unknown as {
      created: { revisionId: string }[];
    };
    const revId = reply.created[0]!.revisionId;

    const knownComments = new Set(readCurrentState(dir).comments.keys());
    await doc.send({
      type: 'comment.create',
      requestId: 'd188-comment',
      body: 'Comment on pasted copy',
      relPath: FINDINGS,
      from: secondKappa,
      to: secondKappa + 5,
      baseSha256: sha256(twoCopies),
    } as never);
    const commentId = [...readCurrentState(dir).comments.keys()].find(
      (id) => !knownComments.has(id),
    )!;

    // Close/discard without saving (delete pasted copy back to oneCopy)
    type(oneCopy);
    await saveIn(document);

    const state = readCurrentState(dir);
    expect(state.revisions.get(revId)!.status).toBe('conflicting');
    expect(state.comments.get(commentId)!.anchor.current).toMatchObject({
      status: 'orphaned',
      confidence: 0,
    });
    await vi.waitFor(() => expect(listed(commentId)).toMatchObject({ anchorStatus: 'orphaned' }));
    expect(() => acceptRevisions(dir, HUMAN, [revId])).toThrow(/conflicting/i);
    expect(saved(dir)).toBe(oneCopy);
    void sidebar;
  });

  it('KF-D200 v8: in VS Code, a suggestion and a comment on the whole of a pasted paragraph, its first and its last words are on none of the first once it is deleted', async () => {
    const para =
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.';
    const oneCopy = `\\section{Findings}\n\n${para}\n\nThe second layout is shown.\n`;
    for (const [where, twoCopies, at] of [
      ['after it', oneCopy.replace(para, `${para}\n\n${para}`), oneCopy.indexOf(para) + 108],
      ['at the start of the file', `${para}\n\n${oneCopy}`, 0],
    ] as const) {
      const dir = project();
      fs.writeFileSync(path.join(dir, FINDINGS), oneCopy, 'utf8');
      const { doc, listed, type, document } = await open(dir);
      type(twoCopies);
      const marks: { id: string; commentId: string }[] = [];
      for (const [i, words] of [para, 'Alpha beta', 'tau upsilon.'].entries()) {
        const from = twoCopies.indexOf(words, at);
        const to = from + words.length;
        const op = makeOp(twoCopies, FINDINGS, from, to, 'Omega.', 'replace');
        const revisions = [{ explanation: 'Edit pasted copy', sourceOps: [op] }];
        await doc.send({
          type: 'suggest.sync',
          syncId: `sync-d200-${i}`,
          ops: [{ action: 'propose', revisions }],
        } as never);
        const reply = lastPosted(doc.posted, 'suggest.synced') as unknown as {
          created: { revisionId: string }[];
        };
        const known = new Set(readCurrentState(dir).comments.keys());
        await doc.send({
          type: 'comment.create',
          requestId: `d200-comment-${i}`,
          body: `On the pasted copy: ${i}`,
          relPath: FINDINGS,
          ...{ from, to, baseSha256: sha256(twoCopies) },
        } as never);
        const { comments } = readCurrentState(dir);
        const commentId = [...comments.keys()].find((id) => !known.has(id))!;
        marks.push({ id: reply.created[0]!.revisionId, commentId });
      }

      type(oneCopy);
      await saveIn(document);

      const { revisions, comments } = readCurrentState(dir);
      for (const { id, commentId } of marks) {
        expect(revisions.get(id)!.status, where).toBe('conflicting');
        expect(comments.get(commentId)!.anchor.current, where).toMatchObject({
          status: 'orphaned',
          confidence: 0,
        });
        await vi.waitFor(() =>
          expect(listed(commentId)).toMatchObject({ anchorStatus: 'orphaned' }),
        );
        expect(() => acceptRevisions(dir, HUMAN, [id]), where).toThrow(/conflicting/i);
      }
      expect(saved(dir)).toBe(oneCopy);
    }
  });

  it('KF-D121 v4: one of a group edited in Document View: Accept on the others accepts them', async () => {
    const dir = project();
    const [first, second, third] = suggest(
      dir,
      [
        ['The second layout', 'Layout two'],
        ['the slowest station', 'the longest station'],
        ['are reported in', 'are in'],
      ],
      'one-idea',
    ) as [string, string, string];
    const { doc, sidebar } = await open(dir);
    const text = saved(dir);
    const at = text.indexOf('the slowest station');
    await doc.send({
      type: 'suggest.sync',
      syncId: 'sync-1',
      ops: [
        {
          action: 'supersede',
          oldRevisionIds: [second],
          batchName: 'My edits',
          reason: 'Edited',
          revisions: [
            {
              explanation: 'My words',
              sourceOps: [makeOp(text, FINDINGS, at, at + 19, 'the busiest station', 'replace')],
            },
          ],
        },
      ],
    } as never);
    const cards = () =>
      (
        lastPosted(sidebar.posted, 'sidebar.snapshot') as unknown as { snapshot: SidebarSnapshot }
      ).snapshot.pendingBatches.flatMap((batch) => batch.revisions);
    await vi.waitFor(() =>
      expect(cards().find((rev) => rev.revisionId === first)?.group).toEqual([first, third]),
    );
    await sidebar.send({
      type: 'revision.accept',
      revisionIds: [first, third],
      requestId: 'accept-1',
    } as never);
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeUndefined();
    expect(saved(dir)).toContain('Layout two shortened the slowest station');
    expect(saved(dir)).toContain('are in Supplementary Figure S2');
  });

  it('KF-D132 v22: a word typed in Document View in an agent’s suggestion is the person’s on its card and in History', async () => {
    const dir = project();
    const [first] = suggest(dir, [['the slowest station', 'the longest walk']]) as [string];
    const { doc, sidebar } = await open(dir);
    const loaded = lastPosted(doc.posted, 'document.load') as unknown as { revisions: Revision[] };
    const agent = loaded.revisions[0]!.writtenBy!.writers[0]!;
    expect(agent.kind).toBe('agent');
    const text = saved(dir);
    const at = text.indexOf('the slowest station');
    const op = makeOp(text, FINDINGS, at, at + 19, 'the longest daily walk', 'replace');
    await doc.send({
      type: 'suggest.sync',
      syncId: 'sync-1',
      ops: [
        {
          action: 'supersede',
          oldRevisionIds: [first],
          batchName: 'My edits',
          revisions: [{ explanation: 'Suggested replace in findings.tex', sourceOps: [op] }],
        },
      ],
    } as never);
    // Whoever is looking is known by what they wrote: from this on.
    const { me } = lastPosted(doc.posted, 'state.update') as unknown as { me: EventActor };
    const synced = lastPosted(doc.posted, 'suggest.synced') as unknown as { created: Revision[] };
    const { revisionId } = synced.created[0]!;
    expect(me).toEqual({
      ...{ kind: 'human', name: usualName(), fromComputer: idNamePartOf(revisionId) },
    });
    const words = [
      { text: 'the longest ', by: agent },
      { text: 'daily ', by: me },
      { text: 'walk', by: agent },
    ];
    expect(synced.created[0]!.writtenBy!.writers).toEqual([agent, me]);
    const shown = () =>
      (lastPosted(sidebar.posted, 'sidebar.snapshot') as unknown as { snapshot: SidebarSnapshot })
        .snapshot;
    const cards = () => shown().pendingBatches.flatMap((batch) => batch.revisions);
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    expect(cards()[0]).toMatchObject({
      revisionId,
      suggestedBy: { name: agent.name, agent: true },
      editedBy: [{ name: me.name, agent: false }],
      changes: [{ writers: { by: agent, put: words } }],
    });
    await sidebar.send({ type: 'revision.accept', revisionIds: [revisionId] } as never);
    expect(historyOf(dir, readCurrentState(dir))).toMatchObject([
      {
        revisionId,
        outcome: 'accepted',
        suggestedBy: { name: agent.name, agent: true },
        editedBy: [{ name: me.name, agent: false }],
        changes: [{ writers: { put: words } }],
      },
    ]);
  });

  it('KF-D122 v2: an Accept refused says which one it was and why, in plain words', async () => {
    const dir = project();
    const [first] = suggest(dir, [['The second layout', 'Layout two']]) as [string];
    const { sidebar } = await open(dir);
    const accept = (requestId: string) =>
      sidebar.send({ type: 'revision.accept', revisionIds: [first], requestId } as never);
    await accept('accept-1');
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toBeUndefined();
    // Pressed on a list drawn before that: decided already.
    await accept('accept-2');
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toEqual({
      type: 'sidebar.error',
      requestId: 'accept-2',
      message: `${asShown(dir, first)} was already accepted, so it cannot be accepted. Nothing was changed.`,
    });
  });
});

describe('KF-D179 (found while 0.2 was built) one suggestion of a group is out of date: the message does not say that Reject takes the others too', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const AGENT = { kind: 'agent' as const, name: 'review-agent' };
  const EDITS: Array<[string, string]> = [
    ['The second layout', 'Layout two'],
    ['the slowest station', 'the longest station'],
    ['are reported in', 'are in'],
  ];
  const saved = (dir: string) => fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
  /** An agent's suggestions, decided together with `group`; the words of the second one changed. */
  function outOfDate(dir: string, group?: string): string[] {
    const text = saved(dir);
    const { revisions } = proposeRevisions(dir, AGENT, {
      batchName: 'One idea',
      revisions: EDITS.map(([find, replacement]) => {
        const at = text.indexOf(find);
        return {
          ...(group ? { groupId: group } : {}),
          explanation: 'The same word everywhere',
          sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
        };
      }),
    });
    fs.writeFileSync(path.join(dir, FINDINGS), text.replace(EDITS[1]![0], 'one station'));
    return revisions.map(({ revisionId }) => revisionId);
  }
  const WHY = `The text it changes in ${FINDINGS} was changed after it was suggested.`;

  it('original: it says which one, that they go together, and that Reject turns down all of them', async () => {
    const dir = project();
    const ids = outOfDate(dir, 'one-idea');
    const before = saved(dir);
    const sidebar = openSidebar(dir, HUMAN);
    for (const resolve of [undefined, true] as const) {
      const requestId = `accept-${resolve}`;
      await sidebar.send({
        type: 'revision.accept',
        revisionIds: ids,
        resolve,
        requestId,
      } as never);
      expect(lastPosted(sidebar.posted, 'sidebar.error')).toEqual({
        type: 'sidebar.error',
        requestId,
        message: `${asShown(dir, ids[1]!)} does not fit the paper any more. ${WHY} It goes together with 2 other suggestions, so none was accepted and nothing was changed. Reject turns down all 3 of them; what should still be changed can be suggested again.`,
      });
    }
    expect(saved(dir)).toBe(before);
    expect(asShown(dir, ids[1]!)).not.toMatch(/\d{3}/);
    // As it says: the card's Reject is for all of them.
    const { pendingBatches } = buildSidebarSnapshot(dir, { includeVerify: false });
    const cards = pendingBatches.flatMap((batch) => batch.revisions);
    expect(cards.find((card) => card.revisionId === ids[0])?.group).toEqual(ids);
  });

  it('v1: one on its own is rejected alone, and nothing else is said', async () => {
    const dir = project();
    const ids = outOfDate(dir);
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'revision.accept', revisionIds: [ids[1]!] } as never);
    expect(lastPosted(sidebar.posted, 'sidebar.error')).toMatchObject({
      message: `${asShown(dir, ids[1]!)} does not fit the paper any more. ${WHY} Nothing was changed. Reject it, or suggest the change again.`,
    });
  });

  it('v3: the same when a batch is accepted whole', async () => {
    const dir = project();
    const ids = outOfDate(dir, 'one-idea');
    const { batchId } = readCurrentState(dir).revisions.get(ids[0]!)!;
    const sidebar = openSidebar(dir, HUMAN);
    await sidebar.send({ type: 'batch.accept', batchId } as never);
    const { message } = lastPosted(sidebar.posted, 'sidebar.error') as unknown as {
      message: string;
    };
    expect(message).toContain(`${asShown(dir, ids[1]!)} does not fit the paper any more.`);
    expect(message).toContain('Reject turns down all 3 of them');
  });

  it('v2: the same from a mark in PDF View', async () => {
    const dir = project();
    const m = manager(dir, () => Promise.reject(new Error('nothing to build')));
    const ids = outOfDate(dir, 'one-idea');
    const original = publish(dir, 'canonical');
    await m.openRenderedPdf(dir, resultFor(dir, original));
    const panel = vscodeState.panels.at(-1)!;
    await panel.send({ type: 'pdf.ready' });
    await panel.send({ type: 'pdf.reviewSuggestion', revisionId: ids[0]!, action: 'accept' });
    const said = vscodeState.errors.at(-1);
    expect(said).toContain(`${asShown(dir, ids[1]!)} does not fit the paper any more.`);
    expect(said).toContain('Reject turns down all 3 of them');
    expect(said).not.toMatch(/REV-|conflicting/);
  });
});

describe('KF-D124 "Settings sometimes takes over ten seconds to open" (the page in the activated extension)', () => {
  it('KF-D124 v11: once the person asked, a PDF built elsewhere is counted on the open page too; before, nothing is', async () => {
    const dir = project();
    publish(dir, 'proposed');
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
    // Document View is open, so the extension follows what others record in the project.
    const create = (
      vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown }
    ).createWebviewPanel;
    const file = path.join(dir, MAIN);
    create('palimtex.documentView', 'article.tex', {}, {});
    const doc = vscodeState.panels.at(-1)!;
    await (
      vscodeState.customEditors.get('palimtex.documentView') as vscode.CustomTextEditorProvider
    ).resolveCustomTextEditor(
      {
        uri: vscode.Uri.file(file),
        fileName: file,
        isDirty: false,
        getText: () => fs.readFileSync(file, 'utf8'),
        save: async () => true,
      } as never,
      doc.panel as never,
      {} as never,
    );
    await doc.send({ type: 'ready' } as never);

    await vscodeState.commands.get('palimtex.openSettings')!();
    const page = vscodeState.panels.at(-1)!;
    const counts = () =>
      (page.posted as unknown as Array<{ type: string; counts?: Record<string, unknown> }>)
        .filter((msg) => msg.type === 'settings.archiveCounts')
        .map((msg) => msg.counts!);
    await page.send({ type: 'settings.ready' } as never);
    publish(dir, 'proposed');
    // Time enough for the event log's watcher (as the second PDF below shows).
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(counts()).toEqual([]);

    await page.send({ type: 'settings.countArchive' } as never);
    expect(counts().at(-1)).toMatchObject({ keptBuilds: 2, removableBuilds: 1 });
    publish(dir, 'proposed');
    await vi.waitFor(
      () => expect(counts().at(-1)).toMatchObject({ keptBuilds: 3, removableBuilds: 2 }),
      { timeout: 5000 },
    );
  });

  /**
   * PDF View on the newest of three PDFs of the same text and the Settings page beside it, with
   * the numbers shown; one stored version is used by nothing (replaced later the same day).
   */
  async function pdfViewAndSettings(dir: string) {
    // Its text versions are weeks old: without this, opening the project takes an automatic
    // checkpoint and compiles its PDFs with the real latexmk.
    updateCheckpointSettings(dir, { automaticAfterDays: 0 });
    const version = (hour: number) => {
      fs.appendFileSync(path.join(dir, SUPP), `\n% ${hour} o'clock\n`);
      recordDailyTextVersions(dir, { rootTex: SUPP, now: new Date(2026, 10, 20, hour) });
    };
    version(9);
    version(15);
    for (let i = 0; i < 2; i += 1) publish(dir, 'proposed');
    const build = publish(dir, 'proposed');
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
    const manager = vscodeState.customEditors.get('palimtex.pdfView') as PalimtexPdfViewManager;
    await manager.openRenderedPdf(dir, resultFor(dir, build));
    const pdf = vscodeState.panels.at(-1)!;
    await pdf.send({ type: 'pdf.ready' });
    await vscodeState.commands.get('palimtex.openSettings')!();
    const page = vscodeState.panels.at(-1)!;
    const counts = () =>
      (page.posted as unknown as Array<{ type: string; counts?: Record<string, unknown> }>)
        .filter((msg) => msg.type === 'settings.archiveCounts')
        .map((msg) => msg.counts!);
    await page.send({ type: 'settings.ready' } as never);
    await page.send({ type: 'settings.countArchive' } as never);
    expect(counts().at(-1)).toMatchObject({
      keptBuilds: 3,
      removableBuilds: 2,
      removableOther: '1 unused stored version',
    });
    return { pdf, page, counts, finished: () => counts().filter((sent) => !sent.counting) };
  }

  it('KF-D124 v24: Clean Up Now in PDF View that removes only stored versions, which no event tells of, changes the row on the Settings page', async () => {
    const dir = project();
    const { pdf, counts } = await pdfViewAndSettings(dir);
    // The PDFs are pinned, so only the stored version can go.
    for (const build of readCurrentState(dir).pdfBuilds.values()) {
      setPdfBuildPinned(dir, HUMAN, build.buildId, true);
    }
    await vi.waitFor(() => expect(counts().at(-1)).toMatchObject({ removableBuilds: 0 }), {
      timeout: 5000,
    });
    const events = readEvents(dir).events.length;
    vscodeState.warningAnswers.push('Remove');
    await pdf.send({ type: 'pdf.cleanupArchive' });
    expect(vscodeState.infos).toContain(
      'PalimTeX removed 1 unused stored version. It can be put back for about a month; the space is freed after that.',
    );
    expect(readEvents(dir).events).toHaveLength(events);
    await vi.waitFor(() =>
      expect(counts().at(-1)).toMatchObject({ keptBuilds: 3, removableOther: '' }),
    );
  });

  it('KF-D124 v25: one Clean Up Now on the Settings page is one count there, with a view of the paper open too', async () => {
    const dir = project();
    const { page, counts, finished } = await pdfViewAndSettings(dir);
    const before = finished().length;
    vscodeState.warningAnswers.push('Remove');
    await page.send({ type: 'settings.cleanUpNow' } as never);
    expect(counts().at(-1)).toMatchObject({
      keptBuilds: 1,
      removableBuilds: 0,
      removableOther: '',
    });
    // Time enough for the event log's watcher (v11).
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(finished()).toHaveLength(before + 1);
  });
});

describe('KF-D154 one damaged line in the history no longer empties the views', () => {
  const BEN = { kind: 'human' as const, name: 'Ben' };
  type Panel = (typeof vscodeState.panels)[number];
  const snapshotOf = (sidebar: Panel) =>
    (
      (sidebar.posted as unknown as Array<{ type: string }>)
        .filter(({ type }) => type === 'sidebar.snapshot')
        .at(-1) as unknown as { snapshot: SidebarSnapshot }
    ).snapshot;

  /** The extension activated on the project, with a file of it open and the sidebar. */
  async function opened(dir: string): Promise<Panel> {
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const context = {
      extensionUri: vscode.Uri.file(path.join(dir, 'ext')),
      subscriptions: [] as Array<{ dispose(): unknown }>,
    };
    activate(context as unknown as vscode.ExtensionContext);
    contexts.push(context);
    const create = (
      vscode.window as unknown as { createWebviewPanel: (...a: unknown[]) => unknown }
    ).createWebviewPanel;
    const file = path.join(dir, MAIN);
    create('palimtex.documentView', 'article.tex', {}, {});
    const doc = vscodeState.panels.at(-1)!;
    await (
      vscodeState.customEditors.get('palimtex.documentView') as vscode.CustomTextEditorProvider
    ).resolveCustomTextEditor(
      {
        uri: vscode.Uri.file(file),
        fileName: file,
        isDirty: false,
        getText: () => fs.readFileSync(file, 'utf8'),
        save: async () => true,
      } as never,
      doc.panel as never,
      {} as never,
    );
    await doc.send({ type: 'ready' } as never);
    create('palimtex.reviewSidebar', 'Review', {}, {});
    const sidebar = vscodeState.panels.at(-1)!;
    (
      vscodeState.viewProviders.get('palimtex.reviewSidebar') as PalimtexSidebarProvider
    ).resolveWebviewView({
      webview: (sidebar.panel as { webview: unknown }).webview,
      visible: true,
      show() {},
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    } as never);
    await sidebar.send({ type: 'sidebar.ready' } as never);
    await vi.waitFor(() =>
      expect(sidebar.posted.map(({ type }) => type)).toContain('sidebar.snapshot'),
    );
    return sidebar;
  }

  it('v18: the cards are there, what was said on the lost comment too, and the person is told once', async () => {
    const dir = project();
    const mine = comment(dir, MAIN, 'Harbor');
    const his = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-ben-'));
    tempDirs.push(his);
    const anchor = { relPath: MAIN, from: 0, to: 9 };
    const lost = atComputer(his, () => {
      const { commentId } = createComment(dir, BEN, { body: 'Which harbor?', anchor });
      createComment(dir, BEN, { body: 'And which boats?', anchor });
      return commentId;
    });
    replyComment(dir, HUMAN, lost, 'The northern one.');
    const file = filesOfComputers(dir).find((name) =>
      fs.readFileSync(name, 'utf8').includes('Which harbor?'),
    )!;
    const number =
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .findIndex((line) => line.includes('Which harbor?')) + 1;
    damageLine(file, number);

    const sidebar = await opened(dir);
    const cards = () => snapshotOf(sidebar).openComments;
    expect(cards().map(({ body }) => body)).toEqual(
      expect.arrayContaining(['About: Harbor', 'And which boats?']),
    );
    const card = cards().find(({ commentId }) => commentId === lost)!;
    expect(card.body).toMatch(/^This comment cannot be read/);
    expect(card.thread!.map(({ text }) => text)).toContain('The northern one.');
    expect(card).not.toHaveProperty('anchorLabel');
    const told = () => vscodeState.warnings.filter((text) => text.includes('cannot be read'));
    expect(told()).toEqual([`PalimTeX: ${describeDamagedLines(readEvents(dir).files)}`]);
    expect(told()[0]).toContain(`Line ${number} of palimtex/history/users/${path.basename(file)}`);

    // The person writes on, and is not told again.
    await sidebar.send({ type: 'comment.reply', commentId: mine, body: 'Agreed.' } as never);
    await vi.waitFor(() =>
      expect(
        cards()
          .find(({ commentId }) => commentId === mine)!
          .thread!.map(({ text }) => text),
      ).toContain('Agreed.'),
    );
    expect(told()).toHaveLength(1);
    expect(vscodeState.errors).toEqual([]);
  });
});

describe('KF-D186 words that only look like a checked quote, on the cards and marks', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const WORDS = 'Moss grows slower in shade';
  const QUOTE = { reference: 'rivers2019moss', pages: [1], words: WORDS };
  const LINE = `rivers2019moss, page 1 of the PDF: “${WORDS}”`;
  const AGENT = { kind: 'agent' as const, name: 'Test agent' };

  async function moss() {
    const dir = project();
    fs.appendFileSync(
      path.join(dir, 'src', 'refs.bib'),
      '\n@article{rivers2019moss, title = {Moss in the Shade}, author = {Rivers, Bo}, year = 2019}\n',
    );
    await putPdf(path.join(dir, 'bib_pdfs'), 'rivers2019moss.pdf', {
      pages: [['Moss in the Shade', `${WORDS}.`]],
    });
    const anchor = { relPath: FINDINGS, from: 0, to: 9 };
    const checked = await createCommentQuoting(
      dir,
      AGENT,
      () => ({ body: 'It says the opposite.', anchor }),
      { key: 'rivers2019moss', page: 1, words: WORDS },
    );
    // The same text to the letter, which nobody checked.
    const typed = createComment(dir, AGENT, { body: checked.body, anchor });
    return { dir, checked: checked.commentId, typed: typed.commentId, body: checked.body };
  }
  const cardIn = (dir: string, id: string, query?: string) => {
    const { openComments, searchHits } = buildSidebarSnapshot(dir, {
      ...(query ? { searchQuery: query } : {}),
    });
    return (query ? searchHits : openComments).find((each) =>
      'commentId' in each ? each.commentId === id : each.id === id,
    );
  };

  it('v18: the card, a search of the history and the mark on the PDF are told what was checked, and nothing of one that was typed', async () => {
    const { dir, checked, typed, body } = await moss();
    expect(cardIn(dir, checked)).toMatchObject({ body, checkedQuote: QUOTE });
    expect(cardIn(dir, typed)).toMatchObject({ body });
    expect(cardIn(dir, typed)).not.toHaveProperty('checkedQuote');
    expect(cardIn(dir, checked, 'opposite')).toMatchObject({
      snippet: 'It says the opposite.',
      checkedQuote: QUOTE,
    });
    expect(cardIn(dir, typed, 'opposite')).toMatchObject({
      snippet: `It says the opposite. ${LINE}`,
    });
    expect(cardIn(dir, typed, 'opposite')).not.toHaveProperty('checkedQuote');
    const pdf = { page: 1, rects: [{ x: 72, y: 72, w: 40, h: 12 }] };
    const state = readCurrentState(dir);
    for (const id of [checked, typed]) state.comments.get(id)!.anchor.historical.pdf = pdf;
    const pins = await resolvePdfOverlaysForState({ projectRoot: dir, state });
    const pin = (id: string) => pins.find((each) => each.id === id)!;
    expect(pin(checked)).toMatchObject({ label: 'It says the opposite.', checkedQuote: QUOTE });
    expect(pin(typed).label).toBe(body);
    expect(pin(typed)).not.toHaveProperty('checkedQuote');
  });

  it('v19: one written anew in its place from the sidebar keeps the check with the words', async () => {
    const { dir, checked } = await moss();
    const anew = async (body: string) => {
      const before = new Set(readCurrentState(dir).comments.keys());
      await openSidebar(dir, HUMAN).send({ type: 'comment.supersede', commentId: checked, body });
      return [...readCurrentState(dir).comments.values()].find((c) => !before.has(c.commentId))!;
    };
    expect((await anew(`Softer.\n\n${LINE}`)).checkedQuote).toEqual(QUOTE);
    expect(await anew(`Softer.\n\n${LINE.replace('slower', 'faster')}`)).not.toHaveProperty(
      'checkedQuote',
    );
  });

  it('v20: the app has the words of comments without a record looked for once, VS Code never', async () => {
    const { dir, checked } = await moss();
    const looks: unknown[] = [];
    vscodeState.extensions.set('palimtex.app', {
      isActive: true,
      activations: 0,
      commands: {
        'palimtex.app.references': (...asked: unknown[]) => {
          looks.push(asked);
          return { references: [], finished: true };
        },
      },
    });
    const shownAgain = async ({ provider, posted }: ReturnType<typeof openSidebar>) => {
      const lists = () => posted.filter(({ type }) => type === 'sidebar.snapshot').length;
      const before = lists();
      provider.refresh(dir);
      await vi.waitFor(() => expect(lists()).toBeGreaterThan(before));
      await settle(20);
    };
    await shownAgain(openSidebar(dir, HUMAN));
    expect(looks).toEqual([]);

    vscodeState.settings['agentLaunch'] = 'app';
    const sidebar = openSidebar(dir, HUMAN);
    for (let time = 0; time < 3; time++) await shownAgain(sidebar);
    await vi.waitFor(() => expect(looks).toEqual([[dir, { look: true, again: false }]]));
    // One typed since is looked for too; one that is recorded as checked needs nothing.
    replyComment(dir, HUMAN, checked, 'Thanks.');
    await shownAgain(sidebar);
    expect(looks).toHaveLength(1);
    createComment(dir, AGENT, { body: LINE, anchor: { relPath: FINDINGS, from: 0, to: 9 } });
    await shownAgain(sidebar);
    await vi.waitFor(() => expect(looks).toHaveLength(2));
  });

  it('v21: concurrent quote checks share one ReferencesSection per paper and stop on dispose', async () => {
    const { dir } = await moss();
    vscodeState.settings['agentLaunch'] = 'app';
    let inFlight = 0;
    let maxConcurrent = 0;
    let totalCalls = 0;
    let releaseFirst: (() => void) | undefined;
    vscodeState.extensions.set('palimtex.app', {
      isActive: true,
      activations: 0,
      commands: {
        'palimtex.app.references': async () => {
          totalCalls += 1;
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          try {
            if (totalCalls === 1) {
              await new Promise<void>((resolve) => {
                releaseFirst = resolve;
              });
            }
            return { references: [], finished: totalCalls >= 5 };
          } finally {
            inFlight -= 1;
          }
        },
      },
    });
    const sidebar = openSidebar(dir, HUMAN);
    const waitSnapshot = async (after: number) =>
      vi.waitFor(() =>
        expect(
          sidebar.posted.filter(({ type }) => type === 'sidebar.snapshot').length,
        ).toBeGreaterThan(after),
      );
    const snapCount = () => sidebar.posted.filter(({ type }) => type === 'sidebar.snapshot').length;

    try {
      createComment(dir, AGENT, { body: LINE, anchor: { relPath: FINDINGS, from: 0, to: 9 } });
      const firstCount = snapCount();
      sidebar.provider.refresh(dir);
      await waitSnapshot(firstCount);
      await vi.waitFor(() => expect(totalCalls).toBe(1));

      // A second comment arrives while the first references call is still running: coalesced, not concurrent.
      createComment(dir, AGENT, { body: LINE, anchor: { relPath: FINDINGS, from: 0, to: 9 } });
      const secondCount = snapCount();
      sidebar.provider.refresh(dir);
      await waitSnapshot(secondCount);
      await settle(20);
      expect(maxConcurrent).toBe(1);
      expect(totalCalls).toBe(1);

      // Disposing the sidebar closes its ReferencesSection so an unfinished loop stops cleanly.
      sidebar.provider.dispose();
      releaseFirst?.();
      await settle(30);
      expect(totalCalls).toBe(1);
    } finally {
      releaseFirst?.();
    }
  });
});
