/**
 * What a save writes into the history about waiting suggestions and open comments whose place in
 * the file changed and nothing else (KF-D176), and that whoever reads it finds them where whole
 * entries would have put them: this computer, a co-author's, and a version that does not know the
 * short entries.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Comment,
  type PalimtexEvent,
  type ProjectedState,
  type Revision,
  acceptRevisions,
  checkRevisionsAgainstDisk,
  consolidateNestedPalimtex,
  createComment,
  followAnchor,
  initProject,
  makeOp,
  projectState,
  proposeRevisions,
  readCurrentState,
  readEvents,
  recoverIncompleteTransaction,
  resolveComment,
  stateAsFilesAre,
  validateOp,
  verifyChain,
} from '@palimtex/core';
import { atComputer, fileOfTheOther } from './support/history.js';
import { PASTED } from './support/pasted-copies.js';

const ann = { kind: 'human', name: 'Ann' } as const;
const bea = { kind: 'human', name: 'Bea' } as const;
/** Who a save writes as. */
const saving = { kind: 'system', name: 'vscode-extension' } as const;
const FILE = 'body.tex';

const dirs: string[] = [];
function folder(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-moved-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const WORDS = 'kettle lamp river ladder orchard window violin pebble harbor compass'.split(' ');
/** Sentences of which no two are the same. */
const sentences = (count: number): string =>
  Array.from({ length: count }, (_, n) => {
    const word = (at: number) => WORDS[(n * 7 + at * 3 + Math.floor(n / 10)) % WORDS.length];
    return `Point ${n} names the ${word(1)} beside a ${word(2)} and one more ${word(3)}.`;
  }).join('\n\n');
/** Its opening is longer than the text that is kept around a mark. */
const START = `The opening of it, which says at some length where all of this took place.\n\n${sentences(40)}\n\nThe last line.\n`;

interface Paper {
  dir: string;
  file: string;
  read: () => string;
  /** The file saved with this text, and looked at as after every save. */
  save: (text: string) => ReturnType<typeof checkRevisionsAgainstDisk>;
  typeAbove: (words: string) => void;
  suggest: (...changes: Array<[words: string, by: string]>) => string;
  comment: (words: string) => string;
}

function paper(text = START, name = FILE, dir = folder()): Paper {
  const file = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\n\\input{body}\n');
  initProject(dir);
  const read = () => fs.readFileSync(file, 'utf8');
  const save = (now: string) => {
    fs.writeFileSync(file, now);
    return checkRevisionsAgainstDisk(dir, { relPaths: [name], actor: saving });
  };
  return {
    ...{ dir, file, read, save },
    typeAbove: (words) => void save(`${words}${read()}`),
    suggest(...changes) {
      const now = read();
      const sourceOps = changes.map(([words, by]) => {
        const from = now.indexOf(words);
        return makeOp(now, name, from, from + words.length, by, 'replace');
      });
      const input = { revisions: [{ explanation: 'Plainer', sourceOps }] };
      return proposeRevisions(dir, ann, input).revisions[0]!.revisionId;
    },
    comment(words) {
      const from = read().indexOf(words);
      const anchor = { relPath: name, from, to: from + words.length };
      return createComment(dir, ann, { body: 'Is this so?', anchor }).commentId;
    },
  };
}

/** The last words of a paragraph, which its first ones are not among the text kept around. */
const commentedAt = (n: number): string => START.split('\n\n')[n + 2]!.slice(-14);

/** A paper with `each` suggestions and as many comments, all below its opening. */
function markedPaper(each: number): Paper & { revisionIds: string[]; commentIds: string[] } {
  const made = paper();
  const numbers = Array.from({ length: each }, (_, n) => n);
  const revisionIds = numbers.map((n) => made.suggest([`Point ${n} names`, `Item ${n} is`]));
  const commentIds = numbers.map((n) => made.comment(commentedAt(n)));
  return { ...made, revisionIds, commentIds };
}

const historySize = (dir: string): number =>
  readEvents(dir).files.reduce(
    (size, { name }) => size + fs.statSync(path.join(dir, 'palimtex/history', name)).size,
    0,
  );
const entriesSince = (dir: string, before: number): PalimtexEvent[] =>
  readEvents(dir).events.slice(before);
const typesSince = (dir: string, before: number) => entriesSince(dir, before).map((e) => e.type);
const count = (dir: string): number => readEvents(dir).events.length;

const isShort = ({ type }: Pick<PalimtexEvent, 'type'>) => type.endsWith('.moved');
/** The history as a version reads it that does not know the short entries: it leaves them out. */
const asOlder = (dir: string) => {
  const log = readEvents(dir);
  return { ...log, events: log.events.filter((event) => !isShort(event)) };
};

const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
/** Everything a state says of the suggestions and comments, but for when they were changed. */
const marksOf = ({ revisions, comments, anchors }: ProjectedState) =>
  plain({
    revisions: [...revisions.values()].map((rev) => ({ ...rev, updatedAt: '' })),
    comments: [...comments.values()],
    anchors: [...anchors.values()],
  });
/** Where the ones that wait are, and as what. */
const placesOf = ({ revisions, comments }: ProjectedState) => ({
  revisions: [...revisions.values()].map(({ revisionId, status, sourceOps }) => [
    ...[revisionId, status],
    status === 'pending' ? sourceOps.map(({ from, to }) => [from, to]) : [],
  ]),
  comments: [...comments.values()].map(({ commentId, status, anchor: { current } }) => [
    ...[commentId, status, current.status, current.from, current.to],
  ]),
});
/** What a look at the files by an older version finds, and by this one. */
const seenByOlder = (dir: string) => placesOf(stateAsFilesAre(dir, asOlder(dir)).state);
const seenHere = (dir: string) => placesOf(stateAsFilesAre(dir, readEvents(dir)).state);

const wordsOf = ({ read }: Paper, { sourceOps }: Revision) =>
  sourceOps.map(({ from, to }) => read().slice(from, to));
const wordsAt = ({ read }: Paper, { anchor }: Comment) =>
  read().slice(anchor.current.from, anchor.current.to);

describe('KF-D176 what a save writes about marks that only moved', () => {
  it('original: with 30 suggestions and 30 comments below what is typed, a save adds a few KB, not 45', () => {
    const made = markedPaper(30);
    const before = historySize(made.dir);
    for (let n = 0; n < 10; n += 1) made.typeAbove('New words. ');
    expect((historySize(made.dir) - before) / 10).toBeLessThan(3_000);
    const { revisions, comments } = readCurrentState(made.dir);
    made.revisionIds.forEach((id, n) =>
      expect(wordsOf(made, revisions.get(id)!)).toEqual([`Point ${n} names`]),
    );
    made.commentIds.forEach((id, n) =>
      expect(wordsAt(made, comments.get(id)!)).toBe(commentedAt(n)),
    );
    expect(verifyChain(readEvents(made.dir))).toEqual({ ok: true });
  });

  it('v1: one entry for the suggestions and one for the comments; the one typed beside gets its own', () => {
    const made = markedPaper(4);
    const before = count(made.dir);
    const result = made.save(`New. ${START}`);
    expect(typesSince(made.dir, before)).toEqual(['revision.moved', 'comment.moved']);
    expect(result.rebasedRevisionIds).toEqual(made.revisionIds);
    expect(result.followedCommentIds).toEqual(made.commentIds);
    // Right before the second suggestion's words: what stands around them is another text now.
    const next = count(made.dir);
    made.save(made.read().replace('Point 1 names', 'So Point 1 names'));
    const [whole, ...short] = entriesSince(made.dir, next);
    expect(whole).toMatchObject({
      type: 'revision.rebased',
      payload: { revisionId: made.revisionIds[1] },
    });
    expect(short.map(({ payload }) => payload.revisionIds ?? payload.commentIds)).toEqual([
      made.revisionIds.slice(2),
      made.commentIds,
    ]);
    // Nothing for what is above.
    const last = count(made.dir);
    made.save(`${made.read()}Typed below.\n`);
    expect(count(made.dir)).toBe(last);
  });

  it('v2: what is read afterwards is, to the letter, what whole entries say', () => {
    const made = markedPaper(5);
    const two = made.suggest(['Point 7 names', 'Item 7 is'], ['Point 20 names', 'Item 20 is']);
    made.typeAbove('Once. ');
    const texts = [
      `Twice. ${made.read()}`,
      // Between the two places of one suggestion, one of which stays where it was.
      made.read().replace('Point 12', 'Then point 12'),
      made.read().replace('Point 2 names', 'Point 2 surely names'),
      made.read().slice(6),
    ];
    for (const text of texts) {
      fs.writeFileSync(made.file, text);
      const whole = stateAsFilesAre(made.dir, readEvents(made.dir)).state;
      checkRevisionsAgainstDisk(made.dir, { actor: saving });
      expect(marksOf(readCurrentState(made.dir))).toEqual(marksOf(whole));
    }
    expect(wordsOf(made, readCurrentState(made.dir).revisions.get(two)!)).toEqual([
      'Point 7 names',
      'Point 20 names',
    ]);
  });

  it('v3: a version that does not know the entries finds each by its words, after every save', () => {
    const made = markedPaper(5);
    const texts = [
      (text: string) => `One. ${text}`,
      (text: string) => text.replace('Point 2 names', 'Point 2 surely names'),
      (text: string) => `Two. ${text}`,
      (text: string) => text.replace(/^One\. /m, ''),
    ];
    for (const change of texts) {
      made.save(change(made.read()));
      expect(seenByOlder(made.dir)).toEqual(seenHere(made.dir));
    }
  });

  it('v4: a paragraph copied: whose words stand twice then is written whole, once, and nothing else is', () => {
    const made = paper();
    const copied = made.suggest(['Point 3 names', 'Item 3 is']);
    const commented = made.comment('Point 3 names the');
    const alone = made.suggest(['Point 5 names', 'Item 5 is']);
    made.typeAbove('One. ');
    const paragraph = made.read().split('\n\n')[4]!;
    const before = count(made.dir);
    const { updatedAt } = readCurrentState(made.dir).revisions.get(copied)!;
    const result = made.save(
      `${made.read()}\n${START.split('\n\n')[3]!}\n\n${paragraph}\n\n${START.split('\n\n')[5]!}\n`,
    );
    // Nothing moved, so the person is told of nothing.
    expect(result.rebasedRevisionIds).toEqual([]);
    expect(result).not.toHaveProperty('followedCommentIds');
    const written = entriesSince(made.dir, before);
    const about = written.map(({ type, payload }) => [
      type,
      payload.revisionId ?? payload.commentId,
    ]);
    expect(about).toEqual([
      ['revision.rebased', copied],
      ['comment.reanchored', commented],
    ]);
    expect(readCurrentState(made.dir).revisions.get(copied)!.updatedAt).toBe(updatedAt);
    expect(seenByOlder(made.dir)).toEqual(seenHere(made.dir));
    // Further along, the suggestion is on one of two places and nothing says which.
    const next = count(made.dir);
    made.typeAbove('Two. ');
    expect(typesSince(made.dir, next).sort()).toEqual([
      'comment.reanchored',
      'revision.conflicted',
      'revision.moved',
    ]);
    expect(entriesSince(made.dir, next).find(isShort)!.payload.revisionIds).toEqual([alone]);
    expect(seenByOlder(made.dir)).toEqual(seenHere(made.dir));
    expect(seenHere(made.dir).revisions.map(([, status]) => status)).toEqual([
      'conflicting',
      'pending',
    ]);
  });

  it('v5: one whose words are taken out is not taken up again from an older place', () => {
    const made = paper();
    const id = made.suggest(['Point 3 names', 'Item 3 is']);
    made.typeAbove('One. ');
    const before = count(made.dir);
    made.save(made.read().replace('Point 3 names', 'Nobody names'));
    expect(entriesSince(made.dir, before).map(({ type, payload }) => [type, payload.again]))
      // Where it was last, for a version that knows only an older place.
      .toEqual([
        ['revision.rebased', true],
        ['revision.conflicted', undefined],
      ]);
    const placeOf = (state: ProjectedState) => state.revisions.get(id)!.sourceOps[0]!.from;
    const older = projectState(asOlder(made.dir).events);
    expect(placeOf(older)).toBe(placeOf(readCurrentState(made.dir)));
    expect(seenByOlder(made.dir)).toEqual(seenHere(made.dir));
  });

  it('v6: a suggestion that changes two files is where it was in the one that was not saved', () => {
    const made = paper();
    const other = path.join(made.dir, 'intro.tex');
    fs.writeFileSync(other, 'A quiet beginning, and then the noise of it all.\n');
    const intro = fs.readFileSync(other, 'utf8');
    const op = (text: string, relPath: string, words: string, by: string) => {
      const from = text.indexOf(words);
      return makeOp(text, relPath, from, from + words.length, by, 'replace');
    };
    const sourceOps = [
      op(made.read(), FILE, 'Point 4 names', 'Item 4 is'),
      op(intro, 'intro.tex', 'quiet beginning', 'loud beginning'),
    ];
    proposeRevisions(made.dir, ann, { revisions: [{ explanation: 'Both', sourceOps }] });
    const before = count(made.dir);
    fs.writeFileSync(made.file, `One. ${made.read()}`);
    const whole = stateAsFilesAre(made.dir, readEvents(made.dir)).state;
    checkRevisionsAgainstDisk(made.dir, { relPaths: [FILE], actor: saving });
    expect(typesSince(made.dir, before)).toEqual(['revision.moved']);
    expect(marksOf(readCurrentState(made.dir))).toEqual(marksOf(whole));
    expect(seenByOlder(made.dir)).toEqual(seenHere(made.dir));
  });

  it('v7: accepted, recovered and decided on after it, each change is in its place', () => {
    const made = markedPaper(4);
    made.typeAbove('One. ');
    expect(() =>
      acceptRevisions(made.dir, ann, [made.revisionIds[1]!], { failAfterStep: 'sources_applied' }),
    ).toThrow();
    // A look while the accept stands half done, then it is undone.
    checkRevisionsAgainstDisk(made.dir, { actor: { kind: 'system', name: 'palimtex' } });
    expect(recoverIncompleteTransaction(made.dir)).toMatchObject({ recovered: true });
    expect(made.read()).toBe(`One. ${START}`);
    acceptRevisions(made.dir, ann, [made.revisionIds[1]!]);
    made.typeAbove('Two. ');
    acceptRevisions(made.dir, ann, [made.revisionIds[3]!]);
    expect(made.read()).toBe(
      `Two. One. ${START.replace('Point 1 names', 'Item 1 is').replace('Point 3 names', 'Item 3 is')}`,
    );
    resolveComment(made.dir, ann, made.commentIds[0]!);
    made.typeAbove('Three. ');
    const { revisions } = readCurrentState(made.dir);
    for (const n of [0, 2]) {
      expect(wordsOf(made, revisions.get(made.revisionIds[n]!)!)).toEqual([`Point ${n} names`]);
    }
  });

  it('v8: written while a co-author wrote other words of a mark, it is on those that were meant', () => {
    const made = markedPaper(3);
    const theirs = `${folder()}/paper`;
    fs.cpSync(made.dir, theirs, { recursive: true });
    // Bea types beside the second suggestion, and Ann above it, before either has the other's.
    const hers = START.replace('Point 1 names', 'Now Point 1 names');
    atComputer(folder(), () => {
      fs.writeFileSync(path.join(theirs, FILE), hers);
      checkRevisionsAgainstDisk(theirs, { relPaths: [FILE], actor: saving });
      createComment(theirs, bea, { body: 'Mine.', anchor: { relPath: FILE, from: 0, to: 10 } });
    });
    // Ann saves more often, so what she wrote is read last.
    for (const words of ['One. ', 'Two. ', 'Three. ']) made.typeAbove(words);
    const mine = made.read();
    const theirFile = fileOfTheOther(theirs, made.dir);
    fs.copyFileSync(
      theirFile,
      path.join(made.dir, 'palimtex/history/users', path.basename(theirFile)),
    );
    const second = readCurrentState(made.dir).revisions.get(made.revisionIds[1]!)!.sourceOps[0]!;
    expect(validateOp(mine, second)).toEqual({ ok: true, stale: false });
    fs.writeFileSync(made.file, mine.replace('Point 1 names', 'Now Point 1 names'));
    const { state } = stateAsFilesAre(made.dir, readEvents(made.dir));
    made.revisionIds.forEach((id, n) =>
      expect(wordsOf(made, state.revisions.get(id)!)).toEqual([`Point ${n} names`]),
    );
    checkRevisionsAgainstDisk(made.dir, { actor: saving });
    expect(marksOf(readCurrentState(made.dir))).toEqual(marksOf(state));
  });

  it('v9: a short entry is as far along as the last whole one it stands for', () => {
    const made = markedPaper(3);
    const stepNow = () => Math.max(...readEvents(made.dir).events.map(({ step }) => step ?? 0));
    const before = stepNow();
    made.typeAbove('One. ');
    const steps = readEvents(made.dir)
      .events.filter(isShort)
      .map(({ step }) => step! - before);
    expect(steps).toEqual([3, 6]);
    // Nothing of that is in the entry.
    expect(JSON.stringify(readEvents(made.dir).events.filter(isShort))).not.toContain('"steps"');
  });

  it('v10: a folder further down merged into the paper keeps the places, under the numbers they get', () => {
    const outer = paper('Outside.\n');
    outer.comment('Outside');
    outer.suggest(['Outside', 'Out there']);
    const inner = paper(START, FILE, path.join(outer.dir, 'chapter'));
    const id = inner.suggest(['Point 4 names', 'Item 4 is']);
    const commentId = inner.comment('Point 6 names');
    inner.typeAbove('One. ');
    expect(readEvents(inner.dir).events.filter(isShort)).toHaveLength(2);
    expect(consolidateNestedPalimtex(outer.dir, { actor: ann })).toMatchObject({
      consolidatedDirs: ['chapter'],
      refused: [],
    });
    const { revisions, comments } = readCurrentState(outer.dir);
    const from = (thing: { mergedFrom?: { id: string } }) => thing.mergedFrom?.id;
    const rev = [...revisions.values()].find((each) => from(each) === id)!;
    const comment = [...comments.values()].find((each) => from(each) === commentId)!;
    expect(rev.sourceOps[0]!.relPath).toBe('chapter/body.tex');
    expect(wordsOf(inner, rev)).toEqual(['Point 4 names']);
    expect(wordsAt(inner, comment)).toBe('Point 6 names');
  });

  it('v11: a mark whose number nobody can tell from another’s is not moved by it', () => {
    const made = markedPaper(2);
    made.typeAbove('One. ');
    const { events } = readEvents(made.dir);
    const moved = events.find(({ type }) => type === 'revision.moved')!;
    const [first, second] = made.revisionIds as [string, string];
    const unsure = { ...moved, unsure: { [first]: ['REV-9c1e-001'] } };
    const { revisions } = projectState(events.map((event) => (event === moved ? unsure : event)));
    const at = (id: string) => revisions.get(id)!.sourceOps[0]!.from;
    expect(at(first)).toBe(START.indexOf('Point 0 names'));
    expect(at(second)).toBe('One. '.length + START.indexOf('Point 1 names'));
  });

  it('v12: whatever is typed, copied and taken out between saves, all read what whole entries say', () => {
    const pieces = fc.constantFrom(
      'a lamp ',
      'x',
      'the river ',
      '\n\n',
      'cold ',
      'a lamp stays cold. ',
    );
    const change = fc.record({
      how: fc.constantFrom('type', 'type', 'type', 'take', 'copy', 'move'),
      at: fc.nat(1_000),
      to: fc.nat(1_000),
      length: fc.nat(30),
      words: pieces,
      // Several changes between two saves; not every one is followed by a save.
      isSaved: fc.boolean(),
    });
    const text = fc.array(pieces, { minLength: 12, maxLength: 40 }).map((all) => all.join(''));
    const mark = fc.record({ at: fc.nat(1_000), length: fc.integer({ min: 0, max: 25 }) });
    const marks = fc.array(mark, { minLength: 1, maxLength: 4 });
    fc.assert(
      fc.property(text, marks, marks, fc.array(change, { maxLength: 8 }), (begun, a, b, steps) => {
        const { dir, file } = paper(begun);
        const put = ({ at, length }: { at: number; length: number }) => {
          const from = at % begun.length;
          return [from, Math.min(begun.length, from + length)] as const;
        };
        for (const [from, to] of a.map(put)) {
          const op = makeOp(begun, FILE, from, to, 'other words', 'replace');
          proposeRevisions(dir, ann, { revisions: [{ explanation: 'Plainer', sourceOps: [op] }] });
        }
        for (const [from, to] of b.map(put)) {
          if (begun.slice(from, to).trim() === '') continue;
          createComment(dir, ann, { body: 'So?', anchor: { relPath: FILE, from, to } });
        }
        let now = begun;
        for (const { how, at, to, length, words, isSaved } of steps) {
          const from = at % (now.length + 1);
          const piece = now.slice(from, from + length);
          const rest = how === 'copy' ? now : now.slice(0, from) + now.slice(from + length);
          const into = to % (rest.length + 1);
          if (how === 'type') now = now.slice(0, from) + words + now.slice(from);
          else if (how === 'take') now = rest;
          else now = rest.slice(0, into) + piece + rest.slice(into);
          fs.writeFileSync(file, now);
          if (!isSaved) continue;
          const recorded = readCurrentState(dir);
          const whole = stateAsFilesAre(dir, readEvents(dir)).state;
          checkRevisionsAgainstDisk(dir, { relPaths: [FILE], actor: saving });
          const state = readCurrentState(dir);
          expect(marksOf(state)).toEqual(marksOf(whole));
          expect(seenByOlder(dir)).toEqual(placesOf(state));
          for (const { commentId, anchor } of recorded.comments.values()) {
            const { current } = followAnchor(anchor, now);
            expect(plain(state.comments.get(commentId)!.anchor.current)).toEqual(plain(current));
          }
          // Looked at again, there is nothing to write.
          const written = count(dir);
          checkRevisionsAgainstDisk(dir, { actor: saving });
          expect(count(dir)).toBe(written);
        }
      }),
      { numRuns: 60 },
    );
  });

  it('KF-D188: marks on a copied 20-word paragraph keep occurrence across saves and conflict/orphan if the copy vanishes', () => {
    const para =
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.';
    const initial = `Opening header.\n\n${para}\n\n${para}\n\nClosing footer.\n`;
    const made = paper(initial);
    const secondKappa = initial.lastIndexOf('kappa');
    const op = makeOp(initial, FILE, secondKappa, secondKappa + 5, 'KAPPA', 'replace');
    const revId = proposeRevisions(made.dir, ann, {
      revisions: [{ explanation: 'Fix second copy', sourceOps: [op] }],
    }).revisions[0]!.revisionId;
    const commentId = createComment(made.dir, ann, {
      body: 'Second copy comment.',
      anchor: { relPath: FILE, from: secondKappa, to: secondKappa + 5 },
    }).commentId;

    const before = count(made.dir);
    made.typeAbove('Prefixed line.\n\n');
    expect(typesSince(made.dir, before)).toEqual(['revision.rebased', 'comment.reanchored']);
    expect(seenByOlder(made.dir)).toEqual(seenHere(made.dir));
    const shifted = made.read();
    expect(readCurrentState(made.dir).revisions.get(revId)!.sourceOps[0]!.from).toBe(
      shifted.lastIndexOf('kappa'),
    );

    // Delete the second copy: conflicts and detaches
    made.save(`Prefixed line.\n\nOpening header.\n\n${para}\n\nClosing footer.\n`);
    const state = readCurrentState(made.dir);
    expect(state.revisions.get(revId)!.status).toBe('conflicting');
    expect(state.comments.get(commentId)!.anchor.current).toMatchObject({
      status: 'orphaned',
      confidence: 0,
    });
  });

  it('KF-D200 v5: a mark on a copy’s first words is still moved in a short entry, and noted anew once the first copy begins otherwise', () => {
    const opening = 'The opening of it, at some length.\n\n';
    const [pasted] = PASTED as [(typeof PASTED)[number]];
    const [text, gone] = [opening + pasted.text, opening + pasted.gone];
    const made = paper(text);
    const from = opening.length + pasted.at;
    const to = from + 'Alpha beta'.length;
    const op = makeOp(text, FILE, from, to, 'Omega', 'replace');
    const revId = proposeRevisions(made.dir, ann, {
      revisions: [{ explanation: 'Fix second copy', sourceOps: [op] }],
    }).revisions[0]!.revisionId;
    const anchor = { relPath: FILE, from, to };
    const { commentId } = createComment(made.dir, ann, { body: 'Second copy.', anchor });
    const marks = () => {
      const { revisions, comments } = readCurrentState(made.dir);
      return [revisions.get(revId)!.sourceOps[0]!, comments.get(commentId)!.anchor.current];
    };

    let before = count(made.dir);
    made.typeAbove('Typed above.\n\n');
    expect(marks().map((mark) => mark.from)).toEqual([from + 14, from + 14]);
    expect(typesSince(made.dir, before)).toEqual(['revision.moved', 'comment.moved']);
    expect(seenByOlder(made.dir)).toEqual(seenHere(made.dir));

    before = count(made.dir);
    made.save(made.read().replace('{Intro}', '{Opening}'));
    expect(typesSince(made.dir, before)).toEqual(['revision.rebased', 'comment.reanchored']);
    const otherCopies = [{ from: -18, words: 'section{Opening}' }];
    for (const mark of marks()) expect(mark).toMatchObject({ from: from + 16, otherCopies });
    // Nothing more to say of them.
    before = count(made.dir);
    made.save(made.read());
    made.save(made.read().replace('{Outro}', '{Closing}'));
    expect(typesSince(made.dir, before)).toEqual([]);

    made.save(gone.replace('{Intro}', '{Opening}'));
    const { revisions, comments } = readCurrentState(made.dir);
    expect(revisions.get(revId)!.status).toBe('conflicting');
    expect(comments.get(commentId)!.anchor.current.status).toBe('orphaned');
  });
});
