/** References' PDFs: where each is, that it is remembered, what it says page by page, quotes. */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ReferenceRow,
  checkCitedQuote,
  confirmReference,
  createCommentQuoting,
  discoverProjectBibliography,
  getSessionStatus,
  initProject,
  lookForReferences,
  machineDataDir,
  makeBibPdfsFolder,
  parseBibtexEntries,
  readReferencePages,
  readCurrentState,
  referencesAsLastSeen,
  resolvePdfDocument,
  scanRootCandidates,
  searchReference,
  setSharedReferenceFolders,
  sharedReferenceFolders,
  startSession,
} from '@palimtex/core';
import { pathsIn } from '../src/references/match.js';
import { lettersOf, lettersOfLatex } from '../src/references/pdf-facts.js';
import { findWords } from '../src/references/quote.js';
import { listShadowTreeSync } from '../src/verify/shadow-tree.js';
import { putPdf } from './support/invented-pdfs.js';

const temporary: string[] = [];
let machineBefore: string | undefined;
let paper: string;
let library: string;

function folder(name: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `palimtex-${name}-`)));
  temporary.push(dir);
  return dir;
}

beforeEach(() => {
  machineBefore = process.env.PALIMTEX_MACHINE_DIR;
  process.env.PALIMTEX_MACHINE_DIR = folder('refs-machine');
  paper = folder('refs-paper');
  library = folder('refs-library');
});

afterEach(() => {
  process.env.PALIMTEX_MACHINE_DIR = machineBefore;
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A paper that cites these entries. */
function paperWith(bib: string): void {
  fs.writeFileSync(
    path.join(paper, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nHello.\n\\bibliography{refs}\n\\end{document}\n',
  );
  fs.writeFileSync(path.join(paper, 'refs.bib'), bib);
  initProject(paper);
}

const LANTERNS = 'Quiet Lanterns: Measuring Attention in Small Rooms';
const HARBOUR = 'Harbour Clocks and the Patience of Tides';

const entry = (key: string, title: string, more = '') =>
  `@article{${key},\n  title = {${title}},\n  author = {Holm, Ada and Rivers, Bo},\n  year = {2031},\n${more}}\n`;

const row = async (key: string): Promise<ReferenceRow> =>
  (await lookForReferences(paper)).references.find((reference) => reference.key === key)!;

/** What a person is told of a reference, and which PDF. */
const told = async (key: string) => {
  const { inWords, pdf, possible } = await row(key);
  return [inWords, pdf?.path ?? possible?.map((one) => one.path)];
};

describe('what a .bib entry says of its PDF', () => {
  it('keeps the file field and the arXiv number, however it is given', () => {
    const [a, b, c, d, e, none] = parseBibtexEntries(
      [
        entry(
          'a',
          'A',
          '  file = {:papers/a.pdf:PDF},\n  eprint = {2131.00417},\n  archivePrefix = {arXiv},\n',
        ),
        entry('b', 'B', '  journal = {arXiv preprint arXiv:2131.00418v2},\n'),
        entry('c', 'C', '  url = {https://arxiv.org/abs/2131.00419},\n'),
        entry('d', 'D', '  doi = {10.48550/arXiv.2131.00420},\n'),
        entry('e', 'E', '  journal = {CoRR},\n  volume = {abs/2131.00421},\n'),
        entry('none', 'None', '  eprint = {77421},\n  eprinttype = {jstor},\n'),
      ].join('\n'),
      'refs.bib',
    );
    expect(a).toMatchObject({ file: ':papers/a.pdf:PDF', arxiv: '2131.00417' });
    expect([b, c, d, e].map((one) => one!.arxiv)).toEqual([
      '2131.00418',
      '2131.00419',
      '2131.00420',
      '2131.00421',
    ]);
    expect(none).not.toHaveProperty('arxiv');
    expect(none).not.toHaveProperty('file');
  });

  it('reads file fields as reference managers write them', () => {
    expect(pathsIn(':papers/a.pdf:PDF')).toEqual(['papers/a.pdf']);
    expect(
      pathsIn(
        'Full Text PDF:files/12/Holm - 2031.pdf:application/pdf;Snapshot:files/13/x.html:text/html',
      ),
    ).toEqual(['files/12/Holm - 2031.pdf']);
    expect(pathsIn('/home/ada/library/a.pdf')).toEqual(['/home/ada/library/a.pdf']);
    expect(pathsIn('C\\:\\\\Papers\\\\a.pdf')).toEqual(['C:\\Papers\\a.pdf']);
    expect(pathsIn('a.pdf;b.pdf')).toEqual(['a.pdf', 'b.pdf']);
    expect(pathsIn('notes.txt')).toEqual([]);
  });
});

it('compares titles by their letters, whatever LaTeX or a PDF makes of them', () => {
  const [entryOf] = parseBibtexEntries(
    entry('a', String.raw`The {\TeX}book, \emph{Na{\"i}ve} \O re--Gdańsk and {\ss}`),
    'refs.bib',
  );
  expect(lettersOfLatex(entryOf!.title)).toBe(lettersOf('The TeXbook, Naïve Øre–Gdańsk and ß'));
});

describe('which references have a PDF', () => {
  it('finds each by its file field, its number in the PDF, its key, or not surely by its title', async () => {
    paperWith(
      [
        entry(
          'byfile',
          'Something Else Entirely',
          '  file = {Full Text:/elsewhere/storage/QX81/holm.pdf:application/pdf},\n',
        ),
        entry('bydoi', 'Named Otherwise', '  doi = {https://doi.org/10.5555/HARBOUR.2031.7},\n'),
        entry('byabout', 'Also Named Otherwise', '  doi = {10.5555/about.1},\n'),
        entry('byarxiv', 'Third Name', '  eprint = {2131.00417},\n  archivePrefix = {arXiv},\n'),
        entry('holm:key/2031', 'Fourth Name'),
        entry('bytitle', `{Quiet} Lanterns: \\emph{Measuring} Attention in Small Rooms`),
        entry('missing', 'Nobody Has This One Anywhere'),
      ].join('\n'),
    );
    const own = path.join(paper, 'bib_pdfs');
    await putPdf(own, 'QX81/holm.pdf', { pages: [['A first page of plain words']] });
    await putPdf(own, 'one.pdf', {
      pages: [['A paper on harbours', 'https://doi.org/10.5555/harbour.', '2031.7']],
    });
    await putPdf(own, 'two.pdf', {
      pages: [['Words that say nothing at all']],
      doi: '10.5555/about.1',
    });
    await putPdf(own, 'three.pdf', {
      pages: [['arXiv:2131.00417v3 [cs.HC] 4 Jan 2031', 'as in arXiv:2131.00999']],
    });
    await putPdf(own, 'Holm_key_2031.pdf', { pages: [['Yet other words on a page']] });
    await putPdf(own, 'five.pdf', {
      pages: [['Quiet Lanterns: Measur-', 'ing Attention in Small Rooms', 'Ada Holm']],
    });

    expect(await told('byfile')).toEqual(["In this paper's folder", 'bib_pdfs/QX81/holm.pdf']);
    expect(await told('bydoi')).toEqual(["In this paper's folder", 'bib_pdfs/one.pdf']);
    expect(await told('byabout')).toEqual(["In this paper's folder", 'bib_pdfs/two.pdf']);
    expect(await told('byarxiv')).toEqual(["In this paper's folder", 'bib_pdfs/three.pdf']);
    expect(await told('holm:key/2031')).toEqual([
      "In this paper's folder",
      'bib_pdfs/Holm_key_2031.pdf',
    ]);
    expect(await told('bytitle')).toEqual(['Not sure', ['bib_pdfs/five.pdf']]);
    expect(await told('missing')).toEqual(['No PDF found', undefined]);
    expect((await lookForReferences(paper)).counts).toEqual({
      "In this paper's folder": 5,
      'Not sure': 1,
      'No PDF found': 1,
    });
  });

  it('looks in the paper’s folder first, then in the shared ones with their subfolders, and writes in none', async () => {
    paperWith(
      [entry('both', LANTERNS), entry('shared', HARBOUR), entry('scan', 'Old Maps')].join('\n'),
    );
    await putPdf(path.join(paper, 'bib_pdfs'), 'both.pdf', { pages: [['Here is the own copy']] });
    await putPdf(library, 'A1/both.pdf', { pages: [['The library has it as well']] });
    await putPdf(library, 'B2/deep/shared.pdf', { pages: [['Only the library has this one']] });
    await putPdf(library, 'scan.pdf', { scannedPages: 2 });
    const before = listing(library);
    expect(setSharedReferenceFolders([library, library])).toEqual([library]);
    expect(sharedReferenceFolders()).toEqual([library]);

    expect(await told('both')).toEqual(["In this paper's folder", 'bib_pdfs/both.pdf']);
    expect(await told('shared')).toEqual([
      'In the shared folder',
      path.join(library, 'B2/deep/shared.pdf'),
    ]);
    expect(await told('scan')).toEqual([
      'PDF without readable text',
      path.join(library, 'scan.pdf'),
    ]);
    expect(listing(library)).toEqual(before);
    // Kept with this computer, not in the paper.
    expect(fs.existsSync(path.join(machineDataDir(), 'references'))).toBe(true);
    expect(
      fs.readdirSync(path.join(paper, 'palimtex')).filter((name) => /ref/i.test(name)),
    ).toEqual([]);
  });

  it('is not sure between several PDFs, unless they are one PDF twice', async () => {
    const doi = '  doi = {10.5555/lanterns.1},\n';
    paperWith(
      [entry('one', LANTERNS, doi), entry('two', HARBOUR, '  doi = {10.5555/harbour.1},\n')].join(
        '\n',
      ),
    );
    const own = path.join(paper, 'bib_pdfs');
    await putPdf(own, 'accepted.pdf', {
      pages: [['The accepted words'], ['doi:10.5555/lanterns.1']],
      doi: '10.5555/lanterns.1',
    });
    await putPdf(own, 'printed.pdf', {
      pages: [['The printed words of it, and more']],
      doi: '10.5555/lanterns.1',
    });
    const file = await putPdf(own, 'harbour.pdf', {
      pages: [['The harbour words']],
      doi: '10.5555/harbour.1',
    });
    fs.copyFileSync(file, path.join(own, 'harbour copy.pdf'));
    expect(await told('one')).toEqual([
      'Not sure',
      ['bib_pdfs/accepted.pdf', 'bib_pdfs/printed.pdf'],
    ]);
    expect((await told('two'))[0]).toBe("In this paper's folder");
  });

  it('does not take a paper that only mentions another one’s number for it', async () => {
    paperWith(
      [
        entry('mentioned', HARBOUR, '  doi = {10.5555/harbour.1},\n'),
        entry('own', LANTERNS, '  doi = {10.5555/lanterns.1},\n'),
      ].join('\n'),
    );
    await putPdf(path.join(paper, 'bib_pdfs'), 'a.pdf', {
      pages: [[LANTERNS, 'We answer doi:10.5555/harbour.1 and doi:10.5555/other.4']],
      doi: '10.5555/lanterns.1',
    });
    expect((await told('own'))[0]).toBe("In this paper's folder");
    expect((await told('mentioned'))[0]).toBe('No PDF found');
  });

  it('asks about the paper’s own folder first, then about a shared one', async () => {
    paperWith(entry('lanterns', LANTERNS));
    await putPdf(path.join(paper, 'bib_pdfs'), 'reply.pdf', {
      pages: [[`A reply to ${LANTERNS}`]],
    });
    const shared = await putPdf(library, 'x.pdf', { pages: [[LANTERNS]] });
    setSharedReferenceFolders([library]);
    expect(await told('lanterns')).toEqual(['Not sure', ['bib_pdfs/reply.pdf']]);
    await confirmReference(paper, 'lanterns', { none: true });
    expect(await told('lanterns')).toEqual(['Not sure', [shared]]);
    expect(await confirmReference(paper, 'lanterns', {})).toMatchObject({
      inWords: 'In the shared folder',
    });
  });

  it('takes a short title only for lines of its own', async () => {
    paperWith([entry('short', 'Tides'), entry('other', 'Clocks')].join('\n'));
    const own = path.join(paper, 'bib_pdfs');
    await putPdf(own, 'x.pdf', {
      pages: [['Tides', 'Ada Holm', 'We look at clocks and at the sea for a long time']],
    });
    expect(await told('short')).toEqual(['Not sure', ['bib_pdfs/x.pdf']]);
    expect(await told('other')).toEqual(['No PDF found', undefined]);
  });

  it('reads no file a link in the paper’s folder leads to outside it', async () => {
    paperWith(entry('private', 'My Diary'));
    const secret = await putPdf(library, 'private.pdf', { pages: [['Not for any agent to read']] });
    fs.mkdirSync(path.join(paper, 'bib_pdfs'));
    fs.symlinkSync(secret, path.join(paper, 'bib_pdfs', 'private.pdf'));
    expect((await told('private'))[0]).toBe('No PDF found');
    fs.rmSync(path.join(paper, 'bib_pdfs'), { recursive: true });
    fs.symlinkSync(library, path.join(paper, 'bib_pdfs'));
    expect((await told('private'))[0]).toBe('No PDF found');
  });

  it('does not follow a link put in a known PDF’s place', async () => {
    paperWith(entry('known', HARBOUR));
    const own = await putPdf(path.join(paper, 'bib_pdfs'), 'known.pdf', {
      pages: [['The words of the paper itself']],
    });
    expect((await readReferencePages(paper, 'known')).pages).toHaveLength(1);
    const secret = await putPdf(library, 'diary.pdf', { pages: [['Not for any agent to read']] });
    fs.rmSync(own);
    fs.symlinkSync(secret, own);
    await expect(readReferencePages(paper, 'known')).rejects.toMatchObject({ code: 'NO_PDF' });
  });

  it('says which PDFs could not be read, and reads them when asked again', async () => {
    paperWith([entry('here', HARBOUR), entry('away', LANTERNS)].join('\n'));
    await putPdf(library, 'here.pdf', { pages: [['The words that can be read']] });
    const away = await putPdf(library, 'away.pdf', { pages: [['The words that cannot yet']] });
    setSharedReferenceFolders([library]);
    fs.chmodSync(away, 0o000);
    const list = await lookForReferences(paper);
    fs.chmodSync(away, 0o600);
    if (process.getuid?.() === 0) return; // root reads everything
    expect(list.references.map(({ inWords }) => inWords)).toEqual([
      'In the shared folder',
      'PDF without readable text',
    ]);
    expect(list.folders[0]!.problem).toMatch(/^1 PDF could not be read/);
    const again = await lookForReferences(paper, { again: true });
    expect(again.references[1]!.inWords).toBe('In the shared folder');
    expect(again.folders[0]!.problem).toBeUndefined();
  });

  it('says that a shared folder is not there, and knows its PDFs again once it is', async () => {
    paperWith(entry('shared', HARBOUR));
    await putPdf(library, 'shared.pdf', { pages: [['Only the library has this one']] });
    setSharedReferenceFolders([library]);
    expect((await told('shared'))[0]).toBe('In the shared folder');
    fs.renameSync(library, `${library}-away`);
    const away = await lookForReferences(paper);
    expect(away.references[0]!.inWords).toBe('No PDF found');
    expect(away.folders).toEqual([
      { kind: 'shared_folder', path: library, pdfs: 0, problem: 'This folder is not there now.' },
    ]);
    fs.renameSync(`${library}-away`, library);
    expect((await told('shared'))[0]).toBe('In the shared folder');
  });
});

function listing(dir: string): unknown[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((one) => path.join(one.parentPath, one.name))
    .sort()
    .map((file) => [file, fs.statSync(file).mtimeMs, fs.statSync(file).size]);
}

describe('remembering', () => {
  it('looks again when a .bib file or a folder changed, or when asked, and at no PDF twice', async () => {
    paperWith(entry('lanterns', LANTERNS));
    expect(referencesAsLastSeen(paper)).toBeUndefined();
    const first = await lookForReferences(paper);
    expect(first.references[0]!.inWords).toBe('No PDF found');
    expect(await lookForReferences(paper)).toEqual(first);
    expect(referencesAsLastSeen(paper)).toEqual(first);

    const file = await putPdf(path.join(paper, 'bib_pdfs'), 'lanterns.pdf', {
      pages: [['Words enough to be read as such']],
    });
    const day = new Date('2031-01-04T10:00:00Z');
    fs.utimesSync(file, day, day);
    expect((await told('lanterns'))[0]).toBe("In this paper's folder");
    fs.appendFileSync(path.join(paper, 'refs.bib'), entry('harbour', HARBOUR));
    expect((await told('harbour'))[0]).toBe('No PDF found');

    // Other contents under the same size and time: only a second reading would tell.
    fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size));
    fs.utimesSync(file, day, day);
    const again = await lookForReferences(paper, { again: true });
    expect(again.references[0]).toMatchObject({ inWords: "In this paper's folder" });
    fs.utimesSync(file, day, new Date('2031-01-05T10:00:00Z'));
    expect(await row('lanterns')).toMatchObject({
      inWords: 'PDF without readable text',
      problem: 'The file is damaged and cannot be read.',
    });
  });

  it('goes on where a look that ran out of time ended, and says nothing is missing before', async () => {
    paperWith([entry('p1', 'First'), entry('p4', 'Fourth'), entry('gone', 'Gone')].join('\n'));
    for (const n of [1, 2, 3, 4]) {
      await putPdf(library, `p${n}.pdf`, { pages: [[`The words of number ${n} of four`]] });
    }
    setSharedReferenceFolders([library]);
    let asked = 0;
    const early = await lookForReferences(paper, { timeIsUp: () => ++asked > 2 });
    expect(early).toMatchObject({ finished: false, read: { pdfs: 2, of: 4 } });
    expect(early.references.map(({ inWords }) => inWords)).toEqual([
      'In the shared folder',
      'Still looking',
      'Still looking',
    ]);
    asked = 1;
    const more = await lookForReferences(paper, { timeIsUp: () => ++asked > 2 });
    expect(more.read).toEqual({ pdfs: 3, of: 4 });
    const last = await lookForReferences(paper);
    expect(last.finished).toBe(true);
    expect(last.references.map(({ inWords }) => inWords)).toEqual([
      'In the shared folder',
      'In the shared folder',
      'No PDF found',
    ]);
  });

  it('asks about a possible PDF once', async () => {
    paperWith([entry('lanterns', LANTERNS), entry('harbour', HARBOUR)].join('\n'));
    const own = path.join(paper, 'bib_pdfs');
    const file = await putPdf(own, 'a.pdf', { pages: [[LANTERNS, 'Ada Holm']] });
    await putPdf(own, 'b.pdf', { pages: [[`A reply to ${LANTERNS}`]] });
    await putPdf(own, 'c.pdf', { pages: [[`On ${HARBOUR}`, 'a review']] });
    await expect(confirmReference(paper, 'lanterns', {})).rejects.toThrow(/Say which one/);
    await expect(confirmReference(paper, 'lanterns', { pdf: 'c.pdf' })).rejects.toThrow(
      /is not one/,
    );
    expect(await confirmReference(paper, 'lanterns', { pdf: 'bib_pdfs/a.pdf' })).toMatchObject({
      inWords: "In this paper's folder",
      pdf: { path: 'bib_pdfs/a.pdf' },
    });
    expect((await confirmReference(paper, 'harbour', { none: true })).inWords).toBe('No PDF found');
    await expect(confirmReference(paper, 'harbour', {})).rejects.toThrow(/nothing to confirm/);

    // Still so when looked for again, and when the file is given another name.
    await lookForReferences(paper, { again: true });
    fs.renameSync(file, path.join(own, 'renamed.pdf'));
    expect(await told('lanterns')).toEqual(["In this paper's folder", 'bib_pdfs/renamed.pdf']);
    expect((await told('harbour'))[0]).toBe('No PDF found');
  });
});

describe('the paper’s own folder for PDFs', () => {
  beforeEach(async () => {
    paperWith(entry('main', LANTERNS));
    // Named as the paper's own document, and a figure would be.
    await putPdf(path.join(paper, 'bib_pdfs'), 'main.pdf', { pages: [[LANTERNS, 'Ada Holm']] });
    fs.writeFileSync(path.join(paper, 'bib_pdfs', 'other.tex'), '\\documentclass{article}\n');
    fs.writeFileSync(path.join(paper, 'bib_pdfs', 'library.bib'), entry('stray', HARBOUR));
  });

  it('is in no build, submission copy or staging copy, and gives the paper no document or .bib file', () => {
    const copied = listShadowTreeSync(paper);
    expect(copied.files.sort()).toEqual(['main.tex', 'refs.bib']);
    expect(copied.skippedDirs).toEqual([]);
    const session = startSession(paper, { kind: 'agent', name: 'Test agent' }, { name: 'try' });
    expect(fs.existsSync(path.join(session.stagingDir, 'main.tex'))).toBe(true);
    expect(fs.existsSync(path.join(session.stagingDir, 'bib_pdfs'))).toBe(false);
    expect(scanRootCandidates(paper).map((candidate) => candidate.path)).toEqual(['main.tex']);
    expect(discoverProjectBibliography(paper).unregisteredBibFiles).toEqual([]);
  });

  it('is not taken for deleted by a session an earlier version started with it', () => {
    const actor = { kind: 'agent', name: 'Test agent' } as const;
    const session = startSession(paper, actor, { name: 'try' });
    const kept = `${session.stagingDir}.baseline.json`;
    const baseline = JSON.parse(fs.readFileSync(kept, 'utf8')) as { manifest: object };
    baseline.manifest = {
      ...baseline.manifest,
      'bib_pdfs/main.pdf': { sha256: 'x', bytes: 1, binary: true },
    };
    fs.writeFileSync(kept, JSON.stringify(baseline));
    expect(getSessionStatus(paper, session.session.sessionId).deletedBinary).toEqual([]);
  });

  it('holds no PDF of one of the paper’s documents, whatever its name', () => {
    expect(resolvePdfDocument(paper, { pdfPath: 'elsewhere/main.pdf' })?.document).toBe('main.tex');
    for (const pdfPath of ['bib_pdfs/main.pdf', path.join(paper, 'bib_pdfs/main.pdf')]) {
      expect(resolvePdfDocument(paper, { pdfPath })).toBeUndefined();
    }
  });

  it('keeps its PDFs out of git when PalimTeX makes it, and is left as it is when a person did', () => {
    const own = path.join(paper, 'bib_pdfs');
    expect(makeBibPdfsFolder(paper)).toBe(own);
    expect(fs.existsSync(path.join(own, '.gitignore'))).toBe(false);
    fs.rmSync(own, { recursive: true });
    makeBibPdfsFolder(paper);
    fs.writeFileSync(path.join(own, 'a.pdf'), 'x');
    const git = (...args: string[]) => spawnSync('git', args, { cwd: paper, encoding: 'utf8' });
    if (git('init').status !== 0) return; // no git on this computer
    const seen = git('status', '--porcelain', '--untracked-files=all').stdout;
    expect(seen).toContain('bib_pdfs/.gitignore');
    expect(seen).not.toContain('a.pdf');
  });
});

describe('reading a reference', () => {
  beforeEach(async () => {
    paperWith(
      [entry('lanterns', LANTERNS), entry('harbour', HARBOUR), entry('scan', 'Old Maps')].join(
        '\n',
      ),
    );
    const own = path.join(paper, 'bib_pdfs');
    await putPdf(own, 'scan.pdf', { scannedPages: 1 });
    await putPdf(own, 'lanterns.pdf', {
      pages: [
        [LANTERNS, 'Ada Holm'],
        [
          'We asked forty people to sit in a small room. The lan-',
          'terns made no differ-',
          'ence to 12.5 of them.',
        ],
        ['Nothing here was insignificant.'],
        ['The end'],
      ],
    });
  });

  it('gives its pages, and the places some words are', async () => {
    const pages = await readReferencePages(paper, 'lanterns');
    expect(pages).toMatchObject({ pageCount: 4, title: LANTERNS });
    expect(pages.pages.map(({ page }) => page)).toEqual([1, 2, 3]);
    expect((await readReferencePages(paper, 'lanterns', { from: 4, to: 9 })).pages).toEqual([
      { page: 4, text: 'The end' },
    ]);
    const { matches } = await searchReference(paper, 'lanterns', 'LANTERNS MADE no difference');
    expect(matches).toEqual([
      { page: 2, text: expect.stringContaining('lanterns made no difference') },
    ]);
    expect((await searchReference(paper, 'lanterns', 'elephant')).matches).toEqual([]);
  });

  it('says what to do when there is nothing to read', async () => {
    await expect(readReferencePages(paper, 'harbour')).rejects.toMatchObject({
      code: 'NO_PDF',
      message: expect.stringContaining('not checked, no PDF'),
    });
    await expect(readReferencePages(paper, 'scan')).rejects.toMatchObject({
      code: 'PDF_WITHOUT_TEXT',
    });
    await expect(readReferencePages(paper, 'nobody')).rejects.toMatchObject({
      code: 'REFERENCE_NOT_FOUND',
    });
    await expect(readReferencePages(paper, 'lanterns', { from: 9 })).rejects.toThrow(
      /pages 1 to 4/,
    );
  });

  it('lets a quote through only when its words are on that page', async () => {
    const quote = (page: number, words: string) =>
      checkCitedQuote(paper, { key: 'lanterns', page, words });
    expect(await quote(2, 'The lanterns made no difference  to 12.5')).toBe(
      'lanterns, page 2 of the PDF: “The lanterns made no difference to 12.5”',
    );
    await expect(quote(3, 'The lanterns made no difference')).rejects.toThrow(
      /on page 2 .* not on page 3/,
    );
    await expect(quote(2, 'The lanterns made a difference')).rejects.toThrow(/word for word/);
    await expect(quote(3, 'significant')).rejects.toMatchObject({ code: 'QUOTE_NOT_FOUND' });
    await expect(quote(2, '  ')).rejects.toThrow(/Give the words/);
  });

  it('saves a comment that quotes it with the words and the page, or not at all', async () => {
    const actor = { kind: 'agent', name: 'Test agent' } as const;
    const input = {
      body: 'It says the opposite. ',
      anchor: { relPath: 'main.tex', from: 0, to: 5 },
    };
    const saved = await createCommentQuoting(paper, actor, input, {
      ...{ key: 'lanterns', page: 2, words: 'lanterns made no difference' },
    });
    expect(saved.body).toBe(
      'It says the opposite.\n\nlanterns, page 2 of the PDF: “lanterns made no difference”',
    );
    await expect(
      createCommentQuoting(paper, actor, input, {
        ...{ key: 'lanterns', page: 2, words: 'lanterns made all the difference' },
      }),
    ).rejects.toThrow(/was not saved/);
    expect([...readCurrentState(paper).comments.keys()]).toEqual([saved.commentId]);
  });
});

describe('words on a page', () => {
  it('allows for what a page does to words, and for no other word', () => {
    const page =
      'The eﬃcient reader — tired, not “lost” — re-\nturned a well-\nknown book in 1990–1995 (p = −0.03).\nNon-significant, or unusual?';
    for (const same of [
      'The efficient reader',
      'returned a well-known book',
      'a well-\nknown book',
      'reader - tired, not "lost"',
      'in 1990-1995',
      '−0.03',
      'tired, not “lost” --- returned',
    ]) {
      expect(findWords(page, same), same).toBe(true);
    }
    for (const other of [
      'the efficient reader',
      'efficient readers',
      'ficient reader',
      'turned a well-known book',
      'reader ... returned',
      '0.03',
      'significant, or unusual',
      'or usual',
      'known boo',
      '',
    ]) {
      expect(findWords(page, other), other).toBe(false);
    }
    expect(findWords('这个结果并不\n显著，我们', '结果并不显著')).toBe(true);
  });

  it('finds any passage of a page however its lines are broken, and none with a word changed', () => {
    const word = fc.stringMatching(/^[a-z]{4,9}$/);
    fc.assert(
      fc.property(
        fc.array(word, { minLength: 6, maxLength: 30 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 30, maxLength: 30 }),
        fc.nat(),
        fc.integer({ min: 2, max: 5 }),
        (words, breaks, at, length) => {
          const page = words
            .map((one, i) => (breaks[i] === 0 ? `${one.slice(0, 2)}-\n${one.slice(2)}` : one))
            .reduce((text, one, i) => `${text}${breaks[i] === 1 ? '\n' : ' '}${one}`);
          const from = at % (words.length - length);
          const passage = words.slice(from, from + length);
          expect(findWords(page, passage.join(' '))).toBe(true);
          const changed = passage.map((one, i) => (i === 1 ? `${one}q` : one));
          if (!words.includes(changed[1]!)) {
            expect(findWords(page, changed.join(' '))).toBe(false);
          }
        },
      ),
    );
  });

  it('reads joined letters and parted words as LaTeX sets them', async () => {
    const dir = folder('refs-tex');
    const words =
      'The efficient office offered significant differences between insufficient affidavits and the reflective waffles of the afternoon, ';
    fs.writeFileSync(
      path.join(dir, 'holm.tex'),
      `\\documentclass[twocolumn]{article}\n\\begin{document}\n${words.repeat(6)}and then it ended.\n\\end{document}\n`,
    );
    const run = spawnSync('pdflatex', ['-interaction=nonstopmode', 'holm.tex'], { cwd: dir });
    expect(run.status).toBe(0);
    paperWith(entry('holm', 'Offices'));
    fs.mkdirSync(path.join(paper, 'bib_pdfs'));
    fs.copyFileSync(path.join(dir, 'holm.pdf'), path.join(paper, 'bib_pdfs', 'holm.pdf'));
    // Lines of the page end in the middle of words; whatever they are, the passage is found.
    expect((await readReferencePages(paper, 'holm')).pages[0]!.text).toMatch(/[a-z]-\n[a-z]/);
    const quoted = `${words.repeat(2).trim()} The efficient`.replace(', The', ', The');
    await expect(
      checkCitedQuote(paper, { key: 'holm', page: 1, words: quoted }),
    ).resolves.toContain('affidavits');
  });
});
