import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_DIR,
  MACHINE_DIR_ENV,
  type EventActor,
  type PdfBuildRecord,
  type PdfBuildType,
  type RenderMoveStep,
  type TidyReport,
  cancelRenderFolderMove,
  captureSourceSnapshot,
  cleanupPdfArchive,
  getPdfBuildStatus,
  getPendingRenderFolderMove,
  initProject,
  listPdfBuildSummaries,
  applyProjectLayout,
  moveRenderFolder,
  planProjectLayout,
  projectRenderDir,
  publishPdfBuild,
  readCurrentState,
  readTidyReport,
  recordUntrackedPdfOpened,
  recoverPdfPublications,
  recoverRenderFolderMove,
  renderPdf,
  resolveRenderDir,
  sha256,
  summarizeLayoutPlan,
  transact,
  untrackedPdfVersionPath,
  updatePdfArchiveSettings,
} from '@palimtex/core';

/** Files whose writes fail as on a full disk, so a publication stops part way. */
const failingWrites = vi.hoisted(() => [] as RegExp[]);
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const writeFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (failingWrites.some((pattern) => pattern.test(String(file)))) {
      throw Object.assign(new Error(`ENOSPC: no space left on device, write '${String(file)}'`), {
        code: 'ENOSPC',
      });
    }
    return (actual.writeFileSync as (...args: unknown[]) => void)(file, ...rest);
  }) as typeof actual.writeFileSync;
  return { ...actual, writeFileSync, default: { ...actual, writeFileSync } };
});

const ACTOR: EventActor = { kind: 'system', name: 'render-test' };
const tempDirs: string[] = [];
let counter = 0;

afterEach(() => {
  failingWrites.length = 0;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function local(iso: string): { date: string; time: string } {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    time: `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`,
  };
}

function makeProject(configure?: (config: Record<string, unknown>) => void): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-render-folder-'));
  tempDirs.push(root);
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n',
  );
  initProject(root, { rootTex: 'main.tex' });
  if (configure) {
    const configPath = path.join(root, 'palimtex', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    configure(config);
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  }
  return root;
}

function publish(
  root: string,
  buildType: PdfBuildType,
  publishedAt: string,
  pdf?: Buffer,
): PdfBuildRecord {
  counter += 1;
  const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-render-artifacts-'));
  tempDirs.push(dir);
  const pdfPath = path.join(dir, 'out.pdf');
  const synctexPath = path.join(dir, 'out.synctex.gz');
  fs.writeFileSync(pdfPath, pdf ?? `%PDF-1.4\n% build ${counter}\ntrailer\n<<>>\n%%EOF\n`);
  fs.writeFileSync(synctexPath, `synctex ${counter}\n`);
  return publishPdfBuild(root, ACTOR, {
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
    synctexPath,
  });
}

/**
 * A build as versions before 2026-12-08 kept it: its PDF in the render folder's
 * `archive/<local day>/<doc>[_redline]_<time>.pdf`, the record pointing there.
 */
function publishOlderShape(
  root: string,
  buildType: PdfBuildType,
  publishedAt: string,
  renderDir = 'palimtex/rendered',
): PdfBuildRecord {
  const build = publish(root, buildType, publishedAt);
  const { date, time } = local(publishedAt);
  let rel = `${renderDir}/archive/${date}/main${buildType === 'redline' ? '_redline' : ''}_${time}.pdf`;
  for (let n = 2; fs.existsSync(abs(root, rel)); n += 1)
    rel = rel.replace(/(-\d+)?\.pdf$/, `-${n}.pdf`);
  fs.mkdirSync(path.dirname(abs(root, rel)), { recursive: true });
  fs.renameSync(abs(root, build.artifacts.pdfRelPath!), abs(root, rel));
  transact(root, ACTOR, () => [
    {
      type: 'pdf.artifacts_relocated',
      payload: {
        moveId: `older-shape-${build.buildId}`,
        toRenderDir: renderDir,
        builds: [{ buildId: build.buildId, pdfRelPath: rel }],
      },
    },
  ]);
  return { ...build, artifacts: { ...build.artifacts, pdfRelPath: rel } };
}

function archived(build: PdfBuildRecord): string {
  return `${path.posix.dirname(build.artifacts.manifestRelPath)}/manuscript.pdf`;
}

function abs(root: string, relPath: string): string {
  return path.join(root, ...relPath.split('/'));
}

function config(root: string): { renderDir?: string } {
  return JSON.parse(fs.readFileSync(path.join(root, 'palimtex', 'config.json'), 'utf8')) as {
    renderDir?: string;
  };
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(next);
      else out.push(next);
    }
  };
  walk('');
  return out.sort();
}

function crashAt(target: RenderMoveStep, index = 0) {
  return {
    onStep: (step: RenderMoveStep, at?: number) => {
      if (step === target && (at ?? 0) === index) throw new Error(`simulated stop at ${step}`);
    },
  };
}

describe('render folder configuration and publication layout', () => {
  it('defaults new projects to rendered_pdfs and rejects folders outside the project', () => {
    const root = makeProject();
    expect(DEFAULT_RENDER_DIR).toBe('rendered_pdfs');
    expect(config(root).renderDir).toBe('rendered_pdfs');
    expect(resolveRenderDir(root, 'rendered_pdfs')).toBe(path.join(root, 'rendered_pdfs'));
    expect(() => resolveRenderDir(root, '../elsewhere')).toThrow(/inside the project/i);
    expect(() => resolveRenderDir(root, path.join(os.tmpdir(), 'x'))).toThrow(/project-relative/i);
    expect(() => resolveRenderDir(root, 'palimtex/build/pdfs')).toThrow(/reserved/i);
    expect(() => resolveRenderDir(root, '.')).toThrow(/project root/i);
  });

  it('records every build, PDF and SyncTeX together, in palimtex/build/archive/<local date>/<build>/', () => {
    const root = makeProject();
    const at = '2026-11-30T18:36:46.000Z';
    const { date } = local(at);
    const builds = [
      publish(root, 'canonical', at),
      publish(root, 'canonical', at),
      publish(root, 'redline', at),
      publish(root, 'proposed', at),
    ];
    for (const build of builds) {
      // The build archive is filed on the local day (KF D19).
      expect(build.artifacts.pdfRelPath).toBe(
        `palimtex/build/archive/${date}/${build.buildId}/manuscript.pdf`,
      );
      const archiveDir = path.dirname(abs(root, build.artifacts.manifestRelPath));
      expect(fs.readdirSync(archiveDir).sort()).toEqual([
        'manifest.json',
        'manuscript.pdf',
        'manuscript.synctex.gz',
      ]);
      expect(sha256(fs.readFileSync(abs(root, build.artifacts.pdfRelPath!)))).toBe(build.pdfSha256);
      expect(getPdfBuildStatus(root, build.buildId).artifactAvailability).toBe('available');
    }
    // Recording a build writes no dated copy into the render folder (records stay in palimtex/).
    expect(listFiles(path.join(root, 'rendered_pdfs'))).toEqual([]);
    expect(fs.existsSync(path.join(root, 'palimtex', 'rendered'))).toBe(false);
  });

  it('keeps records in palimtex/build whatever the render folder; a missing renderDir is the default', () => {
    const custom = makeProject((c) => {
      c.renderDir = 'out/pdfs';
    });
    const at = '2026-11-29T09:00:00.000Z';
    expect(publish(custom, 'canonical', at).artifacts.pdfRelPath).toMatch(
      /^palimtex\/build\/archive\//,
    );
    expect(fs.existsSync(path.join(custom, 'out', 'pdfs', 'archive'))).toBe(false);

    const older = makeProject((c) => {
      delete c.renderDir;
    });
    expect(publish(older, 'canonical', at).artifacts.pdfRelPath).toMatch(
      /^palimtex\/build\/archive\//,
    );
    expect(projectRenderDir(older)).toBe('rendered_pdfs');
    expect(config(older).renderDir).toBeUndefined();
  });

  it('removes interrupted publication temp PDFs of older versions but never their PDFs during recovery', () => {
    const root = makeProject();
    const dateDir = path.join(root, 'palimtex', 'rendered', 'archive', '2026-11-30');
    fs.mkdirSync(dateDir, { recursive: true });
    fs.writeFileSync(path.join(dateDir, '.ptx-tmp-BLD-000009.pdf'), 'partial');
    fs.writeFileSync(path.join(dateDir, 'main_080902.pdf'), '%PDF-1.4\nlegacy\n%%EOF\n');
    const result = recoverPdfPublications(root, ACTOR);
    expect(result.removedTemporaryPaths).toContain(
      'palimtex/rendered/archive/2026-11-30/.ptx-tmp-BLD-000009.pdf',
    );
    expect(fs.readdirSync(dateDir)).toEqual(['main_080902.pdf']);
  });

  it('leaves no empty day folder after a publication is aborted (KF D44, found while replaying)', () => {
    const root = makeProject();
    // The SyncTeX file cannot be written into the build's temporary folder (a full disk): the
    // publication stops after its day folder was made.
    failingWrites.push(/\.tmp-[^/\\]*[/\\]manuscript\.synctex\.gz$/);
    expect(() => publish(root, 'canonical', '2026-12-01T23:30:00.000Z')).toThrow(/ENOSPC/);
    failingWrites.length = 0;
    const archiveRoot = path.join(root, 'palimtex', 'build', 'archive');
    expect(fs.existsSync(archiveRoot) ? fs.readdirSync(archiveRoot) : []).toEqual([]);
    // The next build is published as usual.
    expect(publish(root, 'canonical', '2026-12-02T09:00:00.000Z').buildId).toBeTruthy();
  });
});

describe('the render folder in builds', () => {
  it('is left out of every build without being named as a skipped folder', () => {
    const root = makeProject();
    const first = renderPdf(root, { mode: 'canonical' });
    expect(first.ok, first.logTail).toBe(true);
    expect(fs.readdirSync(path.join(root, 'rendered_pdfs'))).toEqual(['main.pdf']);
    // The second build finds rendered_pdfs/ in its compile folder: its own output, not a folder
    // the person would need to hear about.
    const second = renderPdf(root, { mode: 'canonical' });
    expect(second.ok, second.logTail).toBe(true);
    expect(second.skippedDirs).toBeUndefined();
    // An older output folder of another name is still left out and named.
    fs.mkdirSync(path.join(root, 'rendered_main'));
    fs.writeFileSync(path.join(root, 'rendered_main', 'main.pdf'), '%PDF-1.4\n%%EOF\n');
    expect(renderPdf(root, { mode: 'canonical' }).skippedDirs).toEqual(['rendered_main']);
  }, 120000);
});

describe('moving the render folder (copy, verify, commit, delete)', () => {
  function seed(root: string) {
    // An older project: render folder inside palimtex/, Original and Redline PDFs kept in it.
    const original = publishOlderShape(root, 'canonical', '2026-11-28T09:00:00.000Z');
    const redline = publishOlderShape(root, 'redline', '2026-11-29T09:00:00.000Z');
    const proposed = publish(root, 'proposed', '2026-11-29T10:00:00.000Z');
    const renderRoot = path.join(root, 'palimtex', 'rendered');
    fs.writeFileSync(path.join(renderRoot, 'main.pdf'), '%PDF-1.4\nlatest\n%%EOF\n');
    fs.writeFileSync(path.join(renderRoot, 'notes.txt'), 'user file\n');
    const before = new Map(
      listFiles(renderRoot).map((rel) => [
        rel,
        sha256(fs.readFileSync(path.join(renderRoot, rel))),
      ]),
    );
    return { original, redline, proposed, renderRoot, before };
  }

  function olderProject(): string {
    return makeProject((c) => {
      c.renderDir = 'palimtex/rendered';
    });
  }

  function expectMoved(root: string, before: Map<string, string>, toRel: string) {
    const target = abs(root, toRel);
    expect(listFiles(target)).toEqual([...before.keys()].sort());
    for (const [rel, hash] of before) {
      expect(sha256(fs.readFileSync(path.join(target, rel)))).toBe(hash);
    }
    expect(fs.existsSync(path.join(root, 'palimtex', 'rendered'))).toBe(false);
    expect(config(root).renderDir).toBe(toRel);
    expect(getPendingRenderFolderMove(root)).toBeNull();
  }

  it('moves every file, relocates recorded builds, and keeps Proposed builds in place', () => {
    const root = olderProject();
    const { original, redline, proposed, before } = seed(root);

    const result = moveRenderFolder(root, ACTOR, 'rendered');

    expectMoved(root, before, 'rendered');
    expect(result.copiedFiles).toBe(before.size);
    expect(result.relocatedBuildIds.sort()).toEqual([original.buildId, redline.buildId].sort());
    const builds = readCurrentState(root).pdfBuilds;
    expect(builds.get(original.buildId)!.artifacts.pdfRelPath).toMatch(/^rendered\/archive\//);
    expect(builds.get(proposed.buildId)!.artifacts.pdfRelPath).toBe(proposed.artifacts.pdfRelPath);
    for (const build of [original, redline, proposed]) {
      expect(getPdfBuildStatus(root, build.buildId).artifactAvailability).toBe('available');
    }
  });

  it('keeps the old folder authoritative after a stop while copying, then Continue finishes', () => {
    const root = olderProject();
    const { original, before } = seed(root);

    expect(() => moveRenderFolder(root, ACTOR, 'rendered', { hooks: crashAt('copied') })).toThrow(
      /simulated stop/,
    );
    expect(getPendingRenderFolderMove(root)).toMatchObject({
      toRenderDir: 'rendered',
      phase: 'copying',
    });
    expect(config(root).renderDir).toBe('palimtex/rendered');
    expect(getPdfBuildStatus(root, original.buildId).artifactAvailability).toBe('available');
    const renderRoot = path.join(root, 'palimtex', 'rendered');
    expect(listFiles(renderRoot)).toEqual([...before.keys()].sort());

    // New builds are recorded in palimtex/build while the move is pending.
    const during = publish(root, 'canonical', '2026-11-30T09:00:00.000Z');
    expect(during.artifacts.pdfRelPath).toBe(archived(during));

    // Choosing the same target again continues: skips verified copies.
    const continued = moveRenderFolder(root, ACTOR, 'rendered');
    expect(continued.skippedFiles).toBeGreaterThan(0);
    expectMoved(root, before, 'rendered');
    expect(getPdfBuildStatus(root, during.buildId).artifactAvailability).toBe('available');
  });

  it('cancels an interrupted move by deleting only verified copies', () => {
    const root = olderProject();
    const { before, renderRoot } = seed(root);
    expect(() =>
      moveRenderFolder(root, ACTOR, 'rendered', { hooks: crashAt('copied', 1) }),
    ).toThrow(/simulated stop/);
    fs.mkdirSync(path.join(root, 'rendered'), { recursive: true });
    fs.writeFileSync(path.join(root, 'rendered', 'mine.txt'), 'not ours\n');

    cancelRenderFolderMove(root);

    expect(getPendingRenderFolderMove(root)).toBeNull();
    expect(listFiles(path.join(root, 'rendered'))).toEqual(['mine.txt']);
    expect(listFiles(renderRoot)).toEqual([...before.keys()].sort());
    expect(config(root).renderDir).toBe('palimtex/rendered');
  });

  it('finishes automatically after a stop between the history entry and the config write', () => {
    const root = olderProject();
    const { before } = seed(root);
    expect(() =>
      moveRenderFolder(root, ACTOR, 'rendered', { hooks: crashAt('event_appended') }),
    ).toThrow(/simulated stop/);

    expect(recoverRenderFolderMove(root, ACTOR)).toMatchObject({ toRenderDir: 'rendered' });
    expectMoved(root, before, 'rendered');
  });

  it('finishes deleting sources after a stop during the delete phase, on the next publish', () => {
    const root = olderProject();
    const { before } = seed(root);
    expect(() =>
      moveRenderFolder(root, ACTOR, 'rendered', { hooks: crashAt('deleted', 1) }),
    ).toThrow(/simulated stop/);
    expect(getPendingRenderFolderMove(root)).toMatchObject({ phase: 'committed' });

    const next = publish(root, 'canonical', '2026-11-30T12:00:00.000Z');
    expect(next.artifacts.pdfRelPath).toBe(archived(next));
    expectMoved(root, before, 'rendered');
  });

  it('keeps a source file that changed after it was copied', () => {
    const root = olderProject();
    seed(root);
    const notes = path.join(root, 'palimtex', 'rendered', 'notes.txt');
    const result = moveRenderFolder(root, ACTOR, 'rendered', {
      hooks: {
        onStep: (step) => {
          if (step === 'committed') fs.writeFileSync(notes, 'edited during move\n');
        },
      },
    });
    expect(result.keptChangedSources).toEqual(['palimtex/rendered/notes.txt']);
    expect(fs.readFileSync(notes, 'utf8')).toBe('edited during move\n');
    expect(fs.readFileSync(path.join(root, 'rendered', 'notes.txt'), 'utf8')).toBe('user file\n');
  });

  it('refuses unsafe targets, folders inside palimtex/ and conflicting files, but accepts identical leftovers', () => {
    const root = olderProject();
    seed(root);
    expect(() => moveRenderFolder(root, ACTOR, 'palimtex/rendered')).toThrow(
      /already the render folder/i,
    );
    expect(() => moveRenderFolder(root, ACTOR, 'palimtex/rendered/inner')).toThrow(/inside/i);
    expect(() => moveRenderFolder(root, ACTOR, 'palimtex')).toThrow(/inside|contain/i);
    expect(() => moveRenderFolder(root, ACTOR, 'palimtex/pdfs')).toThrow(/inside palimtex\//i);
    expect(() => moveRenderFolder(root, ACTOR, '../outside')).toThrow(/inside the project/i);

    fs.mkdirSync(path.join(root, 'rendered'), { recursive: true });
    fs.writeFileSync(path.join(root, 'rendered', 'notes.txt'), 'different\n');
    expect(() => moveRenderFolder(root, ACTOR, 'rendered')).toThrow(/different content/i);
    expect(getPendingRenderFolderMove(root)).toBeNull();

    fs.writeFileSync(path.join(root, 'rendered', 'notes.txt'), 'user file\n');
    expect(moveRenderFolder(root, ACTOR, 'rendered').skippedFiles).toBe(1);
  });
});

describe('tidying a project into the one shape (layout check and apply)', () => {
  /** When the loose files below were written, which gives those with no day in their name one. */
  const WRITTEN = new Date(2026, 11, 1, 12);

  function olderProject() {
    const root = makeProject((c) => {
      delete c.renderDir;
    });
    // Builds an older version recorded (Original in palimtex/rendered/archive) and a Proposed one.
    const recorded = publishOlderShape(root, 'canonical', '2026-11-30T18:36:46.000Z');
    const proposed = publish(root, 'proposed', '2026-11-30T18:40:00.000Z');
    const renderRoot = path.join(root, 'palimtex', 'rendered');
    const loose = {
      'main_20261130-080902.pdf': '%PDF-1.4\nold one\n%%EOF\n',
      'main_20261130-080902.synctex.gz': 'sync one',
      'main_redline_20261129-171502.pdf': '%PDF-1.4\nold redline\n%%EOF\n',
      'main.pdf': '%PDF-1.4\nlatest\n%%EOF\n',
      'main.synctex.gz': 'sync latest',
      'notes.txt': 'keep me\n',
    };
    for (const [name, body] of Object.entries(loose)) {
      fs.writeFileSync(path.join(renderRoot, name), body);
      fs.utimesSync(path.join(renderRoot, name), WRITTEN, WRITTEN);
    }
    for (const stale of ['canonical', 'proposed', 'redline', 'shadow-canonical']) {
      fs.mkdirSync(path.join(root, 'palimtex', 'build', stale, 'sections'), { recursive: true });
      fs.writeFileSync(path.join(root, 'palimtex', 'build', stale, 'sections', 'a.tex'), 'x');
    }
    return { root, recorded, proposed, renderRoot };
  }

  it('plans, then tidies: records move in, older PDFs set aside, SyncTeX goes, stale working folders removed', () => {
    const { root, recorded, proposed, renderRoot } = olderProject();
    const plan = planProjectLayout(root);
    expect(plan.matches).toBe(false);
    expect(plan.renderDir).toBe('rendered_pdfs');
    const kinds = (kind: string) =>
      plan.changes.filter((change) => change.kind === kind).map((change) => change.path);
    expect(kinds('render-folder')).toEqual(['(none)']);
    expect(kinds('record-moved')).toEqual([recorded.artifacts.pdfRelPath]);
    expect(kinds('set-aside').sort()).toEqual(
      [
        'palimtex/rendered/main.pdf',
        'palimtex/rendered/main.synctex.gz',
        'palimtex/rendered/main_20261130-080902.pdf',
        'palimtex/rendered/main_20261130-080902.synctex.gz',
        'palimtex/rendered/main_redline_20261129-171502.pdf',
      ].sort(),
    );
    expect(kinds('old-folder-removed')).toEqual([
      'palimtex/build/canonical',
      'palimtex/build/proposed',
      'palimtex/build/redline',
      'palimtex/build/shadow-canonical',
    ]);
    expect(kinds('copy-written')).toEqual(['rendered_pdfs/main.pdf']);
    expect(plan.keptFiles).toEqual(['palimtex/rendered/notes.txt']);
    // Planning changes nothing.
    expect(config(root).renderDir).toBeUndefined();
    expect(fs.existsSync(path.join(renderRoot, 'main.pdf'))).toBe(true);

    applyProjectLayout(root, ACTOR);

    expect(config(root).renderDir).toBe('rendered_pdfs');
    // Only the file PalimTeX did not write stays in the older folder.
    expect(listFiles(renderRoot)).toEqual(['notes.txt']);
    expect(listFiles(path.join(root, 'palimtex', 'build', 'legacy'))).toEqual(
      [
        '2026-11-29/main_redline_20261129-171502.pdf',
        '2026-11-30/main_20261130-080902.pdf',
        '2026-11-30/main_20261130-080902.synctex.gz',
        '2026-12-01/main.pdf',
        '2026-12-01/main.synctex.gz',
      ].sort(),
    );
    for (const stale of ['canonical', 'proposed', 'redline', 'shadow-canonical']) {
      expect(fs.existsSync(path.join(root, 'palimtex', 'build', stale))).toBe(false);
    }
    const builds = readCurrentState(root).pdfBuilds;
    expect(builds.get(recorded.buildId)!.artifacts.pdfRelPath).toBe(archived(recorded));
    expect(getPdfBuildStatus(root, recorded.buildId).artifactAvailability).toBe('available');
    expect(builds.get(proposed.buildId)!.artifacts.pdfRelPath).toBe(proposed.artifacts.pdfRelPath);
    expect(listFiles(path.join(root, 'rendered_pdfs'))).toEqual(['main.pdf']);
    expect(sha256(fs.readFileSync(path.join(root, 'rendered_pdfs', 'main.pdf')))).toBe(
      recorded.pdfSha256,
    );
    // Older files are not invented into history.
    expect(
      listPdfBuildSummaries(root)
        .map((row) => row.build.buildId)
        .sort(),
    ).toEqual([recorded.buildId, proposed.buildId].sort());
    expect(planProjectLayout(root)).toMatchObject({
      matches: true,
      keptFiles: ['palimtex/rendered/notes.txt'],
    });
  });

  it('moves recorded PDFs kept in a render folder archive/ in with their records, and removes the emptied folder', () => {
    const root = makeProject((c) => {
      c.renderDir = 'palimtex/rendered';
    });
    const first = publishOlderShape(root, 'canonical', '2026-11-27T10:00:00.000Z');
    const redline = publishOlderShape(root, 'redline', '2026-11-27T11:00:00.000Z');
    expect(planProjectLayout(root).changes.filter((c) => c.kind === 'record-moved')).toHaveLength(
      2,
    );

    applyProjectLayout(root, ACTOR);

    const builds = readCurrentState(root).pdfBuilds;
    for (const build of [first, redline]) {
      expect(builds.get(build.buildId)!.artifacts.pdfRelPath).toBe(archived(build));
      expect(fs.existsSync(abs(root, build.artifacts.pdfRelPath!))).toBe(false);
      expect(getPdfBuildStatus(root, build.buildId).artifactAvailability).toBe('available');
    }
    expect(fs.existsSync(path.join(root, 'palimtex', 'rendered'))).toBe(false);
    expect(config(root).renderDir).toBe('rendered_pdfs');
  });

  it('continues an interrupted tidying and reports the shape matches afterwards', () => {
    const { root, renderRoot } = olderProject();
    expect(() => applyProjectLayout(root, ACTOR, { hooks: crashAt('copied') })).toThrow(
      /simulated stop/,
    );
    expect(config(root).renderDir).toBeUndefined();
    expect(getPendingRenderFolderMove(root)).toMatchObject({ kind: 'layout', phase: 'copying' });

    applyProjectLayout(root, ACTOR);
    expect(config(root).renderDir).toBe('rendered_pdfs');
    expect(fs.existsSync(path.join(renderRoot, 'main_20261130-080902.pdf'))).toBe(false);
    expect(getPendingRenderFolderMove(root)).toBeNull();
    expect(planProjectLayout(root).matches).toBe(true);
  });

  it('removes a loose copy of a recorded build (and its SyncTeX) instead of keeping it twice', () => {
    const root = makeProject((c) => {
      delete c.renderDir;
    });
    const recorded = publishOlderShape(root, 'canonical', '2026-11-30T18:37:11.000Z');
    const renderRoot = path.join(root, 'palimtex', 'rendered');
    fs.copyFileSync(
      abs(root, recorded.artifacts.pdfRelPath!),
      path.join(renderRoot, 'main_20261130-183646.pdf'),
    );
    fs.writeFileSync(path.join(renderRoot, 'main_20261130-183646.synctex.gz'), 'sync');

    const plan = planProjectLayout(root);
    expect(plan.changes.filter((c) => c.kind === 'copy-removed').map((c) => c.path)).toEqual([
      'palimtex/rendered/main_20261130-183646.pdf',
      'palimtex/rendered/main_20261130-183646.synctex.gz',
    ]);
    expect(plan.changes.some((c) => c.kind === 'set-aside')).toBe(false);

    applyProjectLayout(root, ACTOR);

    expect(fs.existsSync(renderRoot)).toBe(false);
    expect(fs.existsSync(path.join(root, 'palimtex', 'build', 'legacy'))).toBe(false);
    expect(getPdfBuildStatus(root, recorded.buildId).artifactAvailability).toBe('available');
  });

  it('writes a missing current copy from the newest recorded build', () => {
    const root = makeProject();
    publish(root, 'canonical', '2026-11-28T09:00:00.000Z');
    const newest = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const latest = path.join(root, 'rendered_pdfs', 'main.pdf');
    expect(fs.existsSync(latest)).toBe(false);
    expect(planProjectLayout(root).changes).toEqual([
      expect.objectContaining({ kind: 'copy-written', path: 'rendered_pdfs/main.pdf' }),
    ]);

    const result = applyProjectLayout(root, ACTOR);
    expect(result.applied).toEqual([
      expect.objectContaining({ kind: 'copy-written', path: 'rendered_pdfs/main.pdf' }),
    ]);
    expect(sha256(fs.readFileSync(latest))).toBe(newest.pdfSha256);
    expect(planProjectLayout(root).matches).toBe(true);
  });

  it('replaces a stale copy in rendered_pdfs from an older version by the newest Original (KF D43)', () => {
    const root = makeProject((c) => {
      c.renderDir = 'palimtex/rendered';
    });
    const older = publishOlderShape(root, 'canonical', '2026-12-01T09:00:00.000Z');
    const newest = publishOlderShape(root, 'canonical', '2026-12-02T09:00:00.000Z');
    // An older version's output folder still holds the earlier build under the document's name.
    fs.mkdirSync(path.join(root, 'rendered_pdfs'));
    fs.copyFileSync(
      abs(root, older.artifacts.pdfRelPath!),
      path.join(root, 'rendered_pdfs', 'main.pdf'),
    );
    fs.copyFileSync(
      abs(root, newest.artifacts.pdfRelPath!),
      path.join(root, 'palimtex', 'rendered', 'main.pdf'),
    );

    const plan = planProjectLayout(root);
    expect(
      plan.changes
        .filter((c) => c.kind === 'copy-removed')
        .map((c) => c.path)
        .sort(),
    ).toEqual(['palimtex/rendered/main.pdf', 'rendered_pdfs/main.pdf']);
    expect(plan.changes.filter((c) => c.kind === 'copy-written').map((c) => c.path)).toEqual([
      'rendered_pdfs/main.pdf',
    ]);

    applyProjectLayout(root, ACTOR);

    expect(sha256(fs.readFileSync(path.join(root, 'rendered_pdfs', 'main.pdf')))).toBe(
      newest.pdfSha256,
    );
    expect(fs.existsSync(path.join(root, 'palimtex', 'rendered'))).toBe(false);
    expect(planProjectLayout(root).matches).toBe(true);
  });

  it('leaves a file PalimTeX did not write where it is, and lists it', () => {
    const root = makeProject();
    publish(root, 'canonical', '2026-11-28T09:00:00.000Z');
    applyProjectLayout(root, ACTOR);
    fs.mkdirSync(path.join(root, 'rendered_main'));
    fs.writeFileSync(path.join(root, 'rendered_main', 'poster.pdf'), '%PDF-1.4\nmine\n%%EOF\n');

    const plan = planProjectLayout(root);
    expect(plan).toMatchObject({ matches: true, keptFiles: ['rendered_main/poster.pdf'] });
    applyProjectLayout(root, ACTOR);
    expect(fs.readFileSync(path.join(root, 'rendered_main', 'poster.pdf'), 'utf8')).toContain(
      'mine',
    );
  });

  it('removes empty day folders in the archive (KF D44, found while replaying)', () => {
    const root = makeProject();
    publish(root, 'canonical', '2026-11-28T09:00:00.000Z');
    applyProjectLayout(root, ACTOR);
    const empty = path.join(root, 'palimtex', 'build', 'archive', '2026-12-09');
    fs.mkdirSync(empty);
    fs.writeFileSync(path.join(empty, '.DS_Store'), '');

    expect(planProjectLayout(root).changes).toEqual([
      expect.objectContaining({
        kind: 'empty-folder-removed',
        path: 'palimtex/build/archive/2026-12-09',
      }),
    ]);
    applyProjectLayout(root, ACTOR);
    expect(fs.existsSync(empty)).toBe(false);
  });

  it('moves notes backups an older version kept in .palimtex-pdf-backups/ into palimtex/state/pdf-backups/ (KF D47 v6)', () => {
    const root = makeProject();
    applyProjectLayout(root, ACTOR);
    // Notes saved in PDFs here before the folder was a project, by an older version: it named each
    // backup by its PDF's path, at the workspace root or beside the PDF.
    const olderName = (rel: string) =>
      `${sha256(path.join(root, rel)).slice(0, 12)}-${path.posix.basename(rel)}`;
    fs.mkdirSync(path.join(root, 'handouts'));
    fs.writeFileSync(path.join(root, 'handouts', 'paper.pdf'), '%PDF-1.4\nwith a note\n');
    fs.writeFileSync(path.join(root, 'handouts', 'other.pdf'), '%PDF-1.4\nwith a note\n');
    fs.mkdirSync(path.join(root, 'reading'));
    fs.writeFileSync(path.join(root, 'reading', 'read.pdf'), '%PDF-1.4\nwith a note\n');
    const paper = olderName('handouts/paper.pdf');
    const other = olderName('handouts/other.pdf');
    const read = olderName('reading/read.pdf');
    const backups = path.join(root, '.palimtex-pdf-backups');
    fs.mkdirSync(backups);
    fs.writeFileSync(path.join(backups, paper), '%PDF-1.4\nbefore a note\n');
    fs.writeFileSync(path.join(backups, other), '%PDF-1.4\nolder\n');
    fs.mkdirSync(path.join(root, 'reading', '.palimtex-pdf-backups'));
    fs.writeFileSync(
      path.join(root, 'reading', '.palimtex-pdf-backups', read),
      '%PDF-1.4\nreading\n',
    );
    // The project already keeps a different backup under one of those names.
    const kept = path.join(root, 'palimtex', 'state', 'pdf-backups');
    fs.mkdirSync(kept, { recursive: true });
    fs.writeFileSync(path.join(kept, other), '%PDF-1.4\nnewer\n');

    const plan = planProjectLayout(root);
    expect(plan.matches).toBe(false);
    expect(plan.outsidePdfBackups).toEqual([]);
    expect(plan.changes.map((change) => [change.kind, change.path, change.to]).sort()).toEqual(
      [
        ['record-moved', `.palimtex-pdf-backups/${paper}`, `palimtex/state/pdf-backups/${paper}`],
        [
          'record-moved',
          `reading/.palimtex-pdf-backups/${read}`,
          `palimtex/state/pdf-backups/${read}`,
        ],
        [
          'set-aside',
          `.palimtex-pdf-backups/${other}`,
          expect.stringMatching(
            new RegExp(`^palimtex/build/legacy/\\d{4}-\\d{2}-\\d{2}/${other.replace('.', '\\.')}$`),
          ),
        ],
      ].sort(),
    );

    applyProjectLayout(root, ACTOR);

    expect(fs.existsSync(backups)).toBe(false);
    expect(fs.existsSync(path.join(root, 'reading', '.palimtex-pdf-backups'))).toBe(false);
    expect(fs.readdirSync(path.join(root, 'reading'))).toEqual(['read.pdf']);
    expect(listFiles(kept)).toEqual([other, paper, read].sort());
    expect(fs.readFileSync(path.join(kept, other), 'utf8')).toContain('newer');
    expect(listFiles(path.join(root, 'palimtex', 'build', 'legacy'))).toEqual([
      expect.stringMatching(new RegExp(`^\\d{4}-\\d{2}-\\d{2}/${other.replace('.', '\\.')}$`)),
    ]);
    expect(planProjectLayout(root).matches).toBe(true);
  });

  it('leaves a backup an older version kept here of a PDF outside the project, for that PDF’s record on this computer (KF D47 v7)', () => {
    const machine = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-machine-'));
    tempDirs.push(machine);
    const before = process.env[MACHINE_DIR_ENV];
    process.env[MACHINE_DIR_ENV] = machine;
    try {
      const root = makeProject();
      applyProjectLayout(root, ACTOR);
      // A handout elsewhere, given notes in reader mode while this folder was open in VS Code: an
      // older version kept its backup here, at the workspace root.
      const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-elsewhere-'));
      tempDirs.push(elsewhere);
      const handout = path.join(elsewhere, 'handout.pdf');
      fs.writeFileSync(handout, '%PDF-1.4\nwith a note\n');
      const name = `${sha256(handout).slice(0, 12)}-handout.pdf`;
      const backups = path.join(root, '.palimtex-pdf-backups');
      fs.mkdirSync(backups);
      fs.writeFileSync(path.join(backups, name), '%PDF-1.4\nbefore the note\n');

      const plan = planProjectLayout(root);
      expect(plan.changes).toEqual([]);
      expect(plan.matches).toBe(true);
      expect(plan.outsidePdfBackups).toEqual([`.palimtex-pdf-backups/${name}`]);
      expect(plan.keptFiles).toEqual([]);
      applyProjectLayout(root, ACTOR);
      expect(fs.readdirSync(backups)).toEqual([name]);
      expect(fs.existsSync(path.join(root, 'palimtex', 'state', 'pdf-backups', name))).toBe(false);

      // Opened again with this folder open, the handout takes the backup into its record.
      const seen = recordUntrackedPdfOpened(handout, { workspaceRoot: root })!;
      expect(seen.record.versions).toHaveLength(1);
      expect(
        fs.readFileSync(untrackedPdfVersionPath(seen.record, seen.record.versions[0]!), 'utf8'),
      ).toContain('before the note');
      expect(fs.existsSync(backups)).toBe(false);
      expect(planProjectLayout(root)).toMatchObject({ matches: true, outsidePdfBackups: [] });
    } finally {
      if (before === undefined) delete process.env[MACHINE_DIR_ENV];
      else process.env[MACHINE_DIR_ENV] = before;
    }
  });

  describe('says where everything went (KF D129)', () => {
    /** Each file named as moved is at its new place, with what it held, and not at the old one. */
    const expectMoves = (root: string, before: Map<string, string>, report: TidyReport) => {
      for (const { from, to } of report.moved) {
        expect(fs.existsSync(abs(root, from)), from).toBe(false);
        expect(sha256(fs.readFileSync(abs(root, to))), to).toBe(before.get(from));
      }
    };
    const contents = (root: string) =>
      new Map(listFiles(root).map((rel) => [rel, sha256(fs.readFileSync(abs(root, rel)))]));

    it('KF-D129: every file moved, from where to where, what was deleted and what was left; every file there was before is accounted for', () => {
      const { root, recorded } = olderProject();
      const before = contents(root);
      const { report } = applyProjectLayout(root, ACTOR);
      const older = (name: string) => `palimtex/rendered/${name}`;
      const aside = (rel: string) => `palimtex/build/legacy/${rel}`;
      expect(report!.moved.map(({ from, to, what }) => [from, to, what]).sort()).toEqual(
        [
          [recorded.artifacts.pdfRelPath, archived(recorded), 'stored-pdf'],
          [older('main.pdf'), aside('2026-12-01/main.pdf'), 'set-aside'],
          [older('main.synctex.gz'), aside('2026-12-01/main.synctex.gz'), 'set-aside'],
          [
            older('main_20261130-080902.pdf'),
            aside('2026-11-30/main_20261130-080902.pdf'),
            'set-aside',
          ],
          [
            older('main_20261130-080902.synctex.gz'),
            aside('2026-11-30/main_20261130-080902.synctex.gz'),
            'set-aside',
          ],
          [
            older('main_redline_20261129-171502.pdf'),
            aside('2026-11-29/main_redline_20261129-171502.pdf'),
            'set-aside',
          ],
        ].sort(),
      );
      expectMoves(root, before, report!);
      expect(report!.deleted).toEqual(
        ['canonical', 'proposed', 'redline', 'shadow-canonical'].map((name) => ({
          path: `palimtex/build/${name}`,
          what: 'build-folder',
        })),
      );
      expect(report!.written).toEqual([
        { path: 'rendered_pdfs/main.pdf', document: 'main.tex', buildType: 'canonical' },
      ]);
      expect(report!.left).toEqual([{ path: older('notes.txt'), why: 'not-palimtex' }]);
      expect(report!.renderDir).toBe('rendered_pdfs');

      // Nothing went without a word: what is gone is in the report.
      const said = [
        ...report!.moved.map(({ from }) => from),
        ...report!.deleted.map((d) => d.path),
      ];
      const gone = [...before.keys()].filter((rel) => !fs.existsSync(abs(root, rel)));
      expect(
        gone.filter((rel) => !said.some((path) => rel === path || rel.startsWith(`${path}/`))),
      ).toEqual([]);

      // Kept with the project, so that it can be read again; tidying a tidy project keeps it.
      expect(readTidyReport(root)).toEqual(report);
      expect(applyProjectLayout(root, ACTOR).report).toBeUndefined();
      expect(readTidyReport(root)).toEqual(report);
    });

    it('KF-D129 v1: a copy that was deleted is named with where the same PDF is, a SyncTeX only when there is another', () => {
      const root = makeProject((c) => {
        c.renderDir = 'palimtex/rendered';
      });
      const recorded = publishOlderShape(root, 'canonical', '2026-11-30T18:37:11.000Z');
      const copy = (name: string) => `palimtex/rendered/${name}`;
      for (const name of ['main_20261130-183711.pdf', 'main_a.pdf']) {
        fs.copyFileSync(abs(root, recorded.artifacts.pdfRelPath!), abs(root, copy(name)));
      }
      fs.copyFileSync(
        abs(root, recorded.artifacts.synctexRelPath!),
        abs(root, copy('main_20261130-183711.synctex.gz')),
      );
      fs.writeFileSync(abs(root, copy('main_a.synctex.gz')), 'of another build');

      const { report } = applyProjectLayout(root, ACTOR);
      expect(report!.deleted).toEqual([
        { path: copy('main_20261130-183711.pdf'), what: 'copy', keptAt: archived(recorded) },
        { path: copy('main_a.pdf'), what: 'copy', keptAt: archived(recorded) },
        {
          path: copy('main_20261130-183711.synctex.gz'),
          what: 'synctex',
          keptAt: recorded.artifacts.synctexRelPath,
        },
        { path: copy('main_a.synctex.gz'), what: 'synctex' },
      ]);
      for (const { keptAt } of report!.deleted) {
        if (keptAt) expect(fs.existsSync(abs(root, keptAt)), keptAt).toBe(true);
      }
      expect(report!.formerRenderDir).toBe('palimtex/rendered');
      // The emptied folder is named once, not each folder in it.
      expect(report!.emptyFolders).toEqual(['palimtex/rendered']);
    });

    it('KF-D129 v2: stopped after the files were moved and finished by the next render, it is said all the same', () => {
      const { root } = olderProject();
      const before = contents(root);
      expect(() => applyProjectLayout(root, ACTOR, { hooks: crashAt('committed') })).toThrow(
        /simulated stop/,
      );
      publish(root, 'canonical', '2026-12-02T10:00:00.000Z');
      const report = readTidyReport(root)!;
      expect(report.moved).toHaveLength(6);
      expectMoves(root, before, report);
      expect(report.deleted.map(({ path }) => path)).toContain('palimtex/build/shadow-canonical');
    });

    it('KF-D129 v3: stopped after the files were moved and run again, one report has both halves', () => {
      const { root } = olderProject();
      const before = contents(root);
      expect(() => applyProjectLayout(root, ACTOR, { hooks: crashAt('deleted', 2) })).toThrow(
        /simulated stop/,
      );
      const { report } = applyProjectLayout(root, ACTOR);
      expect(report!.moved).toHaveLength(6);
      expectMoves(root, before, report!);
      expect(report!.written.map(({ path }) => path)).toEqual(['rendered_pdfs/main.pdf']);
      expect(readTidyReport(root)).toEqual(report);
    });

    it('KF-D129 v4: a file that changed meanwhile stays, and is named as left with where its earlier copy is', () => {
      const { root, renderRoot } = olderProject();
      const { report } = applyProjectLayout(root, ACTOR, {
        hooks: {
          onStep: (step) => {
            if (step === 'committed') {
              fs.writeFileSync(path.join(renderRoot, 'main_20261130-080902.pdf'), 'written anew');
            }
          },
        },
      });
      const changed = 'palimtex/rendered/main_20261130-080902.pdf';
      expect(report!.moved.map(({ from }) => from)).not.toContain(changed);
      expect(report!.left).toContainEqual({
        path: changed,
        why: 'changed',
        copy: 'palimtex/build/legacy/2026-11-30/main_20261130-080902.pdf',
      });
      expect(fs.readFileSync(abs(root, changed), 'utf8')).toBe('written anew');
    });

    it('KF-D129 v5: when something after the moves fails, the moves are said, and the failure too', () => {
      const { root } = olderProject();
      // A file has the name of the folder the current PDFs go to.
      fs.writeFileSync(path.join(root, 'rendered_pdfs'), 'a list of PDFs\n');
      expect(() => applyProjectLayout(root, ACTOR)).toThrow(/rendered_pdfs/);
      expect(readTidyReport(root)!.moved).toHaveLength(6);
    });

    /** Nothing in this folder can be removed while `fn` runs, as when another program holds it. */
    const whileLocked = <T>(dir: string, fn: () => T): T => {
      fs.chmodSync(dir, 0o555);
      try {
        return fn();
      } finally {
        fs.chmodSync(dir, 0o755);
      }
    };

    it('KF-D129 v22: stopped by a copy that cannot be deleted, what was moved and deleted until then is said, however often it stops', () => {
      const root = makeProject((c) => {
        c.renderDir = 'palimtex/rendered';
      });
      const recorded = publishOlderShape(root, 'canonical', '2026-11-30T18:37:11.000Z');
      const from = recorded.artifacts.pdfRelPath!;
      const copies = ['rendered_main', 'rendered_supplementary'].map((dir) => {
        fs.mkdirSync(path.join(root, dir));
        fs.copyFileSync(abs(root, from), path.join(root, dir, 'main.pdf'));
        return { path: `${dir}/main.pdf`, what: 'copy', keptAt: archived(recorded) };
      });
      const moved = [{ from, to: archived(recorded), what: 'stored-pdf' }];
      whileLocked(path.join(root, 'rendered_supplementary'), () => {
        for (const run of ['first', 'again']) {
          expect(() => applyProjectLayout(root, ACTOR), run).toThrow(/rendered_supplementary/);
          expect(fs.existsSync(path.join(root, 'rendered_supplementary', 'main.pdf'))).toBe(true);
          expect(readTidyReport(root), run).toMatchObject({ moved, deleted: [copies[0]] });
          // Only what the run after it finds: not the report of the one before.
          fs.rmSync(path.join(root, 'palimtex', 'state', 'last-tidying.json'));
        }
      });
      const { report } = applyProjectLayout(root, ACTOR);
      expect(report).toMatchObject({ moved, deleted: copies, renderDir: 'rendered_pdfs' });
    });

    it('KF-D129 v23: stopped before anything went, there is no report', () => {
      const { root, renderRoot } = olderProject();
      // Copying fails: a file is where a folder for the set-aside ones has to be.
      fs.writeFileSync(path.join(root, 'palimtex', 'build', 'legacy'), 'in the way\n');
      const before = listFiles(renderRoot);
      expect(() => applyProjectLayout(root, ACTOR)).toThrow();
      expect(listFiles(renderRoot)).toEqual(before);
      expect(readTidyReport(root)).toBeUndefined();
    });

    it('KF-D183 v1: a report of tidying that stopped before its end says so, until it is run to the end', () => {
      const { root } = olderProject();
      const stop = { hooks: crashAt('committed') };
      expect(() => applyProjectLayout(root, ACTOR, stop)).toThrow(/simulated stop/);
      // Nothing had gone from its old place yet, so there is no report to say it.
      expect(readTidyReport(root)).toBeUndefined();
      const held = path.join(root, 'palimtex', 'build', 'proposed', 'sections');
      whileLocked(held, () => {
        for (const run of ['first', 'again']) {
          expect(() => applyProjectLayout(root, ACTOR), run).toThrow(/proposed/);
          expect(readTidyReport(root), run).toMatchObject({ stopped: true });
        }
      });
      const { report } = applyProjectLayout(root, ACTOR);
      expect(report!.stopped).toBeUndefined();
      expect(readTidyReport(root)).toEqual(report);
    });

    it('KF-D183 v2: so does one that failed after the moves, and not one that a render finished', () => {
      const { root } = olderProject();
      fs.writeFileSync(path.join(root, 'rendered_pdfs'), 'a list of PDFs\n');
      expect(() => applyProjectLayout(root, ACTOR)).toThrow(/rendered_pdfs/);
      expect(readTidyReport(root)).toMatchObject({ stopped: true });

      const other = olderProject().root;
      const stop = { hooks: crashAt('committed') };
      expect(() => applyProjectLayout(other, ACTOR, stop)).toThrow(/simulated stop/);
      publish(other, 'canonical', '2026-12-02T10:00:00.000Z');
      expect(readTidyReport(other)!.moved).toHaveLength(6);
      expect(readTidyReport(other)!.stopped).toBeUndefined();
    });

    it('KF-D129 v24: run again after a stop, the working folders the stopped run deleted are in the report too', () => {
      const { root } = olderProject();
      const build = path.join(root, 'palimtex', 'build');
      const named = (report?: TidyReport) =>
        report?.deleted.map(({ path: rel }) => path.posix.basename(rel));
      whileLocked(path.join(build, 'proposed', 'sections'), () => {
        expect(() => applyProjectLayout(root, ACTOR)).toThrow(/proposed/);
      });
      expect(fs.readdirSync(build)).not.toContain('canonical');
      expect(named(readTidyReport(root))).toEqual(['canonical']);
      const { report } = applyProjectLayout(root, ACTOR);
      expect(named(report)).toEqual(['canonical', 'proposed', 'redline', 'shadow-canonical']);
    });

    it('KF-D129 v6: a report that cannot be kept does not stop the tidying, and one that cannot be read is none', () => {
      const { root } = olderProject();
      const kept = path.join(root, 'palimtex', 'state', 'last-tidying.json');
      fs.mkdirSync(kept, { recursive: true });
      const { report } = applyProjectLayout(root, ACTOR);
      expect(report!.moved).toHaveLength(6);
      expect(readTidyReport(root)).toBeUndefined();
      expect(planProjectLayout(root).matches).toBe(true);

      fs.rmdirSync(kept);
      for (const text of ['{', '[]', 'null', '{"schemaVersion":1}', '{"schemaVersion":2}']) {
        fs.writeFileSync(kept, text);
        expect(readTidyReport(root), text).toBeUndefined();
      }
    });
  });

  describe('a damaged stored PDF does not cost the good copy (KF D150)', () => {
    /** How a sync, a full disk or another program can leave a stored PDF. */
    const DAMAGE: Record<string, (whole: Buffer) => Buffer> = {
      empty: () => Buffer.alloc(0),
      'cut short': (whole) => whole.subarray(0, 12),
      'as long as before, of zeros': (whole) => Buffer.alloc(whole.length),
      'changed by another program': (whole) =>
        Buffer.concat([whole, Buffer.from('% a note of the person\n')]),
    };
    const older = (name: string) => `rendered_main/${name}`;

    /** A paper whose stored PDF has a copy in an older folder, each as it was built. */
    function withCopy(names = [older('main.pdf')]) {
      const root = makeProject();
      const build = publish(root, 'canonical', '2026-11-30T18:37:11.000Z');
      const stored = build.artifacts.pdfRelPath!;
      const whole = fs.readFileSync(abs(root, stored));
      for (const name of [...names, 'rendered_pdfs/main.pdf']) {
        fs.mkdirSync(path.dirname(abs(root, name)), { recursive: true });
        fs.writeFileSync(abs(root, name), whole);
      }
      return { root, build, stored, whole };
    }

    it.each(Object.keys(DAMAGE))(
      'original: %s: the copy takes its place, and that is said',
      (how) => {
        const { root, build, stored, whole } = withCopy();
        const damaged = DAMAGE[how]!(whole);
        fs.writeFileSync(abs(root, stored), damaged);

        const { report, applied } = applyProjectLayout(root, ACTOR);
        expect(fs.readFileSync(abs(root, stored))).toEqual(whole);
        expect(getPdfBuildStatus(root, build.buildId).artifactAvailability).toBe('available');
        expect(fs.existsSync(abs(root, older('main.pdf')))).toBe(false);
        expect(report!.moved).toContainEqual({
          ...{ from: older('main.pdf'), to: stored, what: 'mended' },
        });
        expect(report!.deleted).toEqual([]);
        expect(applied).toContainEqual({
          ...{ kind: 'record-mended', path: older('main.pdf'), to: stored },
          detail:
            'the PDF PalimTeX keeps was damaged; this copy of it was whole and has its place now',
        });
        expect(applied.map(({ kind }) => kind)).not.toContain('copy-removed');
        // What another program had made of it is not thrown away; a part of the same PDF is nothing.
        const aside = report!.moved.filter(({ what }) => what === 'set-aside');
        const isPart = how === 'empty' || how === 'cut short';
        expect(aside.map(({ from }) => from)).toEqual(isPart ? [] : [stored]);
        for (const { to } of aside) expect(fs.readFileSync(abs(root, to))).toEqual(damaged);
        expect(planProjectLayout(root).matches).toBe(true);
      },
    );

    it('v1: the list of what tidying would do says so before, without reading the stored PDF', () => {
      const { root, stored } = withCopy();
      fs.truncateSync(abs(root, stored), 0);
      const plan = planProjectLayout(root);
      expect(plan.changes).toContainEqual({
        ...{ kind: 'record-mended', path: older('main.pdf'), to: stored },
        detail: 'the PDF PalimTeX keeps is damaged; this copy of it is whole and takes its place',
      });
      expect(summarizeLayoutPlan(plan)).toContain('put 1 whole copy in the place of a damaged PDF');
      expect(fs.statSync(abs(root, stored)).size).toBe(0);
    });

    it('v2: of two copies the first takes the place, and the other goes as a copy of it', () => {
      const names = [older('main_20261130-183711.pdf'), older('main.pdf')];
      const { root, stored, whole } = withCopy(names);
      fs.truncateSync(abs(root, stored), 0);
      const { report } = applyProjectLayout(root, ACTOR);
      expect(fs.readFileSync(abs(root, stored))).toEqual(whole);
      expect(report!.moved).toEqual([{ from: names[0], to: stored, what: 'mended' }]);
      expect(report!.deleted).toEqual([{ path: names[1], what: 'copy', keptAt: stored }]);
    });

    it('v3: one PDF stored for two builds: each damaged one gets it, a whole one stays as it is', () => {
      const { root, build, stored, whole } = withCopy();
      const again = publish(root, 'canonical', '2026-12-01T10:00:00.000Z', whole);
      expect(again.pdfSha256).toBe(build.pdfSha256);
      fs.truncateSync(abs(root, stored), 0);
      const { report } = applyProjectLayout(root, ACTOR);
      for (const { artifacts } of [build, again]) {
        expect(fs.readFileSync(abs(root, artifacts.pdfRelPath!))).toEqual(whole);
      }
      expect(report!.moved).toEqual([{ from: older('main.pdf'), to: stored, what: 'mended' }]);
    });

    it('v4: a stored PDF that cannot be read just now: nothing goes, and the page says why', () => {
      const { root, stored, whole } = withCopy();
      fs.truncateSync(abs(root, stored), 0);
      fs.chmodSync(abs(root, stored), 0o000);
      const { report, applied, notCompared } = applyProjectLayout(root, ACTOR);
      expect(fs.readFileSync(abs(root, older('main.pdf')))).toEqual(whole);
      expect(notCompared).toEqual([older('main.pdf')]);
      // Nothing was done, so the page of the last tidying is not replaced by an empty one.
      expect(report).toBeUndefined();
      expect(applied.map(({ kind }) => kind)).not.toContain('copy-removed');
      // Once it can be read, the next tidying puts it right.
      fs.chmodSync(abs(root, stored), 0o644);
      applyProjectLayout(root, ACTOR);
      expect(fs.readFileSync(abs(root, stored))).toEqual(whole);
      expect(fs.existsSync(abs(root, older('main.pdf')))).toBe(false);
    });

    it('v5: a folder that cannot be written to: the copy stays, and is named with the reason', () => {
      const { root, stored } = withCopy([older('main.pdf'), older('main_old.pdf')]);
      fs.writeFileSync(abs(root, older('main_other.pdf')), '%PDF-1.4\nin no record\n%%EOF\n');
      fs.truncateSync(abs(root, stored), 0);
      const dir = path.dirname(abs(root, stored));
      fs.chmodSync(dir, 0o555);
      const { report } = applyProjectLayout(root, ACTOR);
      fs.chmodSync(dir, 0o755);
      expect(report!.left).toEqual(
        ['main_old.pdf', 'main.pdf'].map((name) => ({
          ...{ path: older(name), why: 'not-compared' },
        })),
      );
      for (const { path: rel } of report!.left) expect(fs.existsSync(abs(root, rel))).toBe(true);
    });

    it('v6: stopped once the good copy was in its place, the next run has it in its report', () => {
      const { root, stored, whole } = withCopy();
      fs.truncateSync(abs(root, stored), 0);
      expect(() => applyProjectLayout(root, ACTOR, { hooks: crashAt('mended') })).toThrow(
        /simulated stop/,
      );
      expect(fs.readFileSync(abs(root, stored))).toEqual(whole);
      expect(fs.existsSync(abs(root, older('main.pdf')))).toBe(true);
      const { report } = applyProjectLayout(root, ACTOR);
      expect(report!.moved).toEqual([{ from: older('main.pdf'), to: stored, what: 'mended' }]);
      expect(report!.deleted).toEqual([]);
    });

    it('v7: a damaged SyncTeX beside such a copy is put right too', () => {
      const { root, build } = withCopy();
      const synctex = build.artifacts.synctexRelPath!;
      const whole = fs.readFileSync(abs(root, synctex));
      fs.writeFileSync(abs(root, older('main.synctex.gz')), whole);
      fs.truncateSync(abs(root, synctex), 3);
      applyProjectLayout(root, ACTOR);
      expect(fs.readFileSync(abs(root, synctex))).toEqual(whole);
      expect(fs.existsSync(abs(root, older('main.synctex.gz')))).toBe(false);
    });
  });

  it('waits for a pending render folder move, and says so', () => {
    const root = makeProject((c) => {
      c.renderDir = 'palimtex/rendered';
    });
    publishOlderShape(root, 'canonical', '2026-11-28T09:00:00.000Z');
    expect(() => moveRenderFolder(root, ACTOR, 'pdfs', { hooks: crashAt('copied') })).toThrow(
      /simulated stop/,
    );
    const plan = planProjectLayout(root);
    expect(plan.blockedBy).toMatch(/move to pdfs is pending/);
    expect(() => applyProjectLayout(root, ACTOR)).toThrow(/move to pdfs is pending/);
    expect(config(root).renderDir).toBe('palimtex/rendered');
  });
});

describe('cleanup of recorded PDFs', () => {
  it('removes recorded PDFs of an older render folder and empty date folders but keeps older files', () => {
    const root = makeProject((c) => {
      c.renderDir = 'palimtex/rendered';
    });
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const old = publishOlderShape(root, 'canonical', '2026-11-27T12:00:00.000Z');
    const shared = publishOlderShape(root, 'canonical', '2026-11-28T12:00:00.000Z');
    publishOlderShape(root, 'canonical', '2026-11-29T12:00:00.000Z');
    const sharedDir = path.dirname(abs(root, shared.artifacts.pdfRelPath!));
    fs.writeFileSync(path.join(sharedDir, 'main_000001.pdf'), '%PDF-1.4\nlegacy\n%%EOF\n');

    const result = cleanupPdfArchive(root, ACTOR, { now: '2026-11-30T00:00:00.000Z' });

    expect(result.removedBuildIds.sort()).toEqual([old.buildId, shared.buildId].sort());
    expect(fs.existsSync(path.dirname(abs(root, old.artifacts.pdfRelPath!)))).toBe(false);
    expect(fs.readdirSync(sharedDir)).toEqual(['main_000001.pdf']);
    expect(fs.existsSync(path.dirname(abs(root, old.artifacts.manifestRelPath)))).toBe(false);
  });

  it('leaves no empty day folder in palimtex/build/archive behind (KF D44, found while replaying)', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const old = publish(root, 'proposed', '2026-11-27T12:00:00.000Z');
    publish(root, 'proposed', '2026-11-29T12:00:00.000Z');
    const oldDay = path.dirname(path.dirname(abs(root, old.artifacts.manifestRelPath)));

    const result = cleanupPdfArchive(root, ACTOR, { now: '2026-11-30T00:00:00.000Z' });

    expect(result.removedBuildIds).toEqual([old.buildId]);
    expect(fs.existsSync(oldDay)).toBe(false);
  });
});
