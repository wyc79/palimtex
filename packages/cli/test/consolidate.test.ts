import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureSourceSnapshot,
  initProject,
  keepFileText,
  listPdfBuilds,
  locatePdfPointInSource,
  publishPdfBuild,
  readCurrentState,
  readEvents,
  requestAgent,
  resolveSourceOffsetsToPdfBoxes,
  searchHistory,
  sha256,
  startSession,
  updateReviewSettings,
} from '@palimtex/core';
import { createProgram } from '../src/index.js';
import { asMadeBy01 } from '../../core/test/support/history.js';
import { full } from '../../core/test/support/numbers.js';

const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const FIXTURES = fileURLToPath(new URL('../../../tests/fixtures', import.meta.url));
const INNER = 'papers/harbour';
const INTRO = 'sections/introduction.tex';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Envelope {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
  numberNotes?: string[];
}

/** One command, awaited: a real build takes seconds. */
const palimtex = (dir: string, ...args: string[]) => run([CLI_BIN, '--project', dir, ...args]);

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  return new Promise<{ status: number; json: Envelope; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (status) =>
      stdout.trim()
        ? resolve({ status: status ?? 1, json: JSON.parse(stdout) as Envelope, stderr })
        : reject(new Error(`no output (exit ${status}): ${stderr}`)),
    );
  });
}

async function data<T>(dir: string, ...args: string[]): Promise<T> {
  const { json } = await palimtex(dir, ...args);
  if (!json.ok) throw new Error(`${args.join(' ')}: ${JSON.stringify(json.error)}`);
  return json.data as T;
}

/** The folder of a project made of two invented papers, one further down in it. */
function twoPapers(folder = INNER): { root: string; inner: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-merge-cli-')));
  tempDirs.push(root);
  const inner = path.join(root, ...folder.split('/'));
  fs.cpSync(path.join(FIXTURES, 'basic-paper'), root, { recursive: true });
  fs.cpSync(path.join(FIXTURES, 'basic-paper'), inner, { recursive: true });
  return { root, inner };
}

const comment = (dir: string, body: string, file = INTRO, author = 'mira') =>
  data<{ commentId: string }>(
    dir,
    ...['comments', 'add', '--file', file, '--quote', 'Collaborative academic writing'],
    ...['--body', body, '--author', author],
  );

interface Listed {
  commentId: string;
  body: string;
  status: string;
  createdAt: string;
  author: { name: string };
  replies: Array<{ body: string }>;
  linkedRevisionIds: string[];
  anchor: { current: { relPath: string; quote?: string }; historical: { quote: string } };
  mergedFrom?: { folder: string; id: string };
}

const filesIn = (dir: string): Record<string, string> =>
  Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);
        return [path.relative(dir, file), sha256(fs.readFileSync(file))];
      }),
  );

describe('names, paths and questions with a comma, on a paper that never had an inner folder', () => {
  it('stay as they were typed', async () => {
    const { root } = twoPapers();
    await data(root, 'init', '--root', 'main.tex');
    const words = 'Yes, C002 too';
    await comment(root, words);
    await comment(root, 'Another one.');
    await data(root, 'checkpoint', 'add', 'Sent to Mira, second draft');
    const { checkpoints } = await data<{ checkpoints: Array<Record<string, string>> }>(
      root,
      ...['checkpoint', 'list'],
    );
    expect(checkpoints.map(({ name }) => name)).toEqual(['Sent to Mira, second draft']);
    const id = checkpoints[0]!.checkpointId!;
    await data(root, 'checkpoint', 'rename', id, 'C001, C002 done');
    expect(readCurrentState(root).checkpoints.get(id)!.name).toBe('C001, C002 done');

    const notes = await palimtex(root, 'pdf', 'notes', 'Harbour, final.pdf');
    expect(notes.json.error!.message).toBe('PDF not found: Harbour, final.pdf');

    fs.copyFileSync(path.join(root, 'references.bib'), path.join(root, 'refs, old.bib'));
    const bib = await palimtex(root, 'bib', 'connect', 'refs, old.bib', '--author', 'mira');
    expect(JSON.stringify(bib.json)).toContain('refs, old');
    expect(JSON.stringify(bib.json)).not.toContain('refs,old');

    const { hits } = await data<{ hits: unknown[] }>(root, 'history', 'search', words);
    expect(hits).toEqual(JSON.parse(JSON.stringify(searchHistory(root, words, { limit: 20 }))));
  });
});

describe('palimtex consolidate: a PalimTeX folder further down in a project', () => {
  it('merges it with everything in it, a real build included; numbers that change can still be used', async () => {
    const { root, inner } = twoPapers();
    // The paper had PalimTeX by itself first; then the folder around it was set up.
    await data(inner, 'init', '--root', 'main.tex');
    await comment(inner, 'Say what kind of writing.');
    asMadeBy01(inner, 'single');
    await data(
      inner,
      'comments',
      'reply',
      'C001',
      '--body',
      'Prose, mostly.',
      '--author',
      'claude',
    );
    const proposal = path.join(root, 'proposal.json');
    fs.writeFileSync(
      proposal,
      JSON.stringify({
        revisions: [
          {
            explanation: 'Plainer',
            commentIds: ['C001'],
            sourceOps: [
              {
                relPath: INTRO,
                expectedOriginal: 'Collaborative academic writing',
                replacement: 'Writing papers together',
              },
            ],
          },
        ],
      }),
    );
    await data(inner, 'revisions', 'propose', '--file', proposal, '--author', 'claude');
    fs.rmSync(proposal);
    const build = await data<{ buildId: string; pdfPath: string }>(inner, 'render');
    await data(inner, 'checkpoint', 'add', 'Sent to the harbour office');
    const versions = await data<{ documents: Array<{ dailyVersions: object[] }> }>(
      inner,
      ...['versions', 'list'],
    );
    const pdf = sha256(fs.readFileSync(build.pdfPath));
    const buildId = asMadeBy01(inner, 'single')(build.buildId);

    await data(root, 'init', '--root', 'main.tex');
    await comment(root, 'About the paper at the top.');
    const theirs = (await comment(root, 'The second one at the top.')).commentId;
    expect(asMadeBy01(root, 'single')(theirs)).toBe('C002');

    // No command starts it by itself, and --check changes nothing.
    await data(root, 'status');
    await data(root, 'comments', 'list', '--all');
    const store = filesIn(path.join(inner, 'palimtex'));
    const plan = await data<{ summary: string[] }>(root, 'consolidate', '--check');
    expect(plan.summary[0]).toBe(
      'papers/harbour/ has a PalimTeX folder of its own, with 1 comment, 1 suggestion, 1 checkpoint, 1 text version and 1 PDF.',
    );
    expect(plan.summary[1]).toMatch(/C001 becomes C-[a-z0-9]{4}-003/);
    expect(filesIn(path.join(inner, 'palimtex'))).toEqual(store);

    const result = await data<{
      consolidatedDirs: string[];
      merged: Array<{ setAside: string; numbers: Array<{ was: string; now: string }> }>;
      summary: string[];
    }>(root, 'consolidate');
    expect(result.consolidatedDirs).toEqual([INNER]);
    expect(result.summary.at(-1)).toBe(
      `The old folder was not deleted. It is in ${result.merged[0]!.setAside}/.`,
    );
    expect(filesIn(path.join(root, result.merged[0]!.setAside, 'palimtex'))).toEqual(store);
    const now = Object.fromEntries(result.merged[0]!.numbers.map((n) => [n.was, n.now]));

    const comments = await data<{ comments: Listed[] } | Listed[]>(
      root,
      ...['comments', 'list', '--all'],
    );
    const listed = Array.isArray(comments) ? comments : comments.comments;
    expect(listed.map(({ body }) => body).sort()).toEqual([
      'About the paper at the top.',
      'Say what kind of writing.',
      'The second one at the top.',
    ]);
    expect(listed.find(({ body }) => body.startsWith('Say'))).toMatchObject({
      commentId: now.C001,
      mergedFrom: { folder: INNER, id: 'C001' },
      author: { name: 'mira' },
      status: 'proposed',
      replies: [{ body: 'Prose, mostly.' }],
      linkedRevisionIds: ['REV-001'],
      anchor: { current: { relPath: `${INNER}/${INTRO}` } },
    });

    // The old number, with its folder, names it in any command; alone it is taken for this
    // project's own, and the answer says so.
    const old = await data<object>(root, 'comments', 'get', `${INNER}:C001`);
    expect(old).toMatchObject({ body: 'Say what kind of writing.' });
    expect(old).not.toHaveProperty('numberNotes');
    expect(await data(root, 'comments', 'get', 'C001')).toMatchObject({
      body: 'About the paper at the top.',
      numberNotes: [
        `C001 was taken for the comment “About the paper at the top.” (write .:C001). It can also mean the comment “Say what kind of writing.” of papers/harbour/, ${now.C001} since papers/harbour/ was merged (write papers/harbour:C001).`,
      ],
    });
    const pairs = await data<{ folders: Array<{ numbers: object[] }> }>(
      root,
      ...['consolidate', '--numbers'],
    );
    expect(pairs.folders[0]!.numbers).toEqual(result.merged[0]!.numbers);
    expect(await data(root, 'status')).toMatchObject({
      chainValid: true,
      mergedFolders: [{ folder: INNER, setAside: result.merged[0]!.setAside }],
      counts: { commentsTotal: 3, revisionsPending: 1 },
      layout: expect.not.objectContaining({ error: expect.anything() }),
    });

    // Its versions, its checkpoint and its PDF, which still leads back to the text.
    const after = await data<{ documents: Array<{ rootTex: string }> }>(root, 'versions', 'list');
    const document = after.documents.find(({ rootTex }) => rootTex === `${INNER}/main.tex`);
    expect(document).toMatchObject({
      dailyVersions: versions.documents[0]!.dailyVersions.map((day) => ({
        snapshotId: (day as { snapshotId: string }).snapshotId,
        available: true,
        mergedFrom: INNER,
      })),
      builds: [{ available: true }],
      checkpoints: [{ name: 'Sent to the harbour office', pdf: 'ready', available: true }],
    });
    const info = await data<{
      artifactAvailability: string;
      matchesCurrentSource: boolean;
      build: { artifacts: { pdfRelPath: string } };
    }>(root, 'pdf', 'info', now[buildId] ?? buildId);
    expect(info).toMatchObject({ artifactAvailability: 'available', matchesCurrentSource: true });
    const pdfPath = path.join(root, info.build.artifacts.pdfRelPath);
    expect(sha256(fs.readFileSync(pdfPath))).toBe(pdf);
    const text = fs.readFileSync(path.join(inner, INTRO), 'utf8');
    const from = text.indexOf('Collaborative');
    const target = resolveSourceOffsetsToPdfBoxes({
      projectRoot: root,
      compileRoot: inner,
      pdfPath,
      relPath: `${INNER}/${INTRO}`,
      offset: from,
    });
    const [box] = target!.rects;
    const place = locatePdfPointInSource({
      projectRoot: root,
      compileRoot: inner,
      pdfPath,
      page: target!.page,
      x: box!.x + 5,
      y: box!.y + 2,
    });
    expect(place).toMatchObject({ relPath: `${INNER}/${INTRO}` });

    // The suggestion can be accepted, on the file of its paper.
    await data(
      root,
      ...['revisions', 'accept', `${INNER}:REV-001`, '--human-confirm', '--author', 'mira'],
    );
    expect(fs.readFileSync(path.join(inner, INTRO), 'utf8')).toContain('Writing papers together');
    expect(fs.readFileSync(path.join(root, INTRO), 'utf8')).toBe(text);

    const again = filesIn(root);
    expect(await data(root, 'consolidate')).toMatchObject({ consolidatedDirs: [], merged: [] });
    expect(filesIn(root)).toEqual(again);
  });

  it('says why it cannot be merged, with a failure, and changes nothing', async () => {
    const { root, inner } = twoPapers();
    await data(inner, 'init', '--root', 'main.tex');
    await comment(inner, 'Say what kind of writing.');
    asMadeBy01(inner, 'single');
    await data(root, 'init', '--root', 'main.tex');
    const history = path.join(inner, 'palimtex', 'history', 'events.jsonl');
    fs.truncateSync(history, fs.statSync(history).size - 30);
    const before = filesIn(root);

    const { status, json } = await palimtex(root, 'consolidate');
    expect(status).toBe(2);
    expect(json.error).toEqual({
      code: 'INNER_FOLDER_NOT_MERGED',
      message:
        'papers/harbour/palimtex/ cannot be merged into this project: the history of papers/harbour/palimtex/ ends in the middle of an entry; it may still be arriving, or was cut off. Nothing was changed.',
      exitCode: 2,
    });
    expect(filesIn(root)).toEqual(before);
    // Tidying goes on without it, and says so.
    expect(await data(root, 'layout', 'apply')).toMatchObject({
      mergedFolders: [],
      innerFoldersLeft: [{ folder: INNER }],
    });
    expect(filesIn(inner)).toEqual(
      Object.fromEntries(
        Object.entries(before)
          .filter(([file]) => file.startsWith(`${INNER}/`))
          .map(([file, hash]) => [file.slice(INNER.length + 1), hash]),
      ),
    );
  });

  it('a copy of the project that somebody went on in is named by status and layout check', async () => {
    const { root, inner } = twoPapers('from Mira');
    await data(root, 'init', '--root', 'main.tex');
    await comment(root, 'Before the copy.');
    const away = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-'))));
    tempDirs.push(away);
    fs.cpSync(root, path.join(away, 'copy'), { recursive: true });
    await comment(path.join(away, 'copy'), 'Added in the copy.');
    await comment(path.join(away, 'copy'), 'And another.');
    fs.cpSync(path.join(away, 'copy', 'palimtex'), path.join(inner, 'palimtex'), {
      recursive: true,
    });
    const innerFoldersLeft = [
      {
        folder: 'from Mira',
        reason:
          'it is a copy of this project. 2 entries were added in it (comments, replies, decisions and the like) that this project does not have. To read them, copy from Mira/ to a place outside this project and open it there',
      },
    ];
    expect(await data(root, 'layout', 'check')).toMatchObject({ innerFoldersLeft });
    expect(await data(root, 'status')).toMatchObject({ layout: { innerFoldersLeft } });
    const { json } = await palimtex(root, 'consolidate');
    expect(json.error).toMatchObject({
      code: 'INNER_FOLDER_NOT_MERGED',
      message: `from Mira/palimtex/ cannot be merged into this project: ${innerFoldersLeft[0]!.reason}. Nothing was changed.`,
    });
  });

  it('layout apply, which the person asks for, merges it too', async () => {
    const { root, inner } = twoPapers();
    await data(inner, 'init', '--root', 'main.tex');
    await comment(inner, 'Say what kind of writing.');
    asMadeBy01(inner, 'single');
    await data(root, 'init', '--root', 'main.tex');
    const check = await data<{ changes: Array<{ kind: string; detail: string }> }>(
      root,
      ...['layout', 'check'],
    );
    expect(check.changes).toMatchObject([
      { kind: 'store-merged', detail: expect.stringContaining('with 1 comment') },
    ]);
    expect(await data(root, 'layout', 'apply')).toMatchObject({
      matches: true,
      mergedFolders: [{ folder: INNER, counts: { comments: 1 } }],
    });
    expect(await data(root, 'comments', 'get', 'C001')).toMatchObject({
      body: 'Say what kind of writing.',
      mergedFrom: { folder: INNER, id: 'C001' },
    });
  });

  describe('after a clock that was a day ahead for the last entries before it', () => {
    const DAY = 24 * 60;
    const CLOCK = `data:text/javascript,${encodeURIComponent(
      `const Real = Date;
      const now = () => Real.now() + Number(process.env.CLOCK_OFF) * 60_000;
      globalThis.Date = class extends Real {
        constructor(...given) { super(...(given.length > 0 ? given : [now()])); }
        static now() { return now(); }
      };`,
    )}`;
    /** A command on a computer whose clock says `minutes` more than now. */
    const at = async (minutes: number, dir: string, ...args: string[]) => {
      const command = ['--import', CLOCK, CLI_BIN, '--project', dir, ...args];
      const { json } = await run(command, { CLOCK_OFF: String(minutes) });
      if (!json.ok) throw new Error(`${args.join(' ')}: ${JSON.stringify(json.error)}`);
      return json.data;
    };
    const add = ['comments', 'add', '--file', 'main.tex', '--line', '5', '--author', 'mira'];
    const statusOf = async (dir: string, commentId: string) =>
      ((await data(dir, 'comments', 'get', commentId)) as Listed).status;

    it('an accept and a resolve of what came with the inner folder are shown', async () => {
      const { root, inner } = twoPapers();
      const conclusion = path.join(inner, 'sections', 'conclusion.tex');
      const [before, after] = ['We thank the harbour office.', 'We thank everybody there.'];
      fs.appendFileSync(conclusion, `\n${before}\n`);
      const text = fs.readFileSync(conclusion, 'utf8');
      const proposal = path.join(root, 'thanks.json');
      const op = { relPath: 'sections/conclusion.tex', expectedOriginal: before };
      fs.writeFileSync(
        proposal,
        JSON.stringify({ revisions: [{ sourceOps: [{ ...op, replacement: after }] }] }),
      );
      await at(-60, inner, 'init');
      await at(-59, inner, 'revisions', 'propose', '--file', proposal);
      const asked = (await at(-58, inner, ...add, '--body', 'Is this the title?')) as Listed;
      await at(-57, inner, 'comments', 'resolve', asked.commentId);
      // Found in the text already, taken out again, and the comment reopened: a day ahead.
      fs.writeFileSync(conclusion, text.replace(before, after));
      await at(DAY - 50, inner, 'status');
      fs.writeFileSync(conclusion, text);
      await at(DAY - 49, inner, 'status');
      await at(DAY - 48, inner, 'comments', 'reopen', asked.commentId);
      asMadeBy01(inner, 'single');
      await at(-30, root, 'init');
      await at(-29, root, ...add, '--body', 'Top');
      asMadeBy01(root, 'single');
      await at(-20, root, 'consolidate');
      const { comments, revisions } = readCurrentState(root);
      const comment = [...comments.values()].find(({ mergedFrom }) => mergedFrom)!.commentId;
      const [suggestion] = revisions.keys();
      await at(0, root, 'revisions', 'accept', suggestion!, '--human-confirm');
      await at(1, root, 'comments', 'resolve', comment);
      expect(fs.readFileSync(conclusion, 'utf8')).toBe(text.replace(before, after));
      expect(readCurrentState(root).revisions.get(suggestion!)!.status).toBe('accepted');
      expect(await statusOf(root, comment)).toBe('resolved');
    });

    it('so is a resolve of the project’s own comment', async () => {
      const { root, inner } = twoPapers();
      await at(-60, inner, 'init');
      await at(-59, inner, ...add, '--body', 'Inner');
      asMadeBy01(inner, 'single');
      await at(-58, root, 'init');
      const { commentId } = (await at(-57, root, ...add, '--body', 'Top')) as Listed;
      await at(DAY - 56, root, 'comments', 'resolve', commentId);
      await at(DAY - 55, root, 'comments', 'reopen', commentId);
      asMadeBy01(root, 'single');
      await at(-20, root, 'consolidate');
      expect(await statusOf(root, '.:C001')).toBe('reopened');
      await at(0, root, 'comments', 'resolve', '.:C001');
      expect(await statusOf(root, '.:C001')).toBe('resolved');
    });
  });

  /**
   * Both papers with one of each thing of their own (a comment, a round, a PDF …), as 0.1 numbered
   * them, merged.
   */
  async function mergedPapers(folder = INNER) {
    const { root, inner } = twoPapers(folder);
    // One after the other: a command in the inner folder is the outer project's once there is one.
    for (const [dir, whose] of [
      [inner, 'harbour'],
      [root, 'top'],
    ] as const) {
      initProject(dir, { rootTex: 'main.tex' });
      await data(dir, 'round', 'start', '--name', `Round of the ${whose} paper`);
      await comment(dir, `About the ${whose} paper.`);
      asMadeBy01(dir, 'single');
      const file = path.join(root, `${whose}.json`);
      const { proposal } = suggesting(`For the ${whose} paper`, whose);
      fs.writeFileSync(file, JSON.stringify(proposal));
      await data(dir, 'revisions', 'propose', '--file', file, '--author', 'claude');
      await data(dir, 'checkpoint', 'add', `The ${whose} paper as sent`);
      await keepFileText(
        dir,
        { kind: 'system', name: 'palimtex' },
        {
          file: path.join(dir, INTRO),
          data: Buffer.from(`Another text of the ${whose} paper.\n`),
          name: `introduction.tex of the ${whose} paper, kept`,
        },
      );
      publishStandIn(dir, whose);
      startSession(dir, { kind: 'agent', name: 'claude' }, { name: `${whose}-paper` });
      requestAgent(dir, { kind: 'human', name: 'mira' }, { items: [{ commentId: 'C001' }] });
      asMadeBy01(dir, 'single');
    }
    // Written before the merge, about the harbour paper's comment and suggestion.
    const { proposal } = suggesting('Written before the merge', 'later', 'Across all');
    const saved = path.join(root, 'saved.json');
    const { numbers } = (
      await data<{ merged: Array<{ numbers: Array<{ was: string; now: string }> }> }>(
        root,
        'consolidate',
      )
    ).merged[0]!;
    const now = Object.fromEntries(numbers.map((change) => [change.was, change.now]));
    return { root, inner, now, proposal, saved };
  }

  function suggesting(explanation: string, replacement: string, original = 'Collaborative') {
    const revision = {
      ...{ explanation, commentIds: ['C001'] },
      sourceOps: [{ relPath: INTRO, expectedOriginal: original, replacement }],
    };
    return { proposal: { revisions: [revision] } };
  }

  function publishStandIn(dir: string, whose: string): void {
    const snapshot = captureSourceSnapshot(dir, { rootTex: 'main.tex' });
    const pdfPath = path.join(dir, `${whose}-stand-in.pdf`);
    fs.writeFileSync(pdfPath, `%PDF-1.4\n${whose}\n%%EOF\n`);
    const at = '2026-11-28T10:00:00.000Z';
    publishPdfBuild(
      dir,
      { kind: 'system', name: 'cli-test' },
      {
        ...{ rootTex: 'main.tex', buildType: 'canonical', compiledAt: at, publishedAt: at },
        sourceSnapshotId: snapshot.manifest.snapshotId,
        sourceStateHash: snapshot.inventory.sourceStateHash,
        pdfPath,
      },
    );
  }

  it('a command that writes refuses a number that can mean two things, and says which', async () => {
    const { root, now } = await mergedPapers();
    const state = () => JSON.stringify([...readEvents(root).events.map((event) => event.hash)]);
    const before = state();
    const pdfs = () => listPdfBuilds(root).map((build) => [build.buildId, build.artifactLifecycle]);
    const pdfsBefore = pdfs();
    const { status, json } = await palimtex(
      root,
      ...['revisions', 'accept', 'REV-001', '--human-confirm'],
    );
    expect([status, json.error]).toMatchObject([
      2,
      {
        code: 'AMBIGUOUS_NUMBER',
        message: `REV-001 can mean two things since a PalimTeX folder was merged into this project: the suggestion “For the top paper” (write .:REV-001) and the suggestion “For the harbour paper” of papers/harbour/, ${now['REV-001']} since papers/harbour/ was merged (write papers/harbour:REV-001). Nothing was done: say which.`,
      },
    ]);
    // Every number that has to be said, at once.
    const several = await palimtex(
      root,
      ...['comments', 'add', '--file', INTRO, '--quote', 'Collaborative', '--body', 'New'],
      ...['--supersedes', '.:C001, C001,CKP-001', '--round', 'R001'],
    );
    expect(several.json.error!.message).toMatch(
      /^R001 can mean two things .*\. C001 can mean .*\. CKP-001 can mean .*\. Nothing was done: say which\.$/,
    );
    expect(state()).toBe(before);

    // Named, each does what was meant.
    await data(root, 'revisions', 'reject', '.:REV-001', '--reason', 'Ours');
    await data(root, 'revisions', 'reject', 'papers/harbour:REV-001', '--reason', 'Theirs');
    await data(root, 'checkpoint', 'delete', 'papers/harbour:CKP-001');
    await data(root, 'pdf', 'archive', 'cleanup', '--force', `${INNER}:BLD-000001`);
    await data(
      root,
      ...['comments', 'add', '--file', INTRO, '--quote', 'Collaborative', '--body', 'New'],
      ...['--supersedes', `.:C001, ${INNER}:C001`],
    );
    const { comments, revisions, checkpoints } = readCurrentState(root);
    expect([revisions.get('REV-001'), revisions.get(now['REV-001']!)]).toMatchObject([
      { explanation: 'For the top paper', decision: { reason: 'Ours' } },
      { explanation: 'For the harbour paper', decision: { reason: 'Theirs' } },
    ]);
    expect(checkpoints.get('CKP-001')!.deletedAt).toBeUndefined();
    expect(checkpoints.get(now['CKP-001']!)!.deletedAt).toBeDefined();
    expect(pdfs()).toEqual(
      pdfsBefore.map(([id, kept]) => [id, id === now['BLD-000001'] ? 'removed' : kept]),
    );
    expect([comments.get('C001')!.status, comments.get(now['C001']!)!.status]).toEqual([
      'superseded',
      'superseded',
    ]);
  });

  /** A command in this process: many of them take a second instead of ten. */
  async function answered(root: string, ...args: string[]): Promise<Envelope> {
    const said: string[] = [];
    const print = vi.spyOn(console, 'log').mockImplementation((line) => void said.push(line));
    const code = process.exitCode;
    try {
      const program = createProgram();
      program.exitOverride();
      await program.parseAsync(['node', 'palimtex', '--project', root, ...args]);
    } finally {
      print.mockRestore();
      process.exitCode = code;
    }
    return JSON.parse(said[0]!) as Envelope;
  }

  // Each command that takes numbers of comments, suggestions and the like, with one of each.
  const READ = [
    ['comments', 'list', '--round', 'R001'],
    ['comments', 'get', 'C001'],
    ['comments', 'thread', 'C001'],
    ['comments', 'pictures', 'C001'],
    ['requests', 'show', 'SEND-001'],
    ['revisions', 'list', '--batch', 'BATCH-001'],
    ['revisions', 'show', 'REV-001'],
    ['batch', 'show', 'BATCH-001'],
    ['session', 'status', 'SES-001'],
    ['history', 'get', 'REV-001'],
    ['context', '--comment', 'C001'],
    ['context', '--round', 'R001'],
    ['verify', '--batch', 'BATCH-001'],
    ['verify', '--round', 'R001'],
    ['pdf', 'info', 'BLD-000001'],
    ['pdf', 'context', 'BLD-000001'],
    ['kept-texts', 'show', 'CKP-002'],
  ];
  const ADD = ['comments', 'add', '--file', INTRO, '--quote', 'Collaborative', '--body', 'New'];
  const WRITE = [
    ['round', 'complete', '--id', 'R001'],
    [...ADD, '--round', 'R001'],
    [...ADD, '--supersedes', 'C001'],
    ['comments', 'reply', 'C001', '--body', 'An answer'],
    ['comments', 'anchor', 'C001', '--candidate', '1'],
    ['comments', 'resolve', 'C001'],
    ['comments', 'reopen', 'C001'],
    ['requests', 'checked', 'SEND-001', '.:REV-001'],
    ['requests', 'checked', '.:SEND-001', 'REV-001'],
    ['requests', 'done', 'SEND-001'],
    ['revisions', 'propose', '--file', 'plain.json', '--round', 'R001'],
    ['revisions', 'propose', '--file', 'plain.json', '--replaces', 'REV-001'],
    ['revisions', 'validate', '--file', 'plain.json', '--round', 'R001'],
    ['revisions', 'validate', '--file', 'plain.json', '--replaces', 'REV-001'],
    ['revisions', 'accept', '.:REV-001', 'REV-001', '--human-confirm'],
    ['revisions', 'reject', 'REV-001'],
    ['revisions', 'restore', 'REV-001'],
    ['revisions', 'close', 'REV-001'],
    ['batch', 'accept', 'BATCH-001', '--human-confirm'],
    ['session', 'capture', 'SES-001'],
    ['session', 'capture', '.:SES-001', '--comment', 'C001'],
    ['session', 'capture', '.:SES-001', '--round', 'R001'],
    ['session', 'capture', '.:SES-001', '--replaces', 'REV-001'],
    ['session', 'discard', 'SES-001'],
    ['render', '--batch', 'BATCH-001'],
    ['render', '--revisions', 'REV-001'],
    ['render', '--from-version', 'CKP-001'],
    ['render', '--against', 'BLD-000001'],
    ['export', '--profile', 'arxiv', '--redline-against', 'BLD-000001'],
    ['checkpoint', 'add', 'As sent', '--from-build', 'BLD-000001'],
    ['checkpoint', 'rename', 'CKP-001', 'As sent'],
    ['checkpoint', 'keep', 'CKP-001'],
    ['checkpoint', 'delete', 'CKP-001'],
    ['pdf', 'pin', 'BLD-000001'],
    ['pdf', 'unpin', 'BLD-000001'],
    ['pdf', 'import-annotations', 'nobody.pdf', '--round', 'R001'],
    ['pdf', 'archive', 'cleanup', '--force', 'BLD-000001'],
    ['pdf', 'archive', 'put-back', 'BLD-000001'],
    ['kept-texts', 'put-back', 'CKP-002', '--human-confirm'],
  ];

  it('every command that writes refuses such a number, every one that reads says what it took it for', async () => {
    const { root } = await mergedPapers();
    const plain = path.join(root, 'plain.json');
    fs.writeFileSync(plain, JSON.stringify(suggesting('Plainer', 'Joint', 'Across all').proposal));
    const files = () => {
      const { events } = readEvents(root);
      return [events.map((event) => event.hash), fs.readFileSync(path.join(root, INTRO), 'utf8')];
    };
    const before = files();
    for (const command of WRITE) {
      const { ok, error } = await answered(
        root,
        ...command.map((word) => (word === 'plain.json' ? plain : word)),
      );
      expect([command.join(' '), ok, error?.code]).toEqual([
        command.join(' '),
        false,
        'AMBIGUOUS_NUMBER',
      ]);
    }
    expect(files()).toEqual(before);
    for (const command of READ) {
      const { ok, data: answer, error, numberNotes } = await answered(root, ...command);
      const given = command.at(-1)!;
      expect([command.join(' '), ok, error]).toEqual([command.join(' '), true, undefined]);
      const notes = numberNotes ?? (answer as { numberNotes?: string[] }).numberNotes;
      expect(notes).toEqual([
        expect.stringMatching(
          new RegExp(`^${given} was taken for .* \\(write \\.:${given}\\)\\. It can also mean `),
        ),
      ]);
    }
    // A text kept in the inner folder is of its file where that is now.
    const kept = await answered(root, 'kept-texts', 'show', `${INNER}:CKP-002`);
    expect(kept.data).toMatchObject({
      file: `${INNER}/${INTRO}`,
      text: 'Another text of the harbour paper.\n',
    });
    // An answer that is a refusal for another reason says it too.
    const { error, numberNotes } = await answered(
      root,
      ...['verify', '--batch', 'BATCH-001', '--engine', 'word'],
    );
    expect(error!.code).not.toBe('AMBIGUOUS_NUMBER');
    expect(numberNotes).toEqual([expect.stringContaining('BATCH-001 was taken for')]);
  });

  it('no command that takes a number is missing from the two lists above', () => {
    const takesNumbers: string[] = [];
    const numbers = /^(ids?|buildIds?|roundId|revisionId|dayOrId|earlier)$/;
    const placeholder = (flags: string) => /<([\w-]+)(?:\.\.\.)?>/.exec(flags)?.[1] ?? '';
    const walk = (command: Command, names: string[]) => {
      for (const each of command.commands) walk(each, [...names, each.name()]);
      const args = command.registeredArguments.map((argument) => argument.name());
      const options = command.options
        .filter((option) => numbers.test(placeholder(option.flags)))
        .map((option) => option.long!);
      const name = names.join(' ');
      if (args.some((arg) => numbers.test(arg))) takesNumbers.push(name);
      takesNumbers.push(...options.map((option) => `${name} ${option}`));
    };
    walk(createProgram(), []);
    const listed = [...READ, ...WRITE].map((command) => command.join(' '));
    const missing = takesNumbers.filter((name) => {
      const [, command, option] = /^(.*?)(?: (--.*))?$/.exec(name)!;
      return !listed.some(
        (line) => line.startsWith(`${command} `) && (!option || line.includes(` ${option} `)),
      );
    });
    expect(missing).toEqual([
      'history search --section', // A heading of the paper.
      ...['--reply', '--edit', '--resolve', '--reopen', '--delete'].map(
        (option) => `pdf notes ${option}`, // Notes in a PDF have their own.
      ),
    ]);
  });

  it('a proposal file from before the merge: a number alone is refused, one with its folder is found', async () => {
    const { root, now, proposal, saved } = await mergedPapers();
    const propose = async (commentId: string, cited: string) => {
      Object.assign(proposal.revisions[0]!, { commentIds: [commentId], citedHistoryIds: [cited] });
      fs.writeFileSync(saved, JSON.stringify(proposal));
      const check = await palimtex(root, 'revisions', 'validate', '--file', saved);
      const { json } = await palimtex(root, 'revisions', 'propose', '--file', saved);
      expect(check.json.ok).toBe(json.ok);
      return json;
    };
    expect((await propose('C001', '.:R001:C001')).error).toMatchObject({
      code: 'AMBIGUOUS_NUMBER',
      message: expect.stringMatching(
        /^C001 can mean two things .*“About the top paper\.” \(write \.:C001\) and /,
      ),
    });
    expect((await propose('.:C001', 'R001:C001')).error).toMatchObject({
      code: 'AMBIGUOUS_NUMBER',
      message: expect.stringMatching(
        /^R001:C001 can mean two things .*“About the top paper\.” \(write \.:R001:C001\) and .* \(write papers\/harbour:R001:C001\)\. Nothing/,
      ),
    });
    const recorded = async (commentId: string, cited: string) => {
      const answer = await propose(commentId, cited);
      const { revisions } = answer.data as { revisions: Array<Record<string, unknown>> };
      // Its place is free for the same proposal again (KF D131).
      await data(root, 'revisions', 'reject', String(revisions[0]!.revisionId));
      expect(answer.data).not.toHaveProperty('numberNotes');
      return [revisions[0]!.commentIds, revisions[0]!.citedHistoryIds];
    };
    expect(await recorded(`${INNER}:C001`, `${INNER}:R001:C001`)).toEqual([
      [now.C001],
      [`${now.R001}:${now.C001}`],
    ]);
    expect(await recorded('.:C001', '.:R001:C001')).toEqual([['C001'], ['R001:C001']]);
  });

  it('a folder with a comma in its name can be written before a number', async () => {
    const folder = 'papers/Harbour, 2026';
    const { root, now } = await mergedPapers(folder);
    await data(root, 'revisions', 'reject', `${folder}:REV-001`, '--reason', 'Theirs');
    await data(
      root,
      ...['comments', 'add', '--file', INTRO, '--quote', 'Collaborative', '--body', 'New'],
      ...['--supersedes', `.:C001,${folder}:C001`],
    );
    const { comments, revisions } = readCurrentState(root);
    expect(revisions.get(now['REV-001']!)!.decision).toMatchObject({ reason: 'Theirs' });
    expect(revisions.get('REV-001')!.status).toBe('pending');
    expect(['C001', now['C001']!].map((id) => comments.get(id)!.status)).toEqual([
      'superseded',
      'superseded',
    ]);
  });

  it('agents may not decide afterwards when either folder said so, and the answer says it', async () => {
    const { root, inner } = twoPapers();
    initProject(inner, { rootTex: 'main.tex' });
    updateReviewSettings(inner, { delegatedDecisions: 'off' });
    initProject(root, { rootTex: 'main.tex' });
    const file = path.join(root, 'proposal.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        revisions: [{ ...suggesting('Plainer', 'Joint').proposal.revisions[0], commentIds: [] }],
      }),
    );
    await data(root, 'revisions', 'propose', '--file', file);
    const { summary } = await data<{ summary: string[] }>(root, 'consolidate');
    expect(summary).toContain(
      'Agents may not accept or reject in this project any more, as it was set for papers/harbour/.',
    );
    const text = fs.readFileSync(path.join(root, INTRO), 'utf8');
    const accept = await palimtex(
      root,
      ...['revisions', 'accept', full(root, 'REV-001'), '--actor-kind', 'agent'],
      ...['--author', 'claude'],
      ...['--on-behalf-of', 'mira', '--instruction', 'accept it'],
    );
    expect(accept.json.error?.code).toBe('DELEGATED_DECISIONS_OFF');
    expect(fs.readFileSync(path.join(root, INTRO), 'utf8')).toBe(text);
  });
});
