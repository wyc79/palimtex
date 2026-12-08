import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AsyncProjectFileReader,
  acquireViewerLease,
  captureSourceSnapshot,
  cleanupPdfArchive,
  computeProposalFingerprint,
  ensureProjectIdentity,
  getPdfArchiveStats,
  getPdfBuildStatus,
  initProject,
  listPdfBuildSummaries,
  listPdfBuilds,
  localDateKey,
  makeOp,
  nextId,
  pdfBuildStreamKey,
  planPdfArchiveCleanup,
  renderPdf,
  proposeRevisions,
  publishPdfBuild,
  projectState,
  readPdfBuildPointer,
  readCurrentState,
  readEvents,
  readSnapshotSource,
  releaseViewerLease,
  recoverPdfPublications,
  renewViewerLease,
  restorePdfBuildArtifacts,
  setPdfBuildPinned,
  sha256,
  transact,
  updatePdfArchiveSettings,
  withEventLock,
  type EventActor,
  type PdfArchiveManifest,
  type PdfBuildRecord,
  type PdfBuildType,
} from '@palimtex/core';

const ACTOR: EventActor = { kind: 'system', name: 'archive-test' };
const PUBLISHED_AT = '2026-11-30T20:15:30.000Z';
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CORE_DIST = pathToFileURL(fileURLToPath(new URL('../dist/index.js', import.meta.url))).href;
const TSC_BIN = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeProject(): string {
  const root = makeTempDir('palimtex-archive-');
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nOriginal main.\n\\end{document}\n',
  );
  fs.writeFileSync(
    path.join(root, 'supplement.tex'),
    '\\documentclass{article}\n\\begin{document}\nSupplement.\n\\end{document}\n',
  );
  initProject(root, { rootTex: 'main.tex' });
  ensureProjectIdentity(root);
  return root;
}

function writeArtifacts(root: string, name: string, validPdf = true) {
  const dir = path.join(root, 'compiled', name);
  fs.mkdirSync(dir, { recursive: true });
  const pdfPath = path.join(dir, `${name}.pdf`);
  const synctexPath = path.join(dir, `${name}.synctex.gz`);
  fs.writeFileSync(
    pdfPath,
    validPdf ? '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n' : 'not a pdf\n',
  );
  fs.writeFileSync(synctexPath, `synctex:${name}\n`);
  return { pdfPath, synctexPath };
}

function publish(
  root: string,
  buildType: PdfBuildType,
  name: string,
  rootTex = 'main.tex',
  publishedAt = PUBLISHED_AT,
): PdfBuildRecord {
  const snapshot = captureSourceSnapshot(root, { rootTex });
  const artifacts = writeArtifacts(root, name);
  return publishPdfBuild(root, ACTOR, {
    rootTex,
    buildType,
    compiledAt: publishedAt,
    publishedAt,
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
    compileRootRelPath: '.',
    sourceInventoryRootTex: snapshot.inventory.rootTex,
    sourceInputs: snapshot.inventory.inputs,
    ...artifacts,
  });
}

function absoluteFromRel(root: string, relPath: string): string {
  return path.join(root, ...relPath.split('/'));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PDF archive retention, protection, and availability', () => {
  function addCommentRelationship(
    root: string,
    buildId: string,
    status: 'open' | 'resolved' | 'deleted',
    commentId: string,
  ): void {
    transact(root, { kind: 'human', name: 'reviewer' }, () => [
      {
        type: 'comment.created',
        payload: {
          comment: {
            commentId,
            annotationKind: 'comment',
            anchor: {
              anchorId: `ANC-${commentId.slice(1).padStart(4, '0')}`,
              kind: 'pdf_only',
              historical: {
                pdf: { buildId, page: 1, rects: [], selectedText: 'evidence' },
              },
              current: { status: 'pdf_only', confidence: 1 },
            },
            body: 'Historical PDF evidence',
            author: { kind: 'human', name: 'reviewer' },
            status,
            replies: [],
            linkedRevisionIds: [],
            conflictsWithCommentIds: [],
            createdAt: PUBLISHED_AT,
            updatedAt: PUBLISHED_AT,
          },
        },
        at: PUBLISHED_AT,
      },
    ]);
  }

  it('plans retention from authoritative pins, relationships, leases, and lifecycle state', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const builds = [
      publish(root, 'canonical', 'retain-pin', 'main.tex', '2026-11-24T12:00:00.000Z'),
      publish(root, 'canonical', 'retain-revision', 'main.tex', '2026-11-25T12:00:00.000Z'),
      publish(root, 'canonical', 'retain-comment', 'main.tex', '2026-11-26T12:00:00.000Z'),
      publish(root, 'canonical', 'retain-lease', 'main.tex', '2026-11-27T12:00:00.000Z'),
      publish(root, 'canonical', 'deleted-only', 'main.tex', '2026-11-28T12:00:00.000Z'),
      publish(root, 'canonical', 'latest', 'main.tex', '2026-11-29T12:00:00.000Z'),
    ];
    setPdfBuildPinned(root, ACTOR, builds[0]!.buildId, true);
    proposeRevisions(
      root,
      { kind: 'agent', name: 'reviewer' },
      {
        revisions: [
          {
            sourceOps: [],
            explanation: 'Uses archived visual evidence',
            retainedBuildIds: [builds[1]!.buildId],
          },
        ],
      },
    );
    addCommentRelationship(root, builds[2]!.buildId, 'resolved', 'C001');
    addCommentRelationship(root, builds[4]!.buildId, 'deleted', 'C002');
    const lease = acquireViewerLease(root, builds[3]!.buildId, {
      now: '2026-11-30T00:00:00.000Z',
      ttlMs: 10_000,
    });
    renewViewerLease(root, lease.leaseId, {
      now: '2026-11-30T00:00:05.000Z',
      ttlMs: 60_000,
    });
    acquireViewerLease(root, builds[4]!.buildId, {
      now: '2026-11-29T00:00:00.000Z',
      ttlMs: 60_000,
    });

    const plan = planPdfArchiveCleanup(root, { now: '2026-11-30T00:00:30.000Z' });
    expect(plan.eligibleBuilds.map((item) => item.buildId)).toEqual([builds[4]!.buildId]);
    expect(plan.builds.find((item) => item.buildId === builds[0]!.buildId)?.reasons).toContainEqual(
      expect.objectContaining({ kind: 'pinned' }),
    );
    expect(plan.builds.find((item) => item.buildId === builds[1]!.buildId)?.reasons).toContainEqual(
      expect.objectContaining({ kind: 'revision', relationshipId: 'REV-001' }),
    );
    expect(plan.builds.find((item) => item.buildId === builds[2]!.buildId)?.reasons).toContainEqual(
      expect.objectContaining({ kind: 'annotation', relationshipId: 'C001' }),
    );
    expect(plan.builds.find((item) => item.buildId === builds[3]!.buildId)?.reasons).toContainEqual(
      expect.objectContaining({ kind: 'viewer_lease' }),
    );
    expect(plan.builds.find((item) => item.buildId === builds[5]!.buildId)?.reasons).toContainEqual(
      expect.objectContaining({ kind: 'latest_stream' }),
    );
    transact(root, ACTOR, () => [
      {
        type: 'pdf.build_protection_released',
        payload: { ownerId: 'REV-001', buildId: builds[1]!.buildId },
      },
    ]);
    expect(releaseViewerLease(root, lease.leaseId)).toBe(true);
    expect(
      planPdfArchiveCleanup(root, { now: '2026-11-30T00:00:30.000Z' }).eligibleBuilds.map(
        (item) => item.buildId,
      ),
    ).toEqual([builds[1]!.buildId, builds[3]!.buildId, builds[4]!.buildId]);
  });

  it('reports current proposal matching independently from latest-stream state', () => {
    const root = makeProject();
    proposeRevisions(
      root,
      { kind: 'agent', name: 'reviewer' },
      {
        revisions: [{ sourceOps: [], explanation: 'Proposal A' }],
      },
    );
    const state = projectState(readEvents(root).events);
    const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const build = publishPdfBuild(root, ACTOR, {
      rootTex: 'main.tex',
      buildType: 'proposed',
      compiledAt: PUBLISHED_AT,
      publishedAt: PUBLISHED_AT,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: '.',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      proposalFingerprint: computeProposalFingerprint(state.revisions.values()),
      ...writeArtifacts(root, 'proposal-status'),
    });
    expect(getPdfBuildStatus(root, build.buildId)).toMatchObject({
      isLatestForStream: true,
      matchesCurrentSource: true,
      matchesCurrentProposal: true,
    });

    const sourcePath = path.join(root, 'main.tex');
    const sourceBefore = fs.readFileSync(sourcePath, 'utf8');
    fs.writeFileSync(sourcePath, `${sourceBefore}\nCanonical source changed.\n`);
    expect(getPdfBuildStatus(root, build.buildId)).toMatchObject({
      isLatestForStream: true,
      matchesCurrentSource: false,
      matchesCurrentProposal: true,
    });
    fs.writeFileSync(sourcePath, sourceBefore);

    proposeRevisions(
      root,
      { kind: 'agent', name: 'reviewer' },
      {
        revisions: [{ sourceOps: [], explanation: 'Proposal B' }],
      },
    );
    expect(getPdfBuildStatus(root, build.buildId)).toMatchObject({
      isLatestForStream: true,
      matchesCurrentSource: false,
      matchesCurrentProposal: false,
    });
  });

  it('checks a Proposed build against the suggestions without copying the project, also through a reader (KF D8)', async () => {
    const root = makeProject();
    const mainPath = path.join(root, 'main.tex');
    const original = fs.readFileSync(mainPath, 'utf8');
    const at = original.indexOf('Original main.');
    proposeRevisions(
      root,
      { kind: 'human', name: 'reviewer' },
      {
        revisions: [
          {
            sourceOps: [makeOp(original, 'main.tex', at, at + 8, 'Revised', 'replace')],
            explanation: 'Wording',
          },
        ],
      },
    );
    // What a Proposed build of this suggestion recorded: the text with it applied.
    fs.writeFileSync(mainPath, original.replace('Original main.', 'Revised main.'));
    const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    fs.writeFileSync(mainPath, original);
    const state = projectState(readEvents(root).events);
    const build = publishPdfBuild(root, ACTOR, {
      rootTex: 'main.tex',
      buildType: 'proposed',
      compiledAt: PUBLISHED_AT,
      publishedAt: PUBLISHED_AT,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: '.',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      proposalFingerprint: computeProposalFingerprint(state.revisions.values()),
      ...writeArtifacts(root, 'proposed-text'),
    });
    // A file in the project no copy can take (a pipe): the build never read it.
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    const throughReader = () =>
      new AsyncProjectFileReader(root, 2000).run((readFile) =>
        getPdfBuildStatus(root, build.buildId, { readFile }),
      );
    expect(getPdfBuildStatus(root, build.buildId).matchesCurrentSource).toBe(true);
    expect((await throughReader()).matchesCurrentSource).toBe(true);

    fs.writeFileSync(mainPath, `${original}\nCanonical source changed.\n`);
    expect(getPdfBuildStatus(root, build.buildId).matchesCurrentSource).toBe(false);
    expect((await throughReader()).matchesCurrentSource).toBe(false);
  });

  it('tracks recorder-specific binary inputs per build, each snapshot keeping its own figures', () => {
    const root = makeProject();
    const firstImage = path.join(root, 'first.png');
    const secondImage = path.join(root, 'second.png');
    fs.writeFileSync(firstImage, 'first-image-v1');
    fs.writeFileSync(secondImage, 'second-image-v1');
    const firstRecorder = path.join(root, 'first.fls');
    const secondRecorder = path.join(root, 'second.fls');
    fs.writeFileSync(firstRecorder, `INPUT ${path.join(root, 'main.tex')}\nINPUT ${firstImage}\n`);
    fs.writeFileSync(
      secondRecorder,
      `INPUT ${path.join(root, 'main.tex')}\nINPUT ${secondImage}\n`,
    );
    const firstSnapshot = captureSourceSnapshot(root, {
      rootTex: 'main.tex',
      recorderPath: firstRecorder,
    });
    const secondSnapshot = captureSourceSnapshot(root, {
      rootTex: 'main.tex',
      recorderPath: secondRecorder,
    });
    // A snapshot stores its figures, so different figures make different snapshots; the text
    // they share is the same entry (one stored blob).
    expect(firstSnapshot.manifest.snapshotId).not.toBe(secondSnapshot.manifest.snapshotId);
    expect(firstSnapshot.manifest.files).toEqual(secondSnapshot.manifest.files);
    expect(firstSnapshot.manifest.binaryFiles?.map((file) => file.relPath)).toEqual(['first.png']);
    expect(secondSnapshot.manifest.binaryFiles?.map((file) => file.relPath)).toEqual([
      'second.png',
    ]);
    expect(firstSnapshot.inventory.sourceStateHash).not.toBe(
      secondSnapshot.inventory.sourceStateHash,
    );

    const publishRecorded = (name: string, snapshot: typeof firstSnapshot) =>
      publishPdfBuild(root, ACTOR, {
        rootTex: 'main.tex',
        buildType: 'canonical',
        compiledAt: PUBLISHED_AT,
        publishedAt: PUBLISHED_AT,
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        compileRootRelPath: '.',
        sourceInventoryRootTex: snapshot.inventory.rootTex,
        sourceInputs: snapshot.inventory.inputs,
        ...writeArtifacts(root, name),
      });
    const firstBuild = publishRecorded('recorded-first', firstSnapshot);
    const secondBuild = publishRecorded('recorded-second', secondSnapshot);
    expect(getPdfBuildStatus(root, firstBuild.buildId).matchesCurrentSource).toBe(true);
    expect(getPdfBuildStatus(root, secondBuild.buildId).matchesCurrentSource).toBe(true);

    fs.writeFileSync(firstImage, 'first-image-v2');
    expect(getPdfBuildStatus(root, firstBuild.buildId).matchesCurrentSource).toBe(false);
    expect(getPdfBuildStatus(root, secondBuild.buildId).matchesCurrentSource).toBe(true);
  });

  it('invalidates redline parent freshness when a binary figure changes', () => {
    const root = makeProject();
    const mainPath = path.join(root, 'main.tex');
    fs.writeFileSync(
      mainPath,
      '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\includegraphics{figure.png}\n\\end{document}\n',
    );
    const figurePath = path.join(root, 'figure.png');
    fs.writeFileSync(figurePath, 'figure-v1');
    const canonicalParent = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const proposedParent = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const state = projectState(readEvents(root).events);
    const build = publishPdfBuild(root, ACTOR, {
      rootTex: 'main.tex',
      buildType: 'redline',
      compiledAt: PUBLISHED_AT,
      publishedAt: PUBLISHED_AT,
      sourceSnapshotId: proposedParent.manifest.snapshotId,
      sourceStateHash: proposedParent.inventory.sourceStateHash,
      compileRootRelPath: '.',
      proposalFingerprint: computeProposalFingerprint(state.revisions.values()),
      canonicalParentSnapshotId: canonicalParent.manifest.snapshotId,
      proposedParentSnapshotId: proposedParent.manifest.snapshotId,
      canonicalParentSourceStateHash: canonicalParent.inventory.sourceStateHash,
      proposedParentSourceStateHash: proposedParent.inventory.sourceStateHash,
      ...writeArtifacts(root, 'redline-figure'),
    });
    expect(getPdfBuildStatus(root, build.buildId).matchesCurrentSource).toBe(true);

    fs.writeFileSync(figurePath, 'figure-v2');
    expect(getPdfBuildStatus(root, build.buildId).matchesCurrentSource).toBe(false);
  });

  it('keeps same-named roots in separate streams and evaluates nested-root freshness', () => {
    const root = makeTempDir('palimtex-nested-root-');
    const firstCompileRoot = path.join(root, 'paper-a');
    const secondCompileRoot = path.join(root, 'paper-b');
    fs.mkdirSync(firstCompileRoot);
    fs.mkdirSync(secondCompileRoot);
    const firstMainPath = path.join(firstCompileRoot, 'main.tex');
    const secondMainPath = path.join(secondCompileRoot, 'main.tex');
    fs.writeFileSync(
      firstMainPath,
      '\\documentclass{article}\n\\begin{document}\nFirst.\n\\end{document}\n',
    );
    fs.writeFileSync(
      secondMainPath,
      '\\documentclass{article}\n\\begin{document}\nSecond.\n\\end{document}\n',
    );
    initProject(root, { rootTex: 'paper-a/main.tex' });
    ensureProjectIdentity(root);
    const publishNested = (compileRoot: string, compileRootRelPath: string, name: string) => {
      const snapshot = captureSourceSnapshot(root, { compileRoot, rootTex: 'main.tex' });
      return publishPdfBuild(root, ACTOR, {
        rootTex: 'main.tex',
        buildType: 'canonical',
        compiledAt: PUBLISHED_AT,
        publishedAt: PUBLISHED_AT,
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        compileRootRelPath,
        sourceInventoryRootTex: snapshot.inventory.rootTex,
        sourceInputs: snapshot.inventory.inputs,
        ...writeArtifacts(root, name),
      });
    };
    const firstBuild = publishNested(firstCompileRoot, 'paper-a', 'nested-root-a');
    const secondBuild = publishNested(secondCompileRoot, 'paper-b', 'nested-root-b');
    expect(firstBuild.projectRootTex).toBe('paper-a/main.tex');
    expect(secondBuild.projectRootTex).toBe('paper-b/main.tex');
    expect(firstBuild.streamKey).not.toBe(secondBuild.streamKey);
    expect(readPdfBuildPointer(root, 'paper-a/main.tex', 'canonical')?.buildId).toBe(
      firstBuild.buildId,
    );
    expect(readPdfBuildPointer(root, 'paper-b/main.tex', 'canonical')?.buildId).toBe(
      secondBuild.buildId,
    );
    expect(getPdfBuildStatus(root, firstBuild.buildId)).toMatchObject({
      isLatestForStream: true,
      matchesCurrentSource: true,
    });
    expect(getPdfBuildStatus(root, secondBuild.buildId)).toMatchObject({
      isLatestForStream: true,
      matchesCurrentSource: true,
    });

    fs.appendFileSync(firstMainPath, '% changed\n');
    expect(getPdfBuildStatus(root, firstBuild.buildId).matchesCurrentSource).toBe(false);
    expect(getPdfBuildStatus(root, secondBuild.buildId).matchesCurrentSource).toBe(true);
  });

  it('keeps one daily canonical build and reports forced protected-build impact', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 0, dailyCanonicalDays: 3 });
    // Each build has its own text (identical builds would count as one version).
    let edits = 0;
    const edit = () => fs.appendFileSync(path.join(root, 'main.tex'), `% edit ${(edits += 1)}\n`);
    const tooOld = publish(
      root,
      'canonical',
      'daily-too-old',
      'main.tex',
      '2026-11-27T21:00:00.000Z',
    );
    edit();
    const early = publish(root, 'canonical', 'daily-early', 'main.tex', '2026-11-29T01:00:00.000Z');
    edit();
    const daily = publish(root, 'canonical', 'daily-late', 'main.tex', '2026-11-29T12:00:00.000Z');
    edit();
    publish(root, 'canonical', 'daily-latest', 'main.tex', '2026-11-30T12:00:00.000Z');
    const plan = planPdfArchiveCleanup(root, { now: '2026-11-30T20:00:00.000Z' });
    expect(plan.eligibleBuilds.map((item) => item.buildId)).toEqual([
      tooOld.buildId,
      early.buildId,
    ]);
    expect(plan.builds.find((item) => item.buildId === daily.buildId)?.reasons).toContainEqual(
      expect.objectContaining({ kind: 'daily_canonical_retention' }),
    );

    setPdfBuildPinned(root, ACTOR, early.buildId, true);
    const forced = cleanupPdfArchive(root, ACTOR, {
      now: '2026-11-30T20:00:00.000Z',
      forceBuildIds: [early.buildId],
    });
    expect(forced.removedBuildIds).toEqual([tooOld.buildId, early.buildId]);
    expect(forced.forcedImpact).toContainEqual(
      expect.objectContaining({
        buildId: early.buildId,
        reasons: expect.arrayContaining([expect.objectContaining({ kind: 'pinned' })]),
      }),
    );
  });

  it('keeps no new Original PDF by day; ones built before daily text versions age out as before', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 0, dailyCanonicalDays: 10 });
    const marker = Date.parse(ensureProjectIdentity(root).retention!.dailyCanonicalBefore!);
    const iso = (offsetHours: number) => new Date(marker + offsetHours * 3_600_000).toISOString();
    let edits = 0;
    const edit = () => fs.appendFileSync(path.join(root, 'main.tex'), `% edit ${(edits += 1)}\n`);
    // Built before this project took daily text versions: still the day's PDF.
    const grandfathered = publish(root, 'canonical', 'before-1', 'main.tex', iso(-30));
    edit();
    // Built after, one per day: none is kept for its day.
    const dayOne = publish(root, 'canonical', 'after-1', 'main.tex', iso(24));
    edit();
    const dayTwo = publish(root, 'canonical', 'after-2', 'main.tex', iso(48));
    edit();
    const newest = publish(root, 'canonical', 'after-3', 'main.tex', iso(72));

    const reasons = (now: string) =>
      new Map(
        planPdfArchiveCleanup(root, { now }).builds.map((item) => [
          item.buildId,
          item.reasons.map((reason) => reason.kind),
        ]),
      );
    const soon = reasons(iso(73));
    expect(soon.get(grandfathered.buildId)).toEqual(['daily_canonical_retention']);
    expect(soon.get(dayOne.buildId)).toEqual([]);
    expect(soon.get(dayTwo.buildId)).toEqual([]);
    expect(soon.get(newest.buildId)).toEqual(['latest_stream', 'current_pointer']);
    // The old rule's window still applies to the PDFs it keeps: they age out after it.
    expect(reasons(iso(24 * 10)).get(grandfathered.buildId)).toEqual([]);
  });

  it('records a rebuilt version in its stream without making it the latest PDF', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 5, dailyCanonicalDays: 0 });
    const rebuildOf = (name: string, publishedAt: string) => {
      const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
      return publishPdfBuild(root, ACTOR, {
        rootTex: 'main.tex',
        buildType: 'canonical',
        compiledAt: publishedAt,
        publishedAt,
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        rebuiltFrom: { snapshotId: snapshot.manifest.snapshotId, date: '2026-11-20' },
        ...writeArtifacts(root, name),
      });
    };
    // A project whose first canonical build is a rebuild: it is that stream's latest for now.
    const first = rebuildOf('rebuild-first', '2026-11-28T10:00:00.000Z');
    expect(readCurrentState(root).pdfBuildStreams.get(first.streamKey)?.latestBuildId).toBe(
      first.buildId,
    );
    fs.appendFileSync(path.join(root, 'main.tex'), '% newer text\n');
    const latest = publish(root, 'canonical', 'latest', 'main.tex', '2026-11-29T10:00:00.000Z');
    const rebuilt = rebuildOf('rebuild-later', '2026-11-30T10:00:00.000Z');
    expect(rebuilt.rebuiltFrom).toEqual({
      snapshotId: rebuilt.sourceSnapshotId,
      date: '2026-11-20',
    });

    const isLatest = (buildId: string) =>
      readCurrentState(root).pdfBuildStreams.get(latest.streamKey)?.latestBuildId === buildId;
    expect(isLatest(latest.buildId)).toBe(true);
    expect(readPdfBuildPointer(root, 'main.tex', 'canonical')?.buildId).toBe(latest.buildId);
    const plan = planPdfArchiveCleanup(root, { now: '2026-11-30T12:00:00.000Z' });
    const kinds = (buildId: string) =>
      plan.builds.find((item) => item.buildId === buildId)!.reasons.map((reason) => reason.kind);
    expect(kinds(latest.buildId)).toContain('latest_stream');
    expect(kinds(rebuilt.buildId)).toEqual(['recent_retention']);

    // Recovery and cleanup rewrite the pointer to the latest PDF, never to a rebuild.
    fs.rmSync(path.join(root, 'palimtex', 'build', 'current'), { recursive: true });
    recoverPdfPublications(root, ACTOR);
    expect(readPdfBuildPointer(root, 'main.tex', 'canonical')?.buildId).toBe(latest.buildId);
    cleanupPdfArchive(root, ACTOR, { now: '2026-11-30T12:00:00.000Z' });
    expect(readPdfBuildPointer(root, 'main.tex', 'canonical')?.buildId).toBe(latest.buildId);
    expect(
      listPdfBuildSummaries(root, { rootTex: 'main.tex', buildType: 'canonical' }).map((row) => [
        row.build.buildId,
        row.isLatestForStream,
      ]),
    ).toEqual([
      [rebuilt.buildId, false],
      [latest.buildId, true],
      [first.buildId, false],
    ]);
  });

  it('adds daily text versions to the archive settings without changing existing ones', () => {
    const root = makeProject();
    expect(ensureProjectIdentity(root).retention).toMatchObject({
      recentBuilds: 10,
      dailyCanonicalDays: 30,
      dailyTextVersionDays: 365,
      dailyCanonicalBefore: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
    const marker = ensureProjectIdentity(root).retention!.dailyCanonicalBefore;
    expect(updatePdfArchiveSettings(root, { dailyTextVersionDays: 90 })).toMatchObject({
      dailyTextVersionDays: 90,
      dailyCanonicalDays: 30,
      dailyCanonicalBefore: marker,
    });
    expect(ensureProjectIdentity(root).retention!.dailyCanonicalBefore).toBe(marker);
    expect(() => updatePdfArchiveSettings(root, { dailyTextVersionDays: 1.5 })).toThrow(
      /dailyTextVersionDays must be a non-negative integer/,
    );
  });

  it('serializes retention-setting updates behind the archive lock', async () => {
    execFileSync(process.execPath, [TSC_BIN, '-b', 'packages/core'], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const signalPath = path.join(root, 'settings-worker-started');
    const workerPath = path.join(root, 'settings-worker.mjs');
    fs.writeFileSync(
      workerPath,
      [
        `import { updatePdfArchiveSettings } from ${JSON.stringify(CORE_DIST)};`,
        "import fs from 'node:fs';",
        'const [root, signalPath] = process.argv.slice(2);',
        "fs.writeFileSync(signalPath, 'started');",
        'updatePdfArchiveSettings(root, { recentBuilds: 5 });',
      ].join('\n'),
    );
    let child!: ReturnType<typeof spawn>;
    let childDone!: Promise<void>;
    withEventLock(
      root,
      () => {
        child = spawn(process.execPath, [workerPath, root, signalPath], { stdio: 'pipe' });
        childDone = new Promise<void>((resolve, reject) => {
          let stderr = '';
          child.stderr?.on('data', (chunk) => {
            stderr += String(chunk);
          });
          child.on('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`Settings worker exited with ${code}: ${stderr}`));
          });
        });
        const wait = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 2_000;
        while (!fs.existsSync(signalPath) && Date.now() < deadline) Atomics.wait(wait, 0, 0, 10);
        expect(fs.existsSync(signalPath)).toBe(true);
        Atomics.wait(wait, 0, 0, 100);
        expect(ensureProjectIdentity(root).retention?.recentBuilds).toBe(1);
      },
      { lockName: 'build-publish.lock' },
    );
    await childDone;
    expect(ensureProjectIdentity(root).retention?.recentBuilds).toBe(5);
  });

  it('revalidates protection under the archive lock before deleting', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const candidate = publish(
      root,
      'canonical',
      'concurrent-candidate',
      'main.tex',
      '2026-11-28T00:00:00.000Z',
    );
    publish(root, 'canonical', 'concurrent-latest', 'main.tex', '2026-11-29T00:00:00.000Z');
    initProject(root, { historyMode: 'per-user' });

    const result = cleanupPdfArchive(root, ACTOR, {
      now: '2026-11-30T00:00:00.000Z',
      beforeFinalEligibilityCheck: () =>
        addCommentRelationship(root, candidate.buildId, 'open', 'C001'),
    });

    expect(result.removedBuildIds).toEqual([]);
    expect(result.skippedBuilds).toContainEqual(
      expect.objectContaining({
        buildId: candidate.buildId,
        reasons: expect.arrayContaining([expect.objectContaining({ kind: 'annotation' })]),
      }),
    );
    expect(fs.existsSync(absoluteFromRel(root, candidate.artifacts.pdfRelPath!))).toBe(true);
  });

  it('refuses cleanup through a Windows junction or directory symlink escaping the archive', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const candidate = publish(
      root,
      'canonical',
      'junction-candidate',
      'main.tex',
      '2026-11-28T00:00:00.000Z',
    );
    publish(root, 'canonical', 'junction-latest', 'main.tex', '2026-11-29T00:00:00.000Z');
    const archiveDir = path.dirname(absoluteFromRel(root, candidate.artifacts.manifestRelPath));
    const externalRoot = makeTempDir('palimtex-archive-external-');
    const externalArchive = path.join(externalRoot, candidate.buildId);
    fs.renameSync(archiveDir, externalArchive);
    fs.symlinkSync(externalArchive, archiveDir, process.platform === 'win32' ? 'junction' : 'dir');

    expect(() => cleanupPdfArchive(root, ACTOR, { now: '2026-11-30T00:00:00.000Z' })).toThrow(
      /unmanaged archive path/i,
    );
    expect(fs.existsSync(path.join(externalArchive, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(absoluteFromRel(root, candidate.artifacts.pdfRelPath!))).toBe(true);
  });

  it('prevalidates every cleanup target before recording or deleting any candidate', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const first = publish(
      root,
      'canonical',
      'prevalidate-first',
      'main.tex',
      '2026-11-27T00:00:00.000Z',
    );
    const invalid = publish(
      root,
      'canonical',
      'prevalidate-invalid',
      'main.tex',
      '2026-11-28T00:00:00.000Z',
    );
    publish(root, 'canonical', 'prevalidate-latest', 'main.tex', '2026-11-29T00:00:00.000Z');
    const invalidArchive = path.dirname(absoluteFromRel(root, invalid.artifacts.manifestRelPath));
    const externalRoot = makeTempDir('palimtex-prevalidate-external-');
    const externalArchive = path.join(externalRoot, invalid.buildId);
    fs.renameSync(invalidArchive, externalArchive);
    fs.symlinkSync(
      externalArchive,
      invalidArchive,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    expect(() => cleanupPdfArchive(root, ACTOR, { now: '2026-11-30T00:00:00.000Z' })).toThrow(
      /unmanaged archive path/i,
    );
    expect(getPdfBuildStatus(root, first.buildId).build.artifactLifecycle).toBe('retained');
    expect(getPdfBuildStatus(root, invalid.buildId).build.artifactLifecycle).toBe('retained');
    expect(fs.existsSync(absoluteFromRel(root, first.artifacts.pdfRelPath!))).toBe(true);
    expect(fs.existsSync(path.join(externalArchive, 'manifest.json'))).toBe(true);
    expect(fs.existsSync(absoluteFromRel(root, invalid.artifacts.pdfRelPath!))).toBe(true);
  });

  it('refuses cleanup when archive or snapshot managed roots are junctions outside the project', () => {
    const prepare = (prefix: string) => {
      const root = makeProject();
      updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
      const candidate = publish(
        root,
        'canonical',
        `${prefix}-candidate`,
        'main.tex',
        '2026-11-28T00:00:00.000Z',
      );
      publish(root, 'canonical', `${prefix}-latest`, 'main.tex', '2026-11-29T00:00:00.000Z');
      return { root, candidate };
    };
    const replaceWithExternalJunction = (target: string, prefix: string) => {
      const externalRoot = makeTempDir(prefix);
      const externalTarget = path.join(externalRoot, path.basename(target));
      fs.renameSync(target, externalTarget);
      fs.symlinkSync(externalTarget, target, process.platform === 'win32' ? 'junction' : 'dir');
      return externalTarget;
    };

    const archiveCase = prepare('archive-root');
    const archiveRoot = path.join(archiveCase.root, 'palimtex', 'build', 'archive');
    const externalArchiveRoot = replaceWithExternalJunction(
      archiveRoot,
      'palimtex-external-archive-root-',
    );
    expect(() =>
      cleanupPdfArchive(archiveCase.root, ACTOR, { now: '2026-11-30T00:00:00.000Z' }),
    ).toThrow(/managed storage root escapes/i);
    expect(
      fs.existsSync(
        path.join(
          externalArchiveRoot,
          // Filed on the local day it was published (KF D19).
          localDateKey(new Date('2026-11-28T00:00:00.000Z')),
          archiveCase.candidate.buildId,
          'manifest.json',
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(absoluteFromRel(archiveCase.root, archiveCase.candidate.artifacts.pdfRelPath!)),
    ).toBe(true);

    const snapshotCase = prepare('snapshot-root');
    const snapshotsRoot = path.join(snapshotCase.root, 'palimtex', 'snapshots');
    const externalSnapshotsRoot = replaceWithExternalJunction(
      snapshotsRoot,
      'palimtex-external-snapshot-root-',
    );
    expect(() =>
      cleanupPdfArchive(snapshotCase.root, ACTOR, { now: '2026-11-30T00:00:00.000Z' }),
    ).toThrow(/managed storage root escapes/i);
    expect(
      fs.existsSync(path.join(externalSnapshotsRoot, snapshotCase.candidate.sourceSnapshotId)),
    ).toBe(true);
    expect(
      fs.existsSync(
        absoluteFromRel(snapshotCase.root, snapshotCase.candidate.artifacts.pdfRelPath!),
      ),
    ).toBe(true);
  });

  it('retains canonical and proposed parent snapshots for a retained redline build', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 0, dailyCanonicalDays: 0 });
    const sourcePath = path.join(root, 'main.tex');
    fs.writeFileSync(sourcePath, '\\documentclass{article}\nCanonical parent.\n');
    const canonical = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    fs.writeFileSync(sourcePath, '\\documentclass{article}\nProposed parent.\n');
    const proposed = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    fs.writeFileSync(sourcePath, '\\documentclass{article}\nGenerated redline.\n');
    const redline = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    fs.writeFileSync(sourcePath, '\\documentclass{article}\nUnreferenced snapshot.\n');
    const orphan = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    publishPdfBuild(root, ACTOR, {
      rootTex: 'main.tex',
      buildType: 'redline',
      compiledAt: PUBLISHED_AT,
      publishedAt: PUBLISHED_AT,
      sourceSnapshotId: redline.manifest.snapshotId,
      sourceStateHash: redline.inventory.sourceStateHash,
      canonicalParentSnapshotId: canonical.manifest.snapshotId,
      proposedParentSnapshotId: proposed.manifest.snapshotId,
      ...writeArtifacts(root, 'redline-parent-snapshots'),
    });

    cleanupPdfArchive(root, ACTOR, { now: '2026-11-30T21:00:00.000Z' });
    for (const snapshotId of [
      canonical.manifest.snapshotId,
      proposed.manifest.snapshotId,
      redline.manifest.snapshotId,
    ]) {
      expect(fs.existsSync(path.join(root, 'palimtex', 'snapshots', snapshotId))).toBe(true);
    }
    expect(
      fs.existsSync(path.join(root, 'palimtex', 'snapshots', orphan.manifest.snapshotId)),
    ).toBe(false);
  });

  it('restores the latest stream pointer atomically with validated artifacts', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 0, dailyCanonicalDays: 0 });
    const older = publish(
      root,
      'canonical',
      'restore-pointer-older',
      'main.tex',
      '2026-11-28T00:00:00.000Z',
    );
    const latest = publish(
      root,
      'canonical',
      'restore-pointer-latest',
      'main.tex',
      '2026-11-29T00:00:00.000Z',
    );
    setPdfBuildPinned(root, ACTOR, older.buildId, true);
    const latestArchive = path.dirname(absoluteFromRel(root, latest.artifacts.manifestRelPath));
    const backup = path.join(makeTempDir('palimtex-archive-restore-'), latest.buildId);
    fs.cpSync(latestArchive, backup, { recursive: true });
    const latestPdf = absoluteFromRel(root, latest.artifacts.pdfRelPath!);
    const latestPdfBytes = fs.readFileSync(latestPdf);

    cleanupPdfArchive(root, ACTOR, {
      now: '2026-11-30T00:00:00.000Z',
      forceBuildIds: [latest.buildId],
    });
    expect(readPdfBuildPointer(root, 'main.tex', 'canonical')?.buildId).toBe(older.buildId);
    fs.cpSync(backup, latestArchive, { recursive: true });
    fs.mkdirSync(path.dirname(latestPdf), { recursive: true });
    fs.writeFileSync(latestPdf, latestPdfBytes);
    restorePdfBuildArtifacts(root, ACTOR, latest.buildId);
    expect(readPdfBuildPointer(root, 'main.tex', 'canonical')?.buildId).toBe(latest.buildId);
  });

  it('derives missing/corrupt availability and requires a restore event after cleanup', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\nOld snapshot.\n');
    const old = publish(
      root,
      'canonical',
      'availability-old',
      'main.tex',
      '2026-11-28T00:00:00.000Z',
    );
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\nNew snapshot.\n');
    const latest = publish(
      root,
      'canonical',
      'availability-new',
      'main.tex',
      '2026-11-29T00:00:00.000Z',
    );
    const pdfPath = absoluteFromRel(root, old.artifacts.pdfRelPath!);
    const synctexPath = absoluteFromRel(root, old.artifacts.synctexRelPath!);
    const pdfBytes = fs.readFileSync(pdfPath);
    const synctexBytes = fs.readFileSync(synctexPath);
    const manifestPath = absoluteFromRel(root, old.artifacts.manifestRelPath);
    const manifestBytes = fs.readFileSync(manifestPath);
    const snapshotPath = path.join(root, 'palimtex', 'snapshots', old.sourceSnapshotId);
    const snapshotBackup = path.join(
      makeTempDir('palimtex-snapshot-backup-'),
      old.sourceSnapshotId,
    );
    fs.cpSync(snapshotPath, snapshotBackup, { recursive: true });

    fs.rmSync(pdfPath);
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('missing');
    fs.writeFileSync(pdfPath, pdfBytes);
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('available');
    fs.rmSync(manifestPath);
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('missing');
    fs.writeFileSync(manifestPath, '{"broken":true}\n');
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('corrupt');
    fs.writeFileSync(manifestPath, manifestBytes);
    fs.writeFileSync(pdfPath, 'corrupt');
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('corrupt');
    fs.writeFileSync(pdfPath, pdfBytes);

    const cleanup = cleanupPdfArchive(root, ACTOR, { now: '2026-11-30T00:00:00.000Z' });
    expect(cleanup.removedBuildIds).toEqual([old.buildId]);
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('removed');
    expect(fs.existsSync(snapshotPath)).toBe(false);
    expect(fs.existsSync(path.join(root, 'palimtex', 'snapshots', latest.sourceSnapshotId))).toBe(
      true,
    );

    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    fs.mkdirSync(path.dirname(synctexPath), { recursive: true });
    fs.writeFileSync(pdfPath, pdfBytes);
    fs.writeFileSync(synctexPath, synctexBytes);
    fs.writeFileSync(manifestPath, manifestBytes);
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('removed');
    const recovery = recoverPdfPublications(root, ACTOR);
    expect(recovery.quarantinedRelPaths).toEqual([]);
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('removed');
    expect(() => restorePdfBuildArtifacts(root, ACTOR, old.buildId)).toThrow(/source snapshot/i);
    fs.cpSync(snapshotBackup, snapshotPath, { recursive: true });
    restorePdfBuildArtifacts(root, ACTOR, old.buildId);
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('available');
    expect(getPdfArchiveStats(root).retainedBuilds).toBe(2);
  });

  it('summarizes one stream history in a single pass without hashing archived PDFs', () => {
    const root = makeProject();
    const older = publish(root, 'canonical', 'older', 'main.tex', '2026-11-28T12:00:00.000Z');
    const pinned = publish(root, 'canonical', 'pinned', 'main.tex', '2026-11-29T12:00:00.000Z');
    const latest = publish(root, 'canonical', 'latest', 'main.tex', '2026-11-30T12:00:00.000Z');
    publish(root, 'proposed', 'other-stream', 'main.tex', '2026-11-30T13:00:00.000Z');
    setPdfBuildPinned(root, ACTOR, pinned.buildId, true);
    addCommentRelationship(root, older.buildId, 'open', 'C001');
    addCommentRelationship(root, older.buildId, 'deleted', 'C002');
    fs.writeFileSync(absoluteFromRel(root, pinned.artifacts.pdfRelPath!), 'changed bytes');
    fs.rmSync(absoluteFromRel(root, latest.artifacts.pdfRelPath!));

    const rows = listPdfBuildSummaries(root, { rootTex: 'main.tex', buildType: 'canonical' });

    expect(rows.map((row) => row.build.buildId)).toEqual([
      latest.buildId,
      pinned.buildId,
      older.buildId,
    ]);
    expect(rows.map((row) => row.isLatestForStream)).toEqual([true, false, false]);
    expect(rows.map((row) => row.annotationCount)).toEqual([0, 0, 1]);
    expect(rows[1]!.build.pinned).toBe(true);
    expect(rows[1]!.protectionReasons.map((reason) => reason.kind)).toContain('pinned');
    expect(rows[2]!.protectionReasons.map((reason) => reason.kind)).toContain('annotation');
    expect(rows[0]!.artifactAvailability).toBe('missing');
    // Existence-only check; hash validation stays in getPdfBuildStatus for the displayed build.
    expect(rows[1]!.artifactAvailability).toBe('available');
    expect(getPdfBuildStatus(root, pinned.buildId).artifactAvailability).toBe('corrupt');
    expect(getPdfBuildStatus(root, older.buildId).annotationCount).toBe(1);
  });
});

describe('identical builds count as one version (2026-12-01 request)', () => {
  const at = (day: number, hour = 12) =>
    `2026-11-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const eligible = (root: string, now = '2026-11-30T23:00:00.000Z') =>
    planPdfArchiveCleanup(root, { now }).eligibleBuilds.map((item) => item.buildId);
  const write = (root: string, text: string) =>
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      `\\documentclass{article}\n\\begin{document}\n${text}\n\\end{document}\n`,
    );

  it('older builds of the same text are not kept as recent versions; the newest copy is', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 10, dailyCanonicalDays: 0 });
    const copies = [1, 2, 3].map((n) => publish(root, 'proposed', `copy-${n}`, 'main.tex', at(n)));
    expect(eligible(root)).toEqual([copies[0]!.buildId, copies[1]!.buildId]);
  });

  it('counts distinct versions toward the recent limit, skipping copies', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 3, dailyCanonicalDays: 0 });
    write(root, 'Text one.');
    const a = publish(root, 'canonical', 'a', 'main.tex', at(1));
    write(root, 'Text two.');
    const b = publish(root, 'canonical', 'b', 'main.tex', at(2));
    publish(root, 'canonical', 'c', 'main.tex', at(3));
    write(root, 'Text three.');
    publish(root, 'canonical', 'd', 'main.tex', at(4));
    // Versions, newest first: three (d), two (c; b is its copy), one (a).
    expect(eligible(root)).toEqual([b.buildId]);
    expect(eligible(root)).not.toContain(a.buildId);
  });

  it("keeps one Original per day as the day's text, stored once when days are identical", () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 30 });
    write(root, 'Same text.');
    const monday = publish(root, 'canonical', 'monday', 'main.tex', at(24));
    const tuesday = publish(root, 'canonical', 'tuesday', 'main.tex', at(25));
    write(root, 'Changed text.');
    publish(root, 'canonical', 'wednesday', 'main.tex', at(26));
    expect(eligible(root)).toEqual([monday.buildId]);
    expect(eligible(root)).not.toContain(tuesday.buildId);
  });
});

describe('archive cleanup mode (2026-12-01 request)', () => {
  it('is automatic by default and can be switched to manual', () => {
    const root = makeProject();
    expect(ensureProjectIdentity(root).retention!.cleanup).toBe('automatic');
    expect(updatePdfArchiveSettings(root, { cleanup: 'manual' })).toMatchObject({
      cleanup: 'manual',
      recentBuilds: 10,
    });
    expect(ensureProjectIdentity(root).retention!.cleanup).toBe('manual');
    expect(() => updatePdfArchiveSettings(root, { cleanup: 'sometimes' as 'manual' })).toThrow(
      /automatic or manual/,
    );
  });

  it('in automatic mode a render removes the older identical builds; in manual mode it keeps them', () => {
    const root = makeProject();
    const first = renderPdf(root, { mode: 'canonical' });
    const second = renderPdf(root, { mode: 'canonical' });
    expect([first.ok, second.ok]).toEqual([true, true]);
    expect(second.archiveCleanup?.removedBuildIds).toEqual([first.buildId]);
    expect(listPdfBuilds(root).find((b) => b.buildId === first.buildId)!.artifactLifecycle).toBe(
      'removed',
    );

    updatePdfArchiveSettings(root, { cleanup: 'manual' });
    const third = renderPdf(root, { mode: 'canonical' });
    expect(third.archiveCleanup).toBeUndefined();
    expect(planPdfArchiveCleanup(root).eligibleBuilds.map((item) => item.buildId)).toEqual([
      second.buildId,
    ]);
  }, 120000);
});

describe('event-native PDF archive publication', () => {
  it('publishes same-second builds to immutable UTC archives and independent current pointers', () => {
    const root = makeProject();
    const canonical1 = publish(root, 'canonical', 'canonical-one');
    const canonical2 = publish(root, 'canonical', 'canonical-two');
    const proposed = publish(root, 'proposed', 'proposed');
    const redline = publish(root, 'redline', 'redline');
    const supplement = publish(root, 'canonical', 'supplement', 'supplement.tex');

    expect([
      canonical1.buildId,
      canonical2.buildId,
      proposed.buildId,
      redline.buildId,
      supplement.buildId,
    ]).toEqual(['BLD-000001', 'BLD-000002', 'BLD-000003', 'BLD-000004', 'BLD-000005']);
    for (const build of [canonical1, canonical2, proposed, redline, supplement]) {
      // Filed on the local day it was published (KF D19).
      expect(build.artifacts.manifestRelPath).toContain(
        `palimtex/build/archive/${localDateKey(new Date(build.publishedAt))}/${build.buildId}/manifest.json`,
      );
      const archiveDir = path.dirname(absoluteFromRel(root, build.artifacts.manifestRelPath));
      // Original/Redline PDFs are recorded in the render folder; Proposed PDFs stay internal.
      expect(fs.readdirSync(archiveDir).sort()).toEqual(
        build.buildType === 'proposed'
          ? ['manifest.json', 'manuscript.pdf', 'manuscript.synctex.gz']
          : ['manifest.json', 'manuscript.synctex.gz'],
      );
      if (build.buildType !== 'proposed') {
        expect(build.artifacts.pdfRelPath).toMatch(/^palimtex\/rendered\/archive\//);
      }
      const manifest = JSON.parse(
        fs.readFileSync(absoluteFromRel(root, build.artifacts.manifestRelPath), 'utf8'),
      ) as PdfArchiveManifest;
      expect(manifest.build).toEqual(build);
      expect(build.pdfSha256).toBe(
        sha256(fs.readFileSync(absoluteFromRel(root, build.artifacts.pdfRelPath!))),
      );
      expect(build.synctexSha256).toBe(
        sha256(fs.readFileSync(absoluteFromRel(root, build.artifacts.synctexRelPath!))),
      );
    }

    expect(readPdfBuildPointer(root, 'main.tex', 'canonical')).toMatchObject({
      buildId: canonical2.buildId,
    });
    expect(getPdfBuildStatus(root, canonical2.buildId).matchesCurrentSource).toBe(true);
    expect(readPdfBuildPointer(root, 'main.tex', 'proposed')).toMatchObject({
      buildId: proposed.buildId,
    });
    expect(readPdfBuildPointer(root, 'main.tex', 'redline')).toMatchObject({
      buildId: redline.buildId,
    });
    expect(readPdfBuildPointer(root, 'supplement.tex', 'canonical')).toMatchObject({
      buildId: supplement.buildId,
    });
    expect(listPdfBuilds(root)).toHaveLength(5);

    const pointerBeforeFailure = readPdfBuildPointer(root, 'main.tex', 'canonical');
    const invalid = writeArtifacts(root, 'invalid', false);
    const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    expect(() =>
      publishPdfBuild(root, ACTOR, {
        rootTex: 'main.tex',
        buildType: 'canonical',
        compiledAt: PUBLISHED_AT,
        publishedAt: PUBLISHED_AT,
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        ...invalid,
      }),
    ).toThrow(/PDF/i);
    expect(readPdfBuildPointer(root, 'main.tex', 'canonical')).toEqual(pointerBeforeFailure);
    expect(listPdfBuilds(root)).toHaveLength(5);
    expect(publish(root, 'canonical', 'after-invalid').buildId).toBe('BLD-000006');
  });

  it('publishes the isolated build snapshot even if canonical source changes before publication', () => {
    const root = makeProject();
    const workRoot = makeTempDir('palimtex-isolated-build-');
    fs.copyFileSync(path.join(root, 'main.tex'), path.join(workRoot, 'main.tex'));
    const snapshot = captureSourceSnapshot(root, { compileRoot: workRoot, rootTex: 'main.tex' });
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      '\\documentclass{article}\n\\begin{document}\nChanged later.\n\\end{document}\n',
    );

    const build = publishPdfBuild(root, ACTOR, {
      rootTex: 'main.tex',
      buildType: 'canonical',
      compiledAt: PUBLISHED_AT,
      publishedAt: PUBLISHED_AT,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      ...writeArtifacts(root, 'isolated'),
    });
    expect(build.sourceSnapshotId).toBe(snapshot.manifest.snapshotId);
    expect(readSnapshotSource(root, build.sourceSnapshotId, 'main.tex')).toContain(
      'Original main.',
    );
    expect(readSnapshotSource(root, build.sourceSnapshotId, 'main.tex')).not.toContain(
      'Changed later.',
    );
    expect(getPdfBuildStatus(root, build.buildId).matchesCurrentSource).toBe(false);
  });

  it('serializes concurrent Windows publishers without ID or archive collisions', async () => {
    execFileSync(process.execPath, [TSC_BIN, '-b', 'packages/core'], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
    const root = makeProject();
    const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const artifacts = writeArtifacts(root, 'concurrent');
    const inputPath = path.join(root, 'publish-input.json');
    fs.writeFileSync(
      inputPath,
      JSON.stringify({
        rootTex: 'main.tex',
        buildType: 'canonical',
        compiledAt: PUBLISHED_AT,
        publishedAt: PUBLISHED_AT,
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        ...artifacts,
      }),
    );
    const workerPath = path.join(root, 'publish-worker.mjs');
    fs.writeFileSync(
      workerPath,
      [
        `import { publishPdfBuild } from ${JSON.stringify(CORE_DIST)};`,
        "import fs from 'node:fs';",
        'const [root, inputPath, workerId] = process.argv.slice(2);',
        "const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));",
        "publishPdfBuild(root, { kind: 'system', name: workerId }, input);",
      ].join('\n'),
    );
    const run = (workerId: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [workerPath, root, inputPath, workerId], {
          stdio: 'pipe',
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Publisher ${workerId} exited with ${code}: ${stderr}`));
        });
      });

    await Promise.all([run('w1'), run('w2'), run('w3'), run('w4')]);
    const builds = listPdfBuilds(root);
    expect(builds.map((build) => build.buildId).sort()).toEqual([
      'BLD-000001',
      'BLD-000002',
      'BLD-000003',
      'BLD-000004',
    ]);
    expect(new Set(builds.map((build) => path.dirname(build.artifacts.manifestRelPath))).size).toBe(
      4,
    );
  }, 20_000);
});

describe('PDF publication recovery truth table', () => {
  it('recovers reservations and pointers, quarantines orphans, and is idempotent', () => {
    const root = makeProject();
    const stable = publish(root, 'canonical', 'stable');
    const missing = publish(root, 'canonical', 'missing');
    const pointerless = publish(root, 'canonical', 'pointerless', 'supplement.tex');
    const missingOnly = publish(root, 'proposed', 'missing-only', 'supplement.tex');
    const pointerlessPath = absoluteFromRel(
      root,
      readPdfBuildPointer(root, 'supplement.tex', 'canonical')!.pointerRelPath,
    );
    fs.rmSync(pointerlessPath);
    fs.rmSync(path.dirname(absoluteFromRel(root, missing.artifacts.manifestRelPath)), {
      recursive: true,
    });
    fs.rmSync(path.dirname(absoluteFromRel(root, missingOnly.artifacts.manifestRelPath)), {
      recursive: true,
    });

    const config = ensureProjectIdentity(root);
    const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const reserve = (withArchive: boolean, mismatchReservation = false) => {
      let buildId = '';
      let record!: PdfBuildRecord;
      transact(root, ACTOR, (state) => {
        buildId = nextId(state, 'build');
        const streamKey = pdfBuildStreamKey('main.tex', 'redline');
        const reservation = {
          buildId,
          projectId: config.projectId!,
          rootTex: 'main.tex',
          buildType: 'redline' as const,
          streamKey,
          reservedAt: PUBLISHED_AT,
        };
        record = {
          ...reservation,
          compiledAt: PUBLISHED_AT,
          publishedAt: PUBLISHED_AT,
          sourceSnapshotId: snapshot.manifest.snapshotId,
          sourceStateHash: snapshot.inventory.sourceStateHash,
          pdfSha256: '',
          artifacts: {
            pdfRelPath: `palimtex/build/archive/2026-11-30/${buildId}/manuscript.pdf`,
            manifestRelPath: `palimtex/build/archive/2026-11-30/${buildId}/manifest.json`,
          },
          artifactLifecycle: 'retained',
          pinned: false,
        };
        return [{ type: 'pdf.build_reserved', payload: { reservation }, at: PUBLISHED_AT }];
      });
      if (withArchive) {
        const archiveDir = path.dirname(absoluteFromRel(root, record.artifacts.manifestRelPath));
        fs.mkdirSync(archiveDir, { recursive: true });
        const pdfPath = absoluteFromRel(root, record.artifacts.pdfRelPath!);
        fs.writeFileSync(pdfPath, '%PDF-1.4\ntrailer\n<<>>\n%%EOF\n');
        record.pdfSha256 = sha256(fs.readFileSync(pdfPath));
        if (mismatchReservation) {
          record.buildType = 'canonical';
          record.streamKey = pdfBuildStreamKey(record.rootTex, 'canonical');
        }
        const manifest: PdfArchiveManifest = { schemaVersion: 1, build: record };
        fs.writeFileSync(
          absoluteFromRel(root, record.artifacts.manifestRelPath),
          `${JSON.stringify(manifest, null, 2)}\n`,
        );
      }
      return { buildId, record };
    };

    const recoverable = reserve(true);
    const abortable = reserve(false);
    const mismatched = reserve(true, true);
    const journalPath = path.join(root, 'palimtex', 'build', 'publication-journal.json');
    fs.writeFileSync(
      journalPath,
      `${JSON.stringify({ schemaVersion: 1, buildId: recoverable.buildId, phase: 'archive_published' })}\n`,
    );
    const tempDir = path.join(
      root,
      'palimtex',
      'build',
      'archive',
      '2026-11-30',
      '.BLD-999997.tmp-1234-deadbeef',
    );
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'partial'), 'partial');
    const unrelatedTempLikeDir = path.join(
      root,
      'palimtex',
      'build',
      'archive',
      '2026-11-30',
      'user-notes.tmp-keep',
    );
    fs.mkdirSync(unrelatedTempLikeDir, { recursive: true });
    fs.writeFileSync(path.join(unrelatedTempLikeDir, 'keep.txt'), 'keep');
    const invalidDateTempDir = path.join(
      root,
      'palimtex',
      'build',
      'archive',
      '2026-99-99',
      '.BLD-999996.tmp-1234-feedface',
    );
    fs.mkdirSync(invalidDateTempDir, { recursive: true });
    fs.writeFileSync(path.join(invalidDateTempDir, 'keep.txt'), 'keep');
    const orphanDir = path.join(root, 'palimtex', 'build', 'archive', '2026-11-30', 'BLD-999998');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'manifest.json'), '{}\n');
    const duplicateDir = path.join(
      root,
      'palimtex',
      'build',
      'archive',
      '2026-11-29',
      stable.buildId,
    );
    fs.mkdirSync(path.dirname(duplicateDir), { recursive: true });
    fs.cpSync(path.dirname(absoluteFromRel(root, stable.artifacts.manifestRelPath)), duplicateDir, {
      recursive: true,
    });

    const recovered = recoverPdfPublications(root, ACTOR);
    expect(recovered.recoveredBuildIds).toEqual([recoverable.buildId]);
    expect(recovered.abortedBuildIds).toEqual([abortable.buildId, mismatched.buildId].sort());
    expect(recovered.missingArchiveBuildIds).toEqual([missing.buildId, missingOnly.buildId].sort());
    expect(recovered.quarantinedRelPaths).toHaveLength(3);
    expect(fs.existsSync(tempDir)).toBe(false);
    expect(fs.existsSync(unrelatedTempLikeDir)).toBe(true);
    expect(fs.existsSync(invalidDateTempDir)).toBe(true);
    expect(fs.existsSync(orphanDir)).toBe(false);
    expect(fs.existsSync(duplicateDir)).toBe(false);
    expect(fs.existsSync(journalPath)).toBe(false);
    expect(readPdfBuildPointer(root, 'main.tex', 'canonical')).toMatchObject({
      buildId: stable.buildId,
    });
    expect(readPdfBuildPointer(root, 'supplement.tex', 'canonical')).toMatchObject({
      buildId: pointerless.buildId,
    });
    expect(readPdfBuildPointer(root, 'supplement.tex', 'proposed')).toBeNull();
    expect(readPdfBuildPointer(root, 'main.tex', 'redline')).toMatchObject({
      buildId: recoverable.buildId,
    });
    expect(listPdfBuilds(root).map((build) => build.buildId)).toContain(recoverable.buildId);

    const second = recoverPdfPublications(root, ACTOR);
    expect(second.recoveredBuildIds).toEqual([]);
    expect(second.abortedBuildIds).toEqual([]);
    expect(second.quarantinedRelPaths).toEqual([]);
    expect(second.missingArchiveBuildIds).toEqual([missing.buildId, missingOnly.buildId].sort());
  });
});
