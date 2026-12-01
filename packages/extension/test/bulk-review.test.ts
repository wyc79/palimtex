import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  createComment,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
} from '@palimtex/core';
import { runBulkReview } from '../src/bulk-review.js';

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
