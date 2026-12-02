import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  DEFAULT_SUBMISSION_PROFILE,
  SubmissionError,
  checkFigure,
  citedBibliography,
  citedKeysFromAux,
  citedKeysFromBcf,
  comparePdfText,
  ensureProjectIdentity,
  figureStem,
  findSubmissionProfile,
  initProject,
  newSubmissionProfile,
  readFigureInfo,
  readProjectConfig,
  setSubmissionProfiles,
  submissionProfileWarnings,
  submissionProfiles,
  transformTexTree,
} from '@palimtex/core';
import { DPI_600_PPM, makeJpeg, makePng, makeTiff } from './support/images.js';

const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function basicPaperProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-submission-'));
  tempDirs.push(root);
  fs.cpSync(BASIC_PAPER, root, { recursive: true });
  initProject(root);
  return root;
}

const journal = {
  name: 'Journal-A',
  singleTex: true,
  bibliography: 'bib',
  figures: { types: ['.TIFF', 'EPS', 'jpeg'], minDpi: 600, color: 'cmyk', naming: 'Fig{n}' },
};

describe('submission profiles in the project config', () => {
  it('has the default profile until the author records some', () => {
    const root = basicPaperProject();
    expect(submissionProfiles(readProjectConfig(root))).toEqual([DEFAULT_SUBMISSION_PROFILE]);
    expect(findSubmissionProfile(root, 'DEFAULT')).toEqual(DEFAULT_SUBMISSION_PROFILE);
    expect(DEFAULT_SUBMISSION_PROFILE).toEqual({
      name: 'default',
      singleTex: true,
      bibliography: 'bbl',
      figures: {
        types: ['pdf', 'eps', 'png', 'jpg'],
        minDpi: 300,
        color: 'any',
        naming: 'Figure{n}',
        placement: 'in-tex',
      },
    });
    expect(() => findSubmissionProfile(root, 'conference')).toThrow(
      /No submission profile "conference"\. Profiles: default/,
    );
  });

  it('records profiles with their file types normalized, and keeps them through config upgrades', () => {
    const root = basicPaperProject();
    const saved = setSubmissionProfiles(root, [journal, DEFAULT_SUBMISSION_PROFILE]);
    expect(saved[0]!.figures.types).toEqual(['tif', 'eps', 'jpg']);
    ensureProjectIdentity(root);
    const config = readProjectConfig(root);
    expect(config?.submission?.profiles?.map((p) => p.name)).toEqual(['Journal-A', 'default']);
    // A profile recorded before figure placement existed puts its figures in the .tex.
    expect(findSubmissionProfile(root, 'journal-a')).toEqual({
      ...journal,
      figures: { ...journal.figures, types: ['tif', 'eps', 'jpg'], placement: 'in-tex' },
    });
    expect(config?.rootTex).toBe('main.tex');
  });

  it('refuses a profile that cannot work, and saves nothing', () => {
    const root = basicPaperProject();
    const before = fs.readFileSync(path.join(root, 'palimtex', 'config.json'), 'utf8');
    const variants: Array<[string, unknown]> = [
      ['a name that is not a folder name', { ...journal, name: '../out' }],
      ['two profiles with one name', [journal, { ...journal, name: 'journal-a' }]],
      ['no figure types', { ...journal, figures: { ...journal.figures, types: [] } }],
      ['a fractional dpi', { ...journal, figures: { ...journal.figures, minDpi: 1.5 } }],
      ['a negative dpi', { ...journal, figures: { ...journal.figures, minDpi: -1 } }],
      ['an unknown colour mode', { ...journal, figures: { ...journal.figures, color: 'cmy' } }],
      ['names without a number', { ...journal, figures: { ...journal.figures, naming: 'Fig' } }],
      ['names with a folder', { ...journal, figures: { ...journal.figures, naming: 'f/{n}' } }],
      ['an unknown bibliography mode', { ...journal, bibliography: 'inline' }],
      [
        'an unknown figure placement',
        { ...journal, figures: { ...journal.figures, placement: 'beside' } },
      ],
      ['single .tex not yes or no', { ...journal, singleTex: 'yes' }],
    ];
    for (const [label, value] of variants) {
      const list = Array.isArray(value) ? value : [value];
      let error: unknown;
      try {
        setSubmissionProfiles(root, list);
      } catch (caught) {
        error = caught;
      }
      expect(error, label).toBeInstanceOf(SubmissionError);
      expect((error as SubmissionError).code, label).toBe('INVALID_PROFILE');
    }
    expect(fs.readFileSync(path.join(root, 'palimtex', 'config.json'), 'utf8')).toBe(before);
  });

  it('warns when a profile asks for TIFF figures in the .tex, which TeX cannot include', () => {
    const tiff = (placement: 'in-tex' | 'separate') => ({
      ...DEFAULT_SUBMISSION_PROFILE,
      figures: { ...DEFAULT_SUBMISSION_PROFILE.figures, types: ['tif', 'eps'], placement },
    });
    expect(submissionProfileWarnings(tiff('in-tex'))).toEqual([
      'TeX engines cannot include TIFF figures, so a copy with TIFF figures in its .tex does not compile: set the figure placement to "separate" (the .tex keeps compilable figures; the TIFF files go in upload/).',
    ]);
    expect(submissionProfileWarnings(tiff('separate'))).toEqual([]);
    expect(submissionProfileWarnings(DEFAULT_SUBMISSION_PROFILE)).toEqual([]);
  });

  it('names a new profile so it is unique, and builds figure names from the scheme', () => {
    expect(newSubmissionProfile([DEFAULT_SUBMISSION_PROFILE]).name).toBe('venue');
    const taken = [DEFAULT_SUBMISSION_PROFILE, { ...DEFAULT_SUBMISSION_PROFILE, name: 'Venue' }];
    expect(newSubmissionProfile(taken)).toEqual({ ...DEFAULT_SUBMISSION_PROFILE, name: 'venue-2' });
    expect(figureStem('Figure{n}', 3, 'results')).toBe('Figure3');
    expect(figureStem('Fig{n}_{name}', 12, 'curve_a')).toBe('Fig12_curve_a');
  });
});

const PDF_FIGURE = Buffer.from('%PDF-1.4\n1 0 obj\n<< >>\nendobj\ntrailer\n<< >>\n%%EOF\n');
const EPS_FIGURE = Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 100 50\n%%EOF\n');

describe('reading a figure: type, pixel size, stored dpi and colour mode', () => {
  it('reads PNG, JPEG and TIFF headers', () => {
    expect(readFigureInfo(makePng({ width: 120, height: 80, ppm: DPI_600_PPM }))).toEqual({
      type: 'png',
      vector: false,
      width: 120,
      height: 80,
      dpi: 600,
      color: 'rgb',
    });
    expect(readFigureInfo(makePng({ width: 4, height: 3, colorType: 0 }))).toEqual({
      type: 'png',
      vector: false,
      width: 4,
      height: 3,
      color: 'gray',
    });
    expect(readFigureInfo(makePng({ width: 4, height: 3, colorType: 3 })).color).toBe('rgb');
    expect(readFigureInfo(makePng({ width: 4, height: 3, colorType: 4 })).color).toBe('gray');
    expect(readFigureInfo(makePng({ width: 4, height: 3, ppm: 5, physUnit: 0 })).dpi).toBe(
      undefined,
    );
    expect(
      readFigureInfo(
        makeJpeg({ width: 300, height: 200, components: 4, jfif: { units: 1, x: 300, y: 300 } }),
      ),
    ).toEqual({ type: 'jpg', vector: false, width: 300, height: 200, dpi: 300, color: 'cmyk' });
    expect(
      readFigureInfo(
        makeJpeg({ width: 30, height: 20, components: 3, jfif: { units: 2, x: 118, y: 118 } }),
      ),
    ).toMatchObject({ dpi: 300, color: 'rgb' });
    expect(
      readFigureInfo(
        makeJpeg({
          width: 30,
          height: 20,
          components: 1,
          jfif: { units: 0, x: 1, y: 1 },
          exifDpi: 72,
        }),
      ),
    ).toMatchObject({ dpi: 72, color: 'gray' });
    expect(
      readFigureInfo(
        makeTiff({
          width: 900,
          height: 600,
          photometric: 5,
          samples: 4,
          xres: [600, 1],
          unit: 2,
          bigEndian: true,
        }),
      ),
    ).toEqual({ type: 'tif', vector: false, width: 900, height: 600, dpi: 600, color: 'cmyk' });
    expect(
      readFigureInfo(
        makeTiff({ width: 9, height: 6, photometric: 2, samples: 3, xres: [23622, 100], unit: 3 }),
      ),
    ).toMatchObject({ dpi: 600, color: 'rgb' });
    expect(readFigureInfo(makeTiff({ width: 9, height: 6, photometric: 1, samples: 1 }))).toEqual({
      type: 'tif',
      vector: false,
      width: 9,
      height: 6,
      color: 'gray',
    });
  });

  it('says a vector figure has no dpi, and does not guess what it cannot read', () => {
    expect(readFigureInfo(PDF_FIGURE)).toEqual({ type: 'pdf', vector: true, color: 'unknown' });
    expect(readFigureInfo(EPS_FIGURE)).toEqual({ type: 'eps', vector: true, color: 'unknown' });
    expect(readFigureInfo(Buffer.from('not an image'))).toEqual({
      type: 'unknown',
      vector: false,
      color: 'unknown',
    });
    expect(readFigureInfo(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toEqual({
      type: 'unknown',
      vector: false,
      color: 'unknown',
    });
  });

  it('checks a figure against the profile and says what it found', () => {
    const rules = { types: ['tif', 'eps'], minDpi: 600, color: 'cmyk' as const, naming: 'Fig{n}' };
    const tif = makeTiff({
      width: 900,
      height: 600,
      photometric: 5,
      samples: 4,
      xres: [600, 1],
      unit: 2,
    });
    expect(checkFigure(readFigureInfo(tif), 'Fig1.tif', rules, 'Fig1')).toEqual({
      status: 'pass',
      checks: [
        { check: 'type', status: 'pass', required: 'tif, eps', found: 'tif' },
        {
          check: 'dpi',
          status: 'pass',
          required: 'at least 600 dpi',
          found: '600 dpi (900 × 600 px)',
        },
        { check: 'color', status: 'pass', required: 'cmyk', found: 'cmyk' },
        { check: 'name', status: 'pass', required: 'Fig1.*', found: 'Fig1.tif' },
      ],
    });
    const png = makePng({ width: 1200, height: 800, ppm: 5906 });
    const low = checkFigure(readFigureInfo(png), 'results.png', rules, 'Fig2');
    expect(low.status).toBe('fail');
    expect(low.checks).toEqual([
      { check: 'type', status: 'fail', required: 'tif, eps', found: 'png' },
      {
        check: 'dpi',
        status: 'fail',
        required: 'at least 600 dpi',
        found: '150 dpi (1200 × 800 px)',
      },
      { check: 'color', status: 'fail', required: 'cmyk', found: 'rgb' },
      { check: 'name', status: 'fail', required: 'Fig2.*', found: 'results.png' },
    ]);
    const eps = checkFigure(readFigureInfo(EPS_FIGURE), 'Fig3.eps', rules, 'Fig3');
    expect(eps.status).toBe('unknown');
    expect(eps.checks.filter((c) => c.status === 'unknown')).toEqual([
      { check: 'dpi', status: 'unknown', required: 'at least 600 dpi', found: 'vector: no dpi' },
      { check: 'color', status: 'unknown', required: 'cmyk', found: 'unknown' },
    ]);
    const noDpi = makePng({ width: 4, height: 3 });
    const relaxed = { types: ['png'], minDpi: 300, color: 'any' as const, naming: '{name}' };
    expect(checkFigure(readFigureInfo(noDpi), 'plot.png', relaxed)).toEqual({
      status: 'unknown',
      checks: [
        { check: 'type', status: 'pass', required: 'png', found: 'png' },
        {
          check: 'dpi',
          status: 'unknown',
          required: 'at least 300 dpi',
          found: 'not stored (4 × 3 px)',
        },
      ],
    });
    const jpegNamedPng = makeJpeg({ width: 3, height: 3, components: 3 });
    expect(
      checkFigure(readFigureInfo(jpegNamedPng), 'photo.png', { ...relaxed, minDpi: 0 }).checks,
    ).toEqual([
      { check: 'type', status: 'fail', required: 'png', found: 'jpg data in a .png file' },
    ]);
  });
});

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

/** A small invented document using every include command PalimTeX follows. */
function includeTree(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-flatten-'));
  tempDirs.push(dir);
  writeFiles(dir, {
    'root.tex': [
      '\\documentclass{article}',
      '\\usepackage{graphicx,import}',
      '\\graphicspath{{figs/}}',
      '\\begin{document}',
      'Before \\input{parts/a} after.',
      '\\include{parts/b}',
      '% \\input{parts/commented} \\includegraphics{commented}',
      '\\import{sub/}{c}',
      '\\input{parts/missing}',
      '\\bibliographystyle{plain}',
      '\\bibliography{refs,more}',
      '\\end{document}',
      '',
    ].join('\n'),
    'parts/a.tex': 'inline text\n',
    'parts/b.tex': '\\section{B}\nSee \\includegraphics[width=2cm]{plot}.\n\\endinput\nNot read.\n',
    'sub/c.tex': '\\input{d}\n\\includegraphics{inner}\n',
    'sub/d.tex': 'Nested in the import.\n',
  });
  return dir;
}

describe('flattening a document for a submission copy', () => {
  it('inlines \\input, \\include and \\import the way TeX reads them, renaming figures in document order', () => {
    const dir = includeTree();
    const figures: Array<[string, string]> = [];
    const bibliography: string[] = [];
    const tree = transformTexTree(dir, 'root.tex', {
      singleTex: true,
      figure: (target, file) => {
        figures.push([target, file]);
        return `Figure${figures.length}`;
      },
      bibliography: (command) => {
        bibliography.push(command.raw);
        return '\\begin{thebibliography}{1}\n\\end{thebibliography}\n';
      },
    });
    expect([...tree.files.keys()]).toEqual(['root.tex']);
    expect(tree.files.get('root.tex')).toBe(
      [
        '\\documentclass{article}',
        '\\usepackage{graphicx,import}',
        '\\graphicspath{{figs/}}',
        '\\begin{document}',
        'Before inline text after.',
        '\\clearpage',
        '\\section{B}',
        'See \\includegraphics[width=2cm]{Figure1}.',
        '\\clearpage',
        '% \\input{parts/commented} \\includegraphics{commented}',
        'Nested in the import.',
        '\\includegraphics{Figure2}',
        '\\input{parts/missing}',
        '\\bibliographystyle{plain}',
        '\\begin{thebibliography}{1}',
        '\\end{thebibliography}',
        '\\end{document}',
        '',
      ].join('\n'),
    );
    expect(figures).toEqual([
      ['plot', 'parts/b.tex'],
      ['inner', 'sub/c.tex'],
    ]);
    expect(bibliography).toEqual(['\\bibliography{refs,more}']);
    expect(tree.inlined).toEqual(['parts/a.tex', 'parts/b.tex', 'sub/c.tex', 'sub/d.tex']);
    expect(tree.missing).toEqual(['parts/missing.tex']);
  });

  it('keeps the files apart when the profile does not ask for one .tex, still renaming in order', () => {
    const dir = includeTree();
    let n = 0;
    const tree = transformTexTree(dir, 'root.tex', {
      singleTex: false,
      figure: () => `Figure${++n}`,
    });
    expect([...tree.files.keys()].sort()).toEqual([
      'parts/a.tex',
      'parts/b.tex',
      'root.tex',
      'sub/c.tex',
      'sub/d.tex',
    ]);
    expect(tree.files.get('root.tex')).toBe(fs.readFileSync(path.join(dir, 'root.tex'), 'utf8'));
    expect(tree.files.get('parts/b.tex')).toBe(
      '\\section{B}\nSee \\includegraphics[width=2cm]{Figure1}.\n\\endinput\nNot read.\n',
    );
    expect(tree.files.get('sub/c.tex')).toBe('\\input{d}\n\\includegraphics{Figure2}\n');
    expect(tree.inlined).toEqual([]);
  });

  it('takes a \\subfile body without its own preamble, and stops at an include cycle', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-flatten-'));
    tempDirs.push(dir);
    writeFiles(dir, {
      'main.tex':
        '\\documentclass{article}\n\\begin{document}\n\\subfile{ch/one}\n\\input{loop}\n\\end{document}\n',
      'ch/one.tex':
        '\\documentclass[../main.tex]{subfiles}\n\\begin{document}\nChapter one.\n\\end{document}\n',
      'loop.tex': 'Loop start.\n\\input{loop}\n',
    });
    const tree = transformTexTree(dir, 'main.tex', { singleTex: true });
    expect(tree.files.get('main.tex')).toBe(
      '\\documentclass{article}\n\\begin{document}\n\nChapter one.\nLoop start.\n\\input{loop}\n\\end{document}\n',
    );
    expect(tree.notes.join('\n')).toMatch(/loop\.tex includes itself/);
  });
});

describe('flattening an \\input without braces (Q44)', () => {
  it('puts the file in place of the command and its name, keeping what follows on the line', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-flatten-'));
    tempDirs.push(dir);
    writeFiles(dir, {
      'main.tex': [
        '\\documentclass{article}',
        '\\inputencoding{utf8}',
        '\\begin{document}',
        '\\input parts/a',
        '\\input parts/b.tex % the second part',
        '% \\input parts/commented',
        '\\end{document}',
        '',
      ].join('\n'),
      'parts/a.tex': 'Part A.\n',
      'parts/b.tex': 'Part B.\n',
    });
    const tree = transformTexTree(dir, 'main.tex', { singleTex: true });
    expect(tree.files.get('main.tex')).toBe(
      [
        '\\documentclass{article}',
        '\\inputencoding{utf8}',
        '\\begin{document}',
        'Part A.',
        'Part B. % the second part',
        '% \\input parts/commented',
        '\\end{document}',
        '',
      ].join('\n'),
    );
    expect(tree.inlined).toEqual(['parts/a.tex', 'parts/b.tex']);
    expect(tree.missing).toEqual([]);
  });
});

describe('one .bib with only the cited entries', () => {
  const library = [
    '@string{jnl = "Journal of Invented Results"}',
    '@preamble{"\\newcommand{\\noop}[1]{}"}',
    '@comment{an old note}',
    '@article{alpha2019, title = {Station Balance}, journal = jnl, year = 2019}',
    '@inproceedings{beta2020,',
    '  title = {Shift Errors {in} Lines},',
    '  crossref = {conf2020}',
    '}',
    '@proceedings{conf2020, title = {Invented Conference}, year = 2020}',
    '@misc{gamma2021, title = {Never Cited}}',
    '',
  ].join('\n');

  it('keeps the cited entries as written, with the strings, preamble and cross-referenced entries they use', () => {
    const result = citedBibliography(
      [{ file: 'refs.bib', text: library }],
      ['BETA2020', 'alpha2019', 'nowhere'],
    );
    expect(result.text).toBe(
      [
        '@string{jnl = "Journal of Invented Results"}',
        '@preamble{"\\newcommand{\\noop}[1]{}"}',
        '@article{alpha2019, title = {Station Balance}, journal = jnl, year = 2019}',
        '@inproceedings{beta2020,\n  title = {Shift Errors {in} Lines},\n  crossref = {conf2020}\n}',
        '@proceedings{conf2020, title = {Invented Conference}, year = 2020}',
      ].join('\n\n') + '\n',
    );
    expect(result.entries).toBe(3);
    expect(result.missing).toEqual(['nowhere']);
    const all = citedBibliography([{ file: 'refs.bib', text: library }], ['*']);
    expect(all.entries).toBe(4);
    expect(all.text).toContain('@misc{gamma2021');
  });

  it('reads the cited keys from the .aux (BibTeX) or the .bcf (biblatex)', () => {
    expect(
      citedKeysFromAux([
        '\\relax\n\\citation{alpha2019,beta2020}\n\\bibstyle{plain}\n',
        '\\citation{beta2020}\n\\citation{ gamma2021 }\n',
      ]),
    ).toEqual(['alpha2019', 'beta2020', 'gamma2021']);
    expect(
      citedKeysFromBcf(
        '<bcf:section number="0">\n<bcf:citekey order="1" intorder="1">beta2020</bcf:citekey>\n<bcf:citekey order="2" intorder="1">*</bcf:citekey>\n</bcf:section>',
      ),
    ).toEqual(['beta2020', '*']);
  });
});

/** A PDF with one line of text per page, made with pdf-lib. */
async function makeTextPdf(file: string, pages: string[]): Promise<string> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const page = pdf.addPage([400, 300]);
    page.drawText(text, { x: 40, y: 200, size: 12, font });
  }
  fs.writeFileSync(file, await pdf.save());
  return file;
}

describe('proving a copy against the Original PDF', () => {
  function pdfDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-proof-'));
    tempDirs.push(dir);
    return dir;
  }

  it('compares the page count and the words on each page', async () => {
    const dir = pdfDir();
    const original = await makeTextPdf(path.join(dir, 'a.pdf'), [
      'Station balance improves.',
      'Shift errors fall by half.',
    ]);
    const same = await makeTextPdf(path.join(dir, 'b.pdf'), [
      'Station balance improves.',
      'Shift errors fall by half.',
    ]);
    expect(await comparePdfText(original, same)).toEqual({
      status: 'same',
      pages: { original: 2, copy: 2 },
      extractor: 'pdftotext',
      differingPages: [],
    });
    const changed = await makeTextPdf(path.join(dir, 'c.pdf'), [
      'Station balance improves.',
      'Shift errors fall by a third.',
    ]);
    expect(await comparePdfText(original, changed)).toEqual({
      status: 'different',
      pages: { original: 2, copy: 2 },
      extractor: 'pdftotext',
      differingPages: [{ page: 2, onlyInOriginal: ['half.'], onlyInCopy: ['a', 'third.'] }],
    });
    // Words in another reading order (two columns, a caption beside them) are the same text.
    const reordered = await makeTextPdf(path.join(dir, 'e.pdf'), [
      'improves. Station balance',
      'Shift errors fall by half.',
    ]);
    expect((await comparePdfText(original, reordered)).status).toBe('same');
    const shorter = await makeTextPdf(path.join(dir, 'd.pdf'), ['Station balance improves.']);
    expect(await comparePdfText(original, shorter)).toMatchObject({
      status: 'different',
      pages: { original: 2, copy: 1 },
      differingPages: [],
    });
  });

  it('says so instead of claiming a match when no text extractor is on PATH', async () => {
    const dir = pdfDir();
    const original = await makeTextPdf(path.join(dir, 'a.pdf'), ['One page.']);
    const copy = await makeTextPdf(path.join(dir, 'b.pdf'), ['Another page.']);
    const result = await comparePdfText(original, copy, { pdftotextBin: 'palimtex-no-such-tool' });
    expect(result).toEqual({
      status: 'pages-only',
      pages: { original: 1, copy: 1 },
      textNotCompared:
        'No text extractor: palimtex-no-such-tool was not found on PATH (install poppler for pdftotext), so only the page counts were compared.',
      differingPages: [],
    });
  });
});
