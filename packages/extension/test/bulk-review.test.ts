import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type EventActor,
  createComment,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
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
