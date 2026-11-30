import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  captureSourceSnapshot,
  ensureProjectIdentity,
  initProject,
  listPdfBuilds,
  nextId,
  pdfBuildStreamKey,
  publishPdfBuild,
  readPdfBuildPointer,
  readSnapshotSource,
  recoverPdfPublications,
  sha256,
  transact,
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
): PdfBuildRecord {
  const snapshot = captureSourceSnapshot(root, { rootTex });
  const artifacts = writeArtifacts(root, name);
  return publishPdfBuild(root, ACTOR, {
    rootTex,
    buildType,
    compiledAt: PUBLISHED_AT,
    publishedAt: PUBLISHED_AT,
    sourceSnapshotId: snapshot.manifest.snapshotId,
    sourceStateHash: snapshot.inventory.sourceStateHash,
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
      expect(build.artifacts.manifestRelPath).toContain(
        `palimtex/build/archive/2026-11-30/${build.buildId}/manifest.json`,
      );
      const archiveDir = path.dirname(absoluteFromRel(root, build.artifacts.manifestRelPath));
      expect(fs.readdirSync(archiveDir).sort()).toEqual([
        'manifest.json',
        'manuscript.pdf',
        'manuscript.synctex.gz',
      ]);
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
