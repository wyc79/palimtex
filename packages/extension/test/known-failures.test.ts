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
  rejectRevision,
  resolveComment,
  setPdfBuildPinned,
  setProjectRoots,
  sha256,
} from '@palimtex/core';
import type { ShadowBuildRunner } from '../src/compile-manager.js';
import { EventLogTailer } from '../src/event-watcher.js';
import { resetVscodeState, vscodeState } from './support/vscode-pdf-host.js';

vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);
vi.mock(
  '../src/dictation.js',
  async () => (await import('./support/vscode-pdf-host.js')).dictationModule,
);

import { PalimtexPdfViewManager } from '../src/pdf-view.js';
import { ProjectInitializationGate } from '../src/project-initialization.js';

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
function publish(dir: string, buildType: 'canonical' | 'proposed'): PdfBuildRecord {
  builds += 1;
  const snapshot = captureSourceSnapshot(dir, { rootTex: MAIN });
  const pdfPath = path.join(dir, 'compiled', `build-${builds}.pdf`);
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% build ${builds}\ntrailer\n<<>>\n%%EOF\n`);
  return publishPdfBuild(
    dir,
    { kind: 'system', name: 'test' },
    {
      rootTex: 'article.tex',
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
    compileRoot: path.join(dir, 'src'),
    rootTex: 'article.tex',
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

describe('KF-P12–P14 "C-013 was saved as a 12×12 point / no selected text / no file name"', () => {
  /** Open a PDF from the Explorer, the way the comments in the report were made. */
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
