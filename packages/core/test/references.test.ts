/** References' PDFs: where each is, that it is remembered, what it says page by page, quotes. */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type CreateCommentInput,
  type ReferenceRow,
  acceptRevisions,
  bibPdfsFolders,
  checkCitedQuote,
  checkEarlierQuotes,
  checkedAgainst,
  checkRevisionsAgainstDisk,
  commentThread,
  confirmReference,
  consolidateNestedPalimtex,
  createComment,
  createCommentQuoting,
  discoverProjectBibliography,
  editComment,
  getSessionStatus,
  initProject,
  listFormatChanges,
  lookForReferences,
  machineDataDir,
  makeBibPdfsFolder,
  makeOp,
  parseBibtexEntries,
  partsSaid,
  placeComments,
  proposeRevisions,
  readReferencePages,
  readCurrentState,
  referencesAsLastSeen,
  resolvePdfDocument,
  scanRootCandidates,
  searchReference,
  setSharedReferenceFolders,
  sharedReferenceFolders,
  startSession,
  timeToRead,
  transact,
} from '@palimtex/core';
import { FolderPlace, wholeFolder } from '../src/references/folder-place.js';
import { pathsIn } from '../src/references/match.js';
import { PageBreaks } from '../src/references/page-break.js';
import type { PageLine } from '../src/references/places.js';
import {
  mendeleyFolder,
  programFoldersToOffer,
  zoteroFolder,
} from '../src/references/program-folders.js';
import { lettersOf, lettersOfLatex } from '../src/references/pdf-facts.js';
import { findWords, passagesWith } from '../src/references/quote.js';
import { listShadowTreeSync } from '../src/verify/shadow-tree.js';
import { watchFileCalls } from './support/file-calls.js';
import { asMadeBy01 } from './support/history.js';
import { type InventedPdf, putPdf } from './support/invented-pdfs.js';

/** How a cloud drive or another program meets the reading of a PDF, by the file's name. */
const drive = vi.hoisted(() => ({
  /** Files that send nothing, and how long each was waited for. */
  silent: new Set<string>(),
  waited: [] as number[],
  /** Done once, just before a file is read. */
  before: undefined as ((file: string) => Promise<void> | void) | undefined,
}));
vi.mock('../src/verify/shadow-tree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/verify/shadow-tree.js')>();
  return {
    ...actual,
    readFileWatched: async (...args: Parameters<typeof actual.readFileWatched>) => {
      const [file, stallMs, onStall] = args;
      const first = drive.before;
      drive.before = undefined;
      await first?.(file);
      if (![...drive.silent].some((name) => file.endsWith(name))) {
        return actual.readFileWatched(...args);
      }
      drive.waited.push(stallMs);
      throw onStall();
    },
  };
});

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
  drive.silent.clear();
  drive.waited.length = 0;
  drive.before = undefined;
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

  it('takes the year of a biblatex date', () => {
    const years = parseBibtexEntries(
      '@article{a, date = {2031-05-12}}\n@article{b, year = 2030, date = {2031}}\n@article{c, date = {/2031}}\n',
      'refs.bib',
    ).map(({ year }) => year);
    expect(years).toEqual(['2031', '2030', '2031']);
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

describe('the folders Zotero and Mendeley keep their PDFs in', () => {
  it('are where each program puts them', () => {
    const mac = { platform: 'darwin', home: '/Users/ada', env: {} } as const;
    expect(zoteroFolder(mac)).toBe('/Users/ada/Zotero/storage');
    expect(mendeleyFolder(mac)).toBe(
      '/Users/ada/Library/Application Support/Mendeley Reference Manager/userfiles',
    );
    const linux = { platform: 'linux', home: '/home/ada', env: {} } as const;
    expect(zoteroFolder(linux)).toBe('/home/ada/Zotero/storage');
    expect(mendeleyFolder(linux)).toBe('/home/ada/.config/Mendeley Reference Manager/userfiles');
    expect(mendeleyFolder({ ...linux, env: { XDG_CONFIG_HOME: '/conf' } })).toBe(
      '/conf/Mendeley Reference Manager/userfiles',
    );
    const windows = { platform: 'win32', home: 'C:\\Users\\ada', env: {} } as const;
    expect(zoteroFolder(windows)).toBe('C:\\Users\\ada\\Zotero\\storage');
    const inRoaming = 'C:\\Users\\ada\\AppData\\Roaming\\Mendeley Reference Manager\\userfiles';
    expect(mendeleyFolder(windows)).toBe(inRoaming);
    expect(mendeleyFolder({ ...windows, env: { APPDATA: 'D:\\Roaming' } })).toBe(
      'D:\\Roaming\\Mendeley Reference Manager\\userfiles',
    );
  });

  it('are offered where they are found, until they are among the shared folders', () => {
    const home = folder('refs-home');
    const computer = { platform: 'darwin', home, env: {} } as const;
    const offered = () => programFoldersToOffer(computer).map(({ program }) => program);
    expect(offered()).toEqual([]);
    const zotero = zoteroFolder(computer);
    fs.mkdirSync(path.join(home, 'Zotero'));
    fs.writeFileSync(zotero, 'a file, not a folder');
    expect(offered()).toEqual([]);
    fs.rmSync(zotero);
    fs.mkdirSync(zotero);
    expect(programFoldersToOffer(computer)).toEqual([{ program: 'zotero', folder: zotero }]);
    fs.mkdirSync(mendeleyFolder(computer), { recursive: true });
    expect(offered()).toEqual(['zotero', 'mendeley']);
    expect(sharedReferenceFolders()).toEqual([]);

    // One folder of Zotero's is not all of it; a folder around it is.
    setSharedReferenceFolders([path.join(zotero, 'AAAA1111'), library]);
    expect(offered()).toEqual(['zotero', 'mendeley']);
    setSharedReferenceFolders([path.join(home, 'Zotero')]);
    expect(offered()).toEqual(['mendeley']);
    // Also when the program's own folder is a link to where the person keeps it.
    const drive = folder('refs-drive');
    fs.renameSync(zotero, path.join(drive, 'storage'));
    fs.symlinkSync(path.join(drive, 'storage'), zotero);
    expect(offered()).toEqual(['mendeley']);
    setSharedReferenceFolders([path.join(drive, 'storage'), mendeleyFolder(computer)]);
    expect(offered()).toEqual([]);
  });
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
      pages: [['Named', 'Otherwise', 'https://doi.org/10.5555/harbour.', '2031.7']],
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
    const foundBy = async (key: string) => (await row(key)).foundBy;
    expect(await Promise.all(['byfile', 'bydoi', 'byabout', 'holm:key/2031'].map(foundBy))).toEqual(
      ['file', 'number', 'number', 'key'],
    );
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

  const BRIDGES = 'A Short Note on Bridges';
  const DOI = '  doi = {10.5555/lanterns.1},\n';
  const shareLibrary = () => setSharedReferenceFolders([library]);

  it('goes by the path of a file field; by the file’s name alone it is not sure', async () => {
    const from = (key: string, name = 'Full Text.pdf') =>
      `  file = {/Users/bo/Zotero/storage/${key}/${name}},\n`;
    paperWith(
      [
        entry('withdoi', LANTERNS, `${DOI}${from('AAAA1111')}`),
        entry('nameonly', HARBOUR, from('BBBB2222')),
        entry('samepath', 'Old Maps', from('CCCC3333')),
        entry('jabref', 'New Maps', '  file = {:holm maps.pdf:PDF},\n'),
        entry('downloads', 'Lost Maps', `  file = {/Users/bo/${path.basename(library)}/a.pdf},\n`),
      ].join('\n'),
    );
    const other = await putPdf(library, 'CCCC3333/Full Text.pdf', { pages: [[BRIDGES]] });
    const right = await putPdf(library, 'DDDD4444/x.pdf', {
      pages: [['An early copy of it']],
      doi: '10.5555/lanterns.1',
    });
    const maps = await putPdf(library, 'holm maps.pdf', { pages: [['Words about new maps']] });
    const lost = await putPdf(library, 'a.pdf', { pages: [['Words about something']] });
    shareLibrary();
    expect(await told('withdoi')).toEqual(['In the shared folder', right]);
    expect(await told('nameonly')).toEqual(['Not sure', [other]]);
    expect(await told('samepath')).toEqual(['In the shared folder', other]);
    expect(await told('jabref')).toEqual(['In the shared folder', maps]);
    expect(await told('downloads')).toEqual(['Not sure', [lost]]);
  });

  it('is not sure of a number a page only names, also when it is the one number there', async () => {
    paperWith(
      [
        entry('cited', LANTERNS, DOI),
        entry('extended', HARBOUR, '  eprint = {2131.00417},\n  archivePrefix = {arXiv},\n'),
        entry('whole', 'The Patience of Small Rooms', '  doi = {10.5555/patience.1},\n'),
        entry('broken', 'Old Maps of the Sea', '  doi = {10.5555/maps.1},\n'),
      ].join('\n'),
    );
    const cited = await putPdf(library, 'note.pdf', {
      pages: [[BRIDGES, 'References', '[1] Holm, A. Quiet lanterns. doi:10.5555/lanterns.1']],
    });
    const extended = await putPdf(library, 'arxiv.pdf', {
      pages: [[BRIDGES, 'We extend a result (arXiv:2131.00417 [cs.HC]) of Holm.']],
    });
    // The reference list gives the title too, but not as the page's own.
    const whole = await putPdf(library, 'list.pdf', {
      pages: [[BRIDGES, '[1] Holm, A. The Patience of Small Rooms. doi:10.5555/patience.1']],
    });
    // Broken so that the title is a line of its own there.
    const broken = await putPdf(library, 'z.pdf', {
      pages: [
        [BRIDGES, '7 References', '[1] Holm, A.', 'Old Maps of the Sea', 'doi:10.5555/maps.1'],
      ],
    });
    shareLibrary();
    expect(await told('broken')).toEqual(['Not sure', [broken]]);
    expect(await told('cited')).toEqual(['Not sure', [cited]]);
    expect(await told('extended')).toEqual(['Not sure', [extended]]);
    expect(await told('whole')).toEqual(['Not sure', [whole]]);
    await expect(
      checkCitedQuote(paper, { key: 'cited', page: 1, words: BRIDGES }),
    ).rejects.toMatchObject({ code: 'PDF_NOT_CONFIRMED' });
  });

  it('is sure of a number on the page under the entry’s own title, over any lines', async () => {
    paperWith(
      [entry('a', LANTERNS, DOI), entry('b', HARBOUR, DOI.replace('lanterns', 'b'))].join('\n'),
    );
    const a = await putPdf(library, 'a1.pdf', {
      pages: [
        [
          'Journal of Rooms 12 (2031)',
          'Quiet Lanterns:',
          'Measuring Atten-',
          'tion in Small Rooms',
          'Ada Holm',
          'doi:10.5555/lanterns.1, see also doi:10.5555/other.4',
        ],
      ],
    });
    const b = await putPdf(library, 'b1.pdf', {
      pages: [[HARBOUR.toUpperCase(), 'https://doi.org/10.5555/b.1']],
    });
    shareLibrary();
    expect(await told('a')).toEqual(['In the shared folder', a]);
    expect(await told('b')).toEqual(['In the shared folder', b]);
  });

  it('is not sure of a file named after the key, or at its path, that is another paper by its own number', async () => {
    paperWith(
      [
        entry('holm2031', LANTERNS, DOI),
        entry('rivers2031', HARBOUR, '  doi = {10.5555/b.1},\n  file = {:K1/r.pdf:PDF},\n'),
        entry('plain2031', 'Old Maps'),
      ].join('\n'),
    );
    const doi = '10.5555/bridges.9';
    const holm = await putPdf(library, 'holm2031.pdf', { pages: [[BRIDGES]], doi });
    const rivers = await putPdf(library, 'K1/r.pdf', { pages: [['Two notes on bridges']], doi });
    const plainOne = await putPdf(library, 'plain2031.pdf', {
      pages: [['Maps, and all of them old']],
      doi,
    });
    shareLibrary();
    expect(await told('holm2031')).toEqual(['Not sure', [holm]]);
    expect(await told('rivers2031')).toEqual(['Not sure', [rivers]]);
    // The entry gives no number, so nothing speaks against the name.
    expect(await told('plain2031')).toEqual(['In the shared folder', plainOne]);
  });

  it('reads every PDF it can, however many before them cannot be read', async () => {
    paperWith([entry('p4', LANTERNS), entry('p5', HARBOUR), entry('p1', 'Old Maps')].join('\n'));
    for (const n of [1, 2, 3, 4, 5]) {
      await putPdf(library, `p${n}.pdf`, { pages: [[`The words of number ${n} of five`]] });
    }
    for (const n of [1, 2, 3]) fs.chmodSync(path.join(library, `p${n}.pdf`), 0o000);
    shareLibrary();
    const states = async (again: boolean) =>
      (await lookForReferences(paper, { again })).references.map(({ inWords }) => inWords);
    const all = ['In the shared folder', 'In the shared folder', 'PDF without readable text'];
    const seen = [await states(false), await states(true)];
    const folderSays = referencesAsLastSeen(paper)!.folders[0]!.problem;
    const refusal = await readReferencePages(paper, 'p1').catch((error: Error) => error.message);
    for (const n of [1, 2, 3]) fs.chmodSync(path.join(library, `p${n}.pdf`), 0o600);
    if (process.getuid?.() === 0) return; // root reads everything
    expect(seen).toEqual([all, all]);
    expect(folderSays).toMatch(/^3 PDFs could not be read/);
    expect(refusal).toMatch(/could not be read/);
    expect(refusal).not.toMatch(/scan/);
  });

  it('waits less for a drive that is silent, and still reads what it has', async () => {
    paperWith([entry('p6', LANTERNS), entry('p2', HARBOUR)].join('\n'));
    for (const n of [1, 2, 3, 4, 5, 6]) {
      await putPdf(library, `p${n}.pdf`, { pages: [[`The words of number ${n} of six`]] });
      if (n < 6) drive.silent.add(`p${n}.pdf`);
    }
    shareLibrary();
    expect((await told('p6'))[0]).toBe('In the shared folder');
    expect((await told('p2'))[0]).toBe('PDF without readable text');
    expect(drive.waited).toHaveLength(5);
    expect(drive.waited.at(-1)).toBeLessThan(drive.waited[0]!);

    // Asked again, those never read come before those that failed.
    await putPdf(library, 'p7.pdf', { pages: [['The words of number 7, put in later']] });
    fs.appendFileSync(path.join(paper, 'refs.bib'), entry('p7', 'Old Maps'));
    let asked = 0;
    const again = await lookForReferences(paper, { again: true, timeIsUp: () => ++asked > 1 });
    expect(again.references[2]!.inWords).toBe('In the shared folder');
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

describe('a reference without a DOI or arXiv number', () => {
  const ALL = 'The title, the first author and the year agree';
  const shared = 'In the shared folder';
  const x = (more = '') => `@article{x,\n  title = {${HARBOUR}},\n${more}}\n`;
  const HOLM = x('  author = {Holm, Ada and Rivers, Bo},\n  year = {2031},\n');

  /** What is told of the reference x with these PDFs in the shared folder, each with why. */
  const found = async (bib: string, pdfs: Record<string, InventedPdf>) => {
    const dir = folder('refs-signs');
    for (const [name, pdf] of Object.entries(pdfs)) await putPdf(dir, name, pdf);
    paper = folder('refs-signs-paper');
    paperWith(bib);
    setSharedReferenceFolders([dir]);
    const { inWords, pdf, signs, possible } = await row('x');
    const why = pdf
      ? [[pdf.name, signs?.inWords]]
      : possible?.map((one) => [one.name, one.signs.inWords]);
    return [inWords, ...(why ?? [])];
  };

  it.each<[where: string, name: string, pdf: InventedPdf]>([
    [
      'all on the page',
      '0a1b-2c3d.pdf',
      { pages: [['Vol. 3, May 2031', HARBOUR, 'Ada Holm1, Bo Rivers2']] },
    ],
    [
      'in the name Zotero gives a file',
      `storage/QX81TT0A/Holm and Rivers - 2031 - ${HARBOUR}.pdf`,
      { pages: [[HARBOUR, 'We ask how long a tide can wait.']] },
    ],
    [
      'with more authors',
      `storage/QX81TT0A/Holm et al. - 2031 - ${HARBOUR}.pdf`,
      { pages: [['HARBOUR CLOCKS AND THE', 'PATIENCE OF TIDES']] },
    ],
    [
      'above a spaced heading, under what a journal prints first',
      '0a1b.pdf',
      {
        pages: [
          [
            ...['Harbour Studies 12 (2031) 1', 'Contents lists available at Tidewater'],
            ...[
              'Original article',
              HARBOUR,
              'Ada Holm',
              'a r t i c l e  i n f o',
              'A B S T R A C T',
            ],
            'The clocks were slow.',
          ],
        ],
      },
    ],
    ['in the PDF’s own date', '0a1b.pdf', { pages: [[HARBOUR, 'A. HOLM']], made: '2031-04-02' }],
  ])(
    'is sure when the title, the first author and the year agree: %s',
    async (_where, name, pdf) => {
      expect(await found(HOLM, { [name]: pdf })).toEqual([shared, [path.basename(name), ALL]]);
    },
  );

  it.each<[string, bib: string, name: string, pdf: InventedPdf, why: string]>([
    [
      'a later version’s year in the file’s name and on the page',
      HOLM,
      `storage/QX81TT0A/Holm and Rivers - 2033 - ${HARBOUR}.pdf`,
      { pages: [['2 Aug 2033', HARBOUR, 'Ada Holm']], made: '2033-08-02' },
      'The title and the first author agree; the year 2031 is not on the first page, and the file name says 2033',
    ],
    [
      'a year that is only part of a number',
      HOLM,
      '0a1b.pdf',
      { pages: [[HARBOUR, 'Ada Holm', 'no. 120315, 10.5555/tides.2031.4, arXiv:2031.00417']] },
      'The title and the first author agree; the year 2031 is not on the first page',
    ],
    [
      'digits of a name drawn at random, as Mendeley gives a file',
      HOLM,
      '0a1b2c3d-2031-4e5f-8a9b-0c1d2e3f4a5b.pdf',
      { pages: [[HARBOUR, 'Ada Holm']] },
      'The title and the first author agree; the year 2031 is not on the first page',
    ],
    [
      'a surname that is only part of a word',
      HOLM,
      '0a1b.pdf',
      { pages: [[HARBOUR, 'Bo Holmes, May 2031']] },
      'The title and the year agree; the first author is neither on the first page nor in the file name',
    ],
    [
      'the title alone',
      HOLM,
      '0a1b.pdf',
      { pages: [[HARBOUR, 'We ask how long a tide can wait.']] },
      'The title agrees; the first author is neither on the first page nor in the file name; the year 2031 is not on the first page',
    ],
    [
      'an entry without an author',
      x('  year = {2031},\n'),
      '0a1b.pdf',
      { pages: [[HARBOUR, 'Ada Holm, 2031']] },
      'The title and the year agree; the .bib file gives no author',
    ],
    [
      'an entry without a year',
      x('  author = {Holm, Ada},\n  year = {in press},\n'),
      '0a1b.pdf',
      { pages: [[HARBOUR, 'Ada Holm, 2031']] },
      'The title and the first author agree; the .bib file gives no year',
    ],
    [
      'a paper about it',
      HOLM,
      '0a1b.pdf',
      { pages: [[`A reply to ${HARBOUR}`, 'Bo Rivers answers Ada Holm (2031)']] },
      'The first author and the year agree; the title is on the first page only among other words',
    ],
    [
      'a paper about it, its title parted by a line',
      HOLM,
      '0a1b.pdf',
      { pages: [['A Reply to', HARBOUR, 'Bo Rivers answers Ada Holm (2031)']] },
      'The first author and the year agree; the first page also says “a reply to”, so it may not be the paper itself',
    ],
    [
      'its supplement',
      HOLM,
      '0a1b.pdf',
      { pages: [[HARBOUR, 'Supplementary Material', 'Ada Holm and Bo Rivers, 2031']] },
      'The first author and the year agree; the first page also says “supplementary material”, so it may not be the paper itself',
    ],
    [
      'a list of references that has it',
      HOLM,
      '0a1b.pdf',
      { pages: [['A Short Note on Bridges', 'References', 'Holm, A. (2031)', HARBOUR]] },
      'The title is on the first page, but not at its top; the first author is neither on the first page nor in the file name; the year 2031 is not on the first page',
    ],
    [
      'a paper that cites it and has its title for a keyword',
      HOLM,
      '0a1b.pdf',
      {
        pages: [
          [
            ...['Ferries in Fog', 'Bo Rivers, 2036', 'Keywords:', HARBOUR, 'Ferries'],
            ...['1 Introduction', 'Tides can wait (Holm and Rivers, 2031).'],
          ],
        ],
      },
      'The first author and the year agree; the title is on the first page, but not at its top',
    ],
    [
      'a paper that cites it and has its title for a heading',
      HOLM.replace(HARBOUR, 'Introduction'),
      '0a1b.pdf',
      {
        pages: [['Ferries in Fog', 'Bo Rivers', 'Introduction', 'As Holm (2031) says, they wait.']],
      },
      'The first author and the year agree; the title is on the first page, but not at its top',
    ],
    [
      'its title far down a page without an abstract',
      HOLM,
      '0a1b.pdf',
      {
        pages: [
          [
            ...['Ferries in Fog', 'Bo Rivers'],
            ...Array.from(
              { length: 13 },
              (_none, line) => `Ferries wait for nobody in fog ${line}.`,
            ),
            ...[HARBOUR, 'Holm asked this in 2031.'],
          ],
        ],
      },
      'The first author and the year agree; the title is on the first page, but not at its top',
    ],
  ])('is not sure, and says why: %s', async (_what, bib, name, pdf, why) => {
    expect(await found(bib, { [name]: pdf })).toEqual(['Not sure', [path.basename(name), why]]);
  });

  it('is sure of the one PDF of several that agrees in all three, not of two that do', async () => {
    const first = { pages: [['2031', HARBOUR, 'Ada Holm']] };
    const reply = { pages: [[`On ${HARBOUR}`, 'Ada Holm, 2031']] };
    const later = { pages: [['2033', HARBOUR, 'Ada Holm']] };
    expect(await found(HOLM, { 'a.pdf': first, 'b.pdf': reply, 'c.pdf': later })).toEqual([
      shared,
      ['a.pdf', ALL],
    ]);
    const printed = { pages: [['Rooms and Tides 4 (2031)', HARBOUR, 'Ada Holm']] };
    expect(await found(HOLM, { 'a.pdf': first, 'b.pdf': printed })).toEqual([
      'Not sure',
      ['a.pdf', ALL],
      ['b.pdf', ALL],
    ]);
    // Two of the citation key's name, one of them this paper.
    const other = { pages: [['A Short Note on Bridges', 'Ada Holm, 2031']] };
    expect(await found(HOLM, { 'A/x.pdf': other, 'B/x.pdf': first })).toEqual([
      shared,
      ['x.pdf', ALL],
    ]);
  });

  it.each([
    ...[
      'Erratum',
      'Corrigendum',
      'CORRECTION',
      'Author Correction',
      'Retraction Note',
      'Rejoinder',
    ],
    ...['Reply', 'Response', 'Comment', 'Comment on', 'Discussion', 'Discussion of', 'Book Review'],
    ...['Supplementary Information', 'Electronic Supplementary Information', 'Appendix'],
    ...['Supplementary Online Content', 'Supplementary Material for the Paper', 'Supplement to'],
    ...[
      'Supporting Information',
      'Supporting Information for',
      'Internet Appendix for',
      'Web Appendix',
    ],
  ])('is not sure of a PDF with “%s” above the title, and says so', async (line) => {
    const says = `so it may not be the paper itself`;
    const why = `The first author and the year agree; the first page also says “${line.toLowerCase()}”, ${says}`;
    const rest = [HARBOUR, 'Ada Holm. Tidewater Press, 2031', 'Bo Rivers'];
    for (const first of [[line], [line, 'Harbour Studies 12']]) {
      const pdf = { pages: [[...first, ...rest]] };
      expect(await found(HOLM, { 'a.pdf': pdf })).toEqual(['Not sure', ['a.pdf', why]]);
    }
  });

  it('is sure of a paper that is itself of such a kind, and of one that discusses', async () => {
    for (const line of ['Review', 'Original article', 'Supplement 3, May 2031, pages 1 to 9']) {
      const pdf = {
        pages: [[line, HARBOUR, 'Ada Holm, 2031', 'Abstract', 'A discussion of tides.']],
      };
      expect(await found(HOLM, { 'a.pdf': pdf }), line).toEqual([shared, ['a.pdf', ALL]]);
    }
  });

  it.each([
    'pp. 2015–2031',
    'Harbour Studies 12, 2031–2044',
    'Harbour Studies 12, p. 2031',
    'ISSN 2031-4417, telephone 555-2031',
    'https://doi.org/10.5555/harbour-2031-4',
    'Downloaded on 3 March 2031 by Bo Rivers',
    'Accessed at the Harbour Office, 3 March 2031',
    'sheet 64f2031ab7',
  ])('takes no year from “%s”', async (line) => {
    const pdf = { pages: [[HARBOUR, 'Ada Holm', line]] };
    const why = 'The title and the first author agree; the year 2031 is not on the first page';
    expect(await found(HOLM, { 'a.pdf': pdf })).toEqual(['Not sure', ['a.pdf', why]]);
  });

  it.each([
    'pp. 12–20, 2031',
    '© 2031 Tidewater Press',
    'Received 2031-01-04',
    'NTC2031, Harbour Hall',
    '3/2031',
  ])('takes the year from “%s”', async (line) => {
    const pdf = { pages: [[HARBOUR, 'Ada Holm', line]] };
    expect(await found(HOLM, { 'a.pdf': pdf })).toEqual([shared, ['a.pdf', ALL]]);
  });

  it('takes no year and no name from a file name that is an id', async () => {
    const page = { pages: [[HARBOUR, 'We ask how long a tide can wait.']] };
    const neither =
      'The title agrees; the first author is neither on the first page nor in the file name; the year 2031 is not on the first page';
    // `Dade` is a surname and a group of an id; a shorter id has the year among its digits.
    const dade = HOLM.replace('Holm, Ada', 'Dade, Ada');
    for (const [bib, name] of [
      [dade, '0a1b2c3d-dade-2031-8a9b-0c1d2e3f4a5b.pdf'],
      [dade, '0a1b2c3d-dade-2031-8a9b-0c1d2e3f4a5b (1).pdf'],
      [HOLM, '64f2031ab7c9d2e5f6a7b8c9.pdf'],
    ]) {
      expect(await found(bib!, { [name!]: page }), name).toEqual(['Not sure', [name, neither]]);
    }
    for (const name of ['holm2031.pdf', 'Holm_2031_1.pdf']) {
      expect((await found(HOLM, { [name]: page }))[0], name).toBe(shared);
    }
  });

  it('takes a title that begins as a heading does for the title', async () => {
    const title = 'Abstract Tides and Other Clocks';
    const pdf = { pages: [[title, 'Ada Holm, 2031', 'Abstract. The clocks were slow.']] };
    expect(await found(HOLM.replace(HARBOUR, title), { 'a.pdf': pdf })).toEqual([
      shared,
      ['a.pdf', ALL],
    ]);
  });

  it('is not sure of two PDFs that agree in two folders, whichever comes first', async () => {
    const [zotero, mendeley] = [folder('refs-zotero'), folder('refs-mendeley')];
    const own = path.join(paper, 'bib_pdfs');
    const preprint = { pages: [['May 2031', HARBOUR, 'Ada Holm']] };
    const printed = { pages: [['Harbour Studies 12 (2031)', HARBOUR, 'Ada Holm']] };
    const a = await putPdf(zotero, 'K1/Holm - 2031 - Harbour Clocks.pdf', preprint);
    const b = await putPdf(mendeley, '0a1b.pdf', printed);
    await putPdf(mendeley, '0a1c.pdf', { pages: [[`On ${HARBOUR}`]] });
    paperWith(HOLM);
    setSharedReferenceFolders([zotero, mendeley]);
    expect(await told('x')).toEqual(['Not sure', [a, b]]);
    setSharedReferenceFolders([mendeley, zotero]);
    expect(await told('x')).toEqual(['Not sure', [b, a]]);
    // The person's own choice, or the paper's own name for it, settles it.
    expect(await confirmReference(paper, 'x', { pdf: a })).toMatchObject({ pdf: { path: a } });
    await putPdf(own, 'x.pdf', printed);
    paper = folder('refs-another-paper');
    paperWith(HOLM);
    await putPdf(path.join(paper, 'bib_pdfs'), 'c.pdf', { pages: [['2031', HARBOUR, 'A. Holm']] });
    expect(await told('x')).toEqual(['Not sure', ['bib_pdfs/c.pdf', b, a]]);
    fs.renameSync(path.join(paper, 'bib_pdfs/c.pdf'), path.join(paper, 'bib_pdfs/x.pdf'));
    expect(await told('x')).toEqual(["In this paper's folder", 'bib_pdfs/x.pdf']);

    // A copy in the other folder is the same paper, and what was refused is out of it.
    fs.rmSync(b);
    const copy = await putPdf(mendeley, '0a1b.pdf', { ...preprint, made: '2031-05-02' });
    fs.rmSync(path.join(paper, 'bib_pdfs/x.pdf'));
    expect(await told('x')).toEqual([shared, copy]);
  });

  it('quotes from it only while it is still the one: another version may have come since', async () => {
    const pages = [['2031', HARBOUR, 'Ada Holm'], ['Ferries never wait for anybody.']];
    await putPdf(library, 'a.pdf', { pages });
    const second = folder('refs-second-library');
    paperWith(HOLM);
    setSharedReferenceFolders([library, second]);
    const quote = () => checkCitedQuote(paper, { key: 'x', page: 2, words: 'Ferries never wait' });
    expect((await told('x'))[0]).toBe(shared);
    expect(await quote()).toContain('page 2 of the PDF');
    const [first, ...rest] = pages;
    const b = await putPdf(second, 'b.pdf', { pages: [[...first!, 'A preprint'], ...rest] });
    await expect(quote()).rejects.toMatchObject({ code: 'PDF_NOT_CONFIRMED' });
    fs.rmSync(b);
    expect(await quote()).toContain('page 2 of the PDF');
  });

  it('is sure once every PDF was read: another can agree as well', async () => {
    const pages = [['2031', HARBOUR, 'Ada Holm']];
    await putPdf(library, 'a.pdf', { pages });
    await putPdf(library, 'b.pdf', { pages: [[LANTERNS, 'Ada Holm']] });
    paperWith(HOLM);
    setSharedReferenceFolders([library]);
    let asked = 0;
    const early = await lookForReferences(paper, { timeIsUp: () => ++asked > 1 });
    expect(early).toMatchObject({ finished: false, read: { pdfs: 1, of: 2 } });
    expect(early.references[0]!.inWords).toBe('Still looking');
    expect((await told('x'))[0]).toBe(shared);
  });

  it('is not sure of a PDF the person said it is not, when that is the only one left', async () => {
    const pages = [['2031', HARBOUR, 'Ada Holm']];
    await putPdf(library, 'a.pdf', { pages });
    const b = await putPdf(library, 'b.pdf', { pages: [...pages, ['One page more.']] });
    paperWith(HOLM);
    setSharedReferenceFolders([library]);
    expect((await confirmReference(paper, 'x', { none: true })).inWords).toBe('No PDF found');
    fs.rmSync(b);
    expect((await told('x'))[0]).toBe('No PDF found');
  });

  it('takes a person’s word that the PDF it was sure of is not the paper, and takes it back', async () => {
    const a = await putPdf(library, 'a.pdf', { pages: [['2031', HARBOUR, 'Ada Holm']] });
    const pdf = { path: a, name: 'a.pdf' };
    paperWith(HOLM);
    setSharedReferenceFolders([library]);
    expect(await row('x')).toMatchObject({ pdf, signs: { inWords: ALL } });
    await expect(confirmReference(paper, 'x', { takeBack: true })).rejects.toThrow(/take back/);

    const refused = await confirmReference(paper, 'x', { none: true });
    expect(refused).toMatchObject({ inWords: 'No PDF found', refused: [pdf] });
    // At once for whoever reads it, also in a copy of the paper's folder.
    await expect(readReferencePages(paper, 'x')).rejects.toMatchObject({ code: 'NO_PDF' });
    expect(await confirmReference(paper, 'x', { takeBack: true })).toMatchObject({ pdf });
    expect(await row('x')).not.toHaveProperty('refused');

    // The same of one the person had said Yes to.
    const review = await putPdf(library, 'a.pdf', { pages: [[`On ${HARBOUR}`]] });
    expect(await confirmReference(paper, 'x', {})).toMatchObject({ foundBy: 'person' });
    expect(await confirmReference(paper, 'x', { none: true })).toMatchObject({
      inWords: 'No PDF found',
      refused: [{ path: review, name: 'a.pdf' }],
    });
    expect((await confirmReference(paper, 'x', { takeBack: true })).inWords).toBe('Not sure');
  });

  it('says what names a PDF, when a No cannot hold against it', async () => {
    paperWith(HOLM);
    const pdf = { pages: [['2031', HARBOUR, 'Ada Holm']] };
    await putPdf(library, 'x.pdf', pdf);
    setSharedReferenceFolders([library]);
    await expect(confirmReference(paper, 'x', { none: true })).rejects.toThrow(
      /named after the citation key/,
    );
    // The way to another one: in the paper's folder, under the same name.
    await putPdf(path.join(paper, 'bib_pdfs'), 'x.pdf', { pages: [['The right words of it']] });
    expect(await told('x')).toEqual(["In this paper's folder", 'bib_pdfs/x.pdf']);
  });

  it('believes the person who names a PDF themselves after they said it is not the paper', async () => {
    const pdf = { pages: [['2031', HARBOUR, 'Ada Holm']], doi: '10.5555/harbour.1' };
    const named: Array<[bib: string, name: string]> = [
      [HOLM, 'x.pdf'],
      [HOLM.replace(/\n}\n$/, '\n  file = {/elsewhere/K1/a.pdf},\n}\n'), 'K1/a.pdf'],
      [HOLM.replace(/\n}\n$/, '\n  doi = {10.5555/harbour.1},\n}\n'), 'b.pdf'],
    ];
    for (const [bib, name] of named) {
      paper = folder('refs-refused-paper');
      const shelf = folder('refs-refused');
      await putPdf(shelf, 'a.pdf', { ...pdf, pages: [[`On ${HARBOUR}`, 'Ada Holm, 2031']] });
      paperWith(HOLM);
      setSharedReferenceFolders([shelf]);
      expect((await confirmReference(paper, 'x', { none: true })).inWords).toBe('No PDF found');
      const file = path.join(paper, 'bib_pdfs', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.renameSync(path.join(shelf, 'a.pdf'), file);
      fs.writeFileSync(path.join(paper, 'refs.bib'), bib);
      expect(await told('x'), name).toEqual(["In this paper's folder", `bib_pdfs/${name}`]);
    }
  });

  it('is only such a one: a DOI the entry gives has to agree, and what is missing is said', async () => {
    const bib = x(
      '  author = {Holm, Ada},\n  year = {2031},\n  doi = {10.5555/harbour.1},\n  eprint = {2131.00417},\n  archivePrefix = {arXiv},\n',
    );
    const pages = [['2031', HARBOUR, 'Ada Holm']];
    expect(await found(bib, { 'a.pdf': { pages } })).toEqual([
      'Not sure',
      ['a.pdf', `${ALL}; the DOI 10.5555/harbour.1 is not on the first page`],
    ]);
    expect(await found(bib, { 'a.pdf': { pages, doi: '10.5555/tides.2' } })).toEqual([
      'Not sure',
      ['a.pdf', `${ALL}; the PDF gives another DOI as its own`],
    ]);
    const cites = [['2031', `On ${HARBOUR}`, 'Ada Holm', 'doi:10.5555/harbour.1']];
    expect(await found(bib, { 'a.pdf': { pages: cites } })).toEqual([
      'Not sure',
      [
        'a.pdf',
        'The first author and the year agree; the title is on the first page only among other words; the DOI 10.5555/harbour.1 is on the first page, maybe as that of another paper',
      ],
    ]);
  });

  it('says that a first page cannot be read, where only the file’s name speaks for it', async () => {
    const bib = x(
      '  author = {Holm, Ada},\n  year = {2031},\n  file = {/elsewhere/K1/Holm - 2031.pdf},\n',
    );
    expect(await found(bib, { 'Holm - 2031.pdf': { scannedPages: 1 } })).toEqual([
      'Not sure',
      ['Holm - 2031.pdf', 'The first author and the year agree; the first page cannot be read'],
    ]);
  });

  it('knows a surname however LaTeX, a PDF or a Mac’s file name writes it', async () => {
    const names = [
      ["Garc{\\'\\i}a M{\\'a}rquez, Ana", 'Ana García Márquez1,2'],
      ['Bo {\\O}rsted', 'BO ØRSTED'],
      ['Kova{\\v{c}}, Bo', 'A. Rivers and B. Kovac'],
      ['{\\v{S}}imek, Bo', 'Bo Šimek'],
      ['{van der Holm}, Ada', 'Ada van der', 'Holm'],
      ["O'Hara-Str{\\o}m, Ada", 'Ada O’Hara-Strøm'],
    ];
    for (const [name, ...lines] of names) {
      const bib = x(`  author = {${name} and Rivers, Bo},\n  year = {2031},\n`);
      const pdf = { pages: [['2031', HARBOUR, ...lines]] };
      expect(await found(bib, { 'a.pdf': pdf }), name).toEqual([shared, ['a.pdf', ALL]]);
    }
    const file = `${'Šimek'.normalize('NFD')} - 2031 - Harbour.pdf`;
    const bib = x('  author = {{\\v{S}}imek, Bo},\n  year = {2031},\n');
    expect((await found(bib, { [file]: { pages: [[HARBOUR]] } }))[0]).toBe(shared);
  });

  it('is sure of a paper as LaTeX sets it, from an entry as biblatex has it', async () => {
    const dir = folder('refs-tex-signs');
    fs.writeFileSync(
      path.join(dir, 'a.tex'),
      `\\documentclass{article}\n\\title{${HARBOUR}}\n\\author{Ana Garc\\'{\\i}a\\thanks{Harbour Office}\\and Bo M\\"uller}\n\\date{May 2031}\n\\begin{document}\n\\maketitle\nThe tides wait.\n\\end{document}\n`,
    );
    const run = spawnSync('pdflatex', ['-interaction=nonstopmode', 'a.tex'], { cwd: dir });
    expect(run.status).toBe(0);
    setSharedReferenceFolders([dir]);
    for (const author of ["Garc{\\'i}a, Ana", 'M{\\"u}ller, Bo']) {
      paper = folder('refs-tex-paper');
      paperWith(x(`  author = {${author}},\n  date = {2031-05-12},\n`));
      expect((await row('x')).signs?.inWords, author).toBe(ALL);
    }
  });
});

describe('KF-D162 an erratum, a reply or a comment that prints the cited paper’s DOI', () => {
  const DOI = '10.5555/harbour.1';
  const bib = entry('x', HARBOUR, `  doi = {${DOI}},\n`);
  const authors = 'Ada Holm and Bo Rivers, 2031';
  const about = (...first: string[]): InventedPdf => ({
    pages: [[...first, HARBOUR, authors, `https://doi.org/${DOI}`, 'The third clock was slow.']],
  });
  const share = async (pdfs: Record<string, InventedPdf>) => {
    for (const [name, pdf] of Object.entries(pdfs)) await putPdf(library, name, pdf);
    paperWith(bib);
    setSharedReferenceFolders([library]);
  };
  const at = (name: string) => path.join(library, name);

  it.each([
    ...['Erratum to', 'ERRATUM', 'Erratum  Open Access', 'Corrigendum to', 'Author Correction'],
    ...['Reply to', 'Comment on', 'Commentary', 'Retraction notice to', 'Addendum'],
    ...['Expression of Concern', 'Supplementary Material for'],
  ])(
    'v1: is not surely the paper with “%s” above the title, and no quote from it is taken',
    async (line) => {
      await share({ 'a.pdf': about('Harbour Studies 12', line) });
      const { inWords, possible } = await row('x');
      expect([inWords, possible?.map((one) => one.path)]).toEqual(['Not sure', [at('a.pdf')]]);
      const said = line.toLowerCase().replace(/\s+/g, ' ');
      expect(possible![0]!.signs.inWords).toContain(
        `the first page also says “${said}”, so it may not be the paper itself`,
      );
      await expect(
        checkCitedQuote(paper, { key: 'x', page: 1, words: 'The third clock was slow.' }),
      ).rejects.toMatchObject({ code: 'PDF_NOT_CONFIRMED' });
    },
  );

  it('v2: is surely the paper when nothing on the page speaks against its title', async () => {
    for (const first of [
      [],
      ['Original article'],
      ['Supplement Article'],
      ['Edited by', 'Reviewed by'],
    ]) {
      await share({ 'a.pdf': about('Harbour Studies 12 (2031)', ...first) });
      expect(await row('x'), String(first)).toMatchObject({
        inWords: 'In the shared folder',
        foundBy: 'number',
        onlyNamed: true,
      });
    }
    // One that gives the DOI as its own is the paper, whatever stands above its title.
    await share({ 'a.pdf': { ...about('Commentary'), doi: DOI } });
    expect(await row('x')).toMatchObject({ inWords: 'In the shared folder', foundBy: 'number' });
    expect(await row('x')).not.toHaveProperty('onlyNamed');
  });

  it('v3: can be said not to be the paper where nothing told it apart, and that taken back', async () => {
    // An editorial: no such word above the title.
    const editorial = about('On waiting', 'Mo Tide', 'We thank the authors of');
    await share({ 'a.pdf': editorial });
    const pdf = { path: at('a.pdf'), name: 'a.pdf' };
    expect(await row('x')).toMatchObject({ pdf, foundBy: 'number', onlyNamed: true });
    const no = await confirmReference(paper, 'x', { none: true });
    expect(no).toMatchObject({ inWords: 'No PDF found', refused: [pdf] });
    await expect(
      checkCitedQuote(paper, { key: 'x', page: 1, words: 'The third clock was slow.' }),
    ).rejects.toMatchObject({ code: 'NO_PDF' });
    expect(await confirmReference(paper, 'x', { takeBack: true })).toMatchObject({ pdf });

    // The paper itself was hidden behind it: now it is asked about, and found when it says so.
    await putPdf(library, 'b.pdf', { pages: [[HARBOUR, authors, 'Tidewater Press']] });
    expect(await row('x')).toMatchObject({ pdf });
    expect(await confirmReference(paper, 'x', { none: true })).toMatchObject({
      possible: [{ path: at('b.pdf') }],
      refused: [pdf],
    });
    await putPdf(library, 'b.pdf', { pages: [['The paper as it was printed']], doi: DOI });
    expect(await row('x')).toMatchObject({ pdf: { path: at('b.pdf') }, foundBy: 'number' });
  });

  it('v6: a No holds when the DOI in the entry’s url comes to be read, and can be said of such a PDF', async () => {
    // What an earlier version kept: it read no DOI from there.
    const page = [HARBOUR, authors, 'Tidewater Press', 'More clocks.'];
    for (const pages of [[[...page, 'Supplementary Material']], [page]]) {
      library = folder('refs-no');
      paper = folder('refs-no-paper');
      const a = await putPdf(library, 'a.pdf', { pages, doi: DOI });
      const said = entry('x', HARBOUR);
      paperWith(said);
      setSharedReferenceFolders([library]);
      expect(await confirmReference(paper, 'x', { none: true })).toMatchObject({
        inWords: 'No PDF found',
        refused: [{ path: a }],
      });
      const withUrl = entry('x', HARBOUR, `  url = {https://doi.org/${DOI}},\n`);
      fs.writeFileSync(path.join(paper, 'refs.bib'), withUrl);
      expect(await row('x')).toMatchObject({ inWords: 'No PDF found', refused: [{ path: a }] });
      await expect(
        checkCitedQuote(paper, { key: 'x', page: 1, words: 'More clocks.' }),
      ).rejects.toMatchObject({ code: 'NO_PDF' });
    }
    // Found by that DOI alone, it can be said not to be the paper as well, and that taken back.
    await putPdf(library, 'a.pdf', { pages: [['The clocks were slow.']], doi: DOI });
    expect(await row('x')).toMatchObject({ foundBy: 'number', onlyNamed: true });
    expect(await confirmReference(paper, 'x', { none: true })).toMatchObject({
      inWords: 'No PDF found',
      refused: [{ name: 'a.pdf' }],
    });
    expect((await confirmReference(paper, 'x', { takeBack: true })).foundBy).toBe('number');
    // One without readable text, too: there the No goes by where it is.
    await putPdf(library, 'a.pdf', { scannedPages: 1, doi: DOI });
    expect(await row('x')).toMatchObject({ inWords: 'PDF without readable text' });
    expect((await confirmReference(paper, 'x', { none: true })).inWords).toBe('No PDF found');
  });

  it('v5: cannot be said of a PDF that gives the DOI as its own: the way out is said', async () => {
    await share({ 'a.pdf': { ...about(), doi: DOI } });
    await expect(confirmReference(paper, 'x', { none: true })).rejects.toThrow(
      /stays the PDF of x: the DOI or arXiv number agrees/,
    );
  });
});

describe('KF-D165 what a first page and an entry say, read for less than it says', () => {
  const bib = entry('x', HARBOUR);
  const BRIDGES = 'A Short Note on Bridges';
  const share = async (pdf: InventedPdf, of = bib) => {
    paper = folder('refs-said');
    await putPdf(library, 'a.pdf', pdf);
    paperWith(of);
    setSharedReferenceFolders([library]);
    return row('x');
  };

  it.each([
    ...['Works Cited', 'References Cited', 'VII. REFERENCES', 'References and Notes'],
    ...[
      'Literature',
      'Literatur',
      'Bibliographie',
      'Références',
      'Bibliografía',
      '4 Sources Cited',
    ],
  ])(
    'v1: takes a list headed “%s” for a list of references, not for the page’s own words',
    async (heading) => {
      const list = [
        BRIDGES,
        heading,
        'Holm, A. and Rivers, B.',
        HARBOUR,
        '2031. doi:10.5555/harbour.1',
      ];
      const { inWords, possible } = await share({ pages: [list] });
      expect(inWords).toBe('Not sure');
      expect(possible![0]!.signs.inWords).toMatch(
        /^The title is on the first page, but not at its top/,
      );
      const withDoi = entry('x', HARBOUR, '  doi = {10.5555/harbour.1},\n');
      expect((await share({ pages: [list] }, withDoi)).inWords).toBe('Not sure');
    },
  );

  it('v2: takes such a word within a line, or in a title, for no heading', async () => {
    const title = 'Literature Cited by Harbour Masters';
    const of = entry('x', title);
    const page = ['Literature and Tides 4', title, 'Ada Holm, 2031', 'We list the works cited.'];
    expect((await share({ pages: [page] }, of)).inWords).toBe('In the shared folder');
  });

  it.each([
    ...['Supplementary Material', 'Supporting Information', 'Online Appendix', 'Appendix'],
    ...['Electronic Supplementary Material', 'Supplemental Materials for the Paper'],
  ])('v3: takes a page with “%s” below the authors for the supplement', async (line) => {
    const page = [HARBOUR, 'Ada Holm and Bo Rivers', 'Tidewater Press', 'May 2031', line];
    const { inWords, possible } = await share({
      pages: [[...page, '1 Introduction', 'More clocks.']],
    });
    expect(inWords).toBe('Not sure');
    expect(possible![0]!.signs.inWords).toContain(`also says “${line.toLowerCase()}”`);
  });

  it('v4: takes a paper that links to its supplement there for the paper: it has an abstract', async () => {
    for (const abstract of ['ABSTRACT', 'Abstract: The clocks were slow.', 'S U M M A R Y']) {
      const page = [HARBOUR, 'Ada Holm, 2031', 'Supporting Information', abstract, 'More.'];
      expect((await share({ pages: [page] })).inWords, abstract).toBe('In the shared folder');
    }
  });

  const url = (address: string) => entry('x', 'Named Otherwise', `  url = {${address}},\n`);

  it.each([
    'https://doi.org/10.5555/harbour.1',
    'http://dx.doi.org/10.5555/HARBOUR.1',
    'https://doi.org/10.5555%2Fharbour.1',
    'https://doi.org/10.5555/harbour.1?from=list#top',
    '\\url{https://doi.org/10.5555/harbour.1}',
    'https://press.example/doi/10.5555/harbour.1',
    'https://press.example/doi/full/10.5555/harbour.1',
    'https://press.example/doi/10.5555/harbour.1/abstract',
    'https://press.example/doi/10.5555/harbour.1/abstract;jsessionid=AB12.f04t01',
    'https://press.example/doi/10.5555/harbour.1/full/',
    'https://press.example/doi/10.5555/harbour.1/suppinfo',
    'https://press.example/doi/10.5555/harbour.1/suppl_file/harbour_si_001.pdf',
    'https://press.example/doi/10.5555/harbour.1/asset/harbour.pdf;jsessionid=1?v=1&t=2',
    'https://doi.org/10.5555/harbour.1/',
  ])('v5: finds the PDF of an entry whose DOI is only in its url, as %s', async (address) => {
    const own = { pages: [['The clocks were slow.']], doi: '10.5555/harbour.1' };
    expect(await share(own, url(address))).toMatchObject({
      inWords: 'In the shared folder',
      foundBy: 'number',
    });
    // It takes nothing from a PDF that is sure in another way, whatever that says of its number.
    for (const doi of [{}, { doi: '10.5555/harbour.1' }, { doi: '10.5555/bridges.9' }]) {
      const agrees = { pages: [['Named Otherwise', 'Ada Holm, 2031']], ...doi };
      expect(await share(agrees, url(address)), JSON.stringify(doi)).toMatchObject({
        inWords: 'In the shared folder',
        signs: { inWords: 'The title, the first author and the year agree' },
      });
    }
  });

  it('v14: takes a PDF the person put there themselves, whatever the url says', async () => {
    const own = { pages: [['The clocks were slow.']], doi: '10.5555/harbour.1' };
    for (const address of [
      'https://press.example/doi/10.5555/harbour.1/abstract;jsessionid=AB12.f04t01',
      'https://press.example/doi/10.5555/bridges.9',
      'https://doi.org/10.48550/arXiv.3101.00001',
    ]) {
      for (const [name, more, foundBy] of [
        ['x.pdf', '', 'key'],
        ['files/12/Holm.pdf', '  file = {files/12/Holm.pdf},\n', 'file'],
      ] as const) {
        library = folder('refs-put');
        await putPdf(library, name, own);
        paper = folder('refs-put-paper');
        paperWith(entry('x', 'Named Otherwise', `  url = {${address}},\n${more}`));
        setSharedReferenceFolders([library]);
        expect(await row('x'), `${name}, ${address}`).toMatchObject({
          inWords: 'In the shared folder',
          foundBy,
        });
      }
    }
  });

  it('v15: asks about a PDF the url’s DOI finds when it says that it is not the paper, or there are two', async () => {
    const DOI = '10.5555/harbour.1';
    const bib = url(`https://doi.org/${DOI}`);
    const supplement = ['Named Otherwise', 'Bo Rivers', 'Supplementary Material', 'More clocks.'];
    const one = await share({ pages: [supplement], doi: DOI }, bib);
    expect(one.inWords).toBe('Not sure');
    expect(one.possible![0]!.signs.inWords).toContain('also says “supplementary material”');
    await putPdf(library, 'a.pdf', { pages: [['The clocks were slow.']], doi: DOI });
    await putPdf(library, 'b.pdf', { pages: [['The clocks were quick.']], doi: DOI });
    expect((await row('x')).possible).toHaveLength(2);
    // A paper that only cites it is asked about, as with a DOI field, and in the same words.
    fs.rmSync(path.join(library, 'b.pdf'));
    const cites = await share({ pages: [[BRIDGES, `We extend doi:${DOI}, with thanks.`]] }, bib);
    expect(cites.possible![0]!.signs.inWords).toContain('maybe as that of another paper');
  });

  it('v6: takes no DOI from an address that may have more or less than one, and the DOI field first', () => {
    const doiOf = (fields: string) => parseBibtexEntries(`@misc{x,\n${fields}\n}\n`, 'a.bib')[0]!;
    for (const address of [
      'https://press.example/content/10.5555/harbour.1v2.full.pdf',
      'https://press.example/article/10.5555/harbour.1/meta',
      'https://press.example/clocks',
      'https://press.example/doi/10.5555/harbour.1/v2/download-1',
      'https://doi.org/10.48550/arXiv.3101.00001',
      'https://doi.org/',
    ]) {
      expect(doiOf(`url = {${address}}`), address).not.toHaveProperty('urlDoi');
    }
    const both = doiOf('doi = {10.5555/a.1}, url = {https://doi.org/10.5555/b.2}');
    expect(both).toMatchObject({ doi: '10.5555/a.1' });
    expect(both).not.toHaveProperty('urlDoi');
    const only = doiOf('doi = {}, url = {https://doi.org/10.5555/b.2}');
    expect(only).toMatchObject({ urlDoi: '10.5555/b.2' });
    expect(only).not.toHaveProperty('doi');
    // What belongs to an older DOI stays in it.
    const older = '10.1002/(sici)1097-0258(20310815)17:15<1661::aid-x9>3.0.co;2-2';
    for (const address of [
      `https://doi.org/${older}`,
      `https://press.example/doi/abs/${older}/abstract;jsessionid=AB1`,
      `https://doi.org/${encodeURIComponent(older)}`,
    ]) {
      expect(doiOf(`url = {${address}}`).urlDoi, address).toBe(older);
    }
    expect(doiOf('url = {https://doi.org/10.48550/arXiv.3101.00001}').arxiv).toBe('3101.00001');
  });
});

describe('KF-D165 the PDFs of a PalimTeX folder further down that was merged into the paper', () => {
  const inFolder = "In this paper's folder";

  it('v7: are still looked in, after the paper’s own and before the shared ones', async () => {
    paperWith(
      [entry('both', HARBOUR), entry('inner', LANTERNS), entry('late', 'Old Maps')].join('\n'),
    );
    // A chapter somebody had set up by itself, with a folder of its own merged into it before.
    const chapter = path.join(paper, 'chapter');
    const part = path.join(chapter, 'part');
    for (const dir of [chapter, part]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(path.join(paper, 'main.tex'), path.join(dir, 'main.tex'));
    }
    initProject(part);
    initProject(chapter);
    expect(consolidateNestedPalimtex(chapter)).toMatchObject({ refused: [] });
    await putPdf(path.join(chapter, 'bib_pdfs'), 'inner.pdf', { pages: [['Of the chapter']] });
    await putPdf(path.join(part, 'bib_pdfs'), 'late.pdf', { pages: [['Of a part of it']] });
    await putPdf(path.join(chapter, 'bib_pdfs'), 'both.pdf', {
      pages: [['The one of the chapter']],
    });
    await putPdf(path.join(paper, 'bib_pdfs'), 'both.pdf', { pages: [['The one of the paper']] });
    await putPdf(library, 'inner.pdf', { pages: [['The library has it too']] });
    setSharedReferenceFolders([library]);
    // Not merged, it is another paper's.
    expect((await told('inner'))[0]).toBe('In the shared folder');

    expect(consolidateNestedPalimtex(paper)).toMatchObject({ refused: [] });
    expect(await told('inner')).toEqual([inFolder, 'chapter/bib_pdfs/inner.pdf']);
    expect(await told('late')).toEqual([inFolder, 'chapter/part/bib_pdfs/late.pdf']);
    expect(await told('both')).toEqual([inFolder, 'bib_pdfs/both.pdf']);
    expect((await readReferencePages(paper, 'inner')).pages[0]!.text).toBe('Of the chapter');
    expect(bibPdfsFolders(paper)).toEqual(
      ['', 'chapter', 'chapter/part'].map((dir) => path.join(paper, dir, 'bib_pdfs')),
    );
  });

  it('v8: are not looked in where a link leads out of the paper, nor once they are gone', async () => {
    paperWith(entry('inner', LANTERNS));
    const chapter = path.join(paper, 'chapter');
    fs.mkdirSync(chapter);
    fs.copyFileSync(path.join(paper, 'main.tex'), path.join(chapter, 'main.tex'));
    initProject(chapter);
    expect(consolidateNestedPalimtex(paper)).toMatchObject({ refused: [] });
    expect(bibPdfsFolders(paper)).toEqual([]);
    await putPdf(library, 'inner.pdf', { pages: [['Not for any agent to read']] });
    fs.symlinkSync(library, path.join(chapter, 'bib_pdfs'));
    expect((await told('inner'))[0]).toBe('No PDF found');
  });
});

describe('KF-D166 folders that take long to look through', () => {
  it('v1: reads on at each look, also when listing the folders alone took all the time', async () => {
    paperWith([entry('p1', 'First'), entry('p2', 'Second'), entry('p3', 'Third')].join('\n'));
    for (const n of [1, 2, 3]) {
      await putPdf(library, `p${n}.pdf`, { pages: [[`The words of number ${n} of three`]] });
    }
    setSharedReferenceFolders([library]);
    const look = () => lookForReferences(paper, { timeIsUp: () => true });
    expect((await look()).read).toEqual({ pdfs: 1, of: 3 });
    expect((await look()).read).toEqual({ pdfs: 2, of: 3 });
    const last = await look();
    expect([last.finished, last.counts]).toEqual([true, { 'In the shared folder': 3 }]);
    // Nothing is left to do: the answer is there however little time there is.
    expect(await look()).toEqual(last);
  });

  it('v2: gives the reading some time of its own once the folders are listed', () => {
    let now = 1000;
    const clock = () => now;
    const quick = timeToRead(40_000, 10_000, clock);
    now += 2000;
    expect(quick()).toBe(false);
    now = 1000 + 39_999;
    expect(quick()).toBe(false);
    now += 1;
    expect(quick()).toBe(true);

    now = 1000;
    const slow = timeToRead(40_000, 10_000, clock);
    now += 45_000; // The folders were listed.
    expect(slow()).toBe(false);
    now += 9_999;
    expect(slow()).toBe(false);
    now += 1;
    expect(slow()).toBe(true);
  });

  it('v3: looks at so many files and folders and no more, those nearest to the top first, and says so', async () => {
    await putPdf(library, 'A/deep/far.pdf', { pages: [['Far down in the folder']] });
    await putPdf(library, 'Z/near.pdf', { pages: [['Near the top of it']] });
    for (const n of [1, 2, 3]) fs.writeFileSync(path.join(library, 'A/deep', `${n}.txt`), 'x');
    // Two folders, then what is in each: one folder and one PDF.
    const some = new FolderPlace('shared_folder', library, 4);
    expect((await some.look([], {})).of).toBe(1);
    expect(some.describe().problem).toBe(
      'There is too much in this folder: only the first 4 files and folders were looked at. Remove it, and add the folder your papers are in.',
    );
    const all = new FolderPlace('shared_folder', library);
    expect((await all.look([], {})).of).toBe(2);
    expect(all.describe()).not.toHaveProperty('problem');
  });

  it('v4: knows a home folder, one that holds it, and a whole drive', () => {
    const home = folder('refs-home');
    fs.mkdirSync(path.join(home, 'Papers'));
    const whole = (chosen: string) => wholeFolder(chosen, home);
    expect(whole(home)).toBe('home');
    expect(whole(`${home}${path.sep}`)).toBe('home');
    expect(whole(path.dirname(home))).toBe('home');
    expect(whole(path.parse(home).root)).toBe('drive');
    expect(whole(path.join(home, 'Papers'))).toBeUndefined();
    expect(whole(path.join(home, 'Gone'))).toBeUndefined();
    const link = path.join(folder('refs-link'), 'me');
    fs.symlinkSync(home, link);
    expect(whole(link)).toBe('home');
  });
});

describe('one paper downloaded more than once', () => {
  const HARBOUR_DOI = 'https://doi.org/10.5555/harbour.1';
  const harbour = { pages: [[HARBOUR, 'Ada Holm', HARBOUR_DOI], ['The clocks were slow.']] };
  /** Puts a PDF in the folder as Mendeley names them, some bytes longer, with the time it came. */
  const download = async (
    name: string,
    day: number,
    pdf: InventedPdf = harbour,
    into = library,
  ) => {
    const file = await putPdf(into, `${name}.pdf`, pdf);
    fs.appendFileSync(file, `\n%${'x'.repeat(day)}\n`);
    const came = new Date(Date.UTC(2031, 0, day));
    fs.utimesSync(file, came, came);
    return file;
  };

  it('is one PDF: the newest, of equally new ones the first by name', async () => {
    paperWith(
      [
        entry('sure', HARBOUR, '  doi = {10.5555/harbour.1},\n'),
        entry('unsure', HARBOUR),
        entry('two', LANTERNS),
      ].join('\n'),
    );
    const old = await download('91b2-77aa', 4);
    const newest = await download('c04d-1f3e', 9);
    await download('02ff-5c6b', 7);
    // Another version is another PDF: more pages, or other words on the first.
    const version = await download('55d1-0b2c', 2, { pages: [[LANTERNS], ['One page more.']] });
    const accepted = await download('66e2-1c3d', 3, { pages: [[LANTERNS, 'Accepted version']] });
    const printed = await download('77f3-2d4e', 3, { pages: [[LANTERNS]] });
    setSharedReferenceFolders([library]);
    expect(await told('sure')).toEqual(['In the shared folder', newest]);
    expect(await told('unsure')).toEqual(['Not sure', [newest]]);
    expect(await told('two')).toEqual(['Not sure', [version, accepted, printed]]);

    fs.utimesSync(old, new Date(), fs.statSync(newest).mtime);
    expect(await told('sure')).toEqual(['In the shared folder', old]);
  });

  it('is asked about once, whatever becomes of the copy that was shown', async () => {
    paperWith([entry('yes', HARBOUR), entry('no', LANTERNS)].join('\n'));
    const lanterns = { pages: [[LANTERNS, 'a review of it']] };
    const other = folder('refs-second-library');
    const copy = await download('0a1b', 4);
    const shown = await download('2c3d', 9);
    await download('4e5f', 4, lanterns);
    const refused = await download('6a7b', 9, lanterns);
    await download('8c9d', 5, lanterns, other);
    setSharedReferenceFolders([library, other]);
    expect(await confirmReference(paper, 'yes', {})).toMatchObject({ pdf: { path: shown } });
    expect((await confirmReference(paper, 'no', { none: true })).inWords).toBe('No PDF found');
    fs.rmSync(shown);
    fs.rmSync(refused);
    expect(await told('yes')).toEqual(['In the shared folder', copy]);
    expect((await told('no'))[0]).toBe('No PDF found');
    // Another PDF in its place was never refused.
    const later = await download('6a7b', 11, { pages: [[LANTERNS, 'Ada Holm']] });
    expect(await told('no')).toEqual(['Not sure', [later]]);
  });

  it('is known by its bytes where nothing in it can be read', async () => {
    paperWith([entry('scan', HARBOUR), entry('scans', LANTERNS)].join('\n'));
    const scan = await putPdf(library, 'A/scan.pdf', { scannedPages: 2 });
    fs.mkdirSync(path.join(library, 'B'));
    fs.copyFileSync(scan, path.join(library, 'B/scan.pdf'));
    const scans = [
      await putPdf(library, 'A/scans.pdf', { scannedPages: 1 }),
      await putPdf(library, 'B/scans.pdf', { scannedPages: 1, doi: '10.5555/other.1' }),
    ];
    setSharedReferenceFolders([library]);
    expect((await told('scan'))[0]).toBe('PDF without readable text');
    expect(await told('scans')).toEqual(['Not sure', scans]);
  });
});

describe('another PDF put in the place of one', () => {
  const DOI = '  doi = {10.5555/lanterns.1},\n';
  const lanterns = { pages: [[LANTERNS, 'Ada Holm']] };
  const bridges = {
    pages: [['A Short Note on Bridges', 'Its words are of bridges only.']],
    doi: '10.5555/bridges.9',
  };
  const quote = () =>
    checkCitedQuote(paper, { key: 'lanterns', page: 1, words: 'Its words are of bridges only' });

  it('ends what a person confirmed: that was said of the PDF, not of its place', async () => {
    paperWith(entry('lanterns', LANTERNS));
    const own = path.join(paper, 'bib_pdfs');
    const file = await putPdf(own, 'download.pdf', lanterns);
    await confirmReference(paper, 'lanterns', {});
    expect((await told('lanterns'))[0]).toBe("In this paper's folder");

    await putPdf(own, 'download.pdf', bridges);
    expect((await told('lanterns'))[0]).toBe('No PDF found');
    await expect(quote()).rejects.toMatchObject({ code: 'NO_PDF' });
    // One that has the title as well is asked about anew.
    await putPdf(own, 'download.pdf', { pages: [[LANTERNS, 'A reply by Bo Rivers']] });
    expect((await told('lanterns'))[0]).toBe('Not sure');

    // The PDF itself is known again, here or elsewhere, also with a highlight in it.
    await putPdf(own, 'moved.pdf', lanterns);
    expect(await told('lanterns')).toEqual(["In this paper's folder", 'bib_pdfs/moved.pdf']);
    await putPdf(own, 'download.pdf', { ...lanterns, highlight: true });
    fs.rmSync(path.join(own, 'moved.pdf'));
    expect(fs.existsSync(file)).toBe(true);
    expect(await told('lanterns')).toEqual(["In this paper's folder", 'bib_pdfs/download.pdf']);
  });

  it('is not what a confirmed PDF is taken for while it cannot be read', async () => {
    paperWith(entry('lanterns', LANTERNS));
    await putPdf(library, 'cloud.pdf', lanterns);
    setSharedReferenceFolders([library]);
    await confirmReference(paper, 'lanterns', {});
    drive.silent.add('cloud.pdf');
    fs.utimesSync(path.join(library, 'cloud.pdf'), new Date(), new Date('2031-01-05T10:00:00Z'));
    expect((await told('lanterns'))[0]).toBe('PDF without readable text');
    drive.silent.clear();
    const again = await lookForReferences(paper, { again: true });
    expect(again.references[0]!.inWords).toBe('In the shared folder');
  });

  it('is not read or quoted for the one that was there', async () => {
    paperWith(entry('lanterns', LANTERNS, DOI));
    const own = path.join(paper, 'bib_pdfs');
    await putPdf(own, 'x.pdf', { ...lanterns, doi: '10.5555/lanterns.1' });
    expect((await told('lanterns'))[0]).toBe("In this paper's folder");
    await putPdf(own, 'x.pdf', bridges);
    await expect(quote()).rejects.toMatchObject({ code: 'NO_PDF' });
    await expect(readReferencePages(paper, 'lanterns')).rejects.toMatchObject({ code: 'NO_PDF' });
    await expect(searchReference(paper, 'lanterns', 'bridges')).rejects.toMatchObject({
      code: 'NO_PDF',
    });
  });

  it('is noticed by one paper when another paper’s list has seen it first', async () => {
    paperWith(entry('lanterns', LANTERNS, DOI));
    await putPdf(library, 'x.pdf', { ...lanterns, doi: '10.5555/lanterns.1' });
    setSharedReferenceFolders([library]);
    await lookForReferences(paper);
    await putPdf(library, 'x.pdf', bridges);
    const first = paper;
    paper = folder('refs-second-paper');
    paperWith(entry('other', HARBOUR));
    await lookForReferences(paper);
    paper = first;
    await expect(quote()).rejects.toMatchObject({ code: 'NO_PDF' });
  });

  it('is noticed when it is put there while the PDF is being opened', async () => {
    paperWith(entry('lanterns', LANTERNS, DOI));
    const own = path.join(paper, 'bib_pdfs');
    await putPdf(own, 'x.pdf', { ...lanterns, doi: '10.5555/lanterns.1' });
    await lookForReferences(paper);
    drive.before = async () => void (await putPdf(own, 'x.pdf', bridges));
    await expect(quote()).rejects.toMatchObject({ code: 'NO_PDF' });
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
    const input = () => ({
      body: 'It says the opposite. ',
      anchor: { relPath: 'main.tex', from: 0, to: 5 },
    });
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

  it('puts such a comment on its words, wherever they are once the PDF has been read', async () => {
    const file = path.join(paper, 'main.tex');
    drive.before = () => {
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, text.replace('Hello.', 'A new first sentence. Hello.'));
    };
    const place = () => {
      const from = fs.readFileSync(file, 'utf8').indexOf('Hello.');
      return { body: 'Hm.', anchor: { relPath: 'main.tex', from, to: from + 6 } };
    };
    const { anchor } = await createCommentQuoting(
      paper,
      { kind: 'agent', name: 'Test agent' },
      place,
      { key: 'lanterns', page: 2, words: 'lanterns made no difference' },
    );
    expect(anchor.historical.quote).toBe('Hello.');
  });

  it('made while an editor holds the file with other text, it is on its words once that is saved', async () => {
    const file = path.join(paper, 'main.tex');
    const SENTENCE = 'Lamps helped \\cite{lanterns} in every room.';
    const text = fs.readFileSync(file, 'utf8').replace('Hello.', `Hello.\n${SENTENCE}`);
    fs.writeFileSync(file, text);
    // Typed there and not saved: a line above, and the same first words again.
    const typed = text.replace('Hello.', 'Hello. Lamps helped in none.\n\nMore words above.');
    const note = path.join(paper, 'palimtex', 'state', 'editor-buffers.json');
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, JSON.stringify({ buffers: { 'main.tex': { isDirty: true } } }));
    const from = text.indexOf('Lamps helped');
    const { commentId } = await createCommentQuoting(
      paper,
      { kind: 'agent', name: 'Test agent' },
      () => ({ body: 'Hm.', anchor: { relPath: 'main.tex', from, to: from + SENTENCE.length } }),
      { key: 'lanterns', page: 2, words: 'lanterns made no difference' },
    );
    const on = () => {
      const { from: start, to: end } =
        readCurrentState(paper).comments.get(commentId)!.anchor.current;
      return [start, fs.readFileSync(file, 'utf8').slice(start, end)];
    };
    expect(on()).toEqual([from, SENTENCE]);
    // Another look at the paper moves nothing before the save.
    expect(checkRevisionsAgainstDisk(paper)).not.toHaveProperty('followedCommentIds');
    fs.writeFileSync(file, typed);
    fs.rmSync(note);
    checkRevisionsAgainstDisk(paper);
    expect(on()).toEqual([typed.indexOf(SENTENCE), SENTENCE]);
  });

  it('keeps such a comment on its sentence while another citation format waits there, and once it is accepted', async () => {
    const file = path.join(paper, 'main.tex');
    const SENTENCE = 'Lamps helped \\cite{lanterns} in every room.';
    const text = `\\documentclass[11pt]{article}\n\\usepackage[numbers]{natbib}\n\\begin{document}\nHello.\n${SENTENCE}\n\\bibliography{refs}\n\\end{document}\n`;
    fs.writeFileSync(file, text);
    const change = (words: string, put: string) => {
      const from = text.indexOf(words);
      const sourceOps = [
        makeOp(text, 'main.tex', from, from + words.length, put, 'replace' as const),
      ];
      return { sourceOps, explanation: 'Another format.' };
    };
    const agent = { kind: 'agent', name: 'Test agent' } as const;
    const { revisions } = proposeRevisions(paper, agent, {
      batchName: 'Format',
      revisions: [
        change('[11pt]{article}', '{harbour}'),
        change('[numbers]', '[authoryear]'),
        change('\\cite{lanterns}', '\\citep{lanterns}'),
      ],
    });
    const from = text.indexOf(SENTENCE);
    const { commentId } = await createCommentQuoting(
      paper,
      agent,
      () => ({
        body: 'It says the opposite.',
        anchor: { relPath: 'main.tex', from, to: from + SENTENCE.length },
      }),
      { key: 'lanterns', page: 2, words: 'lanterns made no difference' },
    );
    const itsWords = () => {
      const state = readCurrentState(paper);
      const [comment] = placeComments(paper, [state.comments.get(commentId)!]);
      const { from: start, to: end } = comment!.anchor.current;
      return fs.readFileSync(file, 'utf8').slice(start, end);
    };
    const [format] = listFormatChanges(paper, readCurrentState(paper));
    expect(format!.revisionIds).toEqual(revisions.map((revision) => revision.revisionId));
    expect(itsWords()).toBe(SENTENCE);
    acceptRevisions(paper, { kind: 'human', name: 'Ada' }, [format!.revisionIds[0]!]);
    expect(itsWords()).toBe(SENTENCE.replace('\\cite', '\\citep'));
  });
});

describe('KF-D186 words that only look like a checked quote', () => {
  const agent = { kind: 'agent', name: 'Test agent' } as const;
  const ann = { kind: 'human', name: 'Ann' } as const;
  const WORDS = 'lanterns made no difference';
  const QUOTE = { reference: 'lanterns', pages: [1], words: WORDS };
  const LINE = `lanterns, page 1 of the PDF: “${WORDS}”`;
  const TYPED = 'lanterns, page 1 of the PDF: “lanterns doubled attention”';
  const quoting = (root = paper) =>
    createCommentQuoting(
      root,
      agent,
      () => ({ body: 'It says the opposite.', anchor: { relPath: 'main.tex', from: 0, to: 5 } }),
      { key: 'lanterns', page: 1, words: WORDS },
    );
  const typing = (body: string, more: Partial<CreateCommentInput> = {}) =>
    createComment(paper, agent, {
      ...{ body, anchor: { relPath: 'main.tex', from: 0, to: 5 }, ...more },
    });
  const now = (id: string, root = paper) => readCurrentState(root).comments.get(id)!;

  beforeEach(async () => {
    paperWith(entry('lanterns', LANTERNS));
    await putPdf(path.join(paper, 'bib_pdfs'), 'lanterns.pdf', {
      pages: [[LANTERNS, 'Ada Holm', 'The lanterns made no difference.']],
    });
  });

  it('v5: a comment that is edited keeps its check as long as it has the words, wherever they are in it', async () => {
    const { commentId } = await quoting();
    const edited = (body: string) => editComment(paper, ann, commentId, body).checkedQuote;
    expect(edited(`Softer.\n\n${LINE}`)).toEqual(QUOTE);
    expect(edited(`${LINE}\n\nAnn: agreed.\n${TYPED}`)).toEqual(QUOTE);
    expect(partsSaid(now(commentId).body, QUOTE)).toEqual([QUOTE, `Ann: agreed.\n${TYPED}`]);
    for (const changed of [
      TYPED,
      LINE.replace('no difference', 'a difference'),
      LINE.replace('page 1', 'page 2'),
      LINE.replace('lanterns,', 'harbour,'),
      `${LINE} Really.`,
    ]) {
      expect(edited(`It says the opposite.\n\n${changed}`)).toBeUndefined();
      const [first] = commentThread(paper, commentId)!;
      expect(first).not.toHaveProperty('checkedQuote');
    }
    // What was changed by mistake can be put back, and then it is what was checked.
    expect(edited(`Softer.\n\n${LINE}`)).toEqual(QUOTE);
  });

  it('v6: one written anew in the place of another keeps the check of the words it still has', async () => {
    const { commentId } = await quoting();
    const anew = (body: string) => typing(body, { supersedesCommentIds: [commentId] });
    expect(now(anew(`Ann has it.\n\n${LINE}`).commentId).checkedQuote).toEqual(QUOTE);
    expect(anew(`Ann has it.\n\n${TYPED}`)).not.toHaveProperty('checkedQuote');
    // Of no other comment: there it is typed.
    expect(typing(`Ann has it.\n\n${LINE}`)).not.toHaveProperty('checkedQuote');
  });

  it('v7: stays checked, and typed, in the paper a PalimTeX folder further down is merged into', async () => {
    const chapter = path.join(paper, 'chapter');
    for (const name of ['main.tex', 'refs.bib', 'bib_pdfs/lanterns.pdf']) {
      fs.mkdirSync(path.dirname(path.join(chapter, name)), { recursive: true });
      fs.copyFileSync(path.join(paper, name), path.join(chapter, name));
    }
    // A citation key can look like the number of a comment that the paper has too, and is none.
    const bib = path.join(chapter, 'refs.bib');
    fs.writeFileSync(bib, fs.readFileSync(bib, 'utf8').replace('{lanterns,', '{C001,'));
    fs.renameSync(
      path.join(chapter, 'bib_pdfs/lanterns.pdf'),
      path.join(chapter, 'bib_pdfs/C001.pdf'),
    );
    initProject(chapter);
    const there = await createCommentQuoting(
      chapter,
      agent,
      () => ({ body: 'It says the opposite.', anchor: { relPath: 'main.tex', from: 0, to: 5 } }),
      { key: 'C001', page: 1, words: WORDS },
    );
    const typed = createComment(chapter, agent, {
      ...{ body: `Hm.\n\n${TYPED}`, anchor: { relPath: 'main.tex', from: 0, to: 5 } },
    });
    const { commentId } = await quoting();
    const here = asMadeBy01(paper, 'single')(commentId);
    expect(here).toBe('C001');
    expect(consolidateNestedPalimtex(paper)).toMatchObject({ refused: [] });
    const all = [...readCurrentState(paper).comments.values()];
    const merged = (id: string) => all.find(({ mergedFrom }) => mergedFrom?.id === id)!;
    expect(merged(there.commentId)).toMatchObject({
      body: there.body,
      checkedQuote: { ...QUOTE, reference: 'C001' },
    });
    expect(merged(typed.commentId)).not.toHaveProperty('checkedQuote');
    expect(now(here).checkedQuote).toEqual(QUOTE);
  });

  it('v8: a record that is damaged, or says what the comment does not, checks nothing', async () => {
    const body = `It says the opposite.\n\n${LINE}`;
    const comment = typing(body);
    for (const stored of [
      ...[null, 'yes', true, {}, [], { ...QUOTE, words: '' }, { ...QUOTE, pages: 1 }],
      ...[
        { ...QUOTE, pages: [] },
        { ...QUOTE, pages: ['1'] },
        { ...QUOTE, pages: [1, 2, 3] },
      ],
      ...[
        { ...QUOTE, words: 'lanterns doubled attention' },
        { ...QUOTE, reference: 3 },
      ],
    ]) {
      transact(paper, agent, () => [
        {
          type: 'comment.quote_checked',
          payload: { commentId: comment.commentId, checkedQuote: stored },
        },
      ]);
      expect(now(comment.commentId)).not.toHaveProperty('checkedQuote');
    }
    // One about a comment that is not there, as another computer can send it first, says nothing.
    transact(paper, agent, () => [
      { type: 'comment.quote_checked', payload: { commentId: 'C-none-999', checkedQuote: QUOTE } },
    ]);
    expect(now(comment.commentId).body).toBe(body);
  });

  it('v9: nothing that is typed is ever shown as checked, and nothing of a comment is lost', () => {
    const piece = fc.oneof(
      fc.constantFrom(LINE, TYPED, '', ' ', `${LINE} `, ` ${LINE}`, checkedAgainst(QUOTE)),
      fc.string(),
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 6 }), (pieces) => {
        const text = pieces.join('\n');
        expect(partsSaid(text)).toEqual(text ? [text] : []);
        const parts = partsSaid(text, QUOTE);
        const quotes = parts.filter((part) => typeof part !== 'string');
        expect(quotes).toEqual(text.split('\n').includes(LINE) ? [QUOTE] : []);
        const squeezed = (words: string) => words.replace(/\s+/g, '');
        const again = parts.map((part) => (typeof part === 'string' ? part : LINE)).join('');
        expect(squeezed(again)).toBe(squeezed(text));
      }),
    );
  });

  it('v10: checkEarlierQuotes walks shared folders at most once and opens each readable PDF at most once', async () => {
    paperWith(
      [
        entry('shared', HARBOUR),
        entry('missing', 'Missing Paper'),
        entry('ambiguous', 'Ambiguous Paper'),
        entry('scan', 'Scanned Paper'),
      ].join('\n'),
    );
    for (let i = 0; i < 40; i++) {
      fs.mkdirSync(path.join(library, `sub-${String(i).padStart(2, '0')}`), { recursive: true });
    }
    await putPdf(library, 'sub-00/shared.pdf', {
      pages: [[HARBOUR, 'Ada Holm', '2031', 'Harbour clocks strike on the tide.']],
    });
    await putPdf(library, 'sub-01/amb1.pdf', { pages: [['Ambiguous Paper', 'Ada Holm', '2031']] });
    await putPdf(library, 'sub-02/amb2.pdf', {
      pages: [['Ambiguous Paper', 'Ada Holm', '2031', 'Different second edition text.']],
    });
    await putPdf(library, 'sub-03/scan.pdf', { scannedPages: 1 });
    await putPdf(path.join(paper, 'bib_pdfs'), 'scan.pdf', { scannedPages: 1 });
    setSharedReferenceFolders([library]);
    try {
      const first = await lookForReferences(paper);
      expect(first.finished).toBe(true);
      expect(first.references.find((r) => r.key === 'shared')?.state).toBe('shared_folder');
      expect(first.references.find((r) => r.key === 'missing')?.state).toBe('no_pdf');
      expect(first.references.find((r) => r.key === 'ambiguous')?.state).toBe('not_sure');
      expect(first.references.find((r) => r.key === 'scan')?.state).toBe('no_text');

      const matchingIds: string[] = [];
      for (let i = 0; i < 6; i++) {
        typing('missing, page 1 of the PDF: “Words not found”');
        typing('ambiguous, page 1 of the PDF: “Words not found”');
      }
      for (let i = 0; i < 4; i++) {
        typing('scan, page 1 of the PDF: “Words not found”');
        typing('unknown, page 1 of the PDF: “Words not found”');
      }
      for (let i = 0; i < 2; i++) {
        matchingIds.push(
          typing('shared, page 1 of the PDF: “Harbour clocks strike on the tide”').commentId,
        );
        typing('shared, page 1 of the PDF: “Words not on page”');
      }

      const calls = watchFileCalls(library);
      try {
        await checkEarlierQuotes(paper);
        const taken = calls.taken();
        const readdirs = taken.filter((c) => c.what === 'readdir').length;
        const sharedOpens = taken.filter(
          (c) => c.what === 'open' && c.file === 'sub-00/shared.pdf',
        ).length;
        // 41 directories in library (root + 40 subdirs): one walk, not 24 walks.
        expect(readdirs).toBeLessThanOrEqual(45);
        expect(sharedOpens).toBe(1);
      } finally {
        calls.restore();
      }
      for (const id of matchingIds) {
        expect(now(id).checkedQuote).toEqual({
          reference: 'shared',
          pages: [1],
          words: 'Harbour clocks strike on the tide',
        });
      }

      // Reusing a finished look (`references list` path) walks folders once total and opens shared.pdf once.
      const againCalls = watchFileCalls(library);
      try {
        const looked = await lookForReferences(paper);
        await checkEarlierQuotes(paper, { looked });
        const taken = againCalls.taken();
        expect(taken.filter((c) => c.what === 'readdir').length).toBeLessThanOrEqual(45);
        expect(
          taken.filter((c) => c.what === 'open' && c.file === 'sub-00/shared.pdf').length,
        ).toBe(1);
      } finally {
        againCalls.restore();
      }
    } finally {
      setSharedReferenceFolders([]);
    }
  });
});

describe('KF-D165 a quote that runs over the end of a page', () => {
  type Page = NonNullable<InventedPdf['pages']>[number];
  const quoteIn = async (pages: Page[], page: number, words: string) => {
    paper = folder('refs-break');
    await putPdf(path.join(paper, 'bib_pdfs'), 'x.pdf', { pages });
    paperWith(entry('x', HARBOUR));
    return checkCitedQuote(paper, { key: 'x', page, words });
  };
  const TIDES = 'the tide waits for nobody in the harbour';
  const [START, END] = ['We found that the tide waits for no-', 'body in the harbour, and left.'];
  const rest = (n: number) => [
    `Page ${'abcdefgh'[n]} has other words`,
    'of the same paper, enough of them',
    'to say how lines stand.',
  ];

  it.each<[what: string, around: (page: number) => Page]>([
    ['nothing between', () => []],
    ['page numbers below', (n) => [{ foot: `${n}` }]],
    ['page numbers above', (n) => [{ head: `- ${n + 211} -` }]],
    ['roman page numbers', (n) => [{ foot: ['vii', 'viii', 'ix', 'x', 'xi'][n - 1]! }]],
  ])('v9: is found with %s, and both pages are named', async (_what, around) => {
    const pages = [1, 2, 3, 4, 5].map((n) => [
      ...around(n).filter((line) => 'head' in (line as object)),
      ...(n === 3 ? [END] : []),
      ...rest(n),
      ...(n === 2 ? [START] : []),
      ...around(n).filter((line) => 'foot' in (line as object)),
    ]);
    // Whichever of the two pages is given.
    for (const page of [2, 3]) {
      expect(await quoteIn(pages, page, TIDES)).toBe(`x, pages 2 and 3 of the PDF: “${TIDES}”`);
    }
    await expect(quoteIn(pages, 5, TIDES)).rejects.toThrow(
      /run from page 2 .* on to page 3, and are not on page 5\. Give page 2\./,
    );
  });

  it.each<[what: string, around: (page: number) => Page]>([
    ['a running head', () => [{ head: 'Holm and Rivers' }]],
    ['a running head and a page number', (n) => [{ head: 'Holm and Rivers' }, { foot: `${n}` }]],
    ['a running head with the number in it', (n) => [{ head: `Harbour Clocks ${n}` }]],
    ['a page number said in words', (n) => [{ foot: `Page ${n}` }]],
    ['a page number and that of the last', (n) => [{ foot: `${n}/5` }]],
    ['two numbers that count', (n) => [{ head: `${n}` }, { foot: `${n + 211}` }]],
    ['numbers that do not count on', (n) => [{ foot: `${n * 2}` }]],
    ['the same number on each page', () => [{ foot: '12' }]],
  ])('v10: is refused over %s, which can be the paper’s own words', async (_what, around) => {
    const pages = [1, 2, 3, 4, 5].map((n) => [
      ...around(n).filter((line) => 'head' in (line as object)),
      ...(n === 3 ? [END] : []),
      ...rest(n),
      ...(n === 2 ? [START] : []),
      ...around(n).filter((line) => 'foot' in (line as object)),
    ]);
    await expect(quoteIn(pages, 2, TIDES)).rejects.toThrow(
      /They begin on page 2 and end on page 3, .*Quote the part on page 2 and the part on page 3 each on its own, with its page/,
    );
    // Each part on its own is found.
    expect(await quoteIn(pages, 2, 'the tide waits for')).toContain('page 2 of the PDF');
    expect(await quoteIn(pages, 3, 'in the harbour, and left')).toContain('page 3 of the PDF');
  });

  /** The end of page 3 and the start of page 4 of five numbered pages. */
  const around3 = (before: Page, after: Page, first = 0) =>
    [1, 2, 3, 4, 5].map((n) => [
      ...(n === 4 ? after : []),
      ...rest(n),
      ...(n === 3 ? before : []),
      { foot: `${n + first}` },
    ]);
  const SLOW = 'We found that the clocks were slow';
  const VISITED = 'in every harbour we visited.';

  it.each<[what: string, before: Page, after: Page, first?: number]>([
    ['a line of the text', [SLOW, 'but not where a keeper lived'], [VISITED]],
    ['one at the start of the next page', [SLOW], ['but not where a keeper lived', VISITED]],
    ['one that ends with the page’s number', [SLOW, 'but not at all in group 3'], [VISITED]],
    ['one that ends with a citation', [SLOW, 'which was denied for long [3]'], [VISITED]],
    ['one that begins with the number', [SLOW], ['4 of them were never', VISITED]],
    ['one with a journal’s page number', [SLOW, 'but not in the sample of 213'], [VISITED], 210],
    ['a number alone on its line', [SLOW, '3'], [VISITED]],
    ['a year alone on its line', [SLOW, '2031'], [VISITED]],
    [
      'a line another page has too',
      [SLOW, 'in the control group'],
      [VISITED, 'in the control group'],
    ],
    ['a line in small letters', [SLOW, { small: 'though nobody minded' }], [VISITED]],
    ['a note', [SLOW, { small: '3 See the report of the harbour office.' }], [VISITED]],
    ['a figure’s caption', [SLOW], [{ small: 'Figure 2: The clocks.' }, VISITED]],
  ])('v11: is refused when %s is left out, and the page it begins on is said', async (...given) => {
    const [, before, after, first] = given;
    const pages = around3(before, after, first);
    for (const page of [3, 4, 1]) {
      await expect(quoteIn(pages, page, `${SLOW} ${VISITED}`), `page ${page}`).rejects.toThrow(
        /nor on another page\. .*They begin on page 3 and end on page 4, .*each on its own, with its/,
      );
    }
  });

  it('v11: with nothing left out it is found, and with a word changed it is not', async () => {
    const line = 'which was denied for long [3]';
    const pages = around3([SLOW, line], [VISITED]);
    expect(await quoteIn(pages, 3, `${SLOW} ${line} ${VISITED}`)).toContain('pages 3 and 4');
    await expect(quoteIn(pages, 3, `${SLOW} ${line} in no harbour`)).rejects.toThrow(
      /copy the part on one page\.$/,
    );
    // A page between the two is left out as well.
    const apart = [[SLOW], ['A page between them.'], [VISITED]];
    await expect(quoteIn(apart, 1, `${SLOW} ${VISITED}`)).rejects.toThrow(/nor on another page/);
  });

  it('v16: is never found with one of the paper’s own lines left out, whatever that looks like', async () => {
    /** Pages as a PDF gives them: ten lines of text, each with words nobody else has. */
    const WORDS = 10;
    const word = (n: number): string =>
      `${n > 25 ? word(Math.floor(n / 26)) : 'q'}${String.fromCharCode(97 + (n % 26))}`;
    const layout = fc.record({
      pageCount: fc.integer({ min: 2, max: 7 }),
      at: fc.nat(),
      first: fc.constantFrom(0, 1, 210),
      printed: fc.constantFrom(
        'nothing',
        'foot',
        'head',
        'words',
        'both',
        'left and right',
        'roman',
      ),
      line: fc.constantFrom(
        ...['w w w', 'w w N', 'w w [N]', 'w w (N)', 'w w N.', 'N w w', '[N] w w', 'N', '[N]', 'N.'],
        ...['Harbour Clocks', 'Harbour Clocks N', 'N Harbour Clocks', '- N -', 'Page N', 'w'],
        ...['Case N', 'Station Morning Noon', 'It was not so.', '4 May 2031', 'ii', 'N/9', '-N'],
      ),
      number: fc.constantFrom('printed', 'place', 'next', 'other'),
      isNext: fc.boolean(),
      isSmall: fc.boolean(),
      isApart: fc.boolean(),
      isInMiddle: fc.boolean(),
      again: fc.constantFrom('nowhere', 'same', 'counting'),
      /** On the next page only, or on every page. */
      isEverywhere: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(layout, async (given) => {
        const { pageCount, first, printed, isNext, isSmall, isApart, again } = given;
        const page = 1 + (given.at % (pageCount - 1));
        const on = isNext ? page + 1 : page;
        const number = { printed: on + first, place: on, next: on + 1, other: 58 }[given.number];
        let used = 0;
        const words = (many: number) => Array.from({ length: many }, () => word(++used)).join(' ');
        const own = words(3).split(' ');
        const line = (n: number) =>
          given.line.replace('N', String(n)).replace(/w/g, (_w, index: number) => own[index % 3]!);
        const neighbour = on < pageCount ? on + 1 : on - 1;
        const isAgain = (n: number) =>
          n !== on && (given.isEverywhere || n === neighbour) && again !== 'nowhere';
        // Two numbers alone and apart that count, on pages without others, are page numbers.
        const isUnnumbered =
          printed === 'nothing' || (['words', 'left and right'].includes(printed) && !isNext);
        const isAlone = isApart && again === 'counting' && /^(N|- N -)$/.test(given.line);
        fc.pre(!(isUnnumbered && isAlone));
        const roman = (n: number) =>
          `${first === 210 ? 'ccx' : ''}${['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii'][n + (first % 210)]!}`;
        const texts = Array.from({ length: pageCount }, (_none, index) => {
          const n = index + 1;
          const lines = Array.from({ length: WORDS }, () => ({ text: words(4), size: 10 }));
          const here = n === on ? line(number) : line(again === 'same' ? number : number + n - on);
          if (n === on || isAgain(n)) {
            lines[isNext ? 0 : WORDS - 1] = { text: here, size: isSmall ? 8 : 10 };
          }
          const placed: PageLine[] = lines.map((one, i) => ({
            ...one,
            fromMiddle: given.isInMiddle && i === (isNext ? 0 : WORDS - 1) ? 0 : -150,
            at:
              100 + 12 * i + (isApart ? (isNext ? (i > 0 ? 12 : 0) : i === WORDS - 1 ? 12 : 0) : 0),
          }));
          const head = { 'left and right': n % 2 ? `Rivers ${n + first}` : `${n + first} Holm` };
          const top =
            printed === 'head'
              ? `${n + first}`
              : printed === 'words' || printed === 'both'
                ? 'Harbour Clocks'
                : printed === 'left and right'
                  ? head[printed]
                  : undefined;
          return [
            ...(top ? [{ text: top, size: 10, at: 60, fromMiddle: 0 }] : []),
            ...placed,
            ...(['foot', 'both', 'roman'].includes(printed)
              ? [
                  {
                    text: printed === 'roman' ? roman(n) : `${n + first}`,
                    ...{ size: 10, at: 300, fromMiddle: 0 },
                  },
                ]
              : []),
          ];
        });
        const breaks = new PageBreaks({
          pageCount,
          lines: (n) => Promise.resolve(texts[n - 1]!),
        });
        const body = (n: number) => texts[n - 1]!.filter(({ at }) => at! >= 100 && at! < 300);
        const before = body(page).map(({ text }) => text);
        const after = body(page + 1).map(({ text }) => text);
        const [start, middle, end] = isNext
          ? [before.at(-1)!, after[0]!, after[1]!]
          : [before.at(-2)!, before.at(-1)!, after[0]!];
        expect(await breaks.have(`${start} ${end}`, page)).toBe(false);
        // Nothing left out: found over a page number, and refused over a line with words.
        const isOverWords = ['words', 'both', 'left and right'].includes(printed);
        if (!isSmall && !(isApart && /^(N|- N -)$/.test(given.line))) {
          expect(await breaks.have(`${start} ${middle} ${end}`, page)).toBe(!isOverWords);
        }
      }),
      { numRuns: 3000 },
    );
  });

  it.each([
    ['plain', 'is found where LaTeX breaks a page and prints its number, but not past a note'],
    ['myheadings', 'is refused where LaTeX prints a running head'],
  ])('v12: with the page style %s, %s', async (style) => {
    const dir = folder('refs-tex-break');
    const names = ['anchor', 'beacon', 'cutter', 'dinghy', 'estuary', 'ferry', 'galley', 'harbour'];
    const said = (n: number) =>
      `The ${names[n % 8]} of ${names[(n >> 3) % 8]} number ${names[(n >> 6) % 8]} waited for the tide.`;
    const text = Array.from({ length: 230 }, (_none, n) =>
      n === 20 ? `${said(n)}\\footnote{It waited long.}` : said(n),
    ).join(' ');
    fs.writeFileSync(
      path.join(dir, 'x.tex'),
      `\\documentclass{article}\n\\pagestyle{${style}}\\markright{HOLM AND RIVERS}\n\\begin{document}\n${text}\n\\end{document}\n`,
    );
    const run = spawnSync('pdflatex', ['-interaction=nonstopmode', 'x.tex'], { cwd: dir });
    expect(run.status).toBe(0);
    paperWith(entry('x', HARBOUR));
    fs.mkdirSync(path.join(paper, 'bib_pdfs'));
    fs.copyFileSync(path.join(dir, 'x.pdf'), path.join(paper, 'bib_pdfs', 'x.pdf'));
    const { pageCount } = await readReferencePages(paper, 'x');
    expect(pageCount).toBeGreaterThan(3);
    for (let page = 1; page < pageCount; page++) {
      const isOn = async (n: number) =>
        (await searchReference(paper, 'x', said(n))).matches.some((one) => one.page === page + 1);
      let first = 0;
      while (!(await isOn(first))) first += 1;
      // The sentences on either side of the break, and what is between them.
      const quoted = [first - 2, first - 1, first].map(said).join(' ');
      const quote = checkCitedQuote(paper, { key: 'x', page, words: quoted });
      if (page > 1 && style === 'plain') {
        expect(await quote).toBe(`x, pages ${page} and ${page + 1} of the PDF: “${quoted}”`);
      } else {
        const begins = `They begin on page ${page} and end on page ${page + 1},`;
        await expect(quote).rejects.toThrow(begins);
      }
    }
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

  it('takes no hyphen from between numbers, or a number and a word, at a line’s end', () => {
    const page =
      'They were aged 18-\n25 years, with COVID-\n19 or B-\n12, in a 3-\nyear study, ids 7\u00AD\n9 and 4\u00AD5.';
    for (const same of [
      'aged 18-25 years',
      'COVID-19 or B-12',
      'a 3-year study',
      'ids 7-9 and 4-5',
    ]) {
      expect(findWords(page, same), same).toBe(true);
    }
    for (const other of [
      'aged 1825 years',
      'COVID19 or',
      'or B12',
      'a 3year study',
      'ids 79',
      '45',
    ]) {
      expect(findWords(page, other), other).toBe(false);
    }
    expect(passagesWith(page, 'years')).toEqual([expect.stringContaining('aged 18-25 years')]);
    expect(passagesWith(page, 'ids')[0]).toContain('ids 7-9 and 4-5');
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
