import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_RENDER_DIR,
  type EventActor,
  type PdfBuildRecord,
  type PdfBuildType,
  type RenderMoveStep,
  cancelRenderFolderMove,
  captureSourceSnapshot,
  cleanupPdfArchive,
  getPdfBuildStatus,
  getPendingRenderFolderMove,
  initProject,
  listPdfBuildSummaries,
  moveRenderFolder,
  organizeRenderFolder,
  planRenderFolderOrganize,
  publishPdfBuild,
  readCurrentState,
  recoverPdfPublications,
  recoverRenderFolderMove,
  resolveRenderDir,
  sha256,
  transact,
  updatePdfArchiveSettings,
} from '@palimtex/core';

const ACTOR: EventActor = { kind: 'system', name: 'render-test' };
const tempDirs: string[] = [];
let counter = 0;

afterEach(() => {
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

function publish(root: string, buildType: PdfBuildType, publishedAt: string): PdfBuildRecord {
  counter += 1;
  const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-render-artifacts-'));
  tempDirs.push(dir);
  const pdfPath = path.join(dir, 'out.pdf');
  const synctexPath = path.join(dir, 'out.synctex.gz');
  fs.writeFileSync(pdfPath, `%PDF-1.4\n% build ${counter}\ntrailer\n<<>>\n%%EOF\n`);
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
  it('defaults new projects to palimtex/rendered and rejects folders outside the project', () => {
    const root = makeProject();
    expect(DEFAULT_RENDER_DIR).toBe('palimtex/rendered');
    expect(config(root).renderDir).toBe('palimtex/rendered');
    expect(resolveRenderDir(root, 'palimtex/rendered')).toBe(
      path.join(root, 'palimtex', 'rendered'),
    );
    expect(() => resolveRenderDir(root, '../elsewhere')).toThrow(/inside the project/i);
    expect(() => resolveRenderDir(root, path.join(os.tmpdir(), 'x'))).toThrow(/project-relative/i);
    expect(() => resolveRenderDir(root, 'palimtex/build/pdfs')).toThrow(/reserved/i);
    expect(() => resolveRenderDir(root, '.')).toThrow(/project root/i);
  });

  it('records Original and Redline PDFs under archive/<local date>, keeping Proposed internal', () => {
    const root = makeProject();
    const at = '2026-11-30T18:36:46.000Z';
    const { date, time } = local(at);
    const canonical1 = publish(root, 'canonical', at);
    const canonical2 = publish(root, 'canonical', at);
    const redline = publish(root, 'redline', at);
    const proposed = publish(root, 'proposed', at);

    expect(canonical1.artifacts.pdfRelPath).toBe(
      `palimtex/rendered/archive/${date}/main_${time}.pdf`,
    );
    expect(canonical2.artifacts.pdfRelPath).toBe(
      `palimtex/rendered/archive/${date}/main_${time}-2.pdf`,
    );
    expect(redline.artifacts.pdfRelPath).toBe(
      `palimtex/rendered/archive/${date}/main_redline_${time}.pdf`,
    );
    // The build archive is filed on the local day too (KF D19).
    expect(proposed.artifacts.pdfRelPath).toBe(
      `palimtex/build/archive/${date}/${proposed.buildId}/manuscript.pdf`,
    );
    for (const build of [canonical1, canonical2, redline]) {
      const archiveDir = path.dirname(abs(root, build.artifacts.manifestRelPath));
      expect(fs.readdirSync(archiveDir).sort()).toEqual(['manifest.json', 'manuscript.synctex.gz']);
      expect(sha256(fs.readFileSync(abs(root, build.artifacts.pdfRelPath!)))).toBe(build.pdfSha256);
      expect(getPdfBuildStatus(root, build.buildId).artifactAvailability).toBe('available');
    }
    expect(listFiles(path.join(root, 'palimtex', 'rendered'))).toEqual([
      `archive/${date}/main_${time}-2.pdf`,
      `archive/${date}/main_${time}.pdf`,
      `archive/${date}/main_redline_${time}.pdf`,
    ]);
  });

  it('publishes into a configured render folder and treats missing renderDir as the default', () => {
    const custom = makeProject((c) => {
      c.renderDir = 'out/pdfs';
    });
    const at = '2026-11-29T09:00:00.000Z';
    expect(publish(custom, 'canonical', at).artifacts.pdfRelPath).toBe(
      `out/pdfs/archive/${local(at).date}/main_${local(at).time}.pdf`,
    );

    const legacy = makeProject((c) => {
      delete c.renderDir;
    });
    expect(publish(legacy, 'canonical', at).artifacts.pdfRelPath).toMatch(
      /^palimtex\/rendered\/archive\//,
    );
    expect(config(legacy).renderDir).toBeUndefined();
  });

  it('removes interrupted publication temp PDFs but never legacy PDFs during recovery', () => {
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
});

describe('moving the render folder (copy, verify, commit, delete)', () => {
  function seed(root: string) {
    const original = publish(root, 'canonical', '2026-11-28T09:00:00.000Z');
    const redline = publish(root, 'redline', '2026-11-29T09:00:00.000Z');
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
    const root = makeProject();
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
    const root = makeProject();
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

    // New builds keep landing in the old folder while the move is pending.
    const during = publish(root, 'canonical', '2026-11-30T09:00:00.000Z');
    expect(during.artifacts.pdfRelPath).toMatch(/^palimtex\/rendered\/archive\//);
    before.set(during.artifacts.pdfRelPath!.slice('palimtex/rendered/'.length), during.pdfSha256);

    // Choosing the same target again continues: skips verified copies and includes new files.
    const continued = moveRenderFolder(root, ACTOR, 'rendered');
    expect(continued.skippedFiles).toBeGreaterThan(0);
    expectMoved(root, before, 'rendered');
    expect(getPdfBuildStatus(root, during.buildId).artifactAvailability).toBe('available');
  });

  it('cancels an interrupted move by deleting only verified copies', () => {
    const root = makeProject();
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
    const root = makeProject();
    const { before } = seed(root);
    expect(() =>
      moveRenderFolder(root, ACTOR, 'rendered', { hooks: crashAt('event_appended') }),
    ).toThrow(/simulated stop/);

    expect(recoverRenderFolderMove(root, ACTOR)).toMatchObject({ toRenderDir: 'rendered' });
    expectMoved(root, before, 'rendered');
  });

  it('finishes deleting sources after a stop during the delete phase, on the next publish', () => {
    const root = makeProject();
    const { before } = seed(root);
    expect(() =>
      moveRenderFolder(root, ACTOR, 'rendered', { hooks: crashAt('deleted', 1) }),
    ).toThrow(/simulated stop/);
    expect(getPendingRenderFolderMove(root)).toMatchObject({ phase: 'committed' });

    const next = publish(root, 'canonical', '2026-11-30T12:00:00.000Z');
    expect(next.artifacts.pdfRelPath).toMatch(/^rendered\/archive\//);
    before.set(next.artifacts.pdfRelPath!.slice('rendered/'.length), next.pdfSha256);
    expectMoved(root, before, 'rendered');
  });

  it('keeps a source file that changed after it was copied', () => {
    const root = makeProject();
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

  it('refuses unsafe targets and conflicting files, but accepts identical leftovers', () => {
    const root = makeProject();
    seed(root);
    expect(() => moveRenderFolder(root, ACTOR, 'palimtex/rendered')).toThrow(
      /already the render folder/i,
    );
    expect(() => moveRenderFolder(root, ACTOR, 'palimtex/rendered/inner')).toThrow(/inside/i);
    expect(() => moveRenderFolder(root, ACTOR, 'palimtex')).toThrow(/inside|contain/i);
    expect(() => moveRenderFolder(root, ACTOR, '../outside')).toThrow(/inside the project/i);

    fs.mkdirSync(path.join(root, 'rendered'), { recursive: true });
    fs.writeFileSync(path.join(root, 'rendered', 'notes.txt'), 'different\n');
    expect(() => moveRenderFolder(root, ACTOR, 'rendered')).toThrow(/different content/i);
    expect(getPendingRenderFolderMove(root)).toBeNull();

    fs.writeFileSync(path.join(root, 'rendered', 'notes.txt'), 'user file\n');
    expect(moveRenderFolder(root, ACTOR, 'rendered').skippedFiles).toBe(1);
  });
});

describe('one-time setup and Organize', () => {
  function legacyProject() {
    const root = makeProject((c) => {
      delete c.renderDir;
    });
    // Recorded builds published before setup (default folder) and an old-layout build record.
    const recorded = publish(root, 'canonical', '2026-11-30T18:36:46.000Z');
    const proposed = publish(root, 'proposed', '2026-11-30T18:40:00.000Z');
    const renderRoot = path.join(root, 'palimtex', 'rendered');
    fs.mkdirSync(renderRoot, { recursive: true });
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
    }
    for (const stale of ['canonical', 'proposed', 'redline', 'shadow-canonical']) {
      fs.mkdirSync(path.join(root, 'palimtex', 'build', stale, 'sections'), { recursive: true });
      fs.writeFileSync(path.join(root, 'palimtex', 'build', stale, 'sections', 'a.tex'), 'x');
    }
    return { root, recorded, proposed, renderRoot };
  }

  it('previews and performs setup: files legacy PDFs, moves SyncTeX, removes stale scratch', () => {
    const { root, recorded, proposed, renderRoot } = legacyProject();
    const plan = planRenderFolderOrganize(root, { renderDir: 'palimtex/rendered' });
    expect(plan.needsSetup).toBe(true);
    expect(plan.legacyPdfCount).toBe(2);
    expect(plan.staleDirs.sort()).toEqual([
      'palimtex/build/canonical',
      'palimtex/build/proposed',
      'palimtex/build/redline',
      'palimtex/build/shadow-canonical',
    ]);

    organizeRenderFolder(root, ACTOR, { renderDir: 'palimtex/rendered' });

    const { date, time } = local(recorded.publishedAt);
    expect(listFiles(renderRoot)).toEqual(
      [
        'archive/2026-11-29/main_redline_171502.pdf',
        'archive/2026-11-30/main_080902.pdf',
        `archive/${date}/main_${time}.pdf`,
        'main.pdf',
        'notes.txt',
      ].sort(),
    );
    expect(listFiles(path.join(root, 'palimtex', 'build', 'legacy'))).toEqual([
      '2026-11-30/main_080902.synctex.gz',
      'main.synctex.gz',
    ]);
    for (const stale of ['canonical', 'proposed', 'redline', 'shadow-canonical']) {
      expect(fs.existsSync(path.join(root, 'palimtex', 'build', stale))).toBe(false);
    }
    expect(config(root).renderDir).toBe('palimtex/rendered');
    expect(getPdfBuildStatus(root, recorded.buildId).artifactAvailability).toBe('available');
    expect(readCurrentState(root).pdfBuilds.get(proposed.buildId)!.artifacts.pdfRelPath).toBe(
      proposed.artifacts.pdfRelPath,
    );
    // Legacy PDFs are not invented into history.
    expect(
      listPdfBuildSummaries(root)
        .map((row) => row.build.buildId)
        .sort(),
    ).toEqual([recorded.buildId, proposed.buildId].sort());
  });

  it('relocates old-layout recorded PDFs from palimtex/build/archive into the render folder', () => {
    const root = makeProject();
    const old = publish(root, 'canonical', '2026-11-27T10:00:00.000Z');
    // Reproduce a build published by the previous layout: PDF beside its manifest.
    const oldLayoutRel = `${path.posix.dirname(old.artifacts.manifestRelPath)}/manuscript.pdf`;
    fs.renameSync(abs(root, old.artifacts.pdfRelPath!), abs(root, oldLayoutRel));
    transact(root, ACTOR, () => [
      {
        type: 'pdf.artifacts_relocated',
        payload: {
          moveId: 'previous-layout',
          toRenderDir: 'palimtex/rendered',
          builds: [{ buildId: old.buildId, pdfRelPath: oldLayoutRel }],
        },
      },
    ]);
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('available');
    expect(planRenderFolderOrganize(root).relocatedBuildCount).toBe(1);

    organizeRenderFolder(root, ACTOR);

    const { date, time } = local(old.publishedAt);
    expect(readCurrentState(root).pdfBuilds.get(old.buildId)!.artifacts.pdfRelPath).toBe(
      `palimtex/rendered/archive/${date}/main_${time}.pdf`,
    );
    expect(fs.existsSync(abs(root, oldLayoutRel))).toBe(false);
    expect(getPdfBuildStatus(root, old.buildId).artifactAvailability).toBe('available');
  });

  it('continues an interrupted setup and reports "already organized" afterwards', () => {
    const { root, renderRoot } = legacyProject();
    expect(() =>
      organizeRenderFolder(root, ACTOR, {
        renderDir: 'palimtex/rendered',
        hooks: crashAt('copied'),
      }),
    ).toThrow(/simulated stop/);
    expect(config(root).renderDir).toBeUndefined();
    expect(getPendingRenderFolderMove(root)).toMatchObject({ kind: 'organize', phase: 'copying' });

    organizeRenderFolder(root, ACTOR, { renderDir: 'palimtex/rendered' });
    expect(config(root).renderDir).toBe('palimtex/rendered');
    expect(fs.existsSync(path.join(renderRoot, 'main_20261130-080902.pdf'))).toBe(false);

    const again = planRenderFolderOrganize(root);
    expect(again.needsSetup).toBe(false);
    expect(again.isOrganized).toBe(true);
  });

  it('folds a loose copy of a recorded build into that build instead of archiving it twice', () => {
    const root = makeProject((c) => {
      delete c.renderDir;
    });
    const recorded = publish(root, 'canonical', '2026-11-30T18:37:11.000Z');
    const renderRoot = path.join(root, 'palimtex', 'rendered');
    const loose = path.join(renderRoot, 'main_20261130-183646.pdf');
    fs.copyFileSync(abs(root, recorded.artifacts.pdfRelPath!), loose);

    const plan = planRenderFolderOrganize(root, { renderDir: 'palimtex/rendered' });
    expect(plan.legacyPdfCount).toBe(0);
    expect(plan.duplicatePdfCount).toBe(1);

    organizeRenderFolder(root, ACTOR, { renderDir: 'palimtex/rendered' });

    const { date, time } = local(recorded.publishedAt);
    expect(listFiles(renderRoot)).toEqual([`archive/${date}/main_${time}.pdf`, 'main.pdf']);
    expect(getPdfBuildStatus(root, recorded.buildId).artifactAvailability).toBe('available');
  });

  it('Organize restores a missing latest copy from the newest recorded build', () => {
    const root = makeProject();
    publish(root, 'canonical', '2026-11-28T09:00:00.000Z');
    const newest = publish(root, 'canonical', '2026-11-29T09:00:00.000Z');
    const latest = path.join(root, 'palimtex', 'rendered', 'main.pdf');
    expect(fs.existsSync(latest)).toBe(false);
    expect(planRenderFolderOrganize(root).missingLatestCopies).toEqual([
      'palimtex/rendered/main.pdf',
    ]);

    const result = organizeRenderFolder(root, ACTOR);
    expect(result.restoredLatestCopies).toEqual(['palimtex/rendered/main.pdf']);
    expect(sha256(fs.readFileSync(latest))).toBe(newest.pdfSha256);
    expect(planRenderFolderOrganize(root).isOrganized).toBe(true);
  });
});

describe('cleanup in the render folder', () => {
  it('removes recorded render-folder PDFs and empty date folders but keeps legacy files', () => {
    const root = makeProject();
    updatePdfArchiveSettings(root, { recentBuilds: 1, dailyCanonicalDays: 0 });
    const old = publish(root, 'canonical', '2026-11-27T12:00:00.000Z');
    const shared = publish(root, 'canonical', '2026-11-28T12:00:00.000Z');
    publish(root, 'canonical', '2026-11-29T12:00:00.000Z');
    const sharedDir = path.dirname(abs(root, shared.artifacts.pdfRelPath!));
    fs.writeFileSync(path.join(sharedDir, 'main_000001.pdf'), '%PDF-1.4\nlegacy\n%%EOF\n');

    const result = cleanupPdfArchive(root, ACTOR, { now: '2026-11-30T00:00:00.000Z' });

    expect(result.removedBuildIds.sort()).toEqual([old.buildId, shared.buildId].sort());
    expect(fs.existsSync(path.dirname(abs(root, old.artifacts.pdfRelPath!)))).toBe(false);
    expect(fs.readdirSync(sharedDir)).toEqual(['main_000001.pdf']);
    expect(fs.existsSync(path.dirname(abs(root, old.artifacts.manifestRelPath)))).toBe(false);
  });
});
