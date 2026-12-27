/** `palimtex references` and comments that quote a cited paper, through the built CLI (invented papers). */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { putPdf } from '../../core/test/support/invented-pdfs.js';
import { createProgram } from '../src/index.js';

/** The person writes on and saves while a command reads a PDF: only where it runs in this process. */
const meanwhile = vi.hoisted(() => ({ save: undefined as (() => void) | undefined }));
vi.mock('@palimtex/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@palimtex/core')>();
  return {
    ...core,
    createCommentQuoting: (...args: Parameters<typeof core.createCommentQuoting>) => {
      meanwhile.save?.();
      return core.createCommentQuoting(...args);
    },
  };
});

const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-refs-cli-')));
const paper = path.join(temp, 'paper');
const SENTENCE = 'Lanterns help people attend \\cite{lanterns}.';

interface Envelope<T> {
  ok: boolean;
  data: T;
  error?: { code: string; message: string };
}

function palimtex<T = Record<string, unknown>>(...args: string[]): Envelope<T> {
  const run = spawnSync(process.execPath, [CLI_BIN, '--project', paper, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PALIMTEX_MACHINE_DIR: path.join(temp, 'machine') },
  });
  return JSON.parse(run.stdout) as Envelope<T>;
}

beforeAll(async () => {
  fs.mkdirSync(paper);
  fs.writeFileSync(
    path.join(paper, 'main.tex'),
    `\\documentclass{article}\n\\begin{document}\n${SENTENCE}\n\\bibliography{refs}\n\\end{document}\n`,
  );
  fs.writeFileSync(
    path.join(paper, 'refs.bib'),
    [
      ['lanterns', 'Quiet Lanterns in Small Rooms'],
      ['harbour', 'Harbour Clocks and the Patience of Tides'],
      ['absent', 'A Paper Nobody Has a Copy Of'],
    ]
      .map(
        ([key, title]) =>
          `@article{${key}, title = {${title}}, author = {Holm, Ada}, year = 2031}\n`,
      )
      .join('\n'),
  );
  const own = path.join(paper, 'bib_pdfs');
  await putPdf(own, 'lanterns.pdf', {
    pages: [
      ['Quiet Lanterns in Small Rooms'],
      ['The lanterns made no differ-', 'ence to attention.'],
    ],
  });
  await putPdf(own, 'scan 14.pdf', { pages: [['Harbour Clocks and the Patience of Tides']] });
});
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

describe('palimtex references', () => {
  it('lists every reference with its state, also in a paper that is not set up for review', () => {
    const { data } = palimtex<{ references: Array<{ key: string; inWords: string }> }>(
      ...['references', 'list'],
    );
    expect(data).toMatchObject({ finished: true, counts: { 'No PDF found': 1, 'Not sure': 1 } });
    expect(data.references.map(({ key, inWords }) => [key, inWords])).toEqual([
      ['lanterns', "In this paper's folder"],
      ['harbour', 'Not sure'],
      ['absent', 'No PDF found'],
    ]);
    // Why nobody is sure, for the agent to tell the person; `--brief` stays brief.
    expect(data.references[1]).toMatchObject({
      possible: [
        {
          path: 'bib_pdfs/scan 14.pdf',
          signs: {
            ...{ title: true, author: false, year: false },
            inWords:
              'The title agrees; the first author is neither on the first page nor in the file name; the year 2031 is not on the first page',
          },
        },
      ],
    });
    expect(palimtex('references', 'list', '--brief').data).toEqual({
      finished: true,
      references: {
        "In this paper's folder": ['lanterns'],
        'Not sure': ['harbour'],
        'No PDF found': ['absent'],
      },
      possible: { harbour: ['bib_pdfs/scan 14.pdf'] },
      folders: [{ kind: 'paper_folder', path: 'bib_pdfs', pdfs: 2 }],
    });
    expect(fs.existsSync(path.join(paper, 'palimtex'))).toBe(false);
  });

  it('reads and searches one by page, and says what to do about one without a PDF', () => {
    expect(palimtex('references', 'read', 'lanterns', '--pages', '2').data).toMatchObject({
      pageCount: 2,
      pages: [{ page: 2, text: 'The lanterns made no differ-\nence to attention.' }],
    });
    expect(palimtex('references', 'search', 'lanterns', 'no difference').data).toMatchObject({
      matches: [{ page: 2, text: 'The lanterns made no difference to attention.' }],
    });
    expect(palimtex('references', 'read', 'absent').error).toMatchObject({
      code: 'NO_PDF',
      message: expect.stringContaining('"not checked, no PDF"'),
    });
    expect(palimtex('references', 'read', 'harbour').error?.code).toBe('PDF_NOT_CONFIRMED');
    expect(palimtex('references', 'read', 'lanterns', '--pages', 'all').error?.code).toBe(
      'INVALID_PAGES',
    );
  });

  it('takes the answer about an unsure one from a person only, and keeps it', () => {
    expect(palimtex('references', 'confirm', 'harbour').error?.code).toBe('HUMAN_CONFIRM_REQUIRED');
    expect(palimtex('references', 'confirm', 'harbour', '--human-confirm').data).toMatchObject({
      inWords: "In this paper's folder",
    });
    const { data } = palimtex('references', 'list', '--look-again', '--brief');
    expect(data).toMatchObject({
      references: { "In this paper's folder": ['lanterns', 'harbour'] },
    });
    const confirm = (...more: string[]) =>
      palimtex('references', 'confirm', 'harbour', '--human-confirm', ...more);
    expect(confirm('--none').data).toMatchObject({
      inWords: 'No PDF found',
      refused: [{ path: 'bib_pdfs/scan 14.pdf' }],
    });
    expect(confirm('--none', '--take-back').error?.code).toBe('INVALID_OPTIONS');
    expect(confirm('--take-back').data).toMatchObject({ inWords: 'Not sure' });
  });
});

describe('palimtex comments add, quoting a cited paper', () => {
  const add = (...more: string[]) =>
    palimtex<{ body: string }>(
      ...['comments', 'add', '--file', 'main.tex', '--quote', SENTENCE, '--actor-kind', 'agent'],
      ...['--body', 'The cited paper found the opposite.', ...more],
    );
  const comments = () => palimtex<{ comments: unknown[] }>('comments', 'list').data.comments;

  it('saves it when the words are on that page, refuses it otherwise, and leaves others alone', () => {
    expect(palimtex('init').ok).toBe(true);
    const quote = (page: string, words: string) =>
      add('--cites', 'lanterns', '--cited-page', page, '--cited-words', words);

    expect(quote('2', 'The lanterns made a difference').error).toMatchObject({
      code: 'QUOTE_NOT_FOUND',
      message: expect.stringContaining('word for word'),
    });
    expect(quote('1', 'lanterns made no difference').error?.message).toContain('are on page 2');
    expect(add('--cites', 'lanterns').error?.code).toBe('INCOMPLETE_QUOTE');
    expect(comments()).toEqual([]);

    expect(quote('2', 'The lanterns made no difference').data.body).toBe(
      'The cited paper found the opposite.\n\nlanterns, page 2 of the PDF: “The lanterns made no difference”',
    );
    expect(add().data.body).toBe('The cited paper found the opposite.');
    expect(comments()).toHaveLength(2);
  });

  it('puts it on its words though the text above was changed and saved while the PDF was read', async () => {
    const file = path.join(paper, 'main.tex');
    const machine = process.env.PALIMTEX_MACHINE_DIR;
    process.env.PALIMTEX_MACHINE_DIR = path.join(temp, 'machine');
    const addHere = async (where: string[]) => {
      let said = '';
      const log = vi.spyOn(console, 'log').mockImplementation((line: string) => void (said = line));
      try {
        await createProgram().parseAsync([
          ...['node', 'palimtex', '--project', paper, 'comments', 'add', '--file', 'main.tex'],
          ...[...where, '--body', 'It found the opposite.', '--actor-kind', 'agent'],
          ...['--cites', 'lanterns', '--cited-page', '2'],
          ...['--cited-words', 'The lanterns made no difference'],
        ]);
      } finally {
        log.mockRestore();
        process.exitCode = 0;
      }
      return JSON.parse(said) as Envelope<{ anchor: { historical: { quote: string } } }>;
    };
    const changing = (change: (text: string) => string) => () =>
      fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
    try {
      meanwhile.save = changing((text) => text.replace(SENTENCE, `One more line.\n${SENTENCE}`));
      const at = () => fs.readFileSync(file, 'utf8').indexOf(SENTENCE);
      const line = () => fs.readFileSync(file, 'utf8').slice(0, at()).split('\n').length;
      for (const where of [
        () => ['--quote', SENTENCE],
        () => ['--line', String(line())],
        () => ['--from', String(at()), '--to', String(at() + SENTENCE.length)],
      ]) {
        const { data } = await addHere(where());
        expect(data.anchor.historical.quote).toBe(SENTENCE);
      }
      const before = comments().length;
      // Words that are gone by then are nobody's to guess.
      meanwhile.save = changing((text) => text.replace(SENTENCE, 'Lanterns help nobody.'));
      expect((await addHere(['--line', String(line())])).error?.code).toBe('TARGET_NOT_FOUND');
      expect(comments()).toHaveLength(before);
    } finally {
      meanwhile.save = undefined;
      process.env.PALIMTEX_MACHINE_DIR = machine;
    }
  });
});
