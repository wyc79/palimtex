/** `palimtex references` and comments that quote a cited paper, through the built CLI (invented papers). */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createComment,
  createCommentQuoting,
  readEvents,
  requestAgent,
  setSharedReferenceFolders,
} from '@palimtex/core';
import { withHeldReading } from '../../core/test/support/history.js';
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
const MAIN = `\\documentclass{article}\n\\begin{document}\n${SENTENCE}\n\\bibliography{refs}\n\\end{document}\n`;

interface Envelope<T> {
  ok: boolean;
  data: T;
  error?: { code: string; message: string };
}

const palimtex = <T = Record<string, unknown>>(...args: string[]) => palimtexIn<T>(paper, args);

function palimtexIn<T>(folder: string, args: string[]): Envelope<T> {
  const run = spawnSync(process.execPath, [CLI_BIN, '--project', folder, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PALIMTEX_MACHINE_DIR: path.join(temp, 'machine') },
  });
  return JSON.parse(run.stdout) as Envelope<T>;
}

beforeAll(async () => {
  fs.mkdirSync(paper);
  fs.writeFileSync(path.join(paper, 'main.tex'), MAIN);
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

describe('KF-D130 v39: a person’s answer, in a window that had read the paper before', () => {
  const machine = process.env.PALIMTEX_MACHINE_DIR;
  beforeAll(async () => {
    process.env.PALIMTEX_MACHINE_DIR = path.join(temp, 'machine');
    const library = path.join(temp, 'Zotero', 'storage');
    await putPdf(path.join(library, 'QX81TT0A'), 'a.pdf', {
      pages: [
        ['Harbour Clocks and the Patience of Tides', 'Ada Holm, 2031'],
        ['Ferries never wait for anybody.'],
      ],
    });
    setSharedReferenceFolders([library]);
  });
  afterAll(() => void (process.env.PALIMTEX_MACHINE_DIR = machine));

  /** An agent's comment that quotes the reference; what became of it. */
  const quote = (page: number, words: string) => () =>
    createCommentQuoting(
      paper,
      { kind: 'agent', name: 'helper-agent' },
      () => ({ body: 'It says so.', anchor: { relPath: 'main.tex', from: 0, to: 5 } }),
      { key: 'harbour', page, words },
    ).then(
      () => 'saved',
      (error: { code?: string }) => error.code,
    );
  const answers =
    (...how: string[]) =>
    () => {
      const said = palimtex('references', 'confirm', 'harbour', '--human-confirm', ...how);
      expect(said).toMatchObject({ ok: true });
    };

  it('holds for the next comment that quotes: No, Take back and Yes', async () => {
    const ferries = quote(2, 'Ferries never wait for anybody.');
    expect(await ferries()).toBe('saved');
    expect(await withHeldReading(paper, answers('--none'), ferries)).toBe('PDF_NOT_CONFIRMED');
    expect(await withHeldReading(paper, answers('--take-back'), ferries)).toBe('saved');
    answers('--none')();
    const clocks = quote(1, 'Harbour Clocks');
    expect(await clocks()).toBe('PDF_NOT_CONFIRMED');
    const yes = answers('--pdf', 'bib_pdfs/scan 14.pdf');
    expect(await withHeldReading(paper, yes, clocks)).toBe('saved');
    answers('--none')();
    answers('--take-back')();
  });

  it('leaves nothing of this computer’s folders in the paper’s, nor in its history', () => {
    const files = (fs.readdirSync(paper, { recursive: true }) as string[])
      .map((name) => path.join(paper, name))
      .filter((file) => fs.statSync(file).isFile());
    expect(files.some((file) => /history/.test(file))).toBe(true);
    const naming = files.filter((file) => /Zotero|QX81TT0A/.test(fs.readFileSync(file, 'latin1')));
    expect(naming).toEqual([]);
  });
});

describe('KF-D186 words that only look like a checked quote, as the person and an agent read them (CLI)', () => {
  const WORDS = 'The lanterns made no difference';
  const CHECKED = `lanterns, page 2 of the PDF: “${WORDS}”`;
  /** The same line about the same page, with words nobody ever wrote there. */
  const TYPED = 'lanterns, page 2 of the PDF: “The lanterns doubled attention”';
  const QUOTE = { reference: 'lanterns', pages: [2], words: WORDS };
  const SAYS = 'The cited paper found the opposite.';

  interface Told {
    checkedQuote?: unknown;
    quotesNotChecked?: string[];
  }
  type Read = Told & { body: string; commentId: string; replies: Told[] };

  let folder: string;
  let made = 0;
  const run = <T = Read>(...args: string[]) => palimtexIn<T>(folder, args);
  const add = (body: string, ...more: string[]) =>
    run(
      ...['comments', 'add', '--file', 'main.tex', '--quote', SENTENCE, '--actor-kind', 'agent'],
      ...['--author', 'Test agent', '--body', body, ...more],
    ).data;
  const quoting = (body = SAYS) =>
    add(body, '--cites', 'lanterns', '--cited-page', '2', '--cited-words', WORDS);
  const told = ({ checkedQuote, quotesNotChecked }: Told) => [checkedQuote, quotesNotChecked];

  beforeEach(() => {
    folder = path.join(temp, `paper-${++made}`);
    for (const name of ['main.tex', 'refs.bib', 'bib_pdfs/lanterns.pdf']) {
      fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      fs.copyFileSync(path.join(paper, name), path.join(folder, name));
    }
    fs.writeFileSync(path.join(folder, 'main.tex'), MAIN);
    expect(run('init').ok).toBe(true);
  });

  /** Every way the CLI gives a comment, and what each says of its quotes. */
  function everywhere(id: string): Record<string, unknown[]> {
    const listed = run<{ comments: Array<Read & { id: string }> }>;
    const context = (...of: string[]) => run<Record<string, unknown>>('context', ...of).data;
    const inList = (list: unknown) =>
      (list as Read[]).find(({ commentId }) => commentId === id) as Read;
    const { requestId } = requestAgent(
      folder,
      { kind: 'human', name: 'Ann' },
      { items: [{ commentId: id }] },
    );
    const request = run<{ comments: Array<Told & { thread: Told[] }> }>(
      ...['requests', 'show', requestId],
    ).data.comments[0]!;
    return {
      get: told(run('comments', 'get', id).data),
      list: told(inList(listed('comments', 'list').data.comments)),
      brief: told(
        listed('comments', 'list', '--brief').data.comments.find((each) => each.id === id)!,
      ),
      thread: told(run<{ thread: Told[] }>('comments', 'thread', id).data.thread[0]!),
      request: told(request),
      'its thread': told(request.thread[0]!),
      context: told(context('--comment', id).comment as Read),
      'of the file': told(inList(context('--file', 'main.tex').comments)),
      'of the round': told(inList(context('--round', '').comments)),
      search: told(
        run<{ hits: Array<Told & { id: string }> }>(
          ...['history', 'search', 'cited paper found'],
        ).data.hits.find((hit) => hit.id === id)!,
      ),
    };
  }
  const allSay = (what: unknown[]) => (id: string) => {
    const said = everywhere(id);
    expect(said).toEqual(Object.fromEntries(Object.keys(said).map((way) => [way, what])));
  };

  it('original: a comment that ends in the same line, typed, is told as text everywhere; a checked one as checked', () => {
    const checked = quoting();
    const typed = add(`${SAYS}\n\n${TYPED}`);
    // The text is what older versions show, and has the same form in both.
    expect(checked.body).toBe(`${SAYS}\n\n${CHECKED}`);
    expect(typed.body).toBe(`${SAYS}\n\n${TYPED}`);
    // Whoever saved it is told at once.
    expect(told(checked)).toEqual([QUOTE, undefined]);
    expect(told(typed)).toEqual([undefined, [TYPED]]);
    allSay([QUOTE, undefined])(checked.commentId);
    allSay([undefined, [TYPED]])(typed.commentId);
  });

  it('v1: so is a reply, and what an agent says of a suggestion', () => {
    const { commentId } = quoting();
    const reply = run(
      ...['comments', 'reply', commentId, '--body', `See also:\n${CHECKED}\n${TYPED}`],
      ...['--actor-kind', 'agent', '--author', 'Test agent'],
    ).data;
    // Not even one with the words that were checked: nobody checked them for this reply.
    expect(reply.replies.map(told)).toEqual([[undefined, [CHECKED, TYPED]]]);
    const proposal = path.join(folder, 'proposal.json');
    fs.writeFileSync(
      proposal,
      JSON.stringify({
        revisions: [
          {
            commentIds: [commentId],
            explanation: `It says so. ${TYPED}`,
            sourceOps: [
              { relPath: 'main.tex', expectedOriginal: 'help people', replacement: 'help nobody' },
            ],
          },
        ],
      }),
    );
    expect(run('revisions', 'propose', '--file', proposal).ok).toBe(true);
    const { thread } = run<{ thread: Array<Told & { kind: string }> }>(
      ...['comments', 'thread', commentId],
    ).data;
    expect(thread.map((entry) => [entry.kind, ...told(entry)])).toEqual([
      ['comment', QUOTE, undefined],
      ['reply', undefined, [CHECKED, TYPED]],
      ['proposed', undefined, [`It says so. ${TYPED}`]],
    ]);
  });

  it('v2: a checked quote says nothing of one typed above it', () => {
    const both = quoting(`${SAYS}\n${TYPED}`);
    expect(told(both)).toEqual([QUOTE, [TYPED]]);
    allSay([QUOTE, [TYPED]])(both.commentId);
  });

  it('v3: a check holds when the PDF is changed or gone later: it says what was found then', async () => {
    const { commentId } = quoting();
    const own = path.join(folder, 'bib_pdfs');
    await putPdf(own, 'lanterns.pdf', { pages: [['Quiet Lanterns in Small Rooms'], ['Nothing.']] });
    expect(run('references', 'list', '--look-again').ok).toBe(true);
    allSay([QUOTE, undefined])(commentId);
    fs.rmSync(own, { recursive: true });
    expect(run('references', 'list', '--look-again').ok).toBe(true);
    allSay([QUOTE, undefined])(commentId);
  });

  it('v4: a comment from before the check was recorded is checked again as the references are listed, and told as text where the words are not there', () => {
    const anchor = { relPath: 'main.tex', from: 0, to: 5 };
    const before = (quote: string) =>
      createComment(
        folder,
        { kind: 'agent', name: 'Test agent' },
        { body: `${SAYS}\n\n${quote}`, anchor },
      ).commentId;
    const nobodyHas = 'absent, page 2 of the PDF: “The lanterns made no difference”';
    const otherPage = `lanterns, page 1 of the PDF: “${WORDS}”`;
    const was = before(CHECKED);
    const others = [TYPED, otherPage, nobodyHas].map((quote) => [before(quote), quote] as const);
    allSay([undefined, [CHECKED]])(was);

    expect(run('references', 'list').ok).toBe(true);
    allSay([QUOTE, undefined])(was);
    const listed = run<{ comments: Read[] }>('comments', 'list').data.comments;
    for (const [id, quote] of others) {
      expect(told(listed.find(({ commentId }) => commentId === id)!)).toEqual([undefined, [quote]]);
    }
    // Said once, by PalimTeX itself, and in the comment's text nothing is changed.
    const entries = () => readEvents(folder).events;
    expect(entries().filter(({ type }) => type === 'comment.quote_checked')).toMatchObject([
      { actor: { kind: 'system' }, payload: { commentId: was, checkedQuote: QUOTE } },
    ]);
    const count = entries().length;
    expect(run('references', 'list', '--look-again').ok).toBe(true);
    expect(entries()).toHaveLength(count);
    expect(run('comments', 'get', was).data.body).toBe(`${SAYS}\n\n${CHECKED}`);
  });
});
