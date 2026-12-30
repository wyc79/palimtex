import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  ReviewError,
  checkRevisionsAgainstDisk,
  createComment,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  stageAsset,
} from '@palimtex/core';
import { asShown } from '../src/shown.js';
import { runBulkReview } from '../src/bulk-review.js';

/** What takes long with a paper's text: how often it is hashed, and gone through with suggestions. */
const work = vi.hoisted(() => ({ hashed: [] as number[], trials: 0 }));
vi.mock('../../core/src/util/sha256-pure.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/src/util/sha256-pure.js')>();
  return {
    ...actual,
    sha256Pure: (text: string) => {
      work.hashed.push(text.length);
      return actual.sha256Pure(text);
    },
  };
});
vi.mock('../../core/src/pdf/proposed-changes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/src/pdf/proposed-changes.js')>();
  return {
    ...actual,
    applyRevisionOps: (...args: Parameters<typeof actual.applyRevisionOps>) => {
      work.trials += 1;
      return actual.applyRevisionOps(...args);
    },
  };
});

const ACTOR: EventActor = { kind: 'human', name: 'tester' };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeProject(): { root: string; text: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-bulk-'));
  tempDirs.push(root);
  const text =
    '\\documentclass{article}\n\\begin{document}\nAlpha beta. Gamma delta.\n\\end{document}\n';
  fs.writeFileSync(path.join(root, 'main.tex'), text);
  initProject(root, { rootTex: 'main.tex' });
  return { root, text };
}

function suggest(root: string, text: string, word: string, replacement: string): string {
  const at = text.indexOf(word);
  const { revisions } = proposeRevisions(root, ACTOR, {
    batchName: word,
    origin: 'manual_suggesting',
    revisions: [
      {
        sourceOps: [makeOp(text, 'main.tex', at, at + word.length, replacement, 'replace')],
        explanation: word,
      },
    ],
  });
  return revisions[0]!.revisionId;
}

function comment(root: string, text: string, word: string): string {
  const at = text.indexOf(word);
  return createComment(root, ACTOR, {
    body: `About ${word}`,
    anchor: { relPath: 'main.tex', from: at, to: at + word.length },
  }).commentId;
}

describe('bulk review actions (#15)', () => {
  it('resolves every listed open comment without asking', async () => {
    const { root, text } = makeProject();
    const ids = [comment(root, text, 'Alpha'), comment(root, text, 'Gamma')];
    const asked: string[] = [];
    const done = await runBulkReview(root, ACTOR, { action: 'resolveComments', ids }, async (m) => {
      asked.push(m);
      return true;
    });
    expect(done).toBe(2);
    expect(asked).toEqual([]);
    const comments = readCurrentState(root).comments;
    expect(ids.map((id) => comments.get(id)!.status)).toEqual(['resolved', 'resolved']);
  });

  it('deletes listed comments only after confirmation', async () => {
    const { root, text } = makeProject();
    const ids = [comment(root, text, 'Alpha'), comment(root, text, 'Gamma')];
    expect(
      await runBulkReview(root, ACTOR, { action: 'deleteComments', ids }, async () => false),
    ).toBe(0);
    expect(readCurrentState(root).comments.get(ids[0]!)!.status).toBe('open');
    const asked: string[] = [];
    expect(
      await runBulkReview(root, ACTOR, { action: 'deleteComments', ids }, async (m) => {
        asked.push(m);
        return true;
      }),
    ).toBe(2);
    expect(asked[0]).toMatch(/Delete 2 comments/);
    expect(readCurrentState(root).comments.get(ids[1]!)!.status).toBe('deleted');
  });

  it('accepts or rejects every listed pending suggestion after confirmation', async () => {
    const { root, text } = makeProject();
    const first = suggest(root, text, 'Alpha', 'Omega');
    const second = suggest(root, text, 'Gamma', 'Sigma');
    const asked: string[] = [];
    const yes = async (message: string, detail: string) => {
      asked.push(`${message} ${detail}`);
      return true;
    };
    expect(
      await runBulkReview(root, ACTOR, { action: 'acceptSuggestions', ids: [first] }, yes),
    ).toBe(1);
    expect(asked[0]).toMatch(/Accept 1 suggestion\b.*\.tex/);
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('Omega beta.');

    // Already-accepted IDs are skipped; only the pending one is rejected.
    expect(
      await runBulkReview(root, ACTOR, { action: 'rejectSuggestions', ids: [first, second] }, yes),
    ).toBe(1);
    expect(asked[1]).toMatch(/Reject 1 suggestion\b/);
    const revisions = readCurrentState(root).revisions;
    expect([revisions.get(first)!.status, revisions.get(second)!.status]).toEqual([
      'accepted',
      'rejected',
    ]);
    expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('Gamma delta.');
  });

  it('KF-D202 v17: Accept all and Reject all take a sentence that was moved as one suggestion', async () => {
    for (const action of ['acceptSuggestions', 'rejectSuggestions'] as const) {
      const { root, text } = makeProject();
      const [from, to] = [text.indexOf('Alpha beta. '), text.indexOf('delta.') + 'delta.'.length];
      const sourceOps = [
        makeOp(text, 'main.tex', from, from + 'Alpha beta. '.length, '', 'delete'),
        makeOp(text, 'main.tex', to, to, ' Alpha beta.', 'insert'),
      ];
      const { revisions } = proposeRevisions(root, ACTOR, {
        batchName: 'Moved',
        origin: 'manual_suggesting',
        revisions: [{ sourceOps, explanation: 'Suggested move in main.tex' }],
      });
      const asked: string[] = [];
      const yes = async (message: string) => asked.push(message) > 0;
      const ids = revisions.map((rev) => rev.revisionId);
      expect(await runBulkReview(root, ACTOR, { action, ids }, yes)).toBe(1);
      expect(asked[0]).toMatch(/ 1 suggestion\b/);
      expect(fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toBe(
        action === 'rejectSuggestions'
          ? text
          : text.replace('Alpha beta. Gamma delta.', 'Gamma delta. Alpha beta.'),
      );
    }
  });

  it('does nothing and asks nothing when no listed item applies', async () => {
    const { root } = makeProject();
    let asked = false;
    expect(
      await runBulkReview(
        root,
        ACTOR,
        { action: 'acceptSuggestions', ids: ['REV-404'] },
        async () => {
          asked = true;
          return true;
        },
      ),
    ).toBe(0);
    expect(asked).toBe(false);
  });
});

describe('KF-D163 Accept all with many suggestions', () => {
  const lines = Array.from({ length: 120 }, (_, i) => `The clock number ${i} was slow that day.`);
  const TEXT = `\\documentclass{article}\n\\begin{document}\n${lines.join('\n')}\n\\end{document}\n`;
  /** The suggestions of somebody, each on a line: its first words, or more of them. */
  const suggestAll = (root: string, name: string, on: number[], words: string, instead: string) =>
    proposeRevisions(
      root,
      { kind: 'agent', name },
      {
        revisions: on.map((i) => {
          const at = TEXT.indexOf(lines[i]!);
          const op = makeOp(TEXT, 'main.tex', at, at + words.length, instead, 'replace');
          return { sourceOps: [op], explanation: name };
        }),
      },
    ).revisions.map(({ revisionId }) => revisionId);
  const paper = () => {
    const { root } = makeProject();
    fs.writeFileSync(path.join(root, 'main.tex'), TEXT);
    return root;
  };
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);
  /** What was done with the whole text until the question, and until the end. */
  const accept = async (root: string, ids: string[]) => {
    const whole = () => work.hashed.filter((length) => length > TEXT.length / 2).length;
    [work.hashed, work.trials] = [[], 0];
    const before = { hashed: 0, trials: 0, says: '' };
    const n = await runBulkReview(
      root,
      ACTOR,
      { action: 'acceptSuggestions', ids },
      async (message, detail) => {
        Object.assign(before, {
          hashed: whole(),
          trials: work.trials,
          says: `${message} ${detail}`,
        });
        return true;
      },
    );
    return { ...before, n, hashedInAll: whole() };
  };

  it('v11: hashes the text no more often than once for each, though two are on the same words', async () => {
    const root = paper();
    const ids = suggestAll(root, 'one', upTo(100), 'The clock', 'A clock with a longer name');
    const [other] = suggestAll(root, 'two', [40], 'The clock number', 'Clock');
    const done = await accept(root, [...ids, other!]);
    expect(done.says).toContain('Accept 99 suggestions?');
    expect(done.says).toContain(
      `2 suggestions change the same words and are skipped: ${asShown(root, ids[40]!)} and ${asShown(root, other!)}. Choose`,
    );
    expect(done.n).toBe(99);
    // Once for the file as it is, whatever is tried.
    expect(done.hashed).toBeLessThan(5);
    expect(done.hashedInAll).toBeLessThan(2 * 100);
  });

  it('v12: goes through the text a dozen times and not more, however many are on the same words', async () => {
    const root = paper();
    const ids = suggestAll(root, 'one', upTo(100), 'The clock', 'A clock with a longer name');
    const others = suggestAll(root, 'two', upTo(60), 'The clock number', 'Clock');
    const done = await accept(root, [...ids, ...others]);
    expect(done.trials).toBeLessThan(20);
    expect(done.says).toContain('Accept 40 suggestions?');
    expect(done.says).toContain(
      '120 suggestions change the same words and are skipped. Choose between them on their cards.',
    );
    const { revisions } = readCurrentState(root);
    const accepted = [...ids, ...others].filter((id) => revisions.get(id)!.status === 'accepted');
    expect(accepted).toEqual(ids.slice(60));
  });
});

describe('KF-D163 Accept all does what its question says', () => {
  /** More of them for a larger run, as in core's `cleanup-sweep.test.ts`. */
  const MIXES = Number(process.env.PALIMTEX_SWEEP ?? 40);
  const PART = 'part.tex';
  /** The same file as {@link PART}, under another name. */
  const LINKED = 'linked.tex';
  const PICTURES = ['a.png', 'b.png'];
  const lineOf = (i: number) => `The clock number ${i} was slow that day.`;
  const TEXT = `\\documentclass{article}\n\\begin{document}\n${Array.from({ length: 5 }, (_, i) => lineOf(i)).join('\n')}\n\\input{part}\n\\end{document}\n`;
  const PART_TEXT = `${Array.from({ length: 5 }, (_, i) => lineOf(i + 5)).join('\n')}\n`;

  const suggestion = fc.record({
    file: fc.constantFrom('main.tex', PART, LINKED, ...PICTURES),
    line: fc.nat(4),
    words: fc.constantFrom('A clock', 'The one clock that everybody looked at'),
    by: fc.constantFrom('one', 'two'),
    group: fc.constantFrom(undefined, undefined, 'g', 'h'),
    isOld: fc.boolean(),
  });
  const mix = fc.record({
    suggestions: fc.array(suggestion, { minLength: 2, maxLength: 9 }),
    redrawn: fc.subarray(PICTURES),
    edited: fc.option(fc.nat(9), { freq: 3 }),
    locked: fc.subarray(['main.tex', PART, ...PICTURES], { maxLength: 1 }),
  });
  const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  const write = (root: string, file: string, text: string) =>
    fs.writeFileSync(path.join(root, file), text);
  const everything = (root: string) =>
    Object.fromEntries(
      (fs.readdirSync(root, { recursive: true }) as string[])
        .filter((name) => fs.statSync(path.join(root, name)).isFile())
        .map((name) => [name, fs.readFileSync(path.join(root, name)).toString('base64')]),
    );

  it(
    'v19: in random mixes of text, pictures, groups, locked files and links; and answered No, nothing',
    async () => {
      let [asked, leftOut, withFiles] = [0, 0, 0];
      await fc.assert(
        fc.asyncProperty(mix, async ({ suggestions, redrawn, edited, locked }) => {
          // Nothing in it waits for anything: the worker is let answer in between.
          await new Promise((resolve) => setImmediate(resolve));
          const { root } = makeProject();
          write(root, 'main.tex', TEXT);
          write(root, PART, PART_TEXT);
          fs.symlinkSync(PART, path.join(root, LINKED));
          for (const name of PICTURES) write(root, name, `${name} at first`);
          const made = suggestions.flatMap(({ file, line, words, by, group, isOld }, n) => {
            const isPicture = PICTURES.includes(file);
            const change = () => {
              if (isPicture) {
                write(root, 'drawn', `${file} drawn by ${by}, ${n}`);
                const { replacesSha256, ...op } = stageAsset(
                  root,
                  path.join(root, 'drawn'),
                  file,
                  'replace_asset',
                );
                return { assetOps: [{ ...op, ...(isOld ? {} : { replacesSha256 }) }] };
              }
              const text = read(root, file);
              const at = text.indexOf(lineOf(file === 'main.tex' ? line : line + 5));
              return {
                sourceOps: [makeOp(text, file, at, at + 'The clock'.length, words, 'replace')],
              };
            };
            try {
              const { revisions } = proposeRevisions(
                root,
                { kind: 'agent', name: by },
                {
                  revisions: [
                    { ...change(), explanation: `${n}`, ...(group ? { groupId: group } : {}) },
                  ],
                },
              );
              return [{ id: revisions[0]!.revisionId, file, text: `${file} drawn by ${by}, ${n}` }];
            } catch (error) {
              // Its own suggestion on these words waits already (KF D131).
              expect(error).toBeInstanceOf(ReviewError);
              return [];
            }
          });
          fs.rmSync(path.join(root, 'drawn'), { force: true });
          for (const name of redrawn) write(root, name, `${name} by the person`);
          if (edited !== null) {
            const file = edited < 5 ? 'main.tex' : PART;
            write(root, file, read(root, file).replace(lineOf(edited), 'Nobody knows.'));
          }
          const ids = made.map(({ id }) => id);
          // What the files say of the suggestions is written down first, as on any look at them.
          checkRevisionsAgainstDisk(root, {});
          for (const name of locked) fs.chmodSync(path.join(root, name), 0o444);

          const run = async (answer: boolean) => {
            let said = '';
            try {
              const n = await runBulkReview(
                root,
                ACTOR,
                { action: 'acceptSuggestions', ids },
                async (message, detail) => {
                  said = `${message} ${detail}`;
                  return answer;
                },
              );
              return { said, n };
            } catch (error) {
              // The one refusal there is, and without a question.
              expect([said, (error as Error).message]).toEqual([
                '',
                expect.stringMatching(/^Nothing here can be accepted now\. /),
              ]);
              return { said: (error as Error).message, n: 0 };
            }
          };
          const before = everything(root);
          const no = await run(false);
          expect(everything(root)).toEqual(before);
          const { said, n } = await run(true);
          expect(said).toBe(no.said);
          const counted = [...said.matchAll(/(\d+) (?:conflicting )?suggestions?\b/g)].reduce(
            (sum, [, count]) => sum + Number(count),
            0,
          );
          expect(counted).toBe(ids.length);

          const { revisions } = readCurrentState(root);
          const accepted = made.filter(({ id }) => revisions.get(id)!.status === 'accepted');
          expect(accepted).toHaveLength(n);
          for (const name of PICTURES) {
            const drawn = accepted.filter(({ file }) => file === name).map(({ text }) => text);
            const is = redrawn.includes(name) ? `${name} by the person` : `${name} at first`;
            expect(drawn.length > 0 ? drawn : [is]).toContain(read(root, name));
          }
          expect(fs.lstatSync(path.join(root, LINKED)).isSymbolicLink()).toBe(true);
          for (const name of locked) {
            const isIt = (file: string) => (file === LINKED ? PART : file) === name;
            expect(accepted.filter(({ file }) => isIt(file))).toEqual([]);
          }
          asked += said.startsWith('Accept') ? 1 : 0;
          leftOut += counted > n ? 1 : 0;
          withFiles += /skipped, as/.test(said) ? 1 : 0;
        }),
        { numRuns: MIXES },
      );
      // The mixes were of every sort.
      expect(Math.min(asked, leftOut, withFiles)).toBeGreaterThan(5);
    },
    MIXES * 1500,
  );
});
