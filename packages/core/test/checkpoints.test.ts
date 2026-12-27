import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CheckpointError,
  TextVersionError,
  addCheckpoint,
  attachCheckpointPdfs,
  buildCheckpointPdfs,
  captureSourceSnapshot,
  checkpointDocuments,
  checkpointFromBuild,
  cleanupPdfArchive,
  computeSourceSnapshotIdentity,
  createCheckpoint,
  deleteCheckpoint,
  describeAutomaticCheckpoint,
  ensureProjectIdentity,
  getSourceSnapshot,
  initProject,
  keepCheckpoint,
  documentsOfFile,
  keepFileText,
  listCheckpoints,
  listDailyTextVersions,
  listTextVersions,
  pendingCheckpointPdfs,
  planPdfArchiveCleanup,
  publishPdfBuild,
  readCurrentState,
  readEvents,
  readSnapshotFile,
  readSnapshotSource,
  recordCheckpointPdf,
  recordDailyTextVersions,
  renameCheckpoint,
  renderPdf,
  resolveTextVersion,
  restoreSnapshotFiles,
  setPdfBuildPinned,
  setProjectRoots,
  takeAutomaticCheckpoint,
  textChangedSince,
  toPosix,
  updateCheckpointSettings,
  updatePdfArchiveSettings,
  type PdfBuildRecord,
  type PdfBuildType,
  type RenderPdfOptions,
  type RenderPdfResult,
} from '@palimtex/core';
import { withoutComputer } from '../src/events/names.js';
import { damageLine, ownFile } from './support/history.js';
import { plain, plainIds } from './support/numbers.js';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const PERSON = { kind: 'human' as const, name: 'reviewer' };
const AGENT = { kind: 'agent' as const, name: 'helper-agent' };
const SYSTEM = { kind: 'system' as const, name: 'checkpoints-test' };
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const tempDirs: string[] = [];

/** A local time on day `day` of November 2026 (daily versions follow the local calendar). */
const onDay = (day: number, hour = 10) => new Date(2026, 10, day, hour, 0, 0);

function twoDocProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-checkpoints-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [
    { path: MAIN, role: 'main' },
    { path: SUPP, role: 'supplement' },
  ]);
  return dir;
}

function basicProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-checkpoints-'));
  tempDirs.push(dir);
  fs.cpSync(path.join(path.dirname(FIXTURE), 'basic-paper'), dir, { recursive: true });
  initProject(dir, { rootTex: 'main.tex' });
  return dir;
}

const supplementFile = (dir: string) => path.join(dir, 'src', 'supplement.tex');
const appendToSupplement = (dir: string, text: string) =>
  fs.writeFileSync(
    supplementFile(dir),
    fs
      .readFileSync(supplementFile(dir), 'utf8')
      .replace('\\end{document}', `${text}\n\\end{document}`),
  );

let builds = 0;
/** A recorded build of `rootTex` as its files are now (a stand-in PDF; no TeX run). */
function publishBuild(
  dir: string,
  rootTex: string,
  buildType: PdfBuildType = 'canonical',
  extra: { rebuiltFrom?: { snapshotId: string; date?: string }; publishedAt?: string } = {},
): PdfBuildRecord {
  builds += 1;
  const compileRoot = path.join(dir, path.dirname(rootTex));
  const snapshot = captureSourceSnapshot(dir, { compileRoot, rootTex: path.basename(rootTex) });
  const pdfPath = path.join(dir, 'compiled', `build-${builds}.pdf`);
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% build ${builds}\ntrailer\n<<>>\n%%EOF\n`);
  return publishPdfBuild(dir, SYSTEM, {
    rootTex: path.basename(rootTex),
    buildType,
    compiledAt: new Date().toISOString(),
    publishedAt: extra.publishedAt ?? new Date(Date.now() + builds).toISOString(),
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
    compileRootRelPath: path.dirname(rootTex),
    sourceInventoryRootTex: snapshot.inventory.rootTex,
    sourceInputs: snapshot.inventory.inputs,
    pdfPath,
    ...(extra.rebuiltFrom ? { rebuiltFrom: extra.rebuiltFrom } : {}),
  });
}

/** A render result with only what the checkpoint pipeline reads. */
const result = (fields: Partial<RenderPdfResult>) => fields as RenderPdfResult;

const reasonsOf = (dir: string, buildId: string) =>
  planPdfArchiveCleanup(dir).builds.find((item) => item.buildId === buildId)!.reasons;

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('checkpoints are event-logged (text versions A2, decision 1)', () => {
  it('saves the text and figures of every document under one number, then the next', () => {
    const dir = twoDocProject();
    const first = addCheckpoint(dir, PERSON, {
      name: 'Before the second round',
      note: 'As sent to the co-authors',
      now: onDay(20),
    });
    expect(plainIds(first)).toMatchObject({
      checkpointId: 'CKP-001',
      name: 'Before the second round',
      note: 'As sent to the co-authors',
      kind: 'manual',
      author: 'reviewer',
      createdAt: onDay(20).toISOString(),
    });
    expect(first.documents.map((doc) => [doc.rootTex, doc.pdf])).toEqual([
      [MAIN, 'pending'],
      [SUPP, 'pending'],
    ]);
    const supp = first.documents.find((doc) => doc.rootTex === SUPP)!;
    expect(readSnapshotSource(dir, supp.snapshotId, 'supplement.tex')).toBe(
      fs.readFileSync(supplementFile(dir), 'utf8'),
    );
    // Figures are part of the version.
    expect(getSourceSnapshot(dir, supp.snapshotId)?.binaryFiles?.map((f) => f.relPath)).toEqual([
      'figures/supp/curve_a.png',
      'figures/supp/curve_b.png',
    ]);

    const created = readEvents(dir).events.filter((event) => event.type === 'checkpoint.created');
    expect(created).toHaveLength(1);
    expect(withoutComputer(created[0]!.actor)).toEqual(PERSON);

    appendToSupplement(dir, 'A later sentence.');
    const second = addCheckpoint(dir, AGENT, { name: 'After edits' });
    expect(plainIds(second)).toMatchObject({ checkpointId: 'CKP-002', author: 'helper-agent' });
    const newSupp = second.documents.find((doc) => doc.rootTex === SUPP)!;
    expect(newSupp.snapshotId).not.toBe(supp.snapshotId);
    expect(listCheckpoints(dir).map((cp) => plain(cp.checkpointId))).toEqual([
      'CKP-002',
      'CKP-001',
    ]);
    expect(listCheckpoints(dir, { rootTex: SUPP })).toHaveLength(2);
  });

  it('refuses an empty name, a name already used, and names that read as a day or an ID', () => {
    const dir = twoDocProject();
    addCheckpoint(dir, PERSON, { name: 'Submitted' });
    for (const [name, code] of [
      ['   ', 'CHECKPOINT_NAME_REQUIRED'],
      [' Submitted ', 'CHECKPOINT_NAME_TAKEN'],
      ['2026-11-20', 'CHECKPOINT_NAME_INVALID'],
      ['CKP-004', 'CHECKPOINT_NAME_INVALID'],
      ['CKP-k7qm-004', 'CHECKPOINT_NAME_INVALID'],
      [`SRC-${'a'.repeat(12)}`, 'CHECKPOINT_NAME_INVALID'],
    ]) {
      expect(() => addCheckpoint(dir, PERSON, { name: name! }), name).toThrow(
        expect.objectContaining({ code }),
      );
    }
    expect(listCheckpoints(dir)).toHaveLength(1);
  });

  it('rename, Keep and delete are for people only; an agent may add one', () => {
    const dir = twoDocProject();
    const added = addCheckpoint(dir, AGENT, { name: 'Agent checkpoint' });
    for (const attempt of [
      () => renameCheckpoint(dir, AGENT, added.checkpointId, 'Renamed by an agent'),
      () => keepCheckpoint(dir, AGENT, added.checkpointId),
      () => deleteCheckpoint(dir, AGENT, added.checkpointId),
      () => deleteCheckpoint(dir, SYSTEM, added.checkpointId),
    ]) {
      expect(attempt).toThrow(CheckpointError);
      expect(attempt).toThrow(expect.objectContaining({ code: 'CHECKPOINT_HUMAN_ONLY' }));
    }
    expect(listCheckpoints(dir).map((cp) => cp.name)).toEqual(['Agent checkpoint']);

    expect(renameCheckpoint(dir, PERSON, 'Agent checkpoint', 'Checked by me').name).toBe(
      'Checked by me',
    );
    deleteCheckpoint(dir, PERSON, added.checkpointId);
    expect(listCheckpoints(dir)).toEqual([]);
    expect(() => deleteCheckpoint(dir, PERSON, added.checkpointId)).toThrow(
      expect.objectContaining({ code: 'CHECKPOINT_NOT_FOUND' }),
    );
    expect(readEvents(dir).events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['checkpoint.renamed', 'checkpoint.deleted']),
    );
  });
});

describe("each checkpoint keeps every document's Original PDF (decision 2)", () => {
  it("reuses a kept Original build of exactly that text, and builds none it can't reuse", () => {
    const dir = twoDocProject();
    // A style file the supplement never loads: a version stores every local style file, a
    // build only what TeX and BibTeX read.
    fs.writeFileSync(path.join(dir, 'src', 'unused-macros.sty'), '\\ProvidesPackage{unused}\n');
    const rendered = renderPdf(dir, { mode: 'canonical', rootTex: SUPP });
    expect(rendered.ok).toBe(true);
    const suppBuild = readCurrentState(dir).pdfBuilds.get(rendered.buildId!)!;
    publishBuild(dir, SUPP, 'proposed');
    const checkpoint = addCheckpoint(dir, PERSON, { name: 'Reuse' });
    const supp = checkpoint.documents.find((doc) => doc.rootTex === SUPP)!;
    expect(supp).toMatchObject({ buildId: suppBuild.buildId, pdf: 'ready' });
    // The build's snapshot is not the version's (builds record what they read), yet it matches.
    expect(suppBuild.sourceSnapshotId).not.toBe(supp.snapshotId);
    expect(checkpoint.documents.find((doc) => doc.rootTex === MAIN)!.pdf).toBe('pending');
    expect(pendingCheckpointPdfs(dir)).toEqual([
      expect.objectContaining({ checkpointId: checkpoint.checkpointId, rootTex: MAIN }),
    ]);

    // Changed text: the old build is not this version's PDF.
    appendToSupplement(dir, 'Changed after the build.');
    const later = addCheckpoint(dir, PERSON, { name: 'Changed' });
    expect(later.documents.find((doc) => doc.rootTex === SUPP)!.pdf).toBe('pending');
  }, 120_000);

  it('records a PDF built for it, or why it could not be built, and attaches a later rebuild', () => {
    const dir = twoDocProject();
    const checkpoint = addCheckpoint(dir, PERSON, { name: 'Pending' });
    const [mainPending, suppPending] = pendingCheckpointPdfs(dir);
    expect([mainPending!.rootTex, suppPending!.rootTex]).toEqual([MAIN, SUPP]);

    const rebuilt = publishBuild(dir, SUPP, 'canonical', {
      rebuiltFrom: { snapshotId: suppPending!.snapshotId },
    });
    recordCheckpointPdf(dir, SYSTEM, {
      checkpointId: checkpoint.checkpointId,
      rootTex: SUPP,
      buildId: rebuilt.buildId,
    });
    recordCheckpointPdf(dir, SYSTEM, {
      checkpointId: checkpoint.checkpointId,
      rootTex: MAIN,
      error: 'compilation failed (exit 12)',
    });
    let docs = listCheckpoints(dir)[0]!.documents;
    expect(docs.map((doc) => [doc.rootTex, doc.pdf])).toEqual([
      [MAIN, 'failed'],
      [SUPP, 'ready'],
    ]);
    expect(docs[0]!.pdfError).toBe('compilation failed (exit 12)');
    // A failed PDF is not tried again by itself...
    expect(pendingCheckpointPdfs(dir)).toEqual([]);
    // ...but a rebuild of that version (History, render --from-version) fills it, recognised by
    // what it was rebuilt from even when the project's files have changed since.
    fs.appendFileSync(path.join(dir, 'src', 'sections', 'approach.tex'), '\nEdited since.\n');
    const mainRebuild = publishBuild(dir, MAIN, 'canonical', {
      rebuiltFrom: { snapshotId: mainPending!.snapshotId },
    });
    expect(attachCheckpointPdfs(dir, SYSTEM)).toEqual([
      {
        checkpointId: listCheckpoints(dir)[0]!.checkpointId,
        rootTex: MAIN,
        buildId: mainRebuild.buildId,
      },
    ]);
    docs = listCheckpoints(dir)[0]!.documents;
    expect(docs.map((doc) => doc.pdf)).toEqual(['ready', 'ready']);
    expect(attachCheckpointPdfs(dir, SYSTEM)).toEqual([]);
  });

  it('protects its PDFs and snapshots from every cleanup, forced too, until it is deleted', () => {
    const dir = twoDocProject();
    updatePdfArchiveSettings(dir, { recentBuilds: 0, dailyTextVersionDays: 0 });
    const old = publishBuild(dir, SUPP, 'canonical', { publishedAt: '2026-11-01T09:00:00.000Z' });
    const checkpoint = addCheckpoint(dir, PERSON, { name: 'Protected' });
    const supp = checkpoint.documents.find((doc) => doc.rootTex === SUPP)!;
    expect(supp.buildId).toBe(old.buildId);
    const mainSnapshot = checkpoint.documents.find((doc) => doc.rootTex === MAIN)!.snapshotId;
    appendToSupplement(dir, 'Newer text.');
    const newer = publishBuild(dir, SUPP);

    expect(reasonsOf(dir, old.buildId)).toEqual([
      { kind: 'checkpoint', relationshipId: checkpoint.checkpointId },
    ]);
    const forced = cleanupPdfArchive(dir, PERSON, { forceBuildIds: [old.buildId] });
    expect(forced.removedBuildIds).toEqual([]);
    expect(forced.skippedBuilds.map((item) => item.buildId)).toEqual([old.buildId]);
    expect(readCurrentState(dir).pdfBuilds.get(old.buildId)!.artifactLifecycle).toBe('retained');
    // The main text's snapshot is used by no build and no daily version: only the checkpoint.
    expect(getSourceSnapshot(dir, mainSnapshot)).not.toBeNull();
    expect(getSourceSnapshot(dir, supp.snapshotId)).not.toBeNull();

    deleteCheckpoint(dir, PERSON, 'Protected');
    expect(reasonsOf(dir, old.buildId)).toEqual([]);
    const cleaned = cleanupPdfArchive(dir, PERSON);
    expect(cleaned.removedBuildIds).toEqual([old.buildId]);
    expect(getSourceSnapshot(dir, mainSnapshot)).toBeNull();
    expect(readCurrentState(dir).pdfBuilds.get(newer.buildId)!.artifactLifecycle).toBe('retained');
  });
});

describe('a checkpoint from a past build (decision 3)', () => {
  it("uses that build's snapshot and PDF and pins it; deleting the checkpoint unpins it", () => {
    const dir = twoDocProject();
    const build = publishBuild(dir, SUPP);
    appendToSupplement(dir, 'Written after that build.');
    const checkpoint = checkpointFromBuild(dir, PERSON, {
      buildId: build.buildId,
      name: 'As built on Monday',
    });
    expect(checkpoint).toMatchObject({ fromBuildId: build.buildId, kind: 'manual' });
    expect(checkpoint.documents).toEqual([
      expect.objectContaining({
        rootTex: SUPP,
        snapshotId: build.sourceSnapshotId,
        buildId: build.buildId,
        pdf: 'ready',
      }),
    ]);
    expect(readCurrentState(dir).pdfBuilds.get(build.buildId)!.pinned).toBe(true);
    expect(reasonsOf(dir, build.buildId).map((reason) => reason.kind)).toEqual(
      expect.arrayContaining(['pinned', 'checkpoint']),
    );
    deleteCheckpoint(dir, PERSON, checkpoint.checkpointId);
    expect(readCurrentState(dir).pdfBuilds.get(build.buildId)!.pinned).toBe(false);
  });

  it('keeps a pin the person set, and refuses Proposed and Redline builds', () => {
    const dir = twoDocProject();
    const build = publishBuild(dir, SUPP);
    const proposed = publishBuild(dir, SUPP, 'proposed');
    expect(() =>
      checkpointFromBuild(dir, PERSON, { buildId: proposed.buildId, name: 'Proposed' }),
    ).toThrow(expect.objectContaining({ code: 'CHECKPOINT_BUILD_NOT_ORIGINAL' }));
    expect(() => checkpointFromBuild(dir, PERSON, { buildId: 'BLD-999999', name: 'None' })).toThrow(
      expect.objectContaining({ code: 'CHECKPOINT_BUILD_NOT_FOUND' }),
    );
    // Pinned by the person before: the checkpoint leaves the pin as it found it.
    const state = readCurrentState(dir);
    expect(state.pdfBuilds.get(build.buildId)!.pinned).toBe(false);
    const pinned = publishBuild(dir, MAIN);
    setPdfBuildPinned(dir, PERSON, pinned.buildId, true);
    const checkpoint = checkpointFromBuild(dir, PERSON, { buildId: pinned.buildId, name: 'Mine' });
    deleteCheckpoint(dir, PERSON, checkpoint.checkpointId);
    expect(readCurrentState(dir).pdfBuilds.get(pinned.buildId)!.pinned).toBe(true);
  });
});

describe('the automatic return checkpoint (decision 4)', () => {
  it('promotes the text as left into an automatic checkpoint after N days away, once', () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { now: onDay(10) });
    const [mainLeft] = listDailyTextVersions(dir, MAIN);
    const [suppLeft] = listDailyTextVersions(dir, SUPP);
    // Six days later: not yet an absence (default 7 days).
    expect(takeAutomaticCheckpoint(dir, { now: onDay(16, 23) })).toBeNull();

    const taken = takeAutomaticCheckpoint(dir, { now: onDay(21, 8) })!;
    expect(taken.pruned).toEqual([]);
    expect(plainIds(taken.checkpoint)).toMatchObject({
      checkpointId: 'CKP-001',
      kind: 'automatic',
      name: 'Automatic: as left on 2026-11-10 (back after 11 days)',
      absence: { leftOn: '2026-11-10', daysAway: 11, leftAt: mainLeft!.savedAt },
    });
    expect(taken.checkpoint.documents.map((doc) => [doc.rootTex, doc.snapshotId])).toEqual([
      [MAIN, mainLeft!.snapshotId],
      [SUPP, suppLeft!.snapshotId],
    ]);
    const created = readEvents(dir).events.filter((e) => e.type === 'checkpoint.created');
    expect(created.map((event) => event.actor.kind)).toEqual(['system']);
    expect(created[0]!.at).toBe(onDay(21, 8).toISOString());

    // The same absence never gives a second one: not on the next touch, not after deleting it.
    expect(takeAutomaticCheckpoint(dir, { now: onDay(21, 9) })).toBeNull();
    deleteCheckpoint(dir, PERSON, taken.checkpoint.checkpointId);
    expect(takeAutomaticCheckpoint(dir, { now: onDay(28) })).toBeNull();
    expect(readEvents(dir).events.filter((e) => e.type === 'checkpoint.created')).toHaveLength(1);
  });

  it('follows the setting (0 is off) and skips a version a checkpoint already holds', () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { now: onDay(1) });
    updateCheckpointSettings(dir, { automaticAfterDays: 0 });
    expect(takeAutomaticCheckpoint(dir, { now: onDay(25) })).toBeNull();
    updateCheckpointSettings(dir, { automaticAfterDays: 30 });
    expect(takeAutomaticCheckpoint(dir, { now: onDay(25) })).toBeNull();
    expect(ensureProjectIdentity(dir).checkpoints).toEqual({
      automaticAfterDays: 30,
      automaticKept: 3,
    });
    expect(() => updateCheckpointSettings(dir, { automaticAfterDays: -1 })).toThrow(
      /automaticAfterDays must be a whole number, 0 or more/,
    );
    expect(() => updateCheckpointSettings(dir, { automaticKept: 0 })).toThrow(
      /automaticKept must be a whole number, 1 or more/,
    );

    updateCheckpointSettings(dir, { automaticAfterDays: 7 });
    // The person saved exactly that text as a checkpoint before leaving.
    createCheckpoint(dir, PERSON, {
      name: 'Before the break',
      documents: listDailyTextVersions(dir).map(({ rootTex, snapshotId }) => ({
        rootTex,
        snapshotId,
      })),
    });
    expect(takeAutomaticCheckpoint(dir, { now: onDay(25) })).toBeNull();
    expect(listCheckpoints(dir).map((cp) => cp.name)).toEqual(['Before the break']);
  });

  it('is never taken in a folder that is not set up for PalimTeX, and writes nothing there', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-checkpoints-bare-'));
    tempDirs.push(dir);
    fs.cpSync(FIXTURE, dir, { recursive: true });
    expect(takeAutomaticCheckpoint(dir, { now: onDay(25) })).toBeNull();
    expect(fs.existsSync(path.join(dir, 'palimtex'))).toBe(false);

    // Text versions left behind without a project config (e.g. a config deleted by hand).
    const other = twoDocProject();
    recordDailyTextVersions(other, { now: onDay(1) });
    fs.rmSync(path.join(other, 'palimtex', 'config.json'));
    expect(takeAutomaticCheckpoint(other, { now: onDay(25) })).toBeNull();
    expect(fs.existsSync(path.join(other, 'palimtex', 'config.json'))).toBe(false);
    expect(readEvents(other).events.some((e) => e.type.startsWith('checkpoint.'))).toBe(false);
  });

  it('writes nothing at all when there is no absence (activation stays read-only, Q7)', () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { now: onDay(10) });
    // A project set up before checkpoints existed: its config has no `checkpoints` section.
    const configPath = path.join(dir, 'palimtex', 'config.json');
    const older = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    delete older.checkpoints;
    fs.writeFileSync(configPath, `${JSON.stringify(older, null, 2)}\n`);
    const listing = () =>
      fs
        .readdirSync(path.join(dir, 'palimtex'), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const file = path.join(entry.parentPath, entry.name);
          return `${path.relative(dir, file)}:${fs.statSync(file).mtimeMs}:${fs.statSync(file).size}`;
        })
        .sort();
    const before = listing();
    expect(takeAutomaticCheckpoint(dir, { now: onDay(12) })).toBeNull();
    expect(listing()).toEqual(before);
  });

  it('says whether the text changed since it was left (edited outside PalimTeX)', () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { now: onDay(1) });
    const { checkpoint } = takeAutomaticCheckpoint(dir, { now: onDay(12) })!;
    expect(textChangedSince(dir, checkpoint.documents)).toBe(false);
    expect(describeAutomaticCheckpoint(checkpoint, false)).toBe(
      'PalimTeX saved your text as you left it on 2026-11-01 as the checkpoint “Automatic: as left on 2026-11-01 (back after 11 days)”.',
    );
    appendToSupplement(dir, 'Edited in another editor while PalimTeX was away.');
    expect(textChangedSince(dir, checkpoint.documents)).toBe(true);
    expect(describeAutomaticCheckpoint(checkpoint, true)).toMatch(
      /as the checkpoint “Automatic: as left on 2026-11-01 \(back after 11 days\)”\. The text has changed since then \(edited outside PalimTeX\)\.$/,
    );
  });

  it('reuses a matching kept build for its PDF, else leaves the PDF pending', () => {
    const dir = twoDocProject();
    recordDailyTextVersions(dir, { now: onDay(1) });
    const suppBuild = publishBuild(dir, SUPP);
    const { checkpoint } = takeAutomaticCheckpoint(dir, { now: onDay(12) })!;
    expect(checkpoint.documents.map((doc) => [doc.rootTex, doc.buildId, doc.pdf])).toEqual([
      [MAIN, undefined, 'pending'],
      [SUPP, suppBuild.buildId, 'ready'],
    ]);
  });

  it('keeps the newest N automatic checkpoints; renamed or kept ones are the person’s and stay', () => {
    const dir = twoDocProject();
    updateCheckpointSettings(dir, { automaticKept: 2 });
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 1 });
    const absence = (leftOn: number, backOn: number, text: string) => {
      appendToSupplement(dir, text);
      recordDailyTextVersions(dir, { now: onDay(leftOn) });
      return takeAutomaticCheckpoint(dir, { now: onDay(backOn) })!;
    };
    const first = absence(1, 9, 'First stretch.');
    const second = absence(9, 17, 'Second stretch.');
    expect(second.pruned).toEqual([]);
    const third = absence(17, 25, 'Third stretch.');
    expect(third.pruned.map((cp) => cp.checkpointId)).toEqual([first.checkpoint.checkpointId]);
    expect(listCheckpoints(dir).map((cp) => plain(cp.checkpointId))).toEqual([
      'CKP-003',
      'CKP-002',
    ]);
    const prunedEvent = readEvents(dir).events.find((e) => e.type === 'checkpoint.deleted')!;
    expect(plainIds(prunedEvent.payload)).toMatchObject({
      checkpointId: 'CKP-001',
      reason: 'pruned',
    });

    // Kept by the person: manual now, never pruned, and not counted against the cap.
    keepCheckpoint(dir, PERSON, second.checkpoint.checkpointId);
    renameCheckpoint(dir, PERSON, third.checkpoint.checkpointId, 'Back from the conference');
    const fourth = absence(25, 33, 'Fourth stretch.');
    const fifth = absence(33, 41, 'Fifth stretch.');
    const sixth = absence(41, 49, 'Sixth stretch.');
    expect([fourth, fifth].map((taken) => taken.pruned)).toEqual([[], []]);
    expect(sixth.pruned.map((cp) => cp.checkpointId)).toEqual([fourth.checkpoint.checkpointId]);
    expect(listCheckpoints(dir).map((cp) => [plain(cp.checkpointId), cp.kind])).toEqual([
      ['CKP-006', 'automatic'],
      ['CKP-005', 'automatic'],
      ['CKP-003', 'manual'],
      ['CKP-002', 'manual'],
    ]);
  });

  it('KF-D154 v17: none goes for the cap while a line of the history cannot be read', () => {
    const dir = twoDocProject();
    updateCheckpointSettings(dir, { automaticKept: 1 });
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 1 });
    recordDailyTextVersions(dir, { now: onDay(1) });
    const first = takeAutomaticCheckpoint(dir, { now: onDay(9) })!.checkpoint;
    // On that line the person kept the first one for good.
    keepCheckpoint(dir, PERSON, first.checkpointId);
    damageLine(ownFile(dir), -1);
    appendToSupplement(dir, 'Later work.');
    recordDailyTextVersions(dir, { now: onDay(9, 12) });
    expect(takeAutomaticCheckpoint(dir, { now: onDay(20) })!.pruned).toEqual([]);
    expect(listCheckpoints(dir)).toHaveLength(2);
  });

  it("a pruned checkpoint's snapshots go only when nothing else uses them", () => {
    const dir = twoDocProject();
    updateCheckpointSettings(dir, { automaticKept: 1 });
    updatePdfArchiveSettings(dir, { dailyTextVersionDays: 1 });
    recordDailyTextVersions(dir, { now: onDay(1) });
    const first = takeAutomaticCheckpoint(dir, { now: onDay(9) })!.checkpoint;
    const firstMain = first.documents.find((doc) => doc.rootTex === MAIN)!.snapshotId;
    const firstSupp = first.documents.find((doc) => doc.rootTex === SUPP)!.snapshotId;
    // The supplement as left that first time is also in a checkpoint of the person's.
    createCheckpoint(dir, PERSON, {
      name: 'Supplement as first left',
      documents: [{ rootTex: SUPP, snapshotId: firstSupp }],
    });
    fs.appendFileSync(path.join(dir, 'src', 'sections', 'approach.tex'), '\nLater work.\n');
    appendToSupplement(dir, 'Later work.');
    recordDailyTextVersions(dir, { now: onDay(9, 12) });
    const second = takeAutomaticCheckpoint(dir, { now: onDay(20) })!;
    expect(second.pruned.map((cp) => cp.checkpointId)).toEqual([first.checkpointId]);

    cleanupPdfArchive(dir, PERSON, { now: onDay(20).toISOString() });
    expect(getSourceSnapshot(dir, firstMain)).toBeNull();
    expect(getSourceSnapshot(dir, firstSupp)).not.toBeNull();
    for (const doc of second.checkpoint.documents) {
      expect(getSourceSnapshot(dir, doc.snapshotId)).not.toBeNull();
    }
  });
});

describe('checkpoints as stored versions (decision 5)', () => {
  it('resolveTextVersion takes a checkpoint ID or exact name, per document', () => {
    const dir = twoDocProject();
    const checkpoint = checkpointFromBuild(dir, PERSON, {
      buildId: publishBuild(dir, SUPP).buildId,
      name: 'Supplement only',
    });
    const both = addCheckpoint(dir, PERSON, { name: 'Both documents' });
    const suppOfBoth = both.documents.find((doc) => doc.rootTex === SUPP)!.snapshotId;
    expect(resolveTextVersion(dir, SUPP, 'Both documents')).toEqual({
      rootTex: SUPP,
      snapshotId: suppOfBoth,
      checkpoint: { checkpointId: both.checkpointId, name: 'Both documents' },
    });
    expect(resolveTextVersion(dir, SUPP, checkpoint.checkpointId)).toMatchObject({
      snapshotId: checkpoint.documents[0]!.snapshotId,
    });
    expect(() => resolveTextVersion(dir, MAIN, 'Supplement only')).toThrow(
      /Checkpoint CKP-[a-z0-9]{4}-001 \(Supplement only\) has no version of src\/article\.tex/,
    );
    deleteCheckpoint(dir, PERSON, 'Both documents');
    expect(() => resolveTextVersion(dir, SUPP, 'Both documents')).toThrow(TextVersionError);
    expect(() => resolveTextVersion(dir, SUPP, both.checkpointId)).toThrow(
      expect.objectContaining({ code: 'VERSION_NOT_FOUND' }),
    );
  });

  it('listTextVersions lists each document’s checkpoints with their PDFs', () => {
    const dir = twoDocProject();
    const build = publishBuild(dir, SUPP);
    const { checkpointId } = addCheckpoint(dir, PERSON, { name: 'Listed', note: 'A note' });
    const listing = listTextVersions(dir);
    const supp = listing.documents.find((doc) => doc.rootTex === SUPP)!;
    expect(supp.checkpoints).toEqual([
      expect.objectContaining({
        checkpointId,
        name: 'Listed',
        note: 'A note',
        kind: 'manual',
        buildId: build.buildId,
        pdf: 'ready',
        available: true,
        figures: 2,
      }),
    ]);
    const main = listing.documents.find((doc) => doc.rootTex === MAIN)!;
    expect(main.checkpoints).toEqual([expect.objectContaining({ pdf: 'pending' })]);
  });
});

describe('building the PDFs a checkpoint still needs (decisions 2 and 4)', () => {
  it('rebuilds each pending version once, records failures, and stops at Cancel', async () => {
    const dir = twoDocProject();
    const first = addCheckpoint(dir, PERSON, { name: 'First' });
    // A second checkpoint of the same text: one build serves both.
    const second = addCheckpoint(dir, PERSON, { name: 'Second' });
    const asked: Array<{ rootTex?: string; mode?: string; snapshotId?: string }> = [];
    const render = (options: RenderPdfOptions): RenderPdfResult => {
      asked.push({
        rootTex: options.rootTex,
        mode: options.mode,
        snapshotId: options.fromVersion?.snapshotId,
      });
      if (options.rootTex === MAIN) {
        return result({
          ok: false,
          exitCode: 12,
          warningsSummary: 'Undefined control sequence.\nl.4',
        });
      }
      const build = publishBuild(dir, SUPP, 'canonical', { rebuiltFrom: options.fromVersion! });
      return result({ ok: true, buildId: build.buildId, exitCode: 0 });
    };
    const outcomes = await buildCheckpointPdfs(dir, render);
    expect(asked).toEqual([
      { rootTex: MAIN, mode: 'canonical', snapshotId: first.documents[0]!.snapshotId },
      { rootTex: SUPP, mode: 'canonical', snapshotId: first.documents[1]!.snapshotId },
      { rootTex: MAIN, mode: 'canonical', snapshotId: second.documents[0]!.snapshotId },
    ]);
    expect(
      outcomes.map((item) => [plain(item.checkpointId), item.rootTex, item.error ?? 'built']),
    ).toEqual([
      ['CKP-001', MAIN, 'Undefined control sequence.'],
      ['CKP-001', SUPP, 'built'],
      ['CKP-002', MAIN, 'Undefined control sequence.'],
      ['CKP-002', SUPP, 'built'],
    ]);
    expect(listCheckpoints(dir).map((cp) => cp.documents.map((doc) => doc.pdf))).toEqual([
      ['failed', 'ready'],
      ['failed', 'ready'],
    ]);

    const third = addCheckpoint(dir, PERSON, { name: 'Third', now: onDay(30) });
    appendToSupplement(dir, 'Edited.');
    addCheckpoint(dir, PERSON, { name: 'Fourth' });
    const cancelled = await buildCheckpointPdfs(
      dir,
      () => result({ ok: false, cancelled: true, exitCode: 1 }),
      { checkpointId: third.checkpointId },
    );
    expect(cancelled).toEqual([expect.objectContaining({ rootTex: MAIN, cancelled: true })]);
    expect(pendingCheckpointPdfs(dir).map((job) => [job.name, job.rootTex])).toEqual([
      ['Third', MAIN],
      ['Fourth', MAIN],
      ['Fourth', SUPP],
    ]);
  });
});

describe('a text of one file that is about to be written over or dropped is kept', () => {
  const OTHER = Buffer.from('\uFEFFAnother program’s words, é.\r\n');
  const NAME = 'kept text';
  const introduction = (dir: string) => path.join(dir, 'src', 'sections', 'introduction.tex');

  it('as a version of the documents the file is in, found by name and given back byte for byte', async () => {
    const dir = twoDocProject();
    const before = fs.readFileSync(introduction(dir));
    const kept = await keepFileText(dir, SYSTEM, {
      file: introduction(dir),
      data: OTHER,
      name: NAME,
    });
    // Its PDF was never tried, so it is none that could not be built.
    expect([kept!.keptFile, kept!.documents.map(({ rootTex, pdf }) => [rootTex, pdf])]).toEqual([
      'src/sections/introduction.tex',
      [[MAIN, 'none']],
    ]);
    // The files are as they were; only the version has the text.
    expect(fs.readFileSync(introduction(dir))).toEqual(before);
    const { snapshotId } = resolveTextVersion(dir, MAIN, NAME);
    const back = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-checkpoints-'));
    tempDirs.push(back);
    const { unreadable } = restoreSnapshotFiles(dir, snapshotId, back);
    expect(unreadable).toEqual([]);
    expect(fs.readFileSync(path.join(back, 'sections', 'introduction.tex'))).toEqual(OTHER);
    expect(fs.readFileSync(path.join(back, 'article.tex'))).toEqual(
      fs.readFileSync(path.join(dir, MAIN)),
    );
    // No PDF is made of it by itself, and a cleanup leaves it.
    expect(pendingCheckpointPdfs(dir)).toEqual([]);
    cleanupPdfArchive(dir, SYSTEM, { now: new Date(Date.now() + 90 * 86_400_000).toISOString() });
    expect(readSnapshotFile(dir, snapshotId, 'sections/introduction.tex')).toEqual(OTHER);
  });

  it('not of a file in no document, nor beside files that cannot be read now: nobody would find it', async () => {
    const dir = twoDocProject();
    const keep = (file: string) =>
      keepFileText(dir, SYSTEM, { file: path.join(dir, file), data: OTHER, name: NAME });
    const documents = (file: string) => documentsOfFile(dir, path.join(dir, file));
    fs.writeFileSync(path.join(dir, 'notes.md'), 'A note.\n');
    expect([await documents('notes.md'), await keep('notes.md')]).toEqual([[], undefined]);
    // Of a file two documents have, each has a version with the text.
    const refs = 'src/refs.bib';
    const both = await documents(refs);
    expect(both).toContain(MAIN);
    expect((await keep(refs))!.documents.map(({ rootTex }) => rootTex)).toEqual(both);
    const inMain = 'src/sections/introduction.tex';
    expect(await documents(inMain)).toEqual([MAIN]);
    fs.rmSync(path.join(dir, MAIN));
    fs.symlinkSync('/nowhere/article.tex', path.join(dir, MAIN));
    expect([await documents(inMain), await keep(inMain)]).toEqual([[], undefined]);
    // What is not in the project is refused, and nothing is kept.
    await expect(
      keepFileText(dir, SYSTEM, { file: '/elsewhere/a.tex', data: OTHER, name: 'x' }),
    ).rejects.toThrow('not in the project');
    expect(listCheckpoints(dir)).toHaveLength(1);
  });

  it('in the documents whose versions hold it, as the versions themselves say, told without a look at a figure', async () => {
    for (const make of [twoDocProject, basicProject]) {
      const dir = make();
      const files = fs
        .readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .map(toPosix)
        .filter((file) => !file.startsWith('palimtex/') && path.extname(file) !== '');
      const holding = new Map(files.map((file) => [file, [] as string[]]));
      for (const rootTex of checkpointDocuments(dir)) {
        const folder = path.posix.dirname(rootTex);
        const { inventory } = computeSourceSnapshotIdentity(dir, {
          compileRoot: path.join(dir, folder),
          rootTex: path.posix.basename(rootTex),
        });
        // A figure is no text anybody changes here; all others are.
        for (const { logicalPath, kind } of inventory.inputs)
          if (kind === 'navigable')
            holding.get(path.posix.join(folder, logicalPath))?.push(rootTex);
      }
      expect([...holding.values()].flat().length).toBeGreaterThan(5);
      const looks = vi.spyOn(fs.promises, 'stat');
      for (const [file, documents] of holding)
        expect([file, await documentsOfFile(dir, path.join(dir, file))]).toEqual([file, documents]);
      const looked = looks.mock.calls.map(([file]) => path.extname(String(file)));
      expect([...new Set(looked)]).toEqual(['.tex']);
      looks.mockRestore();
    }
  });

  it('without a look at a figure, however large or slow they are; nothing is said of them', async () => {
    const dir = twoDocProject();
    addCheckpoint(dir, PERSON, { name: 'Before' });
    const { stat, readFile } = fs.promises;
    const never = (real: (file: string) => unknown) => (file: string) =>
      String(file).endsWith('.png') ? new Promise(() => {}) : real(file);
    const silent = [
      vi.spyOn(fs.promises, 'stat').mockImplementation(never(stat as never) as never),
      vi.spyOn(fs.promises, 'readFile').mockImplementation(never(readFile as never) as never),
    ];
    const kept = await keepFileText(dir, SYSTEM, {
      file: introduction(dir),
      data: OTHER,
      name: NAME,
      limitMs: 3000,
    });
    for (const spy of silent) spy.mockRestore();
    const { snapshotId } = kept!.documents[0]!;
    expect(readSnapshotFile(dir, snapshotId, 'sections/introduction.tex')).toEqual(OTHER);
    fs.appendFileSync(path.join(dir, 'src', 'figures', 'main', 'diagram.png'), 'redrawn');
    addCheckpoint(dir, PERSON, { name: 'After' });
    const [main] = listTextVersions(dir, { rootTex: MAIN }).documents;
    const changed = [{ path: 'figures/main/diagram.png', change: 'changed' }];
    expect(main!.checkpoints.map((row) => [row.name, row.figures, row.figuresChanged])).toEqual([
      ['After', 1, changed],
      [NAME, null, null],
      ['Before', 1, null],
    ]);
  });

  it('or it fails in the time given, and stores nothing after that', async () => {
    const dir = twoDocProject();
    const { stat } = fs.promises;
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const silent = vi.spyOn(fs.promises, 'stat').mockImplementation((async (file: string) => {
      if (String(file).endsWith('.bib')) await answered;
      return stat(file);
    }) as typeof stat);
    const keeping = keepFileText(dir, SYSTEM, {
      file: introduction(dir),
      data: OTHER,
      name: NAME,
      limitMs: 200,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    answer();
    await expect(keeping).rejects.toThrow('too long');
    expect(listCheckpoints(dir)).toEqual([]);
    silent.mockRestore();
  });
});
