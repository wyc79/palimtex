import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  emptyHeld,
  type PdfBuildRecord,
  type PdfBuildType,
  type RenderPdfResult,
  addCheckpoint,
  captureSourceSnapshot,
  checkpointFromBuild,
  createComment,
  getSourceSnapshot,
  initProject,
  listDailyTextVersions,
  makeOp,
  planPdfArchiveCleanup,
  proposeRevisions,
  publishPdfBuild,
  readCurrentState,
  recordDailyTextVersions,
  rejectRevision,
  renderPdfAsync,
  untrackedPdfRecordOf,
  updatePdfArchiveSettings,
  type RenderPdfOptions,
} from '@palimtex/core';
import { watchFileCalls } from '../../core/test/support/file-calls.js';
import { atComputer } from '../../core/test/support/history.js';
import { nth } from '../../core/test/support/numbers.js';
import type { ShadowBuildRunner } from '../src/compile-manager.js';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { addNativePdfNote, listNativePdfNotes, sha256 } from '@palimtex/core';
import { EventLogTailer } from '../src/event-watcher.js';
import { ProjectUpdates } from '../src/project-updates.js';
import { openSidebar } from './support/sidebar-view.js';
import { resetVscodeState, vscodeState } from './support/vscode-pdf-host.js';

vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);
vi.mock(
  '../src/dictation.js',
  async () => (await import('./support/vscode-pdf-host.js')).dictationModule,
);

import { PalimtexPdfViewManager, type PdfViewHostCallbacks } from '../src/pdf-view.js';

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

function publish(
  root: string,
  buildType: PdfBuildType,
  publishedAt: string,
  extra: Partial<Pick<PdfBuildRecord, 'against'>> = {},
): PdfBuildRecord {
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
      ...extra,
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

function makeManager(
  root: string,
  runner: ShadowBuildRunner,
  extra: Partial<PdfViewHostCallbacks> = {},
): PalimtexPdfViewManager {
  const manager = new PalimtexPdfViewManager(
    { extensionUri: vscode.Uri.file(path.join(root, 'ext')) } as unknown as vscode.ExtensionContext,
    {
      ensureInitialized: async () => true,
      resolveAuthor: () => ({ kind: 'human', name: 'tester' }),
      resolveOutputDir: (projectRoot) => path.join(projectRoot, 'rendered_pdfs'),
      onStateMutated: () => {},
      revealInDocumentView: async () => {},
      jumpToSourceOffset: async () => {},
      ...extra,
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

function suggest(root: string, find: string, replacement: string): string {
  const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  const at = text.indexOf(find);
  expect(at).toBeGreaterThanOrEqual(0);
  const batch = proposeRevisions(
    root,
    { kind: 'human', name: 'tester' },
    {
      batchName: 'Edit main.tex',
      origin: 'manual_suggesting',
      revisions: [
        {
          sourceOps: [makeOp(text, 'main.tex', at, at + find.length, replacement, 'replace')],
          explanation: 'test suggestion',
        },
      ],
    },
  );
  return batch.revisions[0]!.revisionId;
}

beforeEach(resetVscodeState);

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

    // A background Proposed rebuild (turned on; off by default since KF D8) publishes p3 but
    // must not replace the historical view.
    vscodeState.settings.autoRefreshProposedPdf = true;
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
    expect(config.retention).toEqual({
      recentBuilds: 1,
      dailyCanonicalDays: 0,
      dailyTextVersionDays: 365,
      dailyCanonicalBefore: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      cleanup: 'automatic',
    });
    expect(
      panel
        .last('pdf.versionState')
        .builds.filter((build) => build.availability === 'removed')
        .map((build) => build.buildId),
    ).toEqual([c3.buildId, c2.buildId]);

    await panel.send({ type: 'pdf.openArchiveFolder' });
    expect(vscodeState.executed).toEqual([
      { command: 'revealFileInOS', fsPath: path.join(root, 'palimtex', 'build', 'archive') },
    ]);
    expect(vscodeState.errors).toEqual([]);
  });

  it('a PDF that a cleanup removed opens from History as if it had never gone, until it is deleted', async () => {
    const root = makeProject();
    const old = publish(root, 'canonical', '2026-11-27T09:00:00.000Z');
    const latest = publish(root, 'canonical', '2026-11-28T09:00:00.000Z');
    const manager = makeManager(root, async () => {
      throw new Error('no compile expected');
    });
    await manager.openRenderedPdf(root, resultFor(root, latest));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    vscodeState.settings = { pdfArchiveRecentBuilds: 1, pdfArchiveDailyCanonicalDays: 0 };
    vscodeState.warningAnswers.push('Remove');
    await panel.send({ type: 'pdf.cleanupArchive' });
    expect(vscodeState.infos.at(-1)).toContain('can be put back for about a month');
    const row = () =>
      panel.last('pdf.versionState').builds.find((build) => build.buildId === old.buildId);
    expect(row()).toMatchObject({ availability: 'removed', isHeld: true });
    expect(fs.existsSync(archivedPdf(root, old))).toBe(false);

    await panel.send({ type: 'pdf.openBuild', buildId: old.buildId });
    expect(vscodeState.errors).toEqual([]);
    expect(panel.last('pdf.load').pdfUrl).toContain(old.artifacts.pdfRelPath);
    expect(row()).toMatchObject({ availability: 'available' });
    expect(row()).not.toHaveProperty('isHeld');

    // Set aside again, and deleted for good: it says so as before.
    await panel.send({ type: 'pdf.openLatest' });
    vscodeState.warningAnswers.push('Remove');
    await panel.send({ type: 'pdf.cleanupArchive' });
    emptyHeld(root, { kind: 'human', name: 'tester' });
    await panel.send({ type: 'pdf.openBuild', buildId: old.buildId });
    expect(vscodeState.errors.at(-1)).toContain('is no longer available');
  });

  it('KF-D124 v26: tells other views of its cleanup when it removed something, found nothing or failed, not when cancelled', async () => {
    const root = makeProject();
    publish(root, 'canonical', '2026-11-27T09:00:00.000Z');
    const latest = publish(root, 'canonical', '2026-11-28T09:00:00.000Z');
    const cleaned: string[] = [];
    const manager = makeManager(
      root,
      async () => {
        throw new Error('no compile expected');
      },
      { onArchiveCleaned: (projectRoot) => cleaned.push(projectRoot) },
    );
    await manager.openRenderedPdf(root, resultFor(root, latest));
    const panel = vscodeState.panels[0]!;
    vscodeState.settings = { pdfArchiveRecentBuilds: 1, pdfArchiveDailyCanonicalDays: 0 };
    vscodeState.warningAnswers.push(undefined, 'Remove');
    await panel.send({ type: 'pdf.cleanupArchive' });
    expect(cleaned).toEqual([]);
    await panel.send({ type: 'pdf.cleanupArchive' });
    expect(vscodeState.infos.at(-1)).toContain('PalimTeX removed 1 archived PDF build(s)');
    expect(cleaned).toEqual([root]);
    await panel.send({ type: 'pdf.cleanupArchive' });
    expect(vscodeState.infos.at(-1)).toContain('nothing to clean up');
    expect(cleaned).toEqual([root, root]);
    // The stored versions cannot be listed: a file where their folder should be.
    const daily = path.join(root, 'palimtex', 'snapshots', 'daily');
    fs.rmSync(daily, { recursive: true, force: true });
    fs.writeFileSync(daily, '');
    await panel.send({ type: 'pdf.cleanupArchive' });
    // In plain words, without the system's own and the whole path.
    expect(vscodeState.errors.at(-1)).toContain(
      'Could not check a folder of what is stored (could not be opened), so everything that may still be needed was kept.',
    );
    expect(vscodeState.errors.at(-1)).not.toMatch(/ENOTDIR|snapshots/);
    expect(cleaned).toEqual([root, root, root]);
  });

  it('Clean Up Old PDFs offers stored versions nothing uses; a pinned and an open PDF keep theirs (Q42)', async () => {
    const root = makeProject();
    const write = (text: string) =>
      fs.writeFileSync(
        path.join(root, 'main.tex'),
        `\\documentclass{article}\n\\begin{document}\n${text}\n\\end{document}\n`,
      );
    write('First text.');
    const c1 = publish(root, 'canonical', '2026-11-27T09:00:00.000Z');
    write('Second text.');
    const c2 = publish(root, 'canonical', '2026-11-28T09:00:00.000Z');
    write('Third text.');
    const c3 = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    // A day's version replaced later that day: its stored version is used by nothing.
    write('Morning text.');
    recordDailyTextVersions(root, { rootTex: 'main.tex', now: new Date(2026, 10, 30, 9) });
    const [morning] = listDailyTextVersions(root, 'main.tex');
    write('Evening text.');
    recordDailyTextVersions(root, { rootTex: 'main.tex', now: new Date(2026, 10, 30, 18) });

    const manager = makeManager(root, async () => {
      throw new Error('no compile expected');
    });
    await manager.openRenderedPdf(root, resultFor(root, c3));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    await panel.send({ type: 'pdf.pinBuild', buildId: c1.buildId, pinned: true });
    await panel.send({ type: 'pdf.openBuild', buildId: c2.buildId });
    // Only the latest kept by rule: the pin and the open viewer alone keep c1 and c2.
    updatePdfArchiveSettings(root, { recentBuilds: 0, dailyCanonicalDays: 0 });
    expect(reasons(root, c1.buildId)).toEqual(['pinned']);
    expect(reasons(root, c2.buildId)).toEqual(['viewer_lease']);

    vscodeState.warningAnswers.push('Remove');
    await panel.send({ type: 'pdf.cleanupArchive' });
    expect(vscodeState.warnings).toEqual(['Remove 1 unused stored version?']);
    expect(vscodeState.warningDetails[0]).toMatch(/palimtex\/snapshots/);
    expect(vscodeState.infos).toEqual([
      'PalimTeX removed 1 unused stored version. It can be put back for about a month; the space is freed after that.',
    ]);
    expect(getSourceSnapshot(root, morning!.snapshotId)).toBeNull();
    for (const build of [c1, c2, c3]) {
      expect(getSourceSnapshot(root, build.sourceSnapshotId)).not.toBeNull();
      expect(readCurrentState(root).pdfBuilds.get(build.buildId)?.artifactLifecycle).toBe(
        'retained',
      );
    }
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
    await manager.broadcastState(root);
    expect(panel.last('pdf.stateUpdate').availableModes).toEqual([
      'canonical',
      'proposed',
      'redline',
    ]);

    await panel.send({ type: 'pdf.switchMode', mode: 'redline' });
    expect(builds).toBe(1);
    expect(panel.last('pdf.load').mode).toBe('redline');

    rejectRevision(root, { kind: 'human', name: 'tester' }, revisions[0]!.revisionId);
    await manager.broadcastState(root);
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
    // Turned on by the owner (off by default since KF D8).
    vscodeState.settings.autoRefreshProposedPdf = true;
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

  it('KF-D130 v24: what a look finds is shown, and no PDF is opened, built or cleared away for it', async () => {
    vscodeState.settings.autoRefreshProposedPdf = true;
    const root = makeProject();
    const p1 = publish(root, 'proposed', '2026-11-29T09:00:00.000Z');
    let builds = 0;
    const manager = makeManager(root, async () => {
      builds += 1;
      throw new Error('nothing is built for a look');
    });
    (manager as unknown as { agentSettleMs: number }).agentSettleMs = 0;
    await manager.openRenderedPdf(root, resultFor(root, p1));
    const updates = new ProjectUpdates({
      apply: (update) => manager.applyUpdate(update),
      log: () => undefined,
    });
    updates.watch(root);
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    await vi.waitFor(() => expect(panel.last('pdf.versionState').builds).toHaveLength(1));

    // At Ben's computer: his agent suggested something and rendered it.
    const machine = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-bens-'));
    tempDirs.push(machine);
    const p2 = atComputer(machine, () => {
      const text = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
      const at = text.indexOf('Text.');
      proposeRevisions(
        root,
        { kind: 'agent', name: 'claude' },
        {
          revisions: [
            {
              sourceOps: [makeOp(text, 'main.tex', at, at + 5, 'Words.', 'replace')],
              explanation: 'Plainer.',
            },
          ],
        },
      );
      return publish(root, 'proposed', '2026-11-29T10:00:00.000Z');
    });
    const files = () =>
      (fs.readdirSync(root, { recursive: true }) as string[])
        .map((name) => `${name} ${fs.statSync(path.join(root, name)).mtimeMs}`)
        .sort();
    const before = files();
    const shown = panel.posted.length;
    const drive = watchFileCalls(root);
    try {
      await updates.look(root);
      await updates.showRest(root, ['main.tex']);
      await settle(100);
    } finally {
      drive.restore();
      updates.dispose();
    }
    const sent = panel.posted.slice(shown).map(({ type }) => type);
    expect(sent[0]).toBe('pdf.stateUpdate');
    expect(sent).not.toContain('pdf.load');
    const state = panel.last('pdf.versionState');
    expect(state.builds.map(({ buildId }) => buildId)).toContain(p2.buildId);
    expect(state.displayedBuildId).toBe(p1.buildId);
    expect(state.status).toMatchObject({ isLatestForStream: false, matchesCurrentSource: false });
    expect(drive.calls.filter(({ what, file }) => what === 'open' && /\.pdf$/.test(file))).toEqual(
      [],
    );
    expect(files()).toEqual(before);
    expect(builds).toBe(0);
    expect(vscodeState.panels).toHaveLength(1);
  });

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
      nearbyText: 'Figure 1 axis labels',
      body: 'The axis labels are too small.',
    });
    const [comment] = [...readCurrentState(root).comments.values()];
    expect(comment!.anchor.historical.pdf).toMatchObject({
      pdfRelPath: p1.artifacts.pdfRelPath,
      nearbyText: 'Figure 1 axis labels',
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

  it("resolves, deletes, accepts and rejects the listed items in one go (the sidebar's buttons since D5)", async () => {
    const root = makeProject();
    const p1 = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const manager = makeManager(root, async (_projectRoot, opts) =>
      resultFor(root, publish(root, opts.mode ?? 'proposed', new Date().toISOString())),
    );
    await manager.openRenderedPdf(root, resultFor(root, p1));
    const human = { kind: 'human' as const, name: 'tester' };
    const panel = openSidebar(root, human);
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

    await panel.send({ type: 'bulk', action: 'resolveComments', ids: [c1.commentId] });
    expect(readCurrentState(root).comments.get(c1.commentId)!.status).toBe('resolved');
    expect(vscodeState.warnings).toEqual([]);

    vscodeState.warningAnswers.push('Delete');
    await panel.send({ type: 'bulk', action: 'deleteComments', ids: [c2.commentId] });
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
      type: 'bulk',
      action: 'acceptSuggestions',
      ids: [revisions[0]!.revisionId],
    });
    expect(readCurrentState(root).revisions.get(revisions[0]!.revisionId)!.status).toBe('pending');
    vscodeState.warningAnswers.push('Accept');
    await panel.send({
      type: 'bulk',
      action: 'acceptSuggestions',
      ids: [revisions[0]!.revisionId],
    });
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('Words.');
    expect(vscodeState.errors).toEqual([]);
  });
});

describe('PDF click-to-locate (#4)', () => {
  it('opens Document View or the source at the clicked spot, and explains when it cannot', async () => {
    const root = makeProject();
    const p1 = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const revealed: unknown[] = [];
    const jumped: unknown[] = [];
    const manager = new PalimtexPdfViewManager(
      {
        extensionUri: vscode.Uri.file(path.join(root, 'ext')),
      } as unknown as vscode.ExtensionContext,
      {
        ensureInitialized: async () => true,
        resolveAuthor: () => ({ kind: 'human', name: 'tester' }),
        resolveOutputDir: (projectRoot) => path.join(projectRoot, 'rendered_pdfs'),
        onStateMutated: () => {},
        revealInDocumentView: async (...args: unknown[]) => {
          revealed.push(args);
        },
        jumpToSourceOffset: async (...args: unknown[]) => {
          jumped.push(args);
        },
      },
    );
    managers.push(manager);
    await manager.openRenderedPdf(root, resultFor(root, p1));
    const panel = vscodeState.panels[0]!;
    // The stand-in PDF has no SyncTeX data: nothing opens and the person is told why.
    await panel.send({
      type: 'pdf.locateSource',
      page: 1,
      point: { x: 100, y: 100 },
      target: 'doc',
    });
    expect(revealed).toEqual([]);
    expect(vscodeState.infos.at(-1)).toMatch(/no source position/i);

    await panel.send({ type: 'pdf.switchMode', mode: 'redline' });
    await panel.send({
      type: 'pdf.locateSource',
      page: 1,
      point: { x: 100, y: 100 },
      target: 'source',
    });
    expect(jumped).toEqual([]);
  });
});

describe('reader mode for PDFs PalimTeX does not build (#11)', () => {
  // Each test's own records on this computer: identical PDFs made by earlier tests, whose folders
  // are gone, would otherwise be taken for this one moved (KF D48).
  let machineBefore: string | undefined;
  beforeEach(() => {
    machineBefore = process.env.PALIMTEX_MACHINE_DIR;
    const machine = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-reader-machine-'));
    tempDirs.push(machine);
    process.env.PALIMTEX_MACHINE_DIR = machine;
  });
  afterEach(() => {
    if (machineBefore === undefined) delete process.env.PALIMTEX_MACHINE_DIR;
    else process.env.PALIMTEX_MACHINE_DIR = machineBefore;
  });

  async function paperPdf(dir: string, name = 'paper.pdf'): Promise<string> {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc
      .addPage([612, 792])
      .drawText('A paper being read, with a key claim.', { x: 72, y: 700, size: 10, font });
    const file = path.join(dir, name);
    fs.writeFileSync(file, await doc.save());
    return file;
  }

  async function openFromExplorer(manager: PalimtexPdfViewManager, pdf: string) {
    const panel = (
      vscode.window as unknown as {
        createWebviewPanel: (...args: unknown[]) => vscode.WebviewPanel;
      }
    ).createWebviewPanel('palimtex.pdfView', path.basename(pdf), {}, {});
    await manager.resolveCustomEditor(manager.openCustomDocument(vscode.Uri.file(pdf)), panel);
    const recorded = vscodeState.panels.at(-1)!;
    await recorded.send({ type: 'pdf.ready' });
    return recorded;
  }

  function readerManager(
    root: string,
    onSetup: () => void,
    more: Partial<PdfViewHostCallbacks> = {},
  ): PalimtexPdfViewManager {
    const manager = new PalimtexPdfViewManager(
      {
        extensionUri: vscode.Uri.file(path.join(root, 'ext')),
      } as unknown as vscode.ExtensionContext,
      {
        ensureInitialized: async () => {
          onSetup();
          return false;
        },
        resolveAuthor: () => ({ kind: 'human', name: 'reader' }),
        resolveOutputDir: (projectRoot) => path.join(projectRoot, 'rendered_pdfs'),
        onStateMutated: () => {},
        revealInDocumentView: async () => {},
        jumpToSourceOffset: async () => {},
        ...more,
      },
    );
    managers.push(manager);
    return manager;
  }

  it("the sidebar lists the active reader-mode PDF's notes, and its actions are saved into the PDF", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-reader-sidebar-'));
    tempDirs.push(dir);
    const pdf = await paperPdf(dir);
    await addNativePdfNote(pdf, {
      page: 1,
      rects: [{ x: 300, y: 300, w: 12, h: 12 }],
      kind: 'note',
      contents: 'Where does this number come from?',
      author: 'Colleague',
    });
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    let changed = 0;
    const manager = readerManager(dir, () => {}, { onReaderNotesChanged: () => (changed += 1) });
    const panel = await openFromExplorer(manager, pdf);
    expect(changed).toBeGreaterThan(0);
    const listed = manager.activeReaderNotes();
    expect(listed?.fileName).toBe('paper.pdf');
    expect(listed?.comments.map((c) => [c.body, c.author.name, c.status])).toEqual([
      ['Where does this number come from?', 'Colleague', 'open'],
    ]);
    const noteId = listed!.comments[0]!.commentId;

    // Reply and resolve from the sidebar: saved into the PDF; once resolved, its pin goes
    // (listed in the sidebar, not drawn: KF D10).
    changed = 0;
    await manager.runReaderNoteAction({
      type: 'pdf.commentReply',
      commentId: noteId,
      body: 'Table 2.',
    });
    await manager.runReaderNoteAction({ type: 'pdf.commentResolve', commentId: noteId });
    const { notes } = await listNativePdfNotes(pdf);
    expect(notes[0]).toMatchObject({ resolved: true, replies: [{ contents: 'Table 2.' }] });
    expect(
      panel.last('pdf.stateUpdate').overlays.some((pin: { id: string }) => pin.id === noteId),
    ).toBe(false);
    expect(changed).toBe(2);
    expect(manager.activeReaderNotes()?.comments[0]?.status).toBe('resolved');

    // Clicking its card shows the note on the page, at its box (outlined for a moment).
    manager.revealReaderNote(noteId);
    expect(panel.last('pdf.scrollTo')).toMatchObject({
      page: 1,
      commentId: noteId,
      rects: [{ x: 300, y: 300, w: 12, h: 12 }],
    });

    // Another editor in front: the sidebar no longer lists these notes.
    panel.setActive(false);
    expect(manager.activeReaderNotes()).toBeUndefined();
    expect(changed).toBe(3);
    panel.setActive(true);
    expect(manager.activeReaderNotes()?.fileName).toBe('paper.pdf');
    panel.dispose();
    expect(manager.activeReaderNotes()).toBeUndefined();
  });

  it('a pin click asks the sidebar to reveal its card, as a PDF note in reader mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-reader-pin-'));
    tempDirs.push(dir);
    const pdf = await paperPdf(dir);
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const revealed: unknown[] = [];
    const roots: string[] = [];
    const manager = readerManager(dir, () => {}, {
      revealInSidebar: async (projectRoot, card) => {
        roots.push(projectRoot);
        revealed.push(card);
      },
    });
    const panel = await openFromExplorer(manager, pdf);
    await panel.send({ type: 'pdf.revealCard', id: 'n1', kind: 'comment', edit: true });
    expect(revealed).toEqual([{ kind: 'comment', id: 'n1', edit: true, pdfNote: true }]);

    const root = makeProject();
    const build = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const project = new PalimtexPdfViewManager(
      {
        extensionUri: vscode.Uri.file(path.join(root, 'ext')),
      } as unknown as vscode.ExtensionContext,
      {
        ensureInitialized: async () => true,
        resolveAuthor: () => ({ kind: 'human', name: 'tester' }),
        resolveOutputDir: (projectRoot) => path.join(projectRoot, 'rendered_pdfs'),
        onStateMutated: () => {},
        revealInDocumentView: async () => {},
        jumpToSourceOffset: async () => {},
        revealInSidebar: async (projectRoot, card) => {
          roots.push(projectRoot);
          revealed.push(card);
        },
      },
    );
    managers.push(project);
    await project.openRenderedPdf(root, resultFor(root, build));
    await vscodeState.panels
      .at(-1)!
      .send({ type: 'pdf.revealCard', id: 'REV-001', kind: 'revision' });
    expect(revealed.at(-1)).toEqual({ kind: 'revision', id: 'REV-001' });
    // The sidebar shows the project of the PDF the pin is on.
    expect(roots).toEqual([dir, root]);
  });

  it('comments on a PDF outside any project are saved into the PDF, with no setup prompt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-reader-'));
    tempDirs.push(dir);
    const pdf = await paperPdf(dir);
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    let setupAsked = 0;
    const panel = await openFromExplorer(
      readerManager(dir, () => (setupAsked += 1)),
      pdf,
    );
    expect(setupAsked).toBe(0);
    expect(panel.last('pdf.load')).toMatchObject({ readerMode: true, overlays: [] });

    await panel.send({
      type: 'pdf.createComment',
      page: 1,
      rects: [{ x: 72, y: 82, w: 200, h: 12 }],
      selectedText: 'a key claim',
      isRegionSelection: false,
      body: 'Is this supported?',
    });
    let { notes } = await listNativePdfNotes(pdf);
    expect(notes.map((n) => [n.kind, n.contents, n.author, n.quote])).toEqual([
      ['highlight', 'Is this supported?', 'reader', 'a key claim'],
    ]);
    expect(panel.last('pdf.stateUpdate').overlays.map((o) => o.label)).toEqual([
      'Is this supported?',
    ]);

    await panel.send({ type: 'pdf.commentReply', commentId: notes[0]!.id, body: 'Checked.' });
    await panel.send({ type: 'pdf.commentResolve', commentId: notes[0]!.id });
    ({ notes } = await listNativePdfNotes(pdf));
    expect(notes[0]).toMatchObject({ resolved: true, replies: [{ contents: 'Checked.' }] });
    // The PDF as it was before each save is kept in its record on this computer (KF D47).
    expect(untrackedPdfRecordOf(pdf)!.versions).toHaveLength(3);
    expect(fs.existsSync(path.join(dir, '.palimtex-pdf-backups'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
  });

  it('a PDF changed on disk since it was opened is not overwritten', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-reader-changed-'));
    tempDirs.push(dir);
    const pdf = await paperPdf(dir);
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const panel = await openFromExplorer(
      readerManager(dir, () => {}),
      pdf,
    );
    fs.appendFileSync(pdf, '\n% saved by another app\n');
    const onDisk = fs.readFileSync(pdf);
    vscodeState.warningAnswers.push('Reload');
    await panel.send({
      type: 'pdf.createComment',
      page: 1,
      rects: [{ x: 300, y: 300, w: 12, h: 12 }],
      isRegionSelection: false,
      isPointSelection: true,
      body: 'Lost?',
    });
    expect(vscodeState.warnings.at(-1)).toMatch(/changed on disk/);
    expect(fs.readFileSync(pdf).equals(onDisk)).toBe(true);
    expect(panel.last('pdf.load').pdfBuildHash).toBe(sha256(onDisk));
  });

  it("PDFs in the project's render folder are never reader mode, even without a build record", async () => {
    const root = makeProject();
    // A latest-only document's copy, or a build that finished with errors: no record, no SyncTeX.
    const latest = path.join(root, 'rendered_pdfs', 'main.pdf');
    fs.mkdirSync(path.dirname(latest), { recursive: true });
    fs.writeFileSync(latest, await PDFDocument.create().then((d) => d.addPage() && d.save()));
    vscodeState.workspaceFolders = [{ uri: { fsPath: root } }];
    let setupAsked = 0;
    const manager = readerManager(root, () => (setupAsked += 1));
    const createPanel = (
      vscode.window as unknown as {
        createWebviewPanel: (...args: unknown[]) => vscode.WebviewPanel;
      }
    ).createWebviewPanel;
    await manager.resolveCustomEditor(
      manager.openCustomDocument(vscode.Uri.file(latest)),
      createPanel('palimtex.pdfView', 'latest', {}, {}),
    );
    expect(setupAsked).toBe(1);
    expect((await listNativePdfNotes(latest)).notes).toEqual([]);
  });

  it('bulk delete in reader mode removes exactly the chosen notes in one save', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-reader-bulk-'));
    tempDirs.push(dir);
    const { PDFString } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    for (let i = 0; i < 4; i++) {
      page.node.addAnnot(
        doc.context.register(
          doc.context.obj({
            Type: 'Annot',
            Subtype: 'Text',
            Rect: [10, 10 + i * 20, 30, 30 + i * 20],
            Contents: PDFString.of(`note-${i + 1}`),
          } as never),
        ),
      );
    }
    const pdf = path.join(dir, 'foreign.pdf');
    fs.writeFileSync(pdf, await doc.save());
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const panel = await openFromExplorer(
      readerManager(dir, () => {}),
      pdf,
    );
    const ids = panel.last('pdf.load').overlays.map((o) => o.id);
    vscodeState.warningAnswers.push('Delete');
    await panel.send({ type: 'pdf.bulk', action: 'deleteComments', ids: [ids[1]!, ids[2]!] });
    expect((await listNativePdfNotes(pdf)).notes.map((n) => n.contents)).toEqual([
      'note-1',
      'note-4',
    ]);
  });

  it('two comments sent quickly are both saved', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-reader-quick-'));
    tempDirs.push(dir);
    const pdf = await paperPdf(dir);
    vscodeState.workspaceFolders = [{ uri: { fsPath: dir } }];
    const panel = await openFromExplorer(
      readerManager(dir, () => {}),
      pdf,
    );
    const comment = (body: string) =>
      panel.send({
        type: 'pdf.createComment',
        page: 1,
        rects: [{ x: 300, y: 300, w: 12, h: 12 }],
        isRegionSelection: false,
        isPointSelection: true,
        body,
      });
    await Promise.all([comment('first'), comment('second')]);
    expect((await listNativePdfNotes(pdf)).notes.map((n) => n.contents).sort()).toEqual([
      'first',
      'second',
    ]);
    expect(vscodeState.warnings).toEqual([]);
  });

  it("a PDF PalimTeX did not build has no Add Checkpoint…; VS Code's own menu leaves it out while it is in front", async () => {
    const root = makeProject();
    fs.mkdirSync(path.join(root, 'reading'));
    const paper = await paperPdf(path.join(root, 'reading'));
    vscodeState.workspaceFolders = [{ uri: { fsPath: root } }];
    const build = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const manager = readerManager(root, () => {}, { ensureInitialized: async () => true });
    const reader = await openFromExplorer(manager, paper);
    expect(reader.last('pdf.load')).toMatchObject({ readerMode: true });
    expect(vscodeState.contexts.get('palimtex.pdfReaderMode')).toBe(true);
    await reader.send({ type: 'pdf.addCheckpoint' });
    expect(vscodeState.executed.map((item) => item.command)).not.toContain(
      'palimtex.addCheckpointHere',
    );

    // A PDF PalimTeX built, in front: Add Checkpoint… asks for that PDF's project.
    reader.setActive(false);
    const tracked = await openFromExplorer(manager, archivedPdf(root, build));
    expect(vscodeState.contexts.get('palimtex.pdfReaderMode')).toBe(false);
    await tracked.send({ type: 'pdf.addCheckpoint' });
    expect(vscodeState.executed).toContainEqual({
      command: 'palimtex.addCheckpointHere',
      fsPath: root,
    });

    // Back to the reader-mode PDF, then closing it.
    tracked.setActive(false);
    reader.setActive(true);
    expect(vscodeState.contexts.get('palimtex.pdfReaderMode')).toBe(true);
    reader.dispose();
    expect(vscodeState.contexts.get('palimtex.pdfReaderMode')).toBe(false);
  });

  it('a PDF in a project uses reader mode unless PalimTeX built it', async () => {
    const root = makeProject();
    fs.mkdirSync(path.join(root, 'reading'));
    const paper = await paperPdf(path.join(root, 'reading'));
    vscodeState.workspaceFolders = [{ uri: { fsPath: root } }];
    const manager = readerManager(root, () => {});
    expect((await openFromExplorer(manager, paper)).last('pdf.load')).toMatchObject({
      readerMode: true,
    });

    const build = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    let setupAsked = 0;
    const tracked = readerManager(root, () => (setupAsked += 1));
    const panelCount = vscodeState.panels.length;
    const createPanel = (
      vscode.window as unknown as {
        createWebviewPanel: (...args: unknown[]) => vscode.WebviewPanel;
      }
    ).createWebviewPanel;
    await tracked.resolveCustomEditor(
      tracked.openCustomDocument(vscode.Uri.file(archivedPdf(root, build))),
      createPanel('palimtex.pdfView', 'build', {}, {}),
    );
    // A recorded build goes through the normal project flow (here: setup declined).
    expect(setupAsked).toBe(1);
    expect(vscodeState.panels.length).toBe(panelCount + 1);
  });
});

describe('daily text versions in PDF View History (text versions A1)', () => {
  it('lists the document daily versions and rebuilds one, shown apart from the latest PDF', async () => {
    const root = makeProject();
    recordDailyTextVersions(root, { now: new Date(2026, 10, 20, 10, 0, 0) });
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nNewer text.\n\\end{document}\n',
    );
    recordDailyTextVersions(root, { now: new Date(2026, 10, 22, 10, 0, 0) });
    const latest = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const runs: RenderPdfOptions[] = [];
    const manager = makeManager(root, async (_projectRoot, opts) => {
      runs.push(opts);
      buildCounter += 1;
      const pdfPath = path.join(root, 'compiled', `rebuild-${buildCounter}.pdf`);
      fs.writeFileSync(pdfPath, `%PDF-1.4\n% rebuild ${buildCounter}\ntrailer\n<<>>\n%%EOF\n`);
      const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
      const build = publishPdfBuild(
        root,
        { kind: 'system', name: 'test' },
        {
          rootTex: 'main.tex',
          buildType: 'canonical',
          compiledAt: new Date().toISOString(),
          sourceSnapshotId: snapshot.manifest.snapshotId,
          sourceStateHash: snapshot.inventory.sourceStateHash,
          pdfPath,
          rebuiltFrom: opts.fromVersion!,
        },
      );
      return {
        ...resultFor(root, build),
        version: { ...opts.fromVersion!, currentFilesUsed: ['figure.png'] },
      };
    });
    await manager.openRenderedPdf(root, resultFor(root, latest));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    const versions = panel.last('pdf.versionState').textVersions!;
    expect(versions.map((version) => version.date)).toEqual(['2026-11-22', '2026-11-20']);

    await panel.send({
      type: 'pdf.rebuildVersion',
      snapshotId: versions[1]!.snapshotId,
      date: versions[1]!.date,
    });
    expect(runs).toEqual([
      expect.objectContaining({
        mode: 'canonical',
        rootTex: 'main.tex',
        fromVersion: { snapshotId: versions[1]!.snapshotId, date: '2026-11-20' },
      }),
    ]);
    const rebuilt = [...readCurrentState(root).pdfBuilds.values()].find((b) => b.rebuiltFrom)!;
    const state = panel.last('pdf.versionState');
    expect(state).toMatchObject({
      displayedBuildId: rebuilt.buildId,
      followLatest: false,
      status: { buildId: rebuilt.buildId, isLatestForStream: false, rebuiltFrom: '2026-11-20' },
    });
    expect(state.builds.map((build) => [build.buildId, build.isLatest, build.rebuiltFrom])).toEqual(
      [
        [rebuilt.buildId, false, '2026-11-20'],
        [latest.buildId, true, undefined],
      ],
    );
    expect(panel.last('pdf.load').pdfUrl).toContain(rebuilt.artifacts.pdfRelPath);
    expect(vscodeState.infos.at(-1)).toMatch(
      /rebuilt the text version of 2026-11-20.*current file was used: figure\.png/i,
    );

    // The latest PDF is one click away and unchanged.
    await panel.send({ type: 'pdf.openLatest' });
    expect(panel.last('pdf.versionState').displayedBuildId).toBe(latest.buildId);
    expect(vscodeState.errors).toEqual([]);
  });
});

describe('checkpoints in PDF View History (text versions A2)', () => {
  /** Stands in for the build queue: a rebuild of the stored version asked for. */
  const rebuildRunner =
    (root: string, runs: RenderPdfOptions[]): ShadowBuildRunner =>
    async (_projectRoot, opts) => {
      runs.push(opts);
      buildCounter += 1;
      const pdfPath = path.join(root, 'compiled', `rebuild-${buildCounter}.pdf`);
      fs.writeFileSync(pdfPath, `%PDF-1.4\n% rebuild ${buildCounter}\ntrailer\n<<>>\n%%EOF\n`);
      const build = publishPdfBuild(
        root,
        { kind: 'system', name: 'test' },
        {
          rootTex: 'main.tex',
          buildType: 'canonical',
          compiledAt: new Date().toISOString(),
          sourceSnapshotId: opts.fromVersion!.snapshotId,
          sourceStateHash: `rebuilt-${buildCounter}`,
          pdfPath,
          rebuiltFrom: opts.fromVersion!,
        },
      );
      return { ...resultFor(root, build), version: { ...opts.fromVersion!, currentFilesUsed: [] } };
    };

  it("lists the document's checkpoints; opens one's PDF and rebuilds one still without a PDF", async () => {
    const root = makeProject();
    const latest = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    // Same text as the latest build: that build is its PDF.
    const sent = addCheckpoint(root, { kind: 'human', name: 'tester' }, { name: 'Sent out' });
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nEdited text.\n\\end{document}\n',
    );
    const edited = addCheckpoint(root, { kind: 'human', name: 'tester' }, { name: 'Edited' });
    const runs: RenderPdfOptions[] = [];
    const changed: string[] = [];
    const manager = makeManager(root, rebuildRunner(root, runs), {
      onCheckpointsChanged: (projectRoot) => changed.push(projectRoot),
    });
    await manager.openRenderedPdf(root, resultFor(root, latest));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    const state = panel.last('pdf.versionState');
    expect(
      state.checkpoints!.map((cp) => [cp.checkpointId, cp.name, cp.kind, cp.pdf, cp.buildId]),
    ).toEqual([
      [nth(root, 'CKP-002'), 'Edited', 'manual', 'pending', undefined],
      [nth(root, 'CKP-001'), 'Sent out', 'manual', 'ready', latest.buildId],
    ]);
    expect(state.checkpoints![1]!.snapshotId).toBe(sent.documents[0]!.snapshotId);
    expect(state.builds.find((b) => b.buildId === latest.buildId)!.protectedBy).toContain(
      'checkpoint',
    );

    await panel.send({
      type: 'pdf.rebuildVersion',
      snapshotId: edited.documents[0]!.snapshotId,
      checkpointId: nth(root, 'CKP-002'),
    });
    expect(runs).toEqual([
      expect.objectContaining({
        mode: 'canonical',
        fromVersion: { snapshotId: edited.documents[0]!.snapshotId },
      }),
    ]);
    expect(vscodeState.progress.at(-1)!.title).toBe(
      'PalimTeX: Rebuilding the text version of checkpoint “Edited”...',
    );
    expect(vscodeState.infos.at(-1)).toBe(
      'PalimTeX rebuilt the text version of checkpoint “Edited”.',
    );
    // The rebuild is that checkpoint's PDF now, and the banner names it.
    const after = panel.last('pdf.versionState');
    expect(after.checkpoints![0]).toMatchObject({
      checkpointId: nth(root, 'CKP-002'),
      pdf: 'ready',
    });
    expect(after.status).toMatchObject({ rebuiltFrom: 'checkpoint “Edited”' });
    expect(changed).toEqual([root]);

    await panel.send({ type: 'pdf.openBuild', buildId: latest.buildId });
    expect(panel.last('pdf.load').pdfUrl).toContain(latest.artifacts.pdfRelPath);
    expect(vscodeState.errors).toEqual([]);
  });

  it('Save as checkpoint on a build asks the host, then lists the new checkpoint', async () => {
    const root = makeProject();
    const latest = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const asked: Array<[string, string]> = [];
    const manager = makeManager(root, rebuildRunner(root, []), {
      saveBuildAsCheckpoint: async (projectRoot, buildId) => {
        asked.push([projectRoot, buildId]);
        checkpointFromBuild(
          projectRoot,
          { kind: 'human', name: 'tester' },
          {
            buildId,
            name: 'Kept build',
          },
        );
      },
    });
    await manager.openRenderedPdf(root, resultFor(root, latest));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    await panel.send({ type: 'pdf.saveBuildAsCheckpoint', buildId: latest.buildId });
    expect(asked).toEqual([[root, latest.buildId]]);
    const state = panel.last('pdf.versionState');
    expect(state.checkpoints!.map((cp) => [cp.name, cp.buildId])).toEqual([
      ['Kept build', latest.buildId],
    ]);
    expect(state.builds[0]).toMatchObject({ buildId: latest.buildId, pinned: true });
  });
});

describe('Redline against this version in PDF View History (B)', () => {
  it('builds the Redline against a day or a build apart from the latest Redline, and shows it named', async () => {
    const root = makeProject();
    recordDailyTextVersions(root, { now: new Date(2026, 10, 20, 10, 0, 0) });
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nNewer text.\n\\end{document}\n',
    );
    const latest = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const runs: RenderPdfOptions[] = [];
    const manager = makeManager(root, async (_projectRoot, opts) => {
      runs.push(opts);
      buildCounter += 1;
      const pdfPath = path.join(root, 'compiled', `against-${buildCounter}.pdf`);
      fs.writeFileSync(pdfPath, `%PDF-1.4\n% against ${buildCounter}\ntrailer\n<<>>\n%%EOF\n`);
      const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
      const build = publishPdfBuild(
        root,
        { kind: 'system', name: 'test' },
        {
          rootTex: 'main.tex',
          buildType: 'redline',
          compiledAt: new Date().toISOString(),
          sourceSnapshotId: snapshot.manifest.snapshotId,
          sourceStateHash: snapshot.inventory.sourceStateHash,
          pdfPath,
          against: opts.against!,
        },
      );
      return { ...resultFor(root, build), isRedline: true, against: opts.against! };
    });
    await manager.openRenderedPdf(root, resultFor(root, latest));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    const [version] = panel.last('pdf.versionState').textVersions!;

    await panel.send({ type: 'pdf.redlineAgainst', against: '2026-11-20' });
    expect(runs).toEqual([
      expect.objectContaining({
        mode: 'redline',
        rootTex: 'main.tex',
        against: {
          kind: 'version',
          label: '2026-11-20',
          snapshotId: version!.snapshotId,
          date: '2026-11-20',
        },
      }),
    ]);
    const against = [...readCurrentState(root).pdfBuilds.values()].find((b) => b.against)!;
    const state = panel.last('pdf.versionState');
    expect(state).toMatchObject({
      mode: 'redline',
      displayedBuildId: against.buildId,
      followLatest: false,
      status: { buildId: against.buildId, against: '2026-11-20' },
    });
    expect(state.builds.map((build) => [build.buildId, build.against])).toEqual([
      [against.buildId, '2026-11-20'],
    ]);
    expect(panel.last('pdf.load').pdfUrl).toContain(against.artifacts.pdfRelPath);
    expect(vscodeState.infos.at(-1)).toMatch(/every change since 2026-11-20/i);
    // Not the Redline's latest result: a Redline mode switch builds the ordinary Redline.
    expect(manager.buildManager.getLatestResult(root, 'redline')).toBeUndefined();

    // A build row: its ID; one that cannot be compared with says why and builds nothing.
    await panel.send({ type: 'pdf.redlineAgainst', against: latest.buildId });
    expect(runs[1]?.against).toEqual({
      kind: 'build',
      label: latest.buildId,
      buildId: latest.buildId,
      snapshotId: latest.sourceSnapshotId,
    });
    await panel.send({ type: 'pdf.redlineAgainst', against: against.buildId });
    expect(runs).toHaveLength(2);
    expect(vscodeState.errors).toEqual([expect.stringMatching(/is a Redline/)]);
  });

  it("a checkpoint's Redline against this version compares with its text, named after it", async () => {
    const root = makeProject();
    const checkpoint = addCheckpoint(root, { kind: 'human', name: 'tester' }, { name: 'Sent out' });
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nNewer text.\n\\end{document}\n',
    );
    const latest = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const runs: RenderPdfOptions[] = [];
    const manager = makeManager(root, async (_projectRoot, opts) => {
      runs.push(opts);
      return { ...resultFor(root, latest), ok: false, buildId: undefined, exitCode: 1 };
    });
    await manager.openRenderedPdf(root, resultFor(root, latest));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    const [listed] = panel.last('pdf.versionState').checkpoints!;
    expect(listed!.checkpointId).toBe(checkpoint.checkpointId);

    await panel.send({ type: 'pdf.redlineAgainst', against: listed!.checkpointId });
    expect(runs).toEqual([
      expect.objectContaining({
        mode: 'redline',
        rootTex: 'main.tex',
        against: {
          kind: 'version',
          label: 'Sent-out',
          snapshotId: checkpoint.documents[0]!.snapshotId,
          checkpointId: checkpoint.checkpointId,
        },
      }),
    ]);
  });
});

describe('Make Original… on the Proposed PDF', () => {
  /** A one-line paper with one suggestion, and its Proposed PDF really built. */
  async function proposedPaper() {
    const root = makeProject();
    const revisionId = suggest(root, 'Text.', 'New text.');
    const result = await renderPdfAsync(root, { mode: 'proposed', rootTex: 'main.tex' });
    expect(result.ok, result.logTail).toBe(true);
    return { root, revisionId, result };
  }

  const versionStates = (panel: (typeof vscodeState.panels)[number]) =>
    panel.posted.filter((message) => message.type === 'pdf.versionState').length;

  it('asks first, then accepts its suggestions and shows that same PDF as the Original, compiling nothing', async () => {
    const { root, revisionId, result } = await proposedPaper();
    const mutated: string[] = [];
    const manager = makeManager(
      root,
      async () => {
        throw new Error('no compile expected');
      },
      { onStateMutated: (projectRoot) => void mutated.push(projectRoot) },
    );
    await manager.openRenderedPdf(root, result);
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    expect(panel.last('pdf.versionState').status).toMatchObject({
      buildId: result.buildId,
      matchesCurrentSource: true,
      suggestions: 1,
    });

    // Cancelled: nothing changes, and the button gets its state back.
    const before = versionStates(panel);
    vscodeState.warningAnswers.push(undefined);
    await panel.send({ type: 'pdf.makeOriginal', buildId: result.buildId! });
    expect(vscodeState.warnings).toEqual([
      'Accept the 1 suggestion in this Proposed PDF of main.tex?',
    ]);
    expect(vscodeState.warningDetails[0]).toContain('Your .tex files change to match it');
    expect(vscodeState.warningDetails[0]).toContain('tester · 1: main.tex');
    expect(readCurrentState(root).revisions.get(revisionId)?.status).toBe('pending');
    expect(versionStates(panel)).toBeGreaterThan(before);

    vscodeState.warningAnswers.push('Accept and make Original');
    await panel.send({ type: 'pdf.makeOriginal', buildId: result.buildId! });
    const state = readCurrentState(root);
    expect(state.revisions.get(revisionId)?.status).toBe('accepted');
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('New text.');
    const original = [...state.pdfBuilds.values()].find(
      (build) => build.fromProposed?.buildId === result.buildId,
    )!;
    expect(original.buildType).toBe('canonical');
    expect(original.pdfSha256).toBe(result.pdfBuildHash);
    expect(panel.last('pdf.load').mode).toBe('canonical');
    expect(panel.last('pdf.versionState')).toMatchObject({
      mode: 'canonical',
      displayedBuildId: original.buildId,
      status: { buildId: original.buildId, matchesCurrentSource: true },
    });
    expect(vscodeState.infos.at(-1)).toContain(
      `This PDF is now the Original of main.tex; nothing was compiled.`,
    );
    expect(mutated).toContain(root);

    // Back from the Proposed PDF, the Original shown is that one, still without a compile.
    await panel.send({ type: 'pdf.switchMode', mode: 'proposed' });
    await panel.send({ type: 'pdf.switchMode', mode: 'canonical' });
    expect(panel.last('pdf.versionState').displayedBuildId).toBe(original.buildId);
    expect(vscodeState.errors).toEqual([]);
  });

  it("PDF View follows its project's event log, so suggestions an agent makes elsewhere disable Make Original…", async () => {
    const root = makeProject();
    const p1 = publish(root, 'proposed', '2026-12-08T09:00:00.000Z');
    const watched: string[] = [];
    const manager = makeManager(
      root,
      async () => {
        throw new Error('no compile expected');
      },
      { watchProject: (projectRoot) => void watched.push(projectRoot) },
    );
    await manager.openRenderedPdf(root, resultFor(root, p1));
    await vscodeState.panels[0]!.send({ type: 'pdf.ready' });
    expect(watched).toContain(root);
  });

  it('the palette command acts on the Proposed PDF in front; an out-of-date one is refused before asking', async () => {
    const { root, revisionId, result } = await proposedPaper();
    const manager = makeManager(root, async () => {
      throw new Error('no compile expected');
    });
    await manager.openRenderedPdf(root, result);
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });

    // No PDF View in front.
    panel.setActive(false);
    expect(await manager.makeOriginalInFront(root)).toBe(false);
    expect(vscodeState.infos.at(-1)).toContain('show a Proposed PDF in PDF View first');
    expect(vscodeState.warnings).toEqual([]);

    // In front: it asks (cancelled here).
    panel.setActive(true);
    vscodeState.warningAnswers.push(undefined);
    expect(await manager.makeOriginalInFront(root)).toBe(true);
    expect(vscodeState.warnings).toEqual([
      'Accept the 1 suggestion in this Proposed PDF of main.tex?',
    ]);

    // A suggestion made since it was built: it does not show what would be accepted.
    const later = suggest(root, 'document}\nText.', 'document}\nFirst text.');
    await panel.send({ type: 'pdf.makeOriginal', buildId: result.buildId! });
    expect(vscodeState.warnings).toHaveLength(1);
    expect(vscodeState.errors.at(-1)).toContain('recompile the Proposed PDF first');
    const state = readCurrentState(root);
    expect(state.revisions.get(revisionId)?.status).toBe('pending');
    expect(state.revisions.get(later)?.status).toBe('pending');
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\nText.\n');
  });
});

describe('KF-D78 "when switching between original and proposed, if both have been already rendered, do not render multiple times"', () => {
  /** PDF View in a window just opened, on `build`; `runs` are the renders it starts. */
  async function reopened(root: string, build: PdfBuildRecord) {
    const runs: { mode?: string; rootTex?: string }[] = [];
    const manager = makeManager(root, async (_projectRoot, opts) => {
      runs.push({ mode: opts.mode, rootTex: opts.rootTex });
      return resultFor(root, publish(root, opts.mode ?? 'proposed', new Date().toISOString()));
    });
    await manager.openRenderedPdf(root, resultFor(root, build));
    const panel = vscodeState.panels[0]!;
    await panel.send({ type: 'pdf.ready' });
    const switchTo = async (mode: 'canonical' | 'proposed' | 'redline') => {
      await panel.send({ type: 'pdf.switchMode', mode });
      expect(panel.last('pdf.load').mode).toBe(mode);
      return panel.last('pdf.versionState').displayedBuildId;
    };
    return { manager, panel, runs, switchTo };
  }
  const edit = (root: string) =>
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      fs.readFileSync(path.join(root, 'main.tex'), 'utf8').replace('Text.', 'Other text.'),
    );

  it('original: both rendered before the app was opened again: neither is rendered again', async () => {
    const root = makeProject();
    const original = publish(root, 'canonical', '2026-12-17T09:00:00.000Z');
    const proposed = publish(root, 'proposed', '2026-12-19T09:00:00.000Z');
    const { panel, runs, switchTo } = await reopened(root, proposed);
    for (let round = 0; round < 3; round++) {
      expect(await switchTo('canonical')).toBe(original.buildId);
      expect(await switchTo('proposed')).toBe(proposed.buildId);
    }
    expect(runs).toEqual([]);
    expect(panel.last('pdf.load').pdfUrl).toContain(proposed.artifacts.pdfRelPath);
    expect(panel.last('pdf.versionState')).toMatchObject({
      followLatest: true,
      status: { matchesCurrentSource: true, isLatestForStream: true },
    });
    expect(vscodeState.errors).toEqual([]);
  });

  it('v1: the text changed since the Original was rendered: rendered once, not at every switch', async () => {
    const root = makeProject();
    publish(root, 'canonical', '2026-12-17T09:00:00.000Z');
    edit(root);
    const proposed = publish(root, 'proposed', '2026-12-19T09:00:00.000Z');
    const { runs, switchTo } = await reopened(root, proposed);
    const rendered = await switchTo('canonical');
    expect(await switchTo('proposed')).toBe(proposed.buildId);
    expect(await switchTo('canonical')).toBe(rendered);
    expect(runs.map((run) => run.mode)).toEqual(['canonical']);
  });

  it('v2: suggestions were made since the Proposed PDF was rendered: it is rendered once', async () => {
    const root = makeProject();
    const original = publish(root, 'canonical', '2026-12-17T09:00:00.000Z');
    const before = publish(root, 'proposed', '2026-12-17T09:01:00.000Z');
    suggest(root, 'Text.', 'Words.');
    const { runs, switchTo } = await reopened(root, original);
    const rendered = await switchTo('proposed');
    expect(rendered).not.toBe(before.buildId);
    expect(await switchTo('canonical')).toBe(original.buildId);
    expect(await switchTo('proposed')).toBe(rendered);
    expect(runs.map((run) => run.mode)).toEqual(['proposed']);
  });

  it('a format change’s button shows the Proposed PDF in the same panel, rendered when it lacks the change (0.2 plan)', async () => {
    const root = makeProject();
    publish(root, 'canonical', '2026-12-17T09:00:00.000Z');
    const proposed = publish(root, 'proposed', '2026-12-17T09:01:00.000Z');
    const { manager, panel, runs, switchTo } = await reopened(root, proposed);
    await switchTo('canonical');
    const shown = () => [
      panel.last('pdf.load').mode,
      panel.last('pdf.versionState').displayedBuildId,
    ];
    expect(await manager.showProposed(root, 'main.tex')).toBe(true);
    expect(shown()).toEqual(['proposed', proposed.buildId]);
    expect(runs).toEqual([]);

    await switchTo('canonical');
    suggest(root, 'Text.', 'Words.');
    expect(await manager.showProposed(root, 'main.tex')).toBe(true);
    expect(shown()[0]).toBe('proposed');
    expect(shown()[1]).not.toBe(proposed.buildId);
    expect(runs.map((run) => run.mode)).toEqual(['proposed']);
    expect(vscodeState.panels).toHaveLength(1);
  });

  it('v3: an agent rendered a newer one meanwhile: that one is shown', async () => {
    const root = makeProject();
    const original = publish(root, 'canonical', '2026-12-17T09:00:00.000Z');
    const proposed = publish(root, 'proposed', '2026-12-17T09:01:00.000Z');
    const { runs, switchTo } = await reopened(root, proposed);
    await switchTo('canonical');
    const newer = publish(root, 'proposed', '2026-12-19T10:00:00.000Z');
    expect(await switchTo('proposed')).toBe(newer.buildId);
    expect(await switchTo('canonical')).toBe(original.buildId);
    expect(runs).toEqual([]);
  });

  it('v4: its file is gone: it is rendered', async () => {
    const root = makeProject();
    const original = publish(root, 'canonical', '2026-12-17T09:00:00.000Z');
    const proposed = publish(root, 'proposed', '2026-12-19T09:00:00.000Z');
    fs.rmSync(archivedPdf(root, original));
    const { runs, switchTo } = await reopened(root, proposed);
    await switchTo('canonical');
    expect(runs.map((run) => run.mode)).toEqual(['canonical']);
  });

  it('v5: the Original of another document is not shown for this one', async () => {
    const root = makeProject();
    const original = publish(root, 'canonical', '2026-12-17T09:00:00.000Z');
    const proposed = publish(root, 'proposed', '2026-12-19T09:00:00.000Z');
    const { manager, runs, switchTo } = await reopened(root, proposed);
    manager.buildManager.setLatestResult(
      { ...resultFor(root, proposed), mode: 'canonical', rootTex: 'supplement.tex' },
      root,
    );
    expect(await switchTo('canonical')).toBe(original.buildId);
    expect(runs).toEqual([]);
  });

  it('v6: a Redline against an earlier version is not the Redline of what is suggested', async () => {
    const root = makeProject();
    const proposed = publish(root, 'proposed', '2026-12-19T09:00:00.000Z');
    const against = publish(root, 'redline', '2026-12-19T09:01:00.000Z', {
      against: { kind: 'version', label: 'Yesterday', snapshotId: proposed.sourceSnapshotId },
    });
    const { panel, runs } = await reopened(root, proposed);
    suggest(root, 'Text.', 'Words.');
    await panel.send({ type: 'pdf.switchMode', mode: 'redline' });
    expect(runs.map((run) => run.mode)).toEqual(['redline']);
    expect(panel.last('pdf.versionState').displayedBuildId).not.toBe(against.buildId);
  });
});
