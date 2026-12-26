/**
 * Checkpoints in VS Code (text versions A2): the automatic return checkpoint on the first touch of
 * a set-up project with its notice, checkpoint PDFs built in the background behind the render
 * progress notification, PalimTeX: Add Checkpoint… and Save as checkpoint. Project files are
 * read only without blocking (KF D4). Invented two-doc-paper content only.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type RenderPdfOptions,
  type RenderPdfResult,
  addCheckpoint,
  initProject,
  listCheckpoints,
  listDailyTextVersions,
  publishPdfBuild,
  readCurrentState,
  readEvents,
  recordDailyTextVersions,
  setProjectRoots,
} from '@palimtex/core';
import { withoutComputer } from '../../core/src/events/names.js';
import { nth } from '../../core/test/support/numbers.js';
import { resetVscodeState, vscodeState } from './support/vscode-pdf-host.js';

/** Synchronous reads of whole files, so a test can tell the host never read a project file so. */
const syncReads = vi.hoisted(() => [] as string[]);
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((file: fs.PathOrFileDescriptor, options?: unknown) => {
    syncReads.push(String(file));
    return actual.readFileSync(file, options as Parameters<typeof actual.readFileSync>[1]);
  }) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});
vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);

import { CheckpointService } from '../src/checkpoints.js';
import { asShown } from '../src/shown.js';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const PERSON = { kind: 'human' as const, name: 'reviewer' };
const tempDirs: string[] = [];
const onDay = (day: number, hour = 10) => new Date(2026, 10, day, hour, 0, 0);

function twoDocProject(init = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-checkpoints-host-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  if (init) {
    initProject(dir, { rootTex: MAIN });
    setProjectRoots(dir, [
      { path: MAIN, role: 'main' },
      { path: SUPP, role: 'supplement' },
    ]);
  }
  return dir;
}

/** Project files (not PalimTeX's own storage) read synchronously since `from`. */
const projectFilesReadSync = (dir: string, from: number) =>
  syncReads
    .slice(from)
    .filter((file) => file.startsWith(dir) && !file.startsWith(path.join(dir, 'palimtex')));

let builds = 0;
/**
 * Stands in for the build queue's `runApart`: records the request and publishes a build of the
 * version asked for (its stored snapshot; no TeX run and no project file read).
 */
function fakeRunApart(
  dir: string,
  runs: RenderPdfOptions[],
  fail?: (o: RenderPdfOptions) => boolean,
) {
  return async (_root: string, options: RenderPdfOptions): Promise<RenderPdfResult> => {
    runs.push(options);
    if (fail?.(options)) {
      return {
        ok: false,
        exitCode: 12,
        warningsSummary: 'Undefined control sequence.',
      } as RenderPdfResult;
    }
    builds += 1;
    // The compiler's output, outside the project (as a build's scratch folder may be).
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-checkpoint-pdf-'));
    tempDirs.push(scratch);
    const pdfPath = path.join(scratch, `build-${builds}.pdf`);
    fs.writeFileSync(pdfPath, `%PDF-1.4\n% build ${builds}\ntrailer\n<<>>\n%%EOF\n`);
    const build = publishPdfBuild(
      dir,
      { kind: 'system', name: 'test' },
      {
        rootTex: path.basename(options.rootTex!),
        buildType: 'canonical',
        compiledAt: new Date().toISOString(),
        sourceSnapshotId: options.fromVersion!.snapshotId,
        sourceStateHash: `state-${builds}`,
        compileRootRelPath: path.dirname(options.rootTex!),
        pdfPath,
        rebuiltFrom: options.fromVersion!,
      },
    );
    return { ok: true, buildId: build.buildId, exitCode: 0 } as RenderPdfResult;
  };
}

beforeEach(resetVscodeState);
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('the automatic return checkpoint in VS Code (decision 4)', () => {
  it('is taken on the first touch, says the text changed, and builds its PDFs in the background', async () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { now: onDay(10) });
    const left = listDailyTextVersions(dir);
    fs.appendFileSync(path.join(dir, SUPP), '\n% edited in another editor meanwhile\n');
    const runs: RenderPdfOptions[] = [];
    const service = new CheckpointService({
      runApart: fakeRunApart(dir, runs),
      now: () => onDay(21),
    });
    const readsBefore = syncReads.length;
    service.touch(dir);
    await service.settled();

    const [checkpoint] = listCheckpoints(dir);
    expect(checkpoint).toMatchObject({
      kind: 'automatic',
      name: 'Automatic: as left on 2026-11-10 (back after 11 days)',
    });
    expect(vscodeState.infos).toEqual([
      'PalimTeX saved your text as you left it on 2026-11-10 as the checkpoint “Automatic: as left on 2026-11-10 (back after 11 days)”. The text has changed since then (edited outside PalimTeX).',
    ]);
    // Its PDFs: each document's version as left, built apart from the latest PDF.
    expect(runs.map((run) => [run.mode, run.rootTex, run.fromVersion?.snapshotId])).toEqual(
      [MAIN, SUPP].map((doc) => [
        'canonical',
        doc,
        left.find((version) => version.rootTex === doc)!.snapshotId,
      ]),
    );
    expect(vscodeState.progress.map((item) => [item.title, item.cancellable])).toEqual([
      [
        'PalimTeX: Building the PDF of checkpoint “Automatic: as left on 2026-11-10 (back after 11 days)”...',
        true,
      ],
      [
        'PalimTeX: Building the PDF of checkpoint “Automatic: as left on 2026-11-10 (back after 11 days)”...',
        true,
      ],
    ]);
    expect(listCheckpoints(dir)[0]!.documents.map((doc) => doc.pdf)).toEqual(['ready', 'ready']);
    expect(projectFilesReadSync(dir, readsBefore)).toEqual([]);

    // Once per session, and once per absence across sessions.
    service.touch(dir);
    const nextSession = new CheckpointService({
      runApart: fakeRunApart(dir, runs),
      now: () => onDay(22),
    });
    nextSession.touch(dir);
    await Promise.all([service.settled(), nextSession.settled()]);
    expect(listCheckpoints(dir)).toHaveLength(1);
    expect(vscodeState.infos).toHaveLength(1);
    expect(runs).toHaveLength(2);
  });

  it('is never taken in a folder that is not set up, and creates nothing there', async () => {
    const dir = twoDocProject(false);
    const service = new CheckpointService({
      runApart: fakeRunApart(dir, []),
      now: () => onDay(21),
    });
    service.touch(dir);
    await service.settled();
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);
    expect(vscodeState.infos).toEqual([]);
  });

  it('builds the PDFs the CLI left pending in the next session; a failure is said and kept', async () => {
    const dir = twoDocProject();
    addCheckpoint(dir, PERSON, { name: 'Added from the CLI' });
    const runs: RenderPdfOptions[] = [];
    const service = new CheckpointService({
      runApart: fakeRunApart(dir, runs, (options) => options.rootTex === MAIN),
      now: () => onDay(21),
    });
    service.touch(dir);
    await service.settled();
    expect(runs.map((run) => run.rootTex)).toEqual([MAIN, SUPP]);
    expect(listCheckpoints(dir)[0]!.documents.map((doc) => [doc.rootTex, doc.pdf])).toEqual([
      [MAIN, 'failed'],
      [SUPP, 'ready'],
    ]);
    expect(vscodeState.warnings).toEqual([
      'PalimTeX could not build the PDF of src/article.tex for the checkpoint “Added from the CLI”: Undefined control sequence. Rebuild it from PDF View’s History.',
    ]);
  });
});

describe('PalimTeX: Add Checkpoint… (decision 5)', () => {
  it('asks for a name and a note, saves every document, and builds its PDFs in the background', async () => {
    const dir = twoDocProject();
    const runs: RenderPdfOptions[] = [];
    const service = new CheckpointService({ runApart: fakeRunApart(dir, runs) });
    vscodeState.inputAnswers.push('Sent to co-authors', 'Round one');
    const readsBefore = syncReads.length;
    const added = await service.addFromPalette(dir, PERSON);
    await service.settled();
    expect(added).toMatchObject({
      checkpointId: nth(dir, 'CKP-001'),
      name: 'Sent to co-authors',
      note: 'Round one',
    });
    expect(vscodeState.inputBoxes.map((box) => box.title)).toEqual([
      'PalimTeX: Add Checkpoint',
      'PalimTeX: Add Checkpoint',
    ]);
    expect(listCheckpoints(dir)[0]!.documents.map((doc) => [doc.rootTex, doc.pdf])).toEqual([
      [MAIN, 'ready'],
      [SUPP, 'ready'],
    ]);
    expect(runs).toHaveLength(2);
    expect(vscodeState.infos[0]).toBe(
      `PalimTeX saved the checkpoint “Sent to co-authors”: the text and figures of src/article.tex and src/supplement.tex. Their PDFs are being built.`,
    );
    // Every project file was read without blocking the extension host (KF D4).
    expect(projectFilesReadSync(dir, readsBefore)).toEqual([]);
    const { actor } = readEvents(dir).events.find((e) => e.type === 'checkpoint.created')!;
    expect(withoutComputer(actor)).toEqual(PERSON);
  });

  it('a name already used is refused in the box; Escape saves nothing', async () => {
    const dir = twoDocProject();
    const service = new CheckpointService({ runApart: fakeRunApart(dir, []) });
    addCheckpoint(dir, PERSON, { name: 'Submitted' });
    vscodeState.inputAnswers.push('Submitted');
    expect(await service.addFromPalette(dir, PERSON)).toBeUndefined();
    expect(vscodeState.inputBoxes[0]!.problem).toBe(
      `The checkpoint ${nth(dir, 'CKP-001')} is already named "Submitted".`,
    );
    vscodeState.inputAnswers.push('Revised', undefined);
    expect(await service.addFromPalette(dir, PERSON)).toBeUndefined();
    expect(listCheckpoints(dir).map((cp) => cp.name)).toEqual(['Submitted']);
  });
});

describe('Save as checkpoint from History (decision 3)', () => {
  it("saves that build's text and PDF under the name given, and pins it", async () => {
    const dir = twoDocProject();
    const runs: RenderPdfOptions[] = [];
    const service = new CheckpointService({ runApart: fakeRunApart(dir, runs) });
    const version = addCheckpoint(dir, PERSON, { name: 'Source of a build' }).documents[1]!;
    const build = await fakeRunApart(dir, [])(dir, {
      rootTex: SUPP,
      fromVersion: { snapshotId: version.snapshotId },
    });
    vscodeState.inputAnswers.push('As built on Monday');
    const saved = await service.saveBuild(dir, PERSON, build.buildId!);
    expect(saved).toMatchObject({
      name: 'As built on Monday',
      fromBuildId: build.buildId,
      documents: [{ rootTex: SUPP, buildId: build.buildId, pdf: 'ready' }],
    });
    expect(vscodeState.inputBoxes[0]!.value).toMatch(/^As built /);
    expect(readCurrentState(dir).pdfBuilds.get(build.buildId!)!.pinned).toBe(true);
    expect(runs).toEqual([]);
    expect(vscodeState.infos.at(-1)).toBe(
      `PalimTeX saved ${asShown(dir, build.buildId!)} as the checkpoint “As built on Monday” and pinned it.`,
    );
  });
});
