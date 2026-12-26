/**
 * Known failures from earlier reports, replayed in-process on a project shaped like the one
 * they came from (tests/fixtures/two-doc-paper), each with variations of the original
 * conditions. Catalog: docs/known-failures.md.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  type PdfArchiveManifest,
  type PdfBuildRecord,
  type RenderProgress,
  buildCompilerInvocation,
  buildContextBundle,
  captureSourceSnapshot,
  cleanupPdfArchive,
  createComment,
  ensureProjectIdentity,
  listDailyTextVersions,
  localDateKey,
  localRenderStamp,
  nextId,
  partitionDailyTextVersions,
  pdfBuildStreamKey,
  publishPdfBuild,
  readCurrentState,
  readEvents,
  recordDailyTextVersion,
  recoverPdfPublications,
  rejectRevision,
  requestAgent,
  searchHistory,
  sha256,
  supersedeRevisions,
  systemTimeZone,
  transact,
  withLocalDates,
  engineRetryFor,
  hasPendingRedlineChanges,
  resolveLatexEngine,
  initProject,
  listPdfBuilds,
  makeOp,
  proposeRevisions,
  renderPdf,
  renderPdfAsync,
  setProjectRoots,
  updateProjectRoot,
  verifyProject,
  acceptBatch,
  acceptRevisions,
  activeProposalRevisions,
  answerCheck,
  checkRevisionsAgainstDisk,
  closeAppliedRevision,
  changesToCheck,
  detectRevisionConflicts,
  projectState,
  readCommentThreads,
  uncheckedChanges,
} from '@palimtex/core';
import { plain } from './support/numbers.js';

/**
 * Online-only placeholders (Google Drive and other File Provider folders on macOS) fail to copy
 * when the on-demand download is cancelled. A real placeholder cannot be made in a test, so
 * copying any file whose name contains the marker fails the same way, after leaving an empty
 * destination behind.
 */
const MARKER = 'cloud-only';
const failCode = vi.hoisted(() => ({ value: 'ECANCELED' }));
/**
 * Every file a build starts to copy, and a hook called as an asynchronous copy starts. Asynchronous
 * copies (VS Code) of a file named `stalled-…` never deliver data, like a write stuck in a
 * synced folder; `slow-…` files deliver 1 KB every 50 ms.
 */
const fsLog = vi.hoisted(() => ({
  copied: [] as string[],
  onStream: undefined as ((src: string) => void) | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { Readable } = await import('node:stream');
  const copyFileSync: typeof actual.copyFileSync = (src, dst, mode) => {
    fsLog.copied.push(String(src));
    if (String(src).includes('cloud-only')) {
      actual.writeFileSync(dst, '');
      throw Object.assign(new Error(`${failCode.value}: operation canceled, copyfile`), {
        code: failCode.value,
      });
    }
    actual.copyFileSync(src, dst, mode);
  };
  const createReadStream = ((src: string, options?: unknown) => {
    const name = String(src);
    fsLog.copied.push(name);
    fsLog.onStream?.(name);
    if (name.includes('stalled-')) return new Readable({ read() {} });
    if (name.includes('slow-')) {
      let chunks = 0;
      return new Readable({
        read() {
          setTimeout(() => this.push(chunks++ < 100 ? 'x'.repeat(1024) : null), 50);
        },
      });
    }
    if (name.includes('cloud-only')) {
      const failing = new Readable({ read() {} });
      setImmediate(() =>
        failing.destroy(
          Object.assign(new Error(`${failCode.value}: operation canceled, read`), {
            code: failCode.value,
          }),
        ),
      );
      return failing;
    }
    return actual.createReadStream(src, options as Parameters<typeof actual.createReadStream>[1]);
  }) as typeof actual.createReadStream;
  return { ...actual, copyFileSync, createReadStream };
});

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const MAIN = 'src/article.tex';
const SUPP = 'src/supplement.tex';
const ACTOR = { kind: 'human' as const, name: 'reviewer' };
const tempDirs: string[] = [];

afterEach(() => {
  failCode.value = 'ECANCELED';
  fsLog.copied = [];
  fsLog.onStream = undefined;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-core-'));
  tempDirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  initProject(dir, { rootTex: MAIN });
  setProjectRoots(dir, [
    { path: MAIN, role: 'main' },
    { path: SUPP, role: 'supplement' },
  ]);
  return dir;
}

/** Turn an existing file into a stand-in for an online-only placeholder. */
function makePlaceholder(dir: string, rel: string): string {
  const parsed = path.posix.parse(rel);
  const placeholder = path.posix.join(parsed.dir, `${MARKER}-${parsed.base}`);
  fs.mkdirSync(path.join(dir, parsed.dir), { recursive: true });
  if (fs.existsSync(path.join(dir, rel))) {
    fs.renameSync(path.join(dir, rel), path.join(dir, placeholder));
  } else {
    fs.writeFileSync(path.join(dir, placeholder), 'placeholder\n');
  }
  return placeholder;
}

describe('KF-O1 "ECANCELED: operation canceled, copyfile …/backup/…tex -> …/palimtex/build/…"', () => {
  // Since D4 (2026-12-01) builds leave backup folders out, so their placeholders are never read.
  it.each([
    [
      'v1: an old backup .tex (the original report)',
      'src/backup_old/discussion_old.tex',
      'ECANCELED',
    ],
    ['v2: the same file failing with EDEADLK', 'src/backup_old/discussion_old.tex', 'EDEADLK'],
    [
      'v3: a placeholder nested deeper in a backup folder',
      'src/backup_old/2019/notes.tex',
      'ECANCELED',
    ],
  ])(
    '%s is never read: the backup folder is left out of the build and named',
    (_label, rel, code) => {
      const dir = project();
      failCode.value = code;
      const placeholder = makePlaceholder(dir, rel);
      const result = renderPdf(dir, { mode: 'canonical' });
      expect(result.ok).toBe(true);
      expect(result.skippedDirs).toContain('src/backup_old');
      expect(fsLog.copied.filter((src) => src.includes(placeholder))).toEqual([]);
    },
    120000,
  );

  it.each([
    ['v4: an unused .bib file', 'src/extra.bib', 'ECANCELED'],
    ['v5: an unused image', 'src/figures/unused/old_plot.png', 'EDEADLK'],
  ])(
    '%s does not stop the render and is reported',
    (_label, rel, code) => {
      const dir = project();
      failCode.value = code;
      const placeholder = makePlaceholder(dir, rel);
      const result = renderPdf(dir, { mode: 'canonical' });
      expect(result.ok).toBe(true);
      expect(result.warningsSummary).toContain(placeholder);
    },
    120000,
  );

  it('v6: the supplement renders too when the main text folder holds a placeholder', () => {
    const dir = project();
    const placeholder = makePlaceholder(dir, 'src/backup_old/discussion_old.tex');
    const result = renderPdf(dir, { mode: 'canonical', rootTex: SUPP });
    expect(result.ok).toBe(true);
    expect(result.skippedDirs).toContain('src/backup_old');
    expect(fsLog.copied.filter((src) => src.includes(placeholder))).toEqual([]);
  }, 120000);

  it('v7: verify --compile reports the skipped file as a warning, not an error', () => {
    const dir = project();
    // Outside a backup folder, which verify leaves out too (D4).
    const placeholder = makePlaceholder(dir, 'src/extra.bib');
    const report = verifyProject(dir, { shadowCompile: true, rootTex: MAIN });
    expect(report.summary.shadowCompile?.ok).toBe(true);
    const finding = report.findings.find((f) => f.code === 'CLOUD_FILES_UNAVAILABLE');
    expect(finding?.severity).toBe('warning');
    expect(finding?.message).toContain(placeholder);
  }, 120000);

  it('v8: a placeholder the document needs is named as making the PDF incomplete', () => {
    const dir = project();
    fs.renameSync(
      path.join(dir, 'src', 'figures', 'main', 'diagram.png'),
      path.join(dir, 'src', 'figures', 'main', `${MARKER}-diagram.png`),
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'sections', 'approach.tex'),
      fs
        .readFileSync(path.join(dir, 'src', 'sections', 'approach.tex'), 'utf8')
        .replace('figures/main/diagram', `figures/main/${MARKER}-diagram`),
    );
    const result = renderPdf(dir, { mode: 'canonical' });
    // TeX still writes a PDF, so it is shown, but the warning must say a figure is missing.
    expect(result.hasWarnings).toBe(true);
    expect(result.warningsSummary).toContain(
      `The PDF is incomplete: the build needed src/figures/main/${MARKER}-diagram.png`,
    );
  }, 120000);
  it('v9: the VS Code render (copying without blocking) skips and reports a placeholder too', async () => {
    const dir = project();
    const placeholder = makePlaceholder(dir, 'src/extra.bib');
    const result = await renderPdfAsync(dir, { mode: 'canonical' });
    expect(result.ok).toBe(true);
    expect(result.warningsSummary).toContain(placeholder);
  }, 120000);
});

// Owner's decision (2026-12-08, project shape): the render folder holds the current copies only;
// every version is kept by date inside palimtex/ (palimtex/build/archive/<day>/<build>/).
describe('KF-O3 "still no archive folder in the rendered folder"', () => {
  const archivedOriginals = (dir: string, rootTex: string) =>
    listPdfBuilds(dir)
      .filter((build) => build.buildType === 'canonical' && build.rootTex === rootTex)
      .filter((build) => build.artifactLifecycle === 'retained')
      .map((build) => build.artifacts.pdfRelPath!);
  const dated = /^palimtex\/build\/archive\/\d{4}-\d{2}-\d{2}\/BLD-[^/]+\/manuscript\.pdf$/;

  it('v1: two renders leave the latest copy in rendered_pdfs/ and both versions under palimtex/build/archive/<date>/', () => {
    const dir = project();
    const first = renderPdf(dir, { mode: 'canonical' });
    fs.appendFileSync(path.join(dir, MAIN), '% second version\n');
    const second = renderPdf(dir, { mode: 'canonical' });
    expect([first.ok, second.ok]).toEqual([true, true]);
    const rendered = path.join(dir, 'rendered_pdfs');
    expect(fs.readdirSync(rendered)).toEqual(['article.pdf']);
    expect(sha256(fs.readFileSync(path.join(rendered, 'article.pdf')))).toBe(second.pdfBuildHash);
    const versions = archivedOriginals(dir, 'article.tex');
    expect(versions).toHaveLength(2);
    for (const rel of versions) {
      expect(rel).toMatch(dated);
      expect(fs.existsSync(path.join(dir, rel))).toBe(true);
    }
  }, 180000);

  it('v3: rendering the same text again keeps one archived copy, not one per render', () => {
    const dir = project();
    const first = renderPdf(dir, { mode: 'canonical' });
    const again = renderPdf(dir, { mode: 'canonical' });
    expect(again.archiveCleanup?.removedBuildIds).toEqual([first.buildId]);
    expect(archivedOriginals(dir, 'article.tex')).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, 'rendered_pdfs', 'article.pdf'))).toBe(true);
  }, 180000);

  it('v2: the supplement gets its own latest copy in the same folder and its own archived version', () => {
    const dir = project();
    renderPdf(dir, { mode: 'canonical' });
    expect(renderPdf(dir, { mode: 'canonical', rootTex: SUPP }).ok).toBe(true);
    const rendered = path.join(dir, 'rendered_pdfs');
    expect(fs.readdirSync(rendered).sort()).toEqual(['article.pdf', 'supplement.pdf']);
    expect(
      listPdfBuilds(dir)
        .map((b) => b.rootTex)
        .sort(),
    ).toEqual(['article.tex', 'supplement.tex']);
    expect(archivedOriginals(dir, 'supplement.tex')).toEqual([expect.stringMatching(dated)]);
  }, 180000);
});

describe('KF-O4 "the Redline PDF should only render when there are changes in Document View"', () => {
  function suggest(dir: string, rel: string, find: string, replacement: string): void {
    const text = fs.readFileSync(path.join(dir, rel), 'utf8');
    const at = text.indexOf(find);
    proposeRevisions(dir, ACTOR, {
      batchName: 'Wording',
      origin: 'manual_suggesting',
      revisions: [
        {
          sourceOps: [makeOp(text, rel, at, at + find.length, replacement, 'replace')],
          explanation: 'x',
        },
      ],
    });
  }
  const pending = (dir: string, rootTex: string) =>
    hasPendingRedlineChanges(dir, { compileRoot: path.join(dir, 'src'), rootTex });

  it('v1: no suggestions: neither document has a Redline', () => {
    const dir = project();
    expect([pending(dir, 'article.tex'), pending(dir, 'supplement.tex')]).toEqual([false, false]);
    expect(renderPdf(dir, { mode: 'redline' })).toMatchObject({
      ok: false,
      noRedlineChanges: true,
    });
  });

  it('v2: a suggestion in a section file of the main text gives only the main text a Redline', () => {
    const dir = project();
    suggest(dir, 'src/sections/findings.tex', 'shortened', 'cut');
    expect([pending(dir, 'article.tex'), pending(dir, 'supplement.tex')]).toEqual([true, false]);
  });

  it('v3: a suggestion in the supplement gives only the supplement a Redline', () => {
    const dir = project();
    suggest(dir, SUPP, 'Error rate by shift.', 'Errors by shift.');
    expect([pending(dir, 'article.tex'), pending(dir, 'supplement.tex')]).toEqual([false, true]);
  });

  it('v4: a no-op suggestion (same text) does not count as a change', () => {
    const dir = project();
    suggest(dir, 'src/sections/findings.tex', 'shortened', 'shortened');
    expect(pending(dir, 'article.tex')).toBe(false);
  });
});

describe('KF-D4 "Rendering canonical PDF (…)… stuck" (a copy into a synced folder never finished)', () => {
  const workJobs = (dir: string): string[] => {
    const work = path.join(dir, 'palimtex', 'build', 'work');
    return fs.existsSync(work) ? fs.readdirSync(work) : [];
  };
  const addFile = (dir: string, rel: string, text = 'x\n') => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };

  it('v1: a copy that stalls stops the render after the timeout, names the file, and leaves nothing', async () => {
    const dir = project();
    addFile(dir, 'src/figures/main/stalled-plot.pdf');
    // The extension host keeps running meanwhile (the old copy blocked it for good).
    let ticks = 0;
    const ticker = setInterval(() => (ticks += 1), 20);
    try {
      await expect(
        renderPdfAsync(dir, { mode: 'canonical', copyStallTimeoutMs: 1000 }),
      ).rejects.toMatchObject({
        code: 'COPY_STALLED',
        message: expect.stringContaining('src/figures/main/stalled-plot.pdf'),
      });
    } finally {
      clearInterval(ticker);
    }
    expect(ticks).toBeGreaterThan(10);
    expect(listPdfBuilds(dir)).toEqual([]);
    expect(workJobs(dir)).toEqual([]);
  }, 60000);

  it('v2: Cancel while files are copying stops at once and leaves nothing', async () => {
    const dir = project();
    addFile(dir, 'src/figures/main/slow-plot.pdf');
    const controller = new AbortController();
    fsLog.onStream = (src) => {
      if (src.includes('slow-')) setTimeout(() => controller.abort(), 100);
    };
    const started = Date.now();
    const result = await renderPdfAsync(dir, { mode: 'canonical', signal: controller.signal });
    expect(result.cancelled).toBe(true);
    // The slow file alone takes 5 s to copy.
    expect(Date.now() - started).toBeLessThan(4000);
    expect(listPdfBuilds(dir)).toEqual([]);
    expect(workJobs(dir)).toEqual([]);
  }, 60000);

  it('v3: only what can matter is copied: backups and render output are left out and named', () => {
    const dir = project();
    addFile(dir, 'src/backup_v15/article.tex');
    addFile(dir, 'src/old/notes.tex');
    addFile(dir, 'src/rendered_main/article.pdf', '%PDF-1.4\n%%EOF\n');
    // Kept: a style in a subfolder and a PDF figure.
    addFile(dir, 'src/styles/extra.sty');
    addFile(dir, 'src/figures/main/plot.pdf', '%PDF-1.4\n%%EOF\n');
    let tree: string[] = [];
    const result = renderPdf(dir, {
      mode: 'canonical',
      onProgress: (p: RenderProgress) => {
        if (p.step === 'compiling') {
          tree = (fs.readdirSync(p.workDir, { recursive: true }) as string[]).map((rel) =>
            rel.split(path.sep).join('/'),
          );
        }
      },
    });
    expect(result.ok).toBe(true);
    expect(result.skippedDirs?.sort()).toEqual([
      'src/backup_old',
      'src/backup_v15',
      'src/old',
      'src/rendered_main',
    ]);
    expect(tree).toEqual(expect.arrayContaining(['styles/extra.sty', 'figures/main/plot.pdf']));
    expect(tree.filter((rel) => /^(backup_|old|rendered_)/.test(rel))).toEqual([]);
  }, 120000);

  it('v4: a file the document needs from a left-out folder is named in the warning', () => {
    const dir = project();
    addFile(dir, 'src/archive/extra-table.tex', 'An extra table.\n');
    const approach = path.join(dir, 'src', 'sections', 'approach.tex');
    fs.appendFileSync(approach, '\n\\input{archive/extra-table}\n');
    const result = renderPdf(dir, { mode: 'canonical' });
    expect(result.hasWarnings).toBe(true);
    expect(result.warningsSummary).toContain('The build looked for files in src/archive');
  }, 120000);
});

const XELATEX_FIXTURE = fileURLToPath(
  new URL('../../../tests/fixtures/xelatex-preamble', import.meta.url),
);

/** A copy of the xelatex-preamble project, changed before it is set up. */
function xelatexProject(files: Record<string, string> = {}, setUp = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-engine-'));
  tempDirs.push(dir);
  fs.cpSync(XELATEX_FIXTURE, dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  if (setUp) initProject(dir, { rootTex: 'main.tex' });
  return dir;
}
const PREAMBLE = () => fs.readFileSync(path.join(XELATEX_FIXTURE, 'preamble.tex'), 'utf8');
const engineOf = (dir: string, extra: Partial<Parameters<typeof resolveLatexEngine>[0]> = {}) =>
  resolveLatexEngine({ compileDir: dir, rootTex: 'main.tex', ...extra });
const mainWith = (preambleLine: string, body = '\\input{sections/overview}') =>
  `\\documentclass{article}\n${preambleLine}\n\\begin{document}\n${body}\n\\end{document}\n`;

describe('KF-D15 "Engine detection misses fontspec loaded through \\input" (the engine resolver)', () => {
  it('original: fontspec in a preamble the root \\input-s builds with xelatex, naming file and line', async () => {
    const dir = xelatexProject();
    expect(engineOf(dir)).toEqual({
      engine: 'xelatex',
      source: 'packages',
      reason: 'XeTeX or LuaTeX package fontspec in preamble.tex, line 1',
    });
    const result = await renderPdfAsync(dir, { mode: 'canonical' });
    expect(result).toMatchObject({ ok: true, engine: 'xelatex', engineSource: 'packages' });
    expect(listPdfBuilds(dir)[0]).toMatchObject({ engine: 'xelatex', engineSource: 'packages' });
  });

  it('v7: \\include, \\subfile, \\import and \\subimport are followed up to \\begin{document}', () => {
    for (const [line, file] of [
      ['\\include{setup}', 'setup.tex'],
      ['\\subfile{setup}', 'setup.tex'],
      ['\\import{settings/}{fonts}', 'settings/fonts.tex'],
      ['\\subimport{settings/}{fonts.tex}', 'settings/fonts.tex'],
    ] as const) {
      const dir = xelatexProject({ 'main.tex': mainWith(line), [file]: PREAMBLE() }, false);
      expect(engineOf(dir), line).toMatchObject({ engine: 'xelatex', source: 'packages' });
      expect(engineOf(dir).reason, line).toContain(file);
    }
  });

  it('v8: \\input without braces or .tex, nested two levels, builds with xelatex', async () => {
    const dir = xelatexProject({
      'main.tex': mainWith('\\input setup/all'),
      'setup/all.tex': '\\input{setup/fonts}\n',
      'setup/fonts.tex': PREAMBLE(),
    });
    expect(engineOf(dir)).toMatchObject({ engine: 'xelatex', source: 'packages' });
    expect(engineOf(dir).reason).toContain('setup/fonts.tex');
    const result = await renderPdfAsync(dir, { mode: 'canonical' });
    expect(result).toMatchObject({ ok: true, engine: 'xelatex' });
  });

  it('v9: an \\input cycle ends instead of looping, and what it loads still counts', () => {
    const dir = xelatexProject(
      {
        'main.tex': mainWith('\\input{a}'),
        'a.tex': '\\input{b}\n',
        'b.tex': `\\input{a}\n${PREAMBLE()}`,
      },
      false,
    );
    expect(engineOf(dir)).toMatchObject({ engine: 'xelatex', source: 'packages' });
    expect(engineOf(dir).reason).toContain('b.tex');
  });

  it('v10: fontspec only after \\begin{document}, or commented out, does not count', async () => {
    const commented = xelatexProject({
      'preamble.tex': PREAMBLE().replace(/^/gm, '% '),
    });
    expect(engineOf(commented)).toMatchObject({ engine: 'pdflatex', source: 'default' });
    const built = await renderPdfAsync(commented, { mode: 'canonical' });
    expect(built).toMatchObject({ ok: true, engine: 'pdflatex', engineSource: 'default' });
    const late = xelatexProject(
      {
        'main.tex': mainWith('\\usepackage{amsmath}', '\\input{body}'),
        'body.tex': '\\usepackage{fontspec}\n',
      },
      false,
    );
    expect(engineOf(late)).toMatchObject({ engine: 'pdflatex', source: 'default' });
    // Loaded only under an engine test, it is not needed for pdfLaTeX.
    const guarded = xelatexProject(
      {
        'preamble.tex': `\\usepackage{iftex}\n\\ifxetex\n${PREAMBLE()}\\else\n  \\usepackage[T1]{fontenc}\n\\fi\n`,
      },
      false,
    );
    expect(engineOf(guarded)).toMatchObject({ engine: 'pdflatex', source: 'default' });
  });

  it('v11: magic comments and latexmkrc modes 5, 4 and 1 decide before packages', () => {
    const dir = xelatexProject({}, false);
    const main = fs.readFileSync(path.join(dir, 'main.tex'), 'utf8');
    for (const [comment, engine] of [
      ['% !TEX program = lualatex', 'lualatex'],
      ['%!TEX TS-program = xelatex', 'xelatex'],
      ['% !TEX program = pdflatex', 'pdflatex'],
    ] as const) {
      fs.writeFileSync(path.join(dir, 'main.tex'), `${comment}\n${main}`);
      expect(engineOf(dir), comment).toEqual({
        engine,
        source: 'magic-comment',
        reason: `${comment} in main.tex, line 1`,
      });
    }
    fs.writeFileSync(path.join(dir, 'main.tex'), main);
    for (const [name, text, engine] of [
      ['.latexmkrc', '$pdf_mode = 4;  # lualatex\n', 'lualatex'],
      ['.latexmkrc', '$pdf_mode = 1;\n$pdf_mode = 5;\n', 'xelatex'],
      ['latexmkrc', '$pdf_mode = 1;\n', 'pdflatex'],
    ] as const) {
      fs.rmSync(path.join(dir, '.latexmkrc'), { force: true });
      fs.rmSync(path.join(dir, 'latexmkrc'), { force: true });
      fs.writeFileSync(path.join(dir, name), text);
      expect(engineOf(dir), text).toMatchObject({ engine, source: 'latexmkrc' });
      expect(engineOf(dir).reason).toContain(name);
    }
  });

  it('v12: the config and an explicit option win; a recipe counts only when the document says nothing', () => {
    const dir = xelatexProject();
    const recipe = { command: 'latexmk', args: ['-pdf', '-outdir=%OUTDIR%', '%DOC%'] };
    const project = { root: dir, rootTex: 'main.tex' };
    expect(engineOf(dir, { project, recipe })).toMatchObject({
      engine: 'xelatex',
      source: 'packages',
    });
    updateProjectRoot(dir, 'main.tex', { engine: 'lualatex' });
    expect(engineOf(dir, { project, recipe })).toEqual({
      engine: 'lualatex',
      source: 'config',
      reason: 'palimtex/config.json sets engine lualatex for main.tex',
    });
    expect(engineOf(dir, { project, option: 'pdflatex' })).toMatchObject({
      engine: 'pdflatex',
      source: 'option',
    });
    updateProjectRoot(dir, 'main.tex', { engine: 'auto' });
    expect(engineOf(dir, { project })).toMatchObject({ source: 'packages' });
    const plain = xelatexProject({ 'preamble.tex': '\\usepackage{amsmath}\n' }, false);
    expect(
      engineOf(plain, { recipe: { command: 'latexmk', args: ['-xelatex', '%DOC%'] } }),
    ).toMatchObject({ engine: 'xelatex', source: 'recipe' });
    expect(engineOf(plain, { recipe })).toMatchObject({ engine: 'pdflatex', source: 'recipe' });
    // A default -pdf recipe meeting a fontspec document runs latexmk -xelatex, its folders the
    // scratch folder; a direct pdflatex recipe is swapped for xelatex.
    const choice = engineOf(dir, { recipe });
    expect(buildCompilerInvocation(choice, 'main.tex', { customCommand: recipe })).toEqual({
      command: 'latexmk',
      args: ['-xelatex', '-outdir=.', 'main'],
    });
    expect(
      buildCompilerInvocation(choice, 'main.tex', {
        customCommand: { command: 'pdflatex', args: ['-synctex=1', '%DOC_EXT%'] },
      }),
    ).toEqual({ command: 'xelatex', args: ['-synctex=1', 'main.tex'] });
    // The recipe's own engine is kept when nothing in the document chose one.
    const plainChoice = engineOf(plain, { recipe });
    expect(
      buildCompilerInvocation(plainChoice, 'main.tex', { customCommand: recipe }).args,
    ).toEqual(['-pdf', '-outdir=.', 'main']);
  });

  it('v13: LuaLaTeX-only packages choose lualatex, also beside fontspec; a local .sty is followed', () => {
    for (const pkg of ['luacode', 'luatexja-fontspec']) {
      const dir = xelatexProject({ 'preamble.tex': `${PREAMBLE()}\\usepackage{${pkg}}\n` }, false);
      expect(engineOf(dir), pkg).toMatchObject({ engine: 'lualatex', source: 'packages' });
    }
    const styled = xelatexProject(
      {
        'preamble.tex': '\\usepackage{readingroom}\n',
        'readingroom.sty': `\\ProvidesPackage{readingroom}\n${PREAMBLE().replace('\\usepackage{fontspec}', '\\RequirePackage{fontspec}')}`,
      },
      false,
    );
    expect(engineOf(styled)).toMatchObject({ engine: 'xelatex', source: 'packages' });
    expect(engineOf(styled).reason).toContain('readingroom.sty');
  });

  it('v14: the errors of packages that need XeTeX or LuaTeX ask for a retry; other errors do not', () => {
    const wrapped =
      './preamble.tex:1: Fatal Package fontspec Error: The fontspec package requires eithe\nr XeTeX or\n(fontspec) LuaTeX.\nl.95 \\msg_fatal:nn {fontspec} {cannot-use-pdftex}';
    expect(engineRetryFor('pdflatex', wrapped)).toEqual({
      from: 'pdflatex',
      to: 'xelatex',
      reason:
        './preamble.tex:1: Fatal Package fontspec Error: The fontspec package requires either XeTeX or',
    });
    expect(
      engineRetryFor('pdflatex', '! Package unicode-math Error: Cannot be run with pdftex!'),
    ).toMatchObject({ to: 'xelatex' });
    expect(
      engineRetryFor('pdflatex', '! Package luacode Error: LuaTeX is required for this package.'),
    ).toMatchObject({ to: 'lualatex' });
    expect(engineRetryFor('xelatex', wrapped)).toBeUndefined();
    expect(engineRetryFor('pdflatex', '! Undefined control sequence.')).toBeUndefined();
  });
});

describe('KF-D16 "The three build paths choose the engine differently" (in-process)', () => {
  it('v3: unsaved text that adds fontspec is what a Proposed preview reads', async () => {
    const dir = xelatexProject({ 'preamble.tex': '\\usepackage[T1]{fontenc}\n' });
    const result = await renderPdfAsync(dir, {
      mode: 'proposed',
      unsavedOverrides: { 'preamble.tex': PREAMBLE() },
    });
    expect(result).toMatchObject({ ok: true, engine: 'xelatex', engineSource: 'packages' });
  });

  it('v4: verify --compile and a Proposed render agree on the engine for a pending suggestion', async () => {
    const dir = xelatexProject({ 'preamble.tex': '\\usepackage[T1]{fontenc}\n' });
    const text = fs.readFileSync(path.join(dir, 'preamble.tex'), 'utf8');
    const proposed = proposeRevisions(
      dir,
      { kind: 'agent', name: 'review-agent' },
      {
        revisions: [
          {
            explanation: 'Fonts',
            sourceOps: [makeOp(text, 'preamble.tex', 0, text.length, PREAMBLE(), 'replace')],
          },
        ],
      },
    );
    const verify = verifyProject(dir, { batchId: proposed.batch.batchId, shadowCompile: true });
    const preview = await renderPdfAsync(dir, { mode: 'proposed' });
    expect(verify.summary.shadowCompile).toMatchObject({ ok: true, engine: 'xelatex' });
    expect(preview).toMatchObject({ ok: true, engine: 'xelatex' });
    expect(preview.engineReason).toBe(verify.summary.shadowCompile?.engineReason);
  });
});

describe('KF-D19 "Archive dates mix UTC and local time"', () => {
  /** `fn` with the process time zone set to `tz` (`''`: set but empty, as a host may start Node). */
  function inZone<T>(tz: string, fn: () => T): T {
    const previous = process.env.TZ;
    process.env.TZ = tz;
    try {
      return fn();
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  }
  /** A recorded Original build of the main text, published at `at`. */
  function publishAt(dir: string, at: string): PdfBuildRecord {
    const snapshot = captureSourceSnapshot(dir, { rootTex: MAIN });
    const pdf = path.join(dir, 'compiled', 'article.pdf');
    fs.mkdirSync(path.dirname(pdf), { recursive: true });
    fs.writeFileSync(pdf, `%PDF-1.4\n% built ${at}\ntrailer\n<<>>\n%%EOF\n`);
    return publishPdfBuild(dir, ACTOR, {
      rootTex: MAIN,
      buildType: 'canonical',
      compiledAt: at,
      publishedAt: at,
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      pdfPath: pdf,
    });
  }
  /** 22:30:05 on 7 December in Los Angeles; 06:30:05 on 8 December in UTC. */
  const LATE = '2026-12-08T06:30:05.000Z';
  /** The day (`YYYY-MM-DD`) and time (`HHMMSS`) of `at` in `zone`. */
  function clockIn(zone: string, at: string): { day: string; time: string } {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(new Date(at))
        .map((part) => [part.type, part.value]),
    );
    return {
      day: `${parts.year}-${parts.month}-${parts.day}`,
      time: `${parts.hour}${parts.minute}${parts.second}`,
    };
  }

  it("v2: the computer's zone is read from /etc/localtime's zoneinfo target (absolute, relative, posix/), else /etc/timezone", () => {
    const etc = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-etc-'));
    tempDirs.push(etc);
    const zoneOf = (target: string | undefined, timezoneFile?: string) => {
      const localtimePath = path.join(etc, `localtime-${Math.random().toString(36).slice(2)}`);
      if (target !== undefined) fs.symlinkSync(target, localtimePath);
      const timezonePath = path.join(etc, `timezone-${Math.random().toString(36).slice(2)}`);
      if (timezoneFile !== undefined) fs.writeFileSync(timezonePath, timezoneFile);
      return systemTimeZone({ localtimePath, timezonePath });
    };
    expect(zoneOf('/var/db/timezone/zoneinfo/America/Los_Angeles')).toBe('America/Los_Angeles');
    expect(zoneOf('/usr/share/zoneinfo/Asia/Tokyo')).toBe('Asia/Tokyo');
    expect(zoneOf('../usr/share/zoneinfo/Europe/Berlin')).toBe('Europe/Berlin');
    expect(zoneOf('/usr/share/zoneinfo/posix/America/Denver')).toBe('America/Denver');
    // A copied file (no link to follow): the zone named in /etc/timezone.
    expect(zoneOf(undefined, 'Asia/Kolkata\n')).toBe('Asia/Kolkata');
    // Nothing that names a zone: unknown, so Node's own default stands.
    expect(zoneOf('/usr/share/zoneinfo/Not/AZone')).toBeUndefined();
    expect(zoneOf(undefined)).toBeUndefined();
  });

  // Since 2026-12-08 every build's PDF is kept in its build folder (palimtex/build/archive/<day>/
  // <build>/); the local time of older render-folder names is what `localRenderStamp` gives.
  it('v3: 22:30 local is 06:30 UTC the next day: the build is filed on the local day, at the local time', () => {
    const dir = project();
    const build = inZone('America/Los_Angeles', () => publishAt(dir, LATE));
    expect(build.artifacts.manifestRelPath).toContain('palimtex/build/archive/2026-12-07/');
    expect(build.artifacts.pdfRelPath).toBe(
      `palimtex/build/archive/2026-12-07/${build.buildId}/manuscript.pdf`,
    );
    expect(fs.existsSync(path.join(dir, build.artifacts.pdfRelPath!))).toBe(true);
    expect(inZone('America/Los_Angeles', () => localRenderStamp(LATE))).toEqual({
      date: '2026-12-07',
      time: '223005',
    });
  });

  it('v4: a zone set on purpose is kept: with TZ=UTC the build is filed on the UTC day and time', () => {
    const dir = project();
    const build = inZone('UTC', () => publishAt(dir, LATE));
    expect(build.artifacts.manifestRelPath).toContain('palimtex/build/archive/2026-12-08/');
    expect(build.artifacts.pdfRelPath).toBe(
      `palimtex/build/archive/2026-12-08/${build.buildId}/manuscript.pdf`,
    );
    expect(inZone('UTC', () => localRenderStamp(LATE))).toEqual({
      date: '2026-12-08',
      time: '063005',
    });
  });

  it("v5: with TZ set but empty (Node's zone unknown), archive folders, file times, daily text versions and localDates use the computer's zone", () => {
    const dir = project();
    const zone = systemTimeZone();
    // Where no zone can be read, Node's UTC stands.
    const { day, time } = zone ? clockIn(zone, LATE) : { day: '2026-12-08', time: '063005' };
    inZone('', () => {
      const build = publishAt(dir, LATE);
      expect(build.artifacts.manifestRelPath).toContain(`palimtex/build/archive/${day}/`);
      expect(build.artifacts.pdfRelPath).toBe(
        `palimtex/build/archive/${day}/${build.buildId}/manuscript.pdf`,
      );
      expect(localRenderStamp(LATE)).toEqual({ date: day, time });
      expect(localDateKey(new Date(LATE))).toBe(day);
      expect(withLocalDates({ publishedAt: LATE })).toEqual({
        publishedAt: LATE,
        localDates: { publishedAt: day },
      });
      expect(recordDailyTextVersion(dir, MAIN, { now: new Date(LATE) })).toMatchObject({
        date: day,
      });
      // Kept for one day: the version of the local day is kept.
      const versions = listDailyTextVersions(dir, MAIN);
      expect(partitionDailyTextVersions(versions, 1, new Date(LATE)).kept).toEqual(versions);
    });
  });

  it('v6: a publication an older version left in its UTC day folder is still recovered, as is one in the local day folder', () => {
    const dir = project();
    const config = ensureProjectIdentity(dir);
    const snapshot = captureSourceSnapshot(dir, { rootTex: MAIN });
    /** A reservation whose archive was written in `day`'s folder before the publish finished. */
    const reserveIn = (day: string): string => {
      let buildId = '';
      let record!: PdfBuildRecord;
      transact(dir, ACTOR, (state) => {
        buildId = nextId(state, 'build');
        const reservation = {
          buildId,
          projectId: config.projectId!,
          rootTex: MAIN,
          buildType: 'redline' as const,
          streamKey: pdfBuildStreamKey(MAIN, 'redline'),
          reservedAt: LATE,
        };
        record = {
          ...reservation,
          compiledAt: LATE,
          publishedAt: LATE,
          sourceSnapshotId: snapshot.manifest.snapshotId,
          sourceStateHash: snapshot.inventory.sourceStateHash,
          pdfSha256: '',
          artifacts: {
            pdfRelPath: `palimtex/build/archive/${day}/${buildId}/manuscript.pdf`,
            manifestRelPath: `palimtex/build/archive/${day}/${buildId}/manifest.json`,
          },
          artifactLifecycle: 'retained',
          pinned: false,
        };
        return [{ type: 'pdf.build_reserved', payload: { reservation }, at: LATE }];
      });
      const pdf = path.join(dir, record.artifacts.pdfRelPath!);
      fs.mkdirSync(path.dirname(pdf), { recursive: true });
      fs.writeFileSync(pdf, '%PDF-1.4\ntrailer\n<<>>\n%%EOF\n');
      record.pdfSha256 = sha256(fs.readFileSync(pdf));
      const manifest: PdfArchiveManifest = { schemaVersion: 1, build: record };
      fs.writeFileSync(
        path.join(dir, record.artifacts.manifestRelPath),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );
      return buildId;
    };
    const utcFolder = reserveIn('2026-12-08');
    const localFolder = reserveIn('2026-12-07');
    const recovered = inZone('America/Los_Angeles', () => recoverPdfPublications(dir, ACTOR));
    expect(recovered.recoveredBuildIds.sort()).toEqual([utcFolder, localFolder].sort());
    expect(recovered.abortedBuildIds).toEqual([]);
  });

  it('v7: a build an older version filed in its UTC day folder is still found by cleanup', () => {
    const dir = project();
    const old = inZone('UTC', () => publishAt(dir, LATE));
    const newer = inZone('America/Los_Angeles', () => publishAt(dir, '2026-12-08T18:00:00.000Z'));
    expect(old.artifacts.manifestRelPath).toContain('/2026-12-08/');
    const archiveDir = path.dirname(path.join(dir, old.artifacts.manifestRelPath));
    const result = inZone('America/Los_Angeles', () =>
      cleanupPdfArchive(dir, ACTOR, { forceBuildIds: [old.buildId] }),
    );
    expect(result.removedBuildIds).toContain(old.buildId);
    expect(result.removedBuildIds).not.toContain(newer.buildId);
    expect(fs.existsSync(archiveDir)).toBe(false);
  });
});

describe('KF-D133 a suggestion taken back with ⌘Z is as if never made, for every reader', () => {
  const FINDINGS = 'src/sections/findings.tex';
  const ana: EventActor = { kind: 'human', name: 'ana' };
  const agent: EventActor = { kind: 'agent', name: 'review-agent' };
  const words = (dir: string, find: string, replacement: string) => {
    const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const at = text.indexOf(find);
    return {
      batchName: 'Typing',
      revisions: [
        {
          sourceOps: [makeOp(text, FINDINGS, at, at + find.length, replacement, 'replace')],
          explanation: 'Typed',
        },
      ],
    };
  };
  const typed = (dir: string, find: string, replacement: string, by = ana) =>
    proposeRevisions(dir, by, words(dir, find, replacement)).revisions[0]!.revisionId;
  const typedOn = (dir: string, id: string, find: string, replacement: string) =>
    supersedeRevisions(dir, ana, [id], words(dir, find, replacement)).revisions[0]!.revisionId;
  const ids = (dir: string) => [...readCurrentState(dir).revisions.keys()];

  it('v36: it is in no list, search, count or context, nor is what was typed on the way to it', () => {
    const dir = project();
    const { commentId } = createComment(dir, ana, {
      body: 'Which stations?',
      anchor: { relPath: FINDINGS, from: 0, to: 20 },
    });
    const kept = typed(dir, 'second layout', 'new layout');
    const first = typed(dir, 'Error rates by shift', 'Zircon rates');
    const last = typedOn(dir, first, 'Error rates by shift', 'Zircon rates by weekday');
    requestAgent(dir, ana, { items: [{ commentId }], checks: [kept, last] });
    const batches = readCurrentState(dir).batches.size;
    expect(rejectRevision(dir, ana, last, 'Taken back', { takenBack: true }).status).toBe(
      'rejected',
    );

    const state = readCurrentState(dir);
    expect(ids(dir)).toEqual([kept]);
    expect(state.batches.size).toBe(batches - 2);
    expect([...state.agentRequests.values()][0]!.checks).toEqual([kept]);
    expect(searchHistory(dir, 'Zircon')).toEqual([]);
    expect(searchHistory(dir, '', { relPath: FINDINGS }).map((hit) => hit.id)).not.toContain(last);
    expect(buildContextBundle(dir, { commentId }).rejectedRevisions).toEqual([]);
    expect(buildContextBundle(dir, { relPath: FINDINGS }).rejectedRevisions).toEqual([]);
    // The log still has it, saying so, and its number is never given to another.
    expect(readEvents(dir).events.at(-1)).toMatchObject({
      type: 'revision.rejected',
      payload: { revisionId: last, takenBack: true },
    });
    // Counted with the comment, and one was typed on the way.
    expect(plain(typed(dir, 'Error rates by shift', 'Error rates'))).toBe('REV-005');
  });

  it('v37: a press of Reject is never taken for it, nor is taking out what began as another’s', () => {
    const dir = project();
    const own = typed(dir, 'Error rates by shift', 'Zircon rates');
    rejectRevision(dir, ana, own, 'Not like this');
    const agents = typed(dir, 'second layout', 'zircon layout', agent);
    rejectRevision(dir, ana, agents, 'Taken back', { takenBack: true });
    const begun = typed(dir, 'second layout', 'zircon plan', agent);
    const mine = typedOn(dir, begun, 'second layout', 'zircon plans');
    rejectRevision(dir, ana, mine, 'Taken back', { takenBack: true });
    const colleagues = typed(dir, 'second layout', 'zircon map', { kind: 'human', name: 'bo' });
    rejectRevision(dir, ana, colleagues, 'Taken back', { takenBack: true });
    expect(ids(dir)).toEqual([own, agents, begun, mine, colleagues]);
    const { rejectedRevisions } = buildContextBundle(dir, { relPath: FINDINGS });
    expect(rejectedRevisions.map((rev) => rev.revisionId)).toEqual([own, agents, mine, colleagues]);
    for (const { payload } of readEvents(dir).events) expect(payload.takenBack).toBeUndefined();
  });

  it('v68: one another suggestion depends on stays in the record, so that one can be accepted', () => {
    const accept = (dir: string, ids_: string[]) =>
      acceptRevisions(dir, ana, ids_).acceptedRevisionIds;
    for (const isTypedOn of [false, true]) {
      for (const how of ['alone', 'with another', 'its batch'] as const) {
        const dir = project();
        const mine = typed(dir, 'Error rates by shift', 'Zircon rates');
        const input = words(dir, 'second layout', 'zircon layout');
        const { revisions, batch } = proposeRevisions(dir, agent, {
          ...input,
          revisions: [{ ...input.revisions[0]!, dependsOnRevisionIds: [mine] }],
        });
        const other = typed(dir, 'slowest station', 'last station', agent);
        const last = isTypedOn
          ? typedOn(dir, mine, 'Error rates by shift', 'Zircon rates by weekday')
          : mine;
        rejectRevision(dir, ana, last, 'Taken back', { takenBack: true });
        const agents = revisions[0]!.revisionId;
        const status = (id: string) => readCurrentState(dir).revisions.get(id)?.status;
        expect([status(mine), status(last)]).toEqual([
          isTypedOn ? 'superseded' : 'rejected',
          'rejected',
        ]);
        if (how === 'its batch') {
          expect(acceptBatch(dir, ana, batch.batchId).acceptedRevisionIds).toEqual([agents]);
        } else {
          const asked = how === 'alone' ? [agents] : [agents, other];
          expect(accept(dir, asked).sort()).toEqual([...asked].sort());
        }
        expect(fs.readFileSync(path.join(dir, FINDINGS), 'utf8')).toContain('zircon layout');
      }
    }
  });

  it('v69: one a co-author accepted is never as if never made, whichever log says so first', () => {
    const dir = project();
    const mine = typed(dir, 'Error rates by shift', 'Zircon rates');
    const { events } = readEvents(dir);
    const decision = (type: 'revision.accepted' | 'revision.rejected', takenBack: boolean) => ({
      ...events.at(-1)!,
      type,
      actor: type === 'revision.accepted' ? { kind: 'human' as const, name: 'bo' } : ana,
      payload: { revisionId: mine, ...(takenBack ? { takenBack } : {}) },
    });
    const accepted = decision('revision.accepted', false);
    const undone = decision('revision.rejected', true);
    for (const order of [
      [accepted, undone],
      [undone, accepted],
    ]) {
      const state = projectState([...events, ...order]);
      expect(state.revisions.get(mine)).toMatchObject({
        status: 'accepted',
        decision: { actor: { name: 'bo' } },
      });
      expect(state.batches.size).toBe(1);
    }
    // Nor is one that somebody else pressed Reject on.
    const rejected = decision('revision.rejected', false);
    for (const order of [
      [rejected, undone],
      [undone, rejected],
    ])
      expect(projectState([...events, ...order]).revisions.get(mine)?.status).toBe('rejected');
    expect(projectState([...events, undone]).revisions.size).toBe(0);
  });

  describe('on another copy', () => {
    const bo: EventActor = { kind: 'human', name: 'bo' };
    const check: EventActor = { kind: 'system', name: 'check' };
    const FIND = 'Error rates by shift';
    /** A shared folder: each person's log is theirs alone, and comes to the other one later. */
    const users = (dir: string) => path.join(dir, 'palimtex', 'history', 'users');
    const sync = (from: string, to: string) => {
      for (const name of fs.readdirSync(users(from))) {
        const [there, here] = [path.join(users(from), name), path.join(users(to), name)];
        if (!fs.existsSync(here) || fs.statSync(here).size < fs.statSync(there).size)
          fs.copyFileSync(there, here);
      }
    };
    /** The file has other words there now, saved, and PalimTeX looks at it. */
    const change = (dir: string, by: string) => {
      const file = path.join(dir, FINDINGS);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(FIND, by));
      checkRevisionsAgainstDisk(dir, { relPaths: [FINDINGS], actor: check });
    };
    const decide: Record<string, (dir: string, id: string) => void> = {
      accepted: (dir, id) => void acceptRevisions(dir, bo, [id]),
      rejected: (dir, id) => void rejectRevision(dir, bo, id, 'The old words are right'),
      closed_as_applied: (dir, id) => {
        change(dir, 'Zircon rates');
        closeAppliedRevision(dir, bo, id);
      },
    };
    /** Ana suggests, bo decides on it, and she does something before hearing of it. */
    const stands = async (
      outcome: string,
      { isTypedOn, isBoFirst }: { isTypedOn: boolean; isBoFirst: boolean },
      meanwhile: (dir: string) => void = () => {},
    ) => {
      const dir = project();
      const others = typed(dir, 'second layout', 'new layout', bo);
      const mine = typed(dir, FIND, 'Zircon rates');
      const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kf-core-'));
      tempDirs.push(copy);
      fs.cpSync(dir, copy, { recursive: true });
      const takeBack = () => {
        meanwhile(dir);
        const last = isTypedOn ? typedOn(dir, mine, FIND, 'Zircon rates by weekday') : mine;
        rejectRevision(dir, ana, last, 'Taken back', { takenBack: true });
      };
      const acts = [() => decide[outcome]!(copy, mine), takeBack];
      for (const act of isBoFirst ? acts : acts.reverse()) {
        act();
        // Which came first is told by the clock.
        await new Promise((resolve) => setTimeout(resolve, 3));
      }
      sync(dir, copy);
      sync(copy, dir);
      for (const one of [dir, copy]) {
        const { revisions } = readCurrentState(one);
        expect([...revisions.keys()]).toEqual([others, mine]);
        expect(revisions.get(mine)).toMatchObject({
          status: outcome,
          decision: {
            outcome,
            actor: bo,
            ...(outcome === 'rejected' ? { reason: 'The old words are right' } : {}),
          },
        });
      }
    };

    it('v88: what a co-author decided stands, whatever its author did before hearing of it', async () => {
      for (const outcome of Object.keys(decide))
        for (const isTypedOn of [false, true])
          for (const isBoFirst of [true, false]) await stands(outcome, { isTypedOn, isBoFirst });
    });

    it('v94: so it does when the author’s copy found other words there, or its own, before she took it back', async () => {
      // A letter typed into it in Source, and struck again: neither is saved.
      const typedInSource = (dir: string) => {
        const text = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
        for (const now of [text.replace('Error rates', 'Errox rates'), text])
          checkRevisionsAgainstDisk(dir, {
            relPaths: [FINDINGS],
            unsavedTexts: { [FINDINGS]: now },
            actor: check,
          });
      };
      for (const outcome of Object.keys(decide)) {
        for (const isTypedOn of [false, true])
          await stands(outcome, { isTypedOn, isBoFirst: true }, typedInSource);
        for (const words of ['Error counts by shift', 'Zircon rates'])
          await stands(outcome, { isTypedOn: false, isBoFirst: true }, (dir) => change(dir, words));
      }
    });
  });

  it('v70: a comment it answered is open again, with nothing of it in the thread or for an agent', () => {
    const dir = project();
    const { commentId } = createComment(dir, ana, {
      body: 'Say which rates.',
      anchor: { relPath: FINDINGS, from: 0, to: 20 },
    });
    const before = readCurrentState(dir).comments.get(commentId)!.status;
    const input = words(dir, 'Error rates by shift', 'Zircon rates');
    const { revisions } = proposeRevisions(dir, ana, {
      ...input,
      revisions: [{ ...input.revisions[0]!, commentIds: [commentId] }],
    });
    const mine = revisions[0]!.revisionId;
    const toCheck = typed(dir, 'slowest station', 'zircon station');
    const { requestId } = requestAgent(dir, ana, { items: [{ commentId }], checks: [toCheck] });
    expect(readCurrentState(dir).comments.get(commentId)!.status).not.toBe(before);
    expect(uncheckedChanges(readCurrentState(dir), requestId)).toEqual([toCheck]);
    const clashing = typed(dir, 'rates by shift are', 'rates are', agent);
    const conflicts = () => detectRevisionConflicts([...readCurrentState(dir).revisions.values()]);
    expect(conflicts()).toHaveLength(1);
    for (const id of [mine, toCheck])
      rejectRevision(dir, ana, id, 'Taken back', { takenBack: true });

    const { state, threads } = readCommentThreads(dir);
    expect(state.comments.get(commentId)).toMatchObject({ status: before, linkedRevisionIds: [] });
    expect(threads.get(commentId)!.map(({ kind }) => kind)).toEqual(['comment', 'sent']);
    expect(conflicts()).toEqual([]);
    expect(changesToCheck(state, 'ana')).toEqual([]);
    expect(uncheckedChanges(state, requestId)).toEqual([]);
    // An agent that was at work on it meanwhile is told so, and nothing is recorded.
    const length = readEvents(dir).events.length;
    expect(() => answerCheck(dir, agent, requestId, toCheck)).toThrow(/not among the changes/);
    expect(() =>
      supersedeRevisions(dir, agent, [toCheck], words(dir, 'slowest station', 'zircon')),
    ).toThrow(/not found/i);
    expect(readEvents(dir).events).toHaveLength(length);
    // What the Proposed PDF and the Redline are made of.
    expect(activeProposalRevisions(state).map((rev) => rev.revisionId)).toEqual([clashing]);
  });

  it('v71: accepting a long rewrite leaves a comment inside it on its words (D120)', () => {
    const dir = project();
    const file = path.join(dir, FINDINGS);
    const WORDS = 'the kettle boiled';
    const many = (word: string) => Array.from({ length: 1100 }, (_, i) => `${word}${i}`).join(' ');
    fs.appendFileSync(file, `\n${many('old')} ${WORDS} ${many('was')}\n`);
    const text = fs.readFileSync(file, 'utf8');
    const from = text.indexOf(WORDS);
    const { commentId } = createComment(dir, ana, {
      body: 'At what hour?',
      anchor: { relPath: FINDINGS, from, to: from + WORDS.length },
    });
    const all = `${many('old')} ${WORDS} ${many('was')}`;
    const rewrite = typed(dir, all, `${many('new')} ${WORDS} ${many('is')}`, agent);
    acceptRevisions(dir, ana, [rewrite]);
    const { current } = readCurrentState(dir).comments.get(commentId)!.anchor;
    const after = fs.readFileSync(file, 'utf8');
    expect(current.status).toBe('valid');
    expect(after.slice(current.from, current.to)).toBe(WORDS);
  });
});
