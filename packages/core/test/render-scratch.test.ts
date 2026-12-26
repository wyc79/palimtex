/**
 * Where builds compile, and that nothing is left behind (D3 in docs/known-failures.md): every
 * render copies the document into its own scratch folder (`palimtex/build/work/<job>` in a local
 * project, the system temp folder for a cloud-synced one), keeps only the PDF and SyncTeX the
 * build needs, and removes the folder; archive cleanup removes folders builds left behind.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type RenderPdfResult,
  type RenderProgress,
  cleanupPdfArchive,
  initProject,
  isContained,
  listPdfBuilds,
  locatePdfPointInSource,
  mapSynctexInputToProjectRelPath,
  planPdfArchiveCleanup,
  renderPdf,
  renderPdfAsync,
  resolveSourceOffsetsToPdfBoxes,
  setProjectRoots,
  sha256,
} from '@palimtex/core';
import { createBuildJobDir } from '../src/project/scratch.js';
import { computerName } from '../src/util/this-computer.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const ACTOR = { kind: 'human' as const, name: 'reviewer' };
const INTRO = 'sections/introduction.tex';
const INTRO_PHRASE = 'Collaborative academic writing';
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function copyPaper(parent: string): string {
  fs.cpSync(BASIC_PAPER, parent, { recursive: true });
  initProject(parent, { rootTex: 'main.tex' });
  return parent;
}

function localProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-scratch-'));
  tempDirs.push(dir);
  return copyPaper(dir);
}

/** A project inside a folder named like a cloud-synced one (Dropbox). */
function cloudProject(): string {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-scratch-cloud-'));
  tempDirs.push(outer);
  const dir = path.join(outer, 'Dropbox', 'paper');
  fs.mkdirSync(dir, { recursive: true });
  tempDirs.push(tempScratch(dir));
  return copyPaper(dir);
}

/** The temp folder a cloud-synced project's builds use. */
function tempScratch(dir: string): string {
  return path.join(
    fs.realpathSync(os.tmpdir()),
    'palimtex-build',
    sha256(path.resolve(dir)).slice(0, 16),
  );
}

const workJobs = (dir: string): string[] => {
  const work = path.join(dir, 'palimtex', 'build', 'work');
  return fs.existsSync(work) ? fs.readdirSync(work) : [];
};

/** The folder TeX ran in, as the build reported it. */
function compileDirOf(progress: RenderProgress[]): string | undefined {
  const step = progress.find((p) => p.step === 'compiling');
  return step?.step === 'compiling' ? step.workDir : undefined;
}

/** Click on the introduction's first sentence in the PDF; where does it lead? */
function locateIntro(dir: string, result: RenderPdfResult): string | undefined {
  const text = fs.readFileSync(path.join(dir, INTRO), 'utf8');
  const target = { pdfPath: result.pdfPath!, synctexPath: result.synctexPath };
  const box = resolveSourceOffsetsToPdfBoxes({
    projectRoot: dir,
    ...target,
    relPath: INTRO,
    offset: text.indexOf(INTRO_PHRASE),
    sourceText: text,
  });
  if (!box) return undefined;
  const rect = box.rects[0]!;
  return (
    locatePdfPointInSource({
      projectRoot: dir,
      ...target,
      page: box.page,
      x: rect.x + Math.min(20, rect.w / 2),
      y: rect.y + rect.h / 2,
    })?.relPath ?? undefined
  );
}

/** Set every entry's change time back by `ms`. */
function age(target: string, ms: number): void {
  const when = new Date(Date.now() - ms);
  for (const entry of fs.readdirSync(target, { recursive: true }) as string[]) {
    fs.utimesSync(path.join(target, entry), when, when);
  }
  fs.utimesSync(target, when, when);
}

function writeFile(file: string, bytes: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x'.repeat(bytes));
}

function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid!;
}

/** As a build of this computer says whose the folder is; `before02`: as versions before 0.2 did. */
function marker(dir: string, pid: number, { before02 = false } = {}): void {
  fs.mkdirSync(dir, { recursive: true });
  const computer = before02 ? { host: os.hostname() } : { computer: computerName() };
  fs.writeFileSync(
    path.join(dir, '.palimtex-job.json'),
    JSON.stringify({ pid, ...computer, startedAt: new Date().toISOString() }),
  );
}

describe('D3 "palimtex/build/ held 606 MB in 48 work folders": builds leave nothing behind', () => {
  it('v1: a local project compiles in palimtex/build/work, removes the folder, and clicks still map', () => {
    const dir = localProject();
    const progress: RenderProgress[] = [];
    const result = renderPdf(dir, { mode: 'canonical', onProgress: (p) => progress.push(p) });

    expect(result.ok).toBe(true);
    const compiledIn = compileDirOf(progress);
    expect(compiledIn).toBe(result.shadowDir);
    expect(isContained(path.join(dir, 'palimtex', 'build', 'work'), compiledIn!)).toBe(true);
    expect(fs.existsSync(compiledIn!)).toBe(false);
    expect(workJobs(dir)).toEqual([]);
    // PDF View shows the recorded build with its stored SyncTeX and no scratch folder.
    expect(locateIntro(dir, result)).toBe(INTRO);
  }, 120000);

  it('v2: a cloud-synced project compiles in the system temp folder, so nothing lands in the project', () => {
    const dir = cloudProject();
    const progress: RenderProgress[] = [];
    const result = renderPdf(dir, { mode: 'canonical', onProgress: (p) => progress.push(p) });

    expect(result.ok).toBe(true);
    const compiledIn = compileDirOf(progress)!;
    expect(isContained(tempScratch(dir), compiledIn)).toBe(true);
    expect(isContained(dir, compiledIn)).toBe(false);
    expect(fs.existsSync(path.join(dir, 'palimtex', 'build', 'work'))).toBe(false);
    expect(fs.existsSync(compiledIn)).toBe(false);
    expect(locateIntro(dir, result)).toBe(INTRO);
  }, 120000);

  it('v3: the VS Code render reports copying, compiling and saving, and removes its folder too', async () => {
    const dir = localProject();
    const progress: RenderProgress[] = [];
    const result = await renderPdfAsync(dir, {
      mode: 'canonical',
      onProgress: (p) => progress.push(p),
    });

    expect(result.ok).toBe(true);
    const steps = progress.map((p) => p.step).filter((step, i, all) => step !== all[i - 1]);
    expect(steps).toEqual(['copying', 'compiling', 'saving']);
    const copies = progress.filter((p) => p.step === 'copying');
    expect(copies[0]).toMatchObject({ done: 0 });
    const lastCopy = copies.at(-1)!;
    expect(lastCopy.step === 'copying' && lastCopy.done === lastCopy.total).toBe(true);
    // basic-paper: main.tex, six sections, the bibliography and two figures.
    expect(lastCopy).toMatchObject({ total: 10 });
    expect(progress).toContainEqual(expect.objectContaining({ step: 'compiling', pass: 1 }));
    expect(progress).toContainEqual(expect.objectContaining({ step: 'compiling', tool: 'bibtex' }));
    expect(fs.existsSync(result.shadowDir!)).toBe(false);
    expect(workJobs(dir)).toEqual([]);
  }, 120000);

  it('v4: a failed build and one cancelled while TeX runs leave no folder and record nothing', async () => {
    const dir = localProject();
    const failed = renderPdf(dir, {
      mode: 'canonical',
      customCommand: { command: process.execPath, args: ['-e', 'process.exit(1)'] },
    });
    expect(failed.ok).toBe(false);
    expect(fs.existsSync(failed.shadowDir!)).toBe(false);

    const controller = new AbortController();
    const cancelled = await renderPdfAsync(dir, {
      mode: 'canonical',
      customCommand: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
      signal: controller.signal,
      onProgress: (p) => {
        if (p.step === 'compiling') controller.abort();
      },
    });
    expect(cancelled.cancelled).toBe(true);
    expect(listPdfBuilds(dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'palimtex', 'rendered', 'main.pdf'))).toBe(false);
    expect(workJobs(dir)).toEqual([]);
  }, 120000);

  it('D17: a failed build keeps its TeX log in palimtex/build/latest, so PDF View can open it', async () => {
    const dir = localProject();
    const conclusion = fs.readFileSync(path.join(dir, 'sections', 'conclusion.tex'), 'utf8');
    const failed = await renderPdfAsync(dir, {
      mode: 'proposed',
      unsavedOverrides: {
        'main.tex': fs
          .readFileSync(path.join(dir, 'main.tex'), 'utf8')
          .replace('\\begin{document}', '\\usepackage{nosuchpackagexyz}\n\\begin{document}'),
        'sections/conclusion.tex': conclusion,
      },
    });
    expect(failed.ok).toBe(false);
    expect(failed.logPath).toBeDefined();
    expect(isContained(path.join(dir, 'palimtex', 'build', 'latest'), failed.logPath!)).toBe(true);
    expect(path.basename(path.dirname(failed.logPath!))).toBe('proposed');
    // TeX's own log: the whole run, not only the tail the result carries.
    const log = fs.readFileSync(failed.logPath!, 'utf8');
    expect(log).toContain('nosuchpackagexyz.sty');
    expect(log).toMatch(/^This is pdfTeX/m);
    expect(workJobs(dir)).toEqual([]);

    // A cancelled build keeps none.
    const controller = new AbortController();
    const cancelled = await renderPdfAsync(dir, {
      mode: 'canonical',
      customCommand: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
      signal: controller.signal,
      onProgress: (p) => {
        if (p.step === 'compiling') controller.abort();
      },
    });
    expect(cancelled.logPath).toBeUndefined();
  }, 120000);

  it('v5: a document that keeps only its latest PDF keeps the SyncTeX next to that PDF', () => {
    const dir = localProject();
    setProjectRoots(dir, [{ path: 'main.tex', role: 'main', history: 'latest-only' }]);
    const result = renderPdf(dir, { mode: 'canonical' });

    expect(result.ok).toBe(true);
    expect(result.buildId).toBeUndefined();
    expect(result.pdfPath).toBe(path.join(dir, 'rendered_pdfs', 'main.pdf'));
    expect(path.basename(result.synctexPath!)).toBe('main.synctex.gz');
    expect(isContained(path.join(dir, 'palimtex', 'build', 'latest'), result.synctexPath!)).toBe(
      true,
    );
    expect(workJobs(dir)).toEqual([]);
    expect(locateIntro(dir, result)).toBe(INTRO);
  }, 120000);

  it('v6: a Proposed PDF that compiled with errors (so not recorded) stays available', () => {
    const dir = localProject();
    const conclusion = fs.readFileSync(path.join(dir, 'sections', 'conclusion.tex'), 'utf8');
    const result = renderPdf(dir, {
      mode: 'proposed',
      unsavedOverrides: { 'sections/conclusion.tex': `${conclusion}\n\\undefinedmacroxyz\n` },
    });

    expect(result.ok).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.buildId).toBeUndefined();
    expect(fs.existsSync(result.pdfPath!)).toBe(true);
    expect(fs.existsSync(result.synctexPath!)).toBe(true);
    expect(path.dirname(result.synctexPath!)).toBe(path.dirname(result.pdfPath!));
    expect(isContained(path.join(dir, 'palimtex', 'build', 'latest'), result.pdfPath!)).toBe(true);
    expect(workJobs(dir)).toEqual([]);
  }, 120000);

  it('v7: SyncTeX naming a removed work folder maps to the source, even after the project moved', () => {
    const dir = localProject();
    const job = '0f3c7a52-9d1e-4b8e-a6f1-2c4d5e6f7a8b';
    const map = (input: string) => mapSynctexInputToProjectRelPath(dir, dir, undefined, input);
    expect(map(`/elsewhere/paper/palimtex/build/work/${job}/canonical/./${INTRO}`)).toBe(INTRO);
    expect(map(`/var/tmp/palimtex-build/0123456789abcdef/${job}/proposed/./${INTRO}`)).toBe(INTRO);
    expect(map('/elsewhere/paper/palimtex/build/shadow-canonical/./main.tex')).toBe('main.tex');
    // Redline sources never map onto canonical files.
    expect(map(`/elsewhere/paper/palimtex/build/work/${job}/redline/./${INTRO}`)).toBeNull();
    expect(map(`/var/tmp/palimtex-build/0123456789abcdef/${job}/redline/./main.tex`)).toBeNull();
  });
});

describe('D3: archive cleanup removes scratch folders that builds left behind', () => {
  it('a build’s folder says which computer it is of as the history does, and names nobody', () => {
    const job = createBuildJobDir(localProject());
    const text = fs.readFileSync(path.join(job, '.palimtex-job.json'), 'utf8');
    expect(JSON.parse(text)).toMatchObject({ pid: process.pid, computer: computerName() });
    expect(text).not.toContain(os.hostname());
    expect(text).not.toContain(os.userInfo().username);
  });

  it('v8: stopped builds and older layouts are removed and measured; folders in use stay', () => {
    const dir = localProject();
    const work = path.join(dir, 'palimtex', 'build', 'work');
    const stale = 2 * 60 * 60 * 1000;
    // An older version's job: no owner, untouched for two hours.
    const legacy = path.join(work, 'a1111111-1111-4111-8111-111111111111');
    writeFile(path.join(legacy, 'canonical', 'main.tex'), 1000);
    age(legacy, stale);
    // A build whose process stopped (the stuck renders).
    const stopped = path.join(work, 'b2222222-2222-4222-8222-222222222222');
    marker(stopped, deadPid(), { before02: true });
    writeFile(path.join(stopped, 'proposed', 'main.tex'), 500);
    // A build running in this process, and an older version's build started a minute ago.
    const running = path.join(work, 'c3333333-3333-4333-8333-333333333333');
    marker(running, process.pid);
    writeFile(path.join(running, 'canonical', 'main.tex'), 10);
    const recent = path.join(work, 'd4444444-4444-4444-8444-444444444444');
    writeFile(path.join(recent, 'canonical', 'main.tex'), 10);
    // An older version's verify --compile folder, and a stopped build in the temp folder.
    const verifyDir = path.join(dir, 'palimtex', 'build', 'verify-0a1b2c3d');
    writeFile(path.join(verifyDir, 'main.aux'), 300);
    age(verifyDir, stale);
    const temp = path.join(tempScratch(dir), 'e5555555-5555-4555-8555-555555555555');
    tempDirs.push(tempScratch(dir));
    marker(temp, deadPid());
    writeFile(path.join(temp, 'canonical', 'main.tex'), 200);
    const markerBytes = (folder: string) =>
      fs.statSync(path.join(folder, '.palimtex-job.json')).size;

    const plan = planPdfArchiveCleanup(dir);
    expect(plan.leftoverWorkFolders.map((folder) => folder.path).sort()).toEqual(
      [
        'palimtex/build/verify-0a1b2c3d',
        'palimtex/build/work/a1111111-1111-4111-8111-111111111111',
        'palimtex/build/work/b2222222-2222-4222-8222-222222222222',
        temp,
      ].sort(),
    );
    const expectedBytes = 1000 + 500 + markerBytes(stopped) + 300 + 200 + markerBytes(temp);
    expect(plan.leftoverWorkBytes).toBe(expectedBytes);

    const result = cleanupPdfArchive(dir, ACTOR);
    expect(result.removedWorkFolders.sort()).toEqual(
      plan.leftoverWorkFolders.map((folder) => folder.path).sort(),
    );
    expect(result.removedWorkBytes).toBe(expectedBytes);
    for (const gone of [legacy, stopped, verifyDir, temp]) expect(fs.existsSync(gone)).toBe(false);
    for (const kept of [running, recent]) expect(fs.existsSync(kept)).toBe(true);
  });

  it('v9: automatic cleanup after a render removes them as well', () => {
    const dir = localProject();
    const legacy = path.join(
      dir,
      'palimtex',
      'build',
      'work',
      'a1111111-1111-4111-8111-111111111111',
    );
    writeFile(path.join(legacy, 'canonical', 'main.tex'), 1000);
    age(legacy, 2 * 60 * 60 * 1000);

    const result = renderPdf(dir, { mode: 'canonical' });

    expect(result.ok).toBe(true);
    expect(result.archiveCleanup?.removedWorkFolders).toEqual([
      'palimtex/build/work/a1111111-1111-4111-8111-111111111111',
    ]);
    expect(result.archiveCleanup?.removedWorkBytes).toBe(1000);
    expect(fs.existsSync(legacy)).toBe(false);
  }, 120000);
});
