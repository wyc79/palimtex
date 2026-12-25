import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  captureSourceSnapshot,
  initProject,
  listPdfBuilds,
  locatePdfPointInSource,
  publishPdfBuild,
  readCurrentState,
  readEvents,
  resolveSourceOffsetsToPdfBoxes,
  sha256,
  updateReviewSettings,
} from '@palimtex/core';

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
}

/** One command, awaited: a real build takes seconds. */
function palimtex(dir: string, ...args: string[]) {
  return new Promise<{ status: number; json: Envelope; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, '--project', dir, ...args]);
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
function twoPapers(): { root: string; inner: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-merge-cli-')));
  tempDirs.push(root);
  const inner = path.join(root, ...INNER.split('/'));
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

describe('palimtex consolidate: a PalimTeX folder further down in a project', () => {
  it('merges it with everything in it, a real build included; numbers that change can still be used', async () => {
    const { root, inner } = twoPapers();
    // The paper had PalimTeX by itself first; then the folder around it was set up.
    await data(inner, 'init', '--root', 'main.tex');
    await comment(inner, 'Say what kind of writing.');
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

    await data(root, 'init', '--root', 'main.tex');
    await comment(root, 'About the paper at the top.');
    const theirs = (await comment(root, 'The second one at the top.')).commentId;
    expect(theirs).toBe('C002');

    // No command starts it by itself, and --check changes nothing.
    await data(root, 'status');
    await data(root, 'comments', 'list', '--all');
    const store = filesIn(path.join(inner, 'palimtex'));
    const plan = await data<{ summary: string[] }>(root, 'consolidate', '--check');
    expect(plan.summary[0]).toBe(
      'papers/harbour/ has a PalimTeX folder of its own, with 1 comment, 1 suggestion, 1 checkpoint, 1 text version and 1 PDF.',
    );
    expect(plan.summary[1]).toContain('C001 becomes C-mira-003');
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
        `C001 was taken for the comment “About the paper at the top.”. It can also mean the comment “Say what kind of writing.” of papers/harbour/, ${now.C001} since papers/harbour/ was merged (write papers/harbour:C001).`,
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
    }>(root, 'pdf', 'info', now[build.buildId] ?? build.buildId);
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

  it('layout apply, which the person asks for, merges it too', async () => {
    const { root, inner } = twoPapers();
    await data(inner, 'init', '--root', 'main.tex');
    await comment(inner, 'Say what kind of writing.');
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

  /** Both papers with a comment, a suggestion, a checkpoint and a PDF of their own, merged. */
  async function mergedPapers() {
    const { root, inner } = twoPapers();
    // One after the other: a command in the inner folder is the outer project's once there is one.
    for (const [dir, whose] of [
      [inner, 'harbour'],
      [root, 'top'],
    ] as const) {
      initProject(dir, { rootTex: 'main.tex' });
      await data(dir, 'round', 'start', '--name', `Round of the ${whose} paper`);
      await comment(dir, `About the ${whose} paper.`);
      const file = path.join(root, `${whose}.json`);
      const { proposal } = suggesting(`For the ${whose} paper`, whose);
      fs.writeFileSync(file, JSON.stringify(proposal));
      await data(dir, 'revisions', 'propose', '--file', file, '--author', 'claude');
      await data(dir, 'checkpoint', 'add', `The ${whose} paper as sent`);
      publishStandIn(dir, whose);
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

  it('a command that decides or removes does nothing on a number that can mean two things, and says which', async () => {
    const { root, now } = await mergedPapers();
    const state = () => JSON.stringify([...readEvents(root).events.map((event) => event.hash)]);
    const before = state();
    const pdfs = () => listPdfBuilds(root).map((build) => [build.buildId, build.artifactLifecycle]);
    const pdfsBefore = pdfs();
    const refused = async (...args: string[]) => {
      const { status, json } = await palimtex(root, ...args);
      expect([args[1], status, json.error?.code]).toEqual([args[1], 2, 'AMBIGUOUS_NUMBER']);
      return json.error!.message;
    };
    expect(await refused('revisions', 'accept', 'REV-001', '--human-confirm')).toBe(
      `REV-001 can mean two things since a PalimTeX folder was merged into this project: the suggestion “For the top paper” (write .:REV-001) and the suggestion “For the harbour paper” of papers/harbour/, ${now['REV-001']} since papers/harbour/ was merged (write papers/harbour:REV-001). Nothing was done: say which.`,
    );
    await refused('revisions', 'reject', 'REV-001');
    await refused('revisions', 'close', 'REV-001');
    await refused('batch', 'accept', 'BATCH-001', '--human-confirm');
    await refused('comments', 'resolve', 'C001');
    await refused('checkpoint', 'delete', 'CKP-001');
    await refused('round', 'complete', '--id', 'R001');
    expect(await refused('pdf', 'archive', 'cleanup', '--force', 'BLD-000001')).toContain(
      '(write papers/harbour:BLD-000001)',
    );
    expect(state()).toBe(before);

    // Named, each does what was meant.
    await data(root, 'revisions', 'reject', '.:REV-001', '--reason', 'Ours');
    await data(root, 'revisions', 'reject', 'papers/harbour:REV-001', '--reason', 'Theirs');
    await data(root, 'checkpoint', 'delete', 'papers/harbour:CKP-001');
    await data(root, 'pdf', 'archive', 'cleanup', '--force', `${INNER}:BLD-000001`);
    const { revisions, checkpoints } = readCurrentState(root);
    expect([revisions.get('REV-001'), revisions.get(now['REV-001']!)]).toMatchObject([
      { explanation: 'For the top paper', decision: { reason: 'Ours' } },
      { explanation: 'For the harbour paper', decision: { reason: 'Theirs' } },
    ]);
    expect(checkpoints.get('CKP-001')!.deletedAt).toBeUndefined();
    expect(checkpoints.get(now['CKP-001']!)!.deletedAt).toBeDefined();
    expect(pdfs()).toEqual(
      pdfsBefore.map(([id, kept]) => [id, id === now['BLD-000001'] ? 'removed' : kept]),
    );
  });

  it('a proposal file from before the merge: a number alone is said, one with its folder is found', async () => {
    const { root, now, proposal, saved } = await mergedPapers();
    fs.writeFileSync(saved, JSON.stringify(proposal));
    const alone = await data<{ numberNotes: string[] }>(
      root,
      ...['revisions', 'propose', '--file', saved, '--dry-run'],
    );
    expect(alone.numberNotes).toEqual([
      expect.stringMatching(
        /^C001 was taken for the comment “About the top paper\.”\. It can also/,
      ),
    ]);
    proposal.revisions[0]!.commentIds = [`${INNER}:C001`];
    fs.writeFileSync(saved, JSON.stringify(proposal));
    const named = await data<{ revisions: Array<{ commentIds: string[] }> }>(
      root,
      ...['revisions', 'propose', '--file', saved],
    );
    expect(named.revisions[0]!.commentIds).toEqual([now.C001]);
    expect(named).not.toHaveProperty('numberNotes');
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
      ...['revisions', 'accept', 'REV-001', '--actor-kind', 'agent', '--author', 'claude'],
      ...['--on-behalf-of', 'mira', '--instruction', 'accept it'],
    );
    expect(accept.json.error?.code).toBe('DELEGATED_DECISIONS_OFF');
    expect(fs.readFileSync(path.join(root, INTRO), 'utf8')).toBe(text);
  });
});
