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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type PdfBuildRecord,
  type RenderPdfResult,
  captureSourceSnapshot,
  createComment,
  initProject,
  listNativePdfNotes,
  makeOp,
  proposeRevisions,
  publishPdfBuild,
  readCurrentState,
  listDailyTextVersions,
  readEvents,
  rejectRevision,
  resolveComment,
  setPdfBuildPinned,
  setProjectRoots,
  sha256,
  transact,
} from '@palimtex/core';
import type { ShadowBuildRunner } from '../src/compile-manager.js';
import { EventLogTailer } from '../src/event-watcher.js';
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

import { PalimtexPdfViewManager } from '../src/pdf-view.js';
import { ProjectInitializationGate } from '../src/project-initialization.js';
import { DailyTextVersionScheduler } from '../src/text-versions.js';
import { buildSidebarSnapshot } from '../src/sidebar/model.js';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const HUMAN = { kind: 'human' as const, name: 'reviewer' };
const tempDirs: string[] = [];
const managers: PalimtexPdfViewManager[] = [];
const tailers: EventLogTailer[] = [];

beforeEach(resetVscodeState);
afterEach(() => {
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
    outputDir: path.join(dir, 'palimtex', 'rendered'),
    outDir: path.join(dir, 'palimtex', 'rendered'),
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
      resolveOutputDir: (root) => path.join(root, 'palimtex', 'rendered'),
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

function comment(dir: string, rel: string, find: string, annotationKind?: 'highlight'): string {
  const text = fs.readFileSync(path.join(dir, rel), 'utf8');
  const at = text.indexOf(find);
  return createComment(dir, HUMAN, {
    body: annotationKind ? '' : `About: ${find}`,
    ...(annotationKind ? { annotationKind } : {}),
    anchor: { relPath: rel, from: at, to: at + find.length },
  }).commentId;
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('KF-P4 "the manuscript.pdf preview keeps reloading and its scroll position jumps"', () => {
  /** A Proposed panel wired to the event tailer exactly like the extension host. */
  async function openProposed() {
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
    const latest = path.join(dir, 'palimtex', 'rendered', 'article.pdf');
    fs.copyFileSync(path.join(dir, ...build.artifacts.pdfRelPath!.split('/')), latest);
    const panel = await openFromExplorer(dir, 'palimtex/rendered/article.pdf');
    await panel.send({
      type: 'pdf.createComment',
      page: 1,
      rects: [{ x: 72, y: 300, w: 300, h: 12 }],
      selectedText: 'The second layout shortened the slowest station',
      isRegionSelection: false,
      body: 'Say by how much.',
    });
    expect(lastComment(dir).anchor.historical.pdf).toMatchObject({
      pdfRelPath: 'palimtex/rendered/article.pdf',
      pdfBuildHash: sha256(fs.readFileSync(latest)),
      buildId: build.buildId,
      buildAssociation: 'hash_unique',
      selectedText: 'The second layout shortened the slowest station',
    });
  });
});

describe('KF-#15 "a button to approve all / delete all comments and suggestions"', () => {
  async function open(dir: string) {
    const m = manager(dir, async () => resultFor(dir, publish(dir, 'proposed')));
    await m.openRenderedPdf(dir, resultFor(dir, publish(dir, 'canonical')));
    return vscodeState.panels[0]!;
  }

  it('v1: Resolve all skips comments that are already resolved or are highlights', async () => {
    const dir = project();
    const panel = await open(dir);
    const open1 = comment(dir, 'src/sections/findings.tex', 'shortened');
    const done = comment(dir, 'src/sections/findings.tex', 'Error rates');
    resolveComment(dir, HUMAN, done);
    const highlight = comment(dir, 'src/sections/introduction.tex', 'station layouts', 'highlight');
    await panel.send({
      type: 'pdf.bulk',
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
    const panel = await open(dir);
    const id = comment(dir, 'src/sections/findings.tex', 'shortened');
    vscodeState.warningAnswers.push(undefined);
    await panel.send({ type: 'pdf.bulk', action: 'deleteComments', ids: [id] });
    expect(readCurrentState(dir).comments.get(id)!.status).toBe('open');
  });

  it('v3: Accept all accepts only what is still pending, across both documents', async () => {
    const dir = project();
    const panel = await open(dir);
    const inMain = suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    const inSupp = suggest(dir, SUPP, 'Error rate by shift.', 'Errors by shift.');
    const rejected = suggest(dir, 'src/sections/introduction.tex', 'balance work', 'spread work');
    rejectRevision(dir, HUMAN, rejected);
    vscodeState.warningAnswers.push('Accept');
    await panel.send({
      type: 'pdf.bulk',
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
    const panel = await open(dir);
    const id = suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    vscodeState.warningAnswers.push('Reject');
    await panel.send({ type: 'pdf.bulk', action: 'rejectSuggestions', ids: [id] });
    await panel.send({ type: 'pdf.bulk', action: 'acceptSuggestions', ids: [id] });
    expect(vscodeState.warnings).toEqual(['Reject 1 suggestion?']);
    expect(readCurrentState(dir).revisions.get(id)!.status).toBe('rejected');
  });
});

describe('KF-P5/#9 "when initializing: ask which .tex files are main and which are supplementary"', () => {
  it('v1: a two-document folder asks once, with the backup copy marked to ignore', async () => {
    const dir = copyFixture();
    const asked: string[][] = [];
    const gate = new ProjectInitializationGate(
      () => 'per-user',
      async (_root, candidates) => {
        asked.push(candidates.map((c) => `${c.path}:${c.suggestedRole}`));
        return [
          { path: MAIN, role: 'main' },
          { path: SUPP, role: 'supplement' },
        ];
      },
    );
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
    const gate = new ProjectInitializationGate(
      () => 'per-user',
      async () => undefined,
    );
    expect(await gate.ensure(dir, async () => 'initialize')).toBe(false);
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
  });

  it('v3: a single document in a subfolder needs no question', async () => {
    const dir = copyFixture();
    fs.rmSync(path.join(dir, SUPP));
    let asked = 0;
    const gate = new ProjectInitializationGate(
      () => 'per-user',
      async () => {
        asked += 1;
        return undefined;
      },
    );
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
    const gate = new ProjectInitializationGate(
      () => 'per-user',
      async () => undefined,
    );
    await expect(gate.ensure(dir, async () => 'initialize')).rejects.toThrow(/No root \.tex/);
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
  });
});

describe('KF-D1 "Reject all skips conflicting suggestions and those on non-.tex files, so it can\'t clear a whole stale batch"', () => {
  async function open(dir: string) {
    const m = manager(dir, async () => resultFor(dir, publish(dir, 'proposed')));
    await m.openRenderedPdf(dir, resultFor(dir, publish(dir, 'canonical')));
    return vscodeState.panels[0]!;
  }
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
  /** Flag a suggestion as conflicting, as the extension does when its text is edited. */
  function markConflicting(dir: string, revisionId: string) {
    transact(dir, { kind: 'system', name: 'test' }, () => [
      { type: 'revision.conflicted', payload: { revisionId, reason: 'edited on disk' } },
    ]);
  }
  const FINDINGS = 'src/sections/findings.tex';

  it('v1: Reject all clears the whole stale batch, including its conflicting suggestion and its .bib change', async () => {
    const dir = project();
    const panel = await open(dir);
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
    // The view lists only the .tex suggestions; the rest of the batch comes along.
    await panel.send({ type: 'pdf.bulk', action: 'rejectSuggestions', ids: [tex!, stale!] });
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
    const panel = await open(dir);
    const listed = batch(dir, 'Listed', [[FINDINGS, 'shortened', 'cut']]);
    const other = batch(dir, 'Other', [[SUPP, 'Timing settings.', 'Timing parameters.']]);
    vscodeState.warningAnswers.push('Reject');
    await panel.send({ type: 'pdf.bulk', action: 'rejectSuggestions', ids: listed.ids });
    const state = readCurrentState(dir);
    expect(state.revisions.get(listed.ids[0]!)!.status).toBe('rejected');
    expect(state.revisions.get(other.ids[0]!)!.status).toBe('pending');
  });

  it('v3: Accept all accepts what is still pending and says it skipped the conflicting one', async () => {
    const dir = project();
    const panel = await open(dir);
    const {
      ids: [ok, stale],
    } = batch(dir, 'Mixed', [
      [FINDINGS, 'shortened', 'cut'],
      [SUPP, 'Error rate by shift.', 'Errors by shift.'],
    ]);
    markConflicting(dir, stale!);
    vscodeState.warningAnswers.push('Accept');
    await panel.send({ type: 'pdf.bulk', action: 'acceptSuggestions', ids: [ok!, stale!] });
    expect(vscodeState.warnings).toEqual(['Accept 1 suggestion?']);
    expect(vscodeState.warningDetails[0]).toMatch(/1 conflicting suggestion/);
    const state = readCurrentState(dir);
    expect(state.revisions.get(ok!)!.status).toBe('accepted');
    expect(state.revisions.get(stale!)!.status).toBe('conflicting');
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
