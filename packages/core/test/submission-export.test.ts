/**
 * Export Submission Copy end to end, with real latexmk, BibTeX and pdftotext on temporary copies
 * of the invented fixtures. Each test runs one export (or one check) and awaits every compile.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SubmissionError,
  checkSubmissionCopy,
  exportSubmission,
  initProject,
  listPdfBuilds,
  localDateKey,
  setProjectRoots,
  setSubmissionProfiles,
  sha256,
} from '@palimtex/core';
import { DPI_600_PPM, makePng, makeTiff } from './support/images.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const TWO_DOC_PAPER = fileURLToPath(
  new URL('../../../tests/fixtures/two-doc-paper', import.meta.url),
);
const MALFORMED = fileURLToPath(new URL('../../../tests/fixtures/malformed', import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function copyFixture(fixture: string): string {
  const root = tempDir('palimtex-export-');
  fs.cpSync(fixture, root, { recursive: true });
  return root;
}

/**
 * Hashes of the project's own files: everything but PalimTeX's store, its render folder (the
 * Original the export builds is copied there) and submission copies.
 */
function projectFiles(root: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (!rel && ['palimtex', 'rendered_pdfs', 'submission'].includes(entry.name)) continue;
      if (entry.isDirectory()) walk(child);
      else hashes[child] = sha256(fs.readFileSync(path.join(root, child)));
    }
  };
  walk('');
  return hashes;
}

const filesIn = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'),
    )
    .sort();

const scratchLeft = (root: string) => {
  const work = path.join(root, 'palimtex', 'build', 'work');
  return fs.existsSync(work) ? fs.readdirSync(work) : [];
};

describe('palimtex export: a venue-ready copy beside the project', () => {
  it('flattens basic-paper into one .tex with its .bbl, renames the figures it used, and proves the copy against the Original PDF', async () => {
    const root = copyFixture(BASIC_PAPER);
    initProject(root);
    // An unused figure in the figures folder must not be copied.
    fs.writeFileSync(path.join(root, 'figures', 'unused.png'), makePng({ width: 2, height: 2 }));
    const before = projectFiles(root);
    const today = localDateKey(new Date());
    // A folder of that name exists already: the export takes the next free name.
    const taken = path.join(root, 'submission', `default-${today}`);
    fs.mkdirSync(taken, { recursive: true });
    fs.writeFileSync(path.join(taken, 'keep.txt'), 'already here');

    const report = await exportSubmission(root, { profile: 'default' });

    expect(report.folder).toBe(path.join(root, 'submission', `default-${today}-2`));
    expect(fs.readFileSync(path.join(taken, 'keep.txt'), 'utf8')).toBe('already here');
    expect(report.rootTex).toBe('main.tex');
    expect(report.mainFile).toBe('main.tex');
    expect(filesIn(report.folder)).toEqual(['Figure1.png', 'Figure2.png', 'main.tex']);
    expect(report.files).toEqual(['Figure1.png', 'Figure2.png', 'main.tex']);
    const tex = fs.readFileSync(path.join(report.folder, 'main.tex'), 'utf8');
    expect(tex).not.toMatch(/\\input\{sections\//);
    expect(tex).toContain('\\includegraphics[width=\\linewidth]{Figure1}');
    expect(tex).toContain('\\includegraphics[width=\\linewidth]{Figure2}');
    expect(tex.indexOf('{Figure1}')).toBeLessThan(tex.indexOf('{Figure2}'));
    expect(tex).toContain('\\begin{thebibliography}');
    expect(tex).not.toContain('\\bibliography{references}');
    expect(report.tex).toEqual({
      singleTex: true,
      inlined: [
        'sections/introduction.tex',
        'sections/related.tex',
        'sections/methods.tex',
        'sections/results.tex',
        'sections/discussion.tex',
        'sections/conclusion.tex',
      ],
      missing: [],
      notes: [],
    });
    expect(report.bibliography).toEqual({ requested: 'bbl', done: 'bbl', files: [] });
    expect(report.figures.map((f) => [f.n, f.file, f.source, f.status])).toEqual([
      [1, 'Figure1.png', 'figures/architecture.png', 'unknown'],
      [2, 'Figure2.png', 'figures/results.png', 'unknown'],
    ]);
    // 1 × 1 pixel PNGs store no dpi: unknown, never a pass.
    expect(report.figures[0]!.checks).toEqual([
      { check: 'type', status: 'pass', required: 'pdf, eps, png, jpg', found: 'png' },
      {
        check: 'dpi',
        status: 'unknown',
        required: 'at least 300 dpi',
        found: 'not stored (1 × 1 px)',
      },
      { check: 'name', status: 'pass', required: 'Figure1.*', found: 'Figure1.png' },
    ]);
    expect(report.figureSummary).toEqual({ pass: 0, fail: 0, unknown: 2 });
    expect(report.proof).toMatchObject({
      status: 'same',
      pages: { original: 2, copy: 2 },
      extractor: 'pdftotext',
      differingPages: [],
      compile: { exitCode: 0 },
    });
    const [original] = listPdfBuilds(root, { buildType: 'canonical' });
    expect(report.proof.original.buildId).toBe(original!.buildId);
    expect(projectFiles(root)).toEqual(before);
    expect(scratchLeft(root)).toEqual([]);
  });

  it("keeps a supplement's files apart with one .bib of its cited entries and its local class, and reports each figure check", async () => {
    const root = copyFixture(TWO_DOC_PAPER);
    initProject(root, { rootTex: 'src/article.tex' });
    setProjectRoots(root, [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ]);
    const supp = path.join(root, 'src', 'figures', 'supp');
    fs.writeFileSync(
      path.join(supp, 'curve_a.png'),
      makePng({ width: 60, height: 60, ppm: DPI_600_PPM }),
    );
    fs.writeFileSync(
      path.join(supp, 'curve_b.png'),
      makePng({ width: 60, height: 60, colorType: 0, ppm: 5906 }),
    );
    setSubmissionProfiles(root, [
      {
        name: 'Journal-B',
        singleTex: false,
        bibliography: 'bib',
        figures: { types: ['png', 'tif'], minDpi: 300, color: 'rgb', naming: 'Fig{n}' },
      },
    ]);
    const out = path.join(tempDir('palimtex-export-out-'), 'journal-b');
    const before = projectFiles(root);

    const report = await exportSubmission(root, {
      profile: 'journal-b',
      rootTex: 'src/supplement.tex',
      outDir: out,
    });

    expect(report.folder).toBe(out);
    expect(filesIn(out)).toEqual([
      'Fig1.png',
      'Fig2.png',
      'localclass.cls',
      'supplement.bib',
      'supplement.tex',
    ]);
    const tex = fs.readFileSync(path.join(out, 'supplement.tex'), 'utf8');
    expect(tex).toContain('\\includegraphics[width=0.4\\linewidth]{Fig1}');
    expect(tex).toContain('\\includegraphics[width=0.4\\linewidth]{Fig2}');
    expect(tex).toContain('\\bibliography{supplement}');
    const bib = fs.readFileSync(path.join(out, 'supplement.bib'), 'utf8');
    expect(bib).toContain('alpha2019');
    expect(bib).not.toContain('beta2020');
    expect(report.bibliography).toEqual({
      requested: 'bib',
      done: 'bib',
      files: ['supplement.bib'],
      entries: 1,
      missingKeys: [],
    });
    expect(report.figures.map((f) => [f.file, f.source, f.status])).toEqual([
      ['Fig1.png', 'src/figures/supp/curve_a.png', 'pass'],
      ['Fig2.png', 'src/figures/supp/curve_b.png', 'fail'],
    ]);
    expect(report.figures[1]!.checks.filter((c) => c.status === 'fail')).toEqual([
      { check: 'dpi', status: 'fail', required: 'at least 300 dpi', found: '150 dpi (60 × 60 px)' },
      { check: 'color', status: 'fail', required: 'rgb', found: 'gray' },
    ]);
    expect(report.figureSummary).toEqual({ pass: 1, fail: 1, unknown: 0 });
    expect(report.proof).toMatchObject({ status: 'same', pages: { original: 2, copy: 2 } });
    expect(projectFiles(root)).toEqual(before);
    expect(fs.existsSync(path.join(root, 'submission'))).toBe(false);
  });

  it('writes one .bib of the cited entries for a biblatex document asked for an inline .bbl, and says why', async () => {
    const root = tempDir('palimtex-export-biblatex-');
    fs.writeFileSync(
      path.join(root, 'paper.tex'),
      [
        '\\documentclass{article}',
        '\\usepackage[backend=biber]{biblatex}',
        '\\addbibresource{library.bib}',
        '\\begin{document}',
        'Stations balance their work \\autocite{alpha2019}.',
        '\\printbibliography',
        '\\end{document}',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(root, 'library.bib'),
      '@article{alpha2019, author = {A. Writer}, title = {Station Balance}, journal = {Invented Letters}, year = 2019}\n@article{omega2018, author = {B. Writer}, title = {Never Cited}, journal = {Invented Letters}, year = 2018}\n',
    );
    initProject(root, { rootTex: 'paper.tex' });

    const report = await exportSubmission(root, { profile: 'default' });

    expect(report.bibliography).toMatchObject({
      requested: 'bbl',
      done: 'bib',
      files: ['paper.bib'],
      entries: 1,
    });
    expect(report.bibliography?.note).toMatch(/biblatex/);
    const tex = fs.readFileSync(path.join(report.folder, 'paper.tex'), 'utf8');
    expect(tex).toContain('\\addbibresource{paper.bib}');
    expect(tex).not.toContain('library.bib');
    expect(fs.readFileSync(path.join(report.folder, 'paper.bib'), 'utf8')).not.toContain(
      'omega2018',
    );
    expect(report.proof.status).toBe('same');
  });

  it('also writes the Redline against the copy sent earlier into the folder', async () => {
    const root = copyFixture(BASIC_PAPER);
    initProject(root);
    const sent = path.join(tempDir('palimtex-export-sent-'), 'as-sent');
    fs.cpSync(root, sent, {
      recursive: true,
      filter: (source) => path.basename(source) !== 'palimtex',
    });
    const conclusion = path.join(root, 'sections', 'conclusion.tex');
    fs.writeFileSync(
      conclusion,
      `${fs.readFileSync(conclusion, 'utf8')}\nA sentence added after the first submission.\n`,
    );

    const report = await exportSubmission(root, { profile: 'default', redlineAgainst: sent });

    expect(report.redline).toMatchObject({
      ok: true,
      file: 'main_redline_vs_as-sent.pdf',
      against: { kind: 'path', label: 'as-sent' },
    });
    expect(report.files).toEqual([
      'Figure1.png',
      'Figure2.png',
      'main.tex',
      'main_redline_vs_as-sent.pdf',
    ]);
    expect(filesIn(report.folder)).toEqual(report.files);
    const [redline] = listPdfBuilds(root, { buildType: 'redline' });
    expect(redline?.against?.label).toBe('as-sent');
  });

  it('gives each document of a two-document project its own folder in the day’s submission folder', async () => {
    const root = tempDir('palimtex-export-two-');
    const doc = (body: string) =>
      `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
    fs.writeFileSync(path.join(root, 'main.tex'), doc('The main text.'));
    fs.mkdirSync(path.join(root, 'supp'));
    fs.writeFileSync(path.join(root, 'supp', 'supplement.tex'), doc('The supplement.'));
    initProject(root, { rootTex: 'main.tex' });
    setProjectRoots(root, [
      { path: 'main.tex', role: 'main' },
      { path: 'supp/supplement.tex', role: 'supplement' },
    ]);
    const day = path.join(root, 'submission', `default-${localDateKey(new Date())}`);
    // The supplement's folder exists already: only the folder written gets the next free name.
    fs.mkdirSync(path.join(day, 'supplement'), { recursive: true });
    fs.writeFileSync(path.join(day, 'supplement', 'keep.txt'), 'already here');

    const main = await exportSubmission(root, { profile: 'default' });
    const supplement = await exportSubmission(root, {
      profile: 'default',
      rootTex: 'supp/supplement.tex',
    });

    expect(main.folder).toBe(path.join(day, 'main'));
    expect(supplement.folder).toBe(path.join(day, 'supplement-2'));
    expect(filesIn(day)).toEqual([
      'main/main.tex',
      'supplement-2/supplement.tex',
      'supplement/keep.txt',
    ]);
    expect([main.proof.status, supplement.proof.status]).toEqual(['same', 'same']);
  });

  it('refuses --out inside the project outside submission/, before building anything', async () => {
    const root = copyFixture(BASIC_PAPER);
    initProject(root);
    for (const outDir of ['copies', path.join(root, 'sections', 'flat'), 'palimtex/out']) {
      const error = await exportSubmission(root, { profile: 'default', outDir }).catch(
        (caught) => caught,
      );
      expect(error, outDir).toBeInstanceOf(SubmissionError);
      expect((error as SubmissionError).code, outDir).toBe('OUT_IN_PROJECT');
      expect((error as SubmissionError).message, outDir).toMatch(/submission\//);
    }
    expect(fs.existsSync(path.join(root, 'copies'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'sections', 'flat'))).toBe(false);
    expect(listPdfBuilds(root)).toEqual([]);
  });

  it('refuses an unknown profile or a document that does not compile, and writes nothing', async () => {
    const root = copyFixture(BASIC_PAPER);
    initProject(root);
    await expect(exportSubmission(root, { profile: 'conference' })).rejects.toThrow(
      /No submission profile "conference"\. Profiles: default/,
    );
    fs.writeFileSync(
      path.join(root, 'main.tex'),
      '\\documentclass{article}\n\\usepackage{palimtex-no-such-package}\n\\begin{document}\nText.\n\\end{document}\n',
    );
    const error = await exportSubmission(root, { profile: 'default' }).catch((caught) => caught);
    expect(error).toBeInstanceOf(SubmissionError);
    expect((error as SubmissionError).code).toBe('ORIGINAL_NOT_BUILT');
    expect(fs.existsSync(path.join(root, 'submission'))).toBe(false);
    expect(scratchLeft(root)).toEqual([]);
  });
});

describe('an Original PDF built with LaTeX errors (Q43)', () => {
  it('warns with its first errors and their l.<n> lines, not the tail of the log', async () => {
    const root = copyFixture(MALFORMED);
    initProject(root);

    const report = await exportSubmission(root, { profile: 'default' });

    const warning = report.warnings.find((item) => item.startsWith('The Original PDF built'));
    expect(warning).toBe(
      [
        'The Original PDF built with errors. First 3 errors:',
        './main.tex:12: Missing $ inserted.',
        'l.12',
        './main.tex:12: Missing } inserted.',
        'l.12',
        './main.tex:12: Extra }, or forgotten \\endgroup.',
        'l.12',
      ].join('\n'),
    );
    expect(scratchLeft(root)).toEqual([]);
  });
});

describe('palimtex export --check: the same checks on a copy the agent fixed', () => {
  it('checks the figures a copy names, in order of first use, and proves it again', async () => {
    const root = copyFixture(BASIC_PAPER);
    initProject(root);
    const folder = path.join(root, 'submission', 'default-fixed');
    fs.mkdirSync(path.join(folder, 'sections'), { recursive: true });
    fs.copyFileSync(path.join(root, 'main.tex'), path.join(folder, 'main.tex'));
    fs.copyFileSync(path.join(root, 'references.bib'), path.join(folder, 'references.bib'));
    for (const file of fs.readdirSync(path.join(root, 'sections'))) {
      const text = fs
        .readFileSync(path.join(root, 'sections', file), 'utf8')
        .replace('{architecture}', '{Figure1}')
        .replace('{results}', '{plot}');
      fs.writeFileSync(path.join(folder, 'sections', file), text);
    }
    // Square, like the 1 × 1 originals, so the pages lay out the same.
    fs.writeFileSync(
      path.join(folder, 'Figure1.png'),
      makePng({ width: 300, height: 300, ppm: DPI_600_PPM }),
    );
    fs.writeFileSync(path.join(folder, 'plot.png'), makePng({ width: 30, height: 30, ppm: 2835 }));
    fs.writeFileSync(path.join(folder, 'old.png'), makePng({ width: 3, height: 3 }));
    const filesBefore = filesIn(folder);

    const report = await checkSubmissionCopy(root, { profile: 'default', folder });

    expect(report.mainFile).toBe('main.tex');
    expect(report.rootTex).toBe('main.tex');
    expect(report.figures.map((f) => [f.n, f.file, f.status])).toEqual([
      [1, 'Figure1.png', 'pass'],
      [2, 'plot.png', 'fail'],
    ]);
    expect(report.figures[1]!.checks.filter((c) => c.status === 'fail')).toEqual([
      { check: 'dpi', status: 'fail', required: 'at least 300 dpi', found: '72 dpi (30 × 30 px)' },
      { check: 'name', status: 'fail', required: 'Figure2.*', found: 'plot.png' },
    ]);
    expect(report.otherImages).toEqual(['old.png']);
    expect(report.proof).toMatchObject({ status: 'same', pages: { original: 2, copy: 2 } });
    expect(filesIn(folder)).toEqual(filesBefore);
    expect(scratchLeft(root)).toEqual([]);
  });
});

describe('figures placed apart: the venue’s files in upload/, compilable ones in the .tex', () => {
  it('proves a TIFF-only copy with the project’s figures, fails the upload until an agent puts a TIFF there', async () => {
    const root = copyFixture(BASIC_PAPER);
    initProject(root);
    setSubmissionProfiles(root, [
      {
        name: 'tiff-journal',
        singleTex: true,
        bibliography: 'bbl',
        figures: {
          types: ['tif'],
          minDpi: 600,
          color: 'rgb',
          naming: 'Figure{n}',
          placement: 'separate',
        },
      },
    ]);

    const report = await exportSubmission(root, { profile: 'tiff-journal' });

    expect(report.files).toEqual([
      'Figure1.png',
      'Figure2.png',
      'main.tex',
      'upload/Figure1.png',
      'upload/Figure2.png',
    ]);
    expect(report.proof).toMatchObject({ status: 'same', pages: { original: 2, copy: 2 } });
    expect(report.warnings).toEqual([]);
    expect(report.figures.map((f) => [f.n, f.file, f.inTex, f.source, f.status])).toEqual([
      [1, 'upload/Figure1.png', 'Figure1.png', 'figures/architecture.png', 'fail'],
      [2, 'upload/Figure2.png', 'Figure2.png', 'figures/results.png', 'fail'],
    ]);
    expect(report.figures[0]!.checks[0]).toEqual({
      check: 'type',
      status: 'fail',
      required: 'tif',
      found: 'png',
    });

    // The agent's part: Figure 1 in the venue's format, natively, in place of the copied PNG.
    fs.rmSync(path.join(report.folder, 'upload', 'Figure1.png'));
    fs.writeFileSync(
      path.join(report.folder, 'upload', 'Figure1.tif'),
      makeTiff({ width: 900, height: 900, photometric: 2, samples: 3, xres: [600, 1], unit: 2 }),
    );
    const checked = await checkSubmissionCopy(root, {
      profile: 'tiff-journal',
      folder: report.folder,
    });
    expect(checked.figures.map((f) => [f.file, f.inTex, f.status])).toEqual([
      ['upload/Figure1.tif', 'Figure1.png', 'pass'],
      ['upload/Figure2.png', 'Figure2.png', 'fail'],
    ]);
    expect(checked.figureSummary).toEqual({ pass: 1, fail: 1, unknown: 0 });
    expect(checked.proof.status).toBe('same');
  });

  it('warns that TeX cannot include TIFF when such a profile keeps its figures in the .tex', async () => {
    const root = copyFixture(BASIC_PAPER);
    initProject(root);
    setSubmissionProfiles(root, [
      {
        name: 'tiff-in-tex',
        singleTex: true,
        bibliography: 'keep',
        figures: { types: ['tif'], minDpi: 0, color: 'any', naming: 'Figure{n}' },
      },
    ]);
    const report = await exportSubmission(root, { profile: 'tiff-in-tex' });
    expect(report.warnings).toEqual([expect.stringMatching(/cannot include TIFF.*"separate"/)]);
  });
});
