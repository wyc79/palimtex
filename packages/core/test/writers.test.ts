import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EventActor,
  type Revision,
  type SourceOp,
  type WrittenEdit,
  acceptRevisions,
  amendPendingRevision,
  createComment,
  editsAfter,
  initProject,
  makeOp,
  proposeRevisions,
  readCurrentState,
  readEvents,
  rejectRevision,
  requestAgent,
  supersedeRevisions,
  transact,
  writersOf,
  writtenEdits,
} from '@palimtex/core';
import { idNamePartOf } from '../src/events/ids.js';
import { atComputer } from './support/history.js';

const FIXTURE = fileURLToPath(new URL('../../../tests/fixtures/two-doc-paper', import.meta.url));
const FINDINGS = 'src/sections/findings.tex';
const claude: EventActor = { kind: 'agent', name: 'claude' };
const ana: EventActor = { kind: 'human', name: 'ana' };
const bo: EventActor = { kind: 'human', name: 'bo' };
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** An edit's new words by whose they are: `[claude]a strong [-claude by ana]effect[ana]impact`. */
const put = ({ put: words }: WrittenEdit) =>
  words
    .map(({ text, by, takenOutBy }) =>
      takenOutBy ? `[-${by.name} by ${takenOutBy.name}]${text}` : `[${by.name}]${text}`,
    )
    .join('');
const struck = ({ struck: words }: WrittenEdit) =>
  words.map(({ text, by }) => `[${by.name}]${text}`).join('');

describe('whose each word of a suggestion is, edit after edit (KF D132)', () => {
  const PAPER = 'The slowest station set the pace of the line, and nobody timed it.';
  const edit = (find: string, replacement: string): SourceOp => {
    const at = PAPER.indexOf(find);
    return makeOp(PAPER, 'main.tex', at, at + find.length, replacement, 'replace');
  };
  const after = (find: string, words: string): SourceOp => {
    const at = PAPER.indexOf(find) + find.length;
    return makeOp(PAPER, 'main.tex', at, at, words, 'insert');
  };
  const first = (op: SourceOp, by = claude) => editsAfter([], [op], by);
  /** One edit, then others in its place, each by somebody. */
  const then = (from: WrittenEdit[], ...steps: Array<[SourceOp, EventActor]>) =>
    steps.reduce((old, [op, by]) => editsAfter(old, [op], by), from);

  it('words typed into an agent’s are the person’s, and the rest stays the agent’s', () => {
    const agents = first(after('pace of the line', ' in a strong week'));
    const [edited] = then(agents, [after('pace of the line', ' in a very strong week'), ana]);
    expect(put(edited!)).toBe('[claude] in a [ana]very [claude]strong week');
  });

  it('a word typed over another’s is a whole word, and what was there is kept as taken out', () => {
    const agents = first(edit('slowest station', 'longest effect'));
    const [edited] = then(agents, [edit('slowest station', 'longest impact'), ana]);
    expect(put(edited!)).toBe('[claude]longest [-claude by ana]effect[ana]impact');
    expect(struck(edited!)).toBe('[claude]slowest station');
  });

  it('a letter added to an agent’s word is that letter; one taken off it too', () => {
    const agents = first(edit('slowest station', 'longest walk'));
    expect(put(then(agents, [edit('slowest station', 'longest walks'), ana])[0]!)).toBe(
      '[claude]longest walk[ana]s',
    );
    expect(put(then(agents, [edit('slowest station', 'longest wal'), ana])[0]!)).toBe(
      '[claude]longest wal[-claude by ana]k',
    );
  });

  it('words deleted from an agent’s are shown as taken out by the person, and put back they are the agent’s', () => {
    const agents = first(edit('slowest station', 'longest and oldest station'));
    const shorter = edit('slowest station', 'longest station');
    const taken = then(agents, [shorter, ana]);
    expect(put(taken[0]!)).toBe('[claude]longest [-claude by ana]and oldest [claude]station');
    const back = then(taken, [edit('slowest station', 'longest and oldest station'), ana]);
    expect(put(back[0]!)).toBe('[claude]longest and oldest station');
    // Only a part of them again.
    const half = then(taken, [edit('slowest station', 'longest oldest station'), ana]);
    expect(put(half[0]!)).toBe('[claude]longest [-claude by ana]and [claude]oldest station');
  });

  it('what a person typed and took out again leaves nothing', () => {
    const agents = first(edit('slowest station', 'longest station'));
    const typed = then(agents, [edit('slowest station', 'longest dull station'), ana]);
    const [back] = then(typed, [edit('slowest station', 'longest station'), ana]);
    expect(put(back!)).toBe('[claude]longest station');
  });

  it('a wider edit: the words the person strikes beside the agent’s are theirs', () => {
    const agents = first(edit('slowest', 'longest'));
    const [edited] = then(agents, [edit('The slowest station', 'One longest walk'), ana]);
    expect(struck(edited!)).toBe('[ana]The [claude]slowest[ana] station');
    expect(put(edited!)).toBe('[ana]One [claude]longest[ana] walk');
  });

  it('three people and an agent, each by name', () => {
    const agents = first(edit('slowest station', 'longest station'));
    const [edited] = then(
      agents,
      [edit('slowest station', 'longest northern station'), ana],
      [edit('slowest station', 'longest northern station of all'), bo],
    );
    expect(put(edited!)).toBe('[claude]longest [ana]northern [claude]station[bo] of all');
    const [without] = then([edited!], [edit('slowest station', 'longest station of all'), bo]);
    expect(put(without!)).toBe('[claude]longest [-ana by bo]northern [claude]station[bo] of all');
  });

  it('a formula, a citation and a command are changed whole', () => {
    const agents = first(after('pace', ' $t = 12$ \\cite{ward2019} and \\emph{very long}'));
    const typed = ' $t = 14$ \\cite{ward2021} and \\emph{very, truly long}';
    expect(put(then(agents, [after('pace', typed), ana])[0]!)).toBe(
      '[claude] [-claude by ana]$t = 12$[ana]$t = 14$[claude] [-claude by ana]\\cite{ward2019}[ana]\\cite{ward2021}[claude] and \\emph{very[ana], truly[claude] long}',
    );
  });

  it('a percent sign is one sign, never its backslash alone', () => {
    const agents = first(after('pace', ' by 50\\% more'));
    const by = (typed: string) => put(then(agents, [after('pace', typed), ana])[0]!);
    expect(by(' by 50\\$ more')).toBe('[claude] by 50[-claude by ana]\\%[ana]\\$[claude] more');
    expect(by(' by 50 more')).toBe('[claude] by 50[-claude by ana]\\%[claude] more');
    expect(by(' by 50\\%\\% more')).toBe('[claude] by 50\\%[ana]\\%[claude] more');
  });

  it('two of an agent’s edits joined by the person’s typing between them', () => {
    const agents = editsAfter([], [edit('slowest', 'longest'), edit('pace', 'speed')], claude);
    const [joined, apart] = editsAfter(
      agents,
      [edit('slowest station set the pace', 'longest station gave the speed')],
      ana,
    );
    expect(put(joined!)).toBe('[claude]longest[ana] station gave the [claude]speed');
    expect(struck(joined!)).toBe('[claude]slowest[ana] station set the [claude]pace');
    expect(apart).toBeUndefined();
    // One changed, the other as it was.
    const [changed, same] = editsAfter(
      agents,
      [edit('slowest', 'very longest'), edit('pace', 'speed')],
      ana,
    );
    expect(put(changed!)).toBe('[ana]very [claude]longest');
    expect(put(same!)).toBe('[claude]speed');
  });

  it('for any edits: the words read as the text, and nobody is given words they never wrote', () => {
    const words = fc.constantFrom('dawn', 'press', 'cold', 'loaf', '$x$', '\\emph{oven}', 'salt');
    const text = fc.array(words, { maxLength: 6 }).map((some) => some.join(' '));
    const people = fc.constantFrom(claude, ana, bo);
    fc.assert(
      fc.property(text, fc.array(fc.tuple(text, people), { maxLength: 6 }), (begun, steps) => {
        const wrote = new Map<string, string>([[claude.name, begun]]);
        let old = editsAfter([], [edit('slowest', begun)], claude);
        for (const [next, by] of steps) {
          const [now] = editsAfter(old, [edit('slowest', next)], by);
          wrote.set(by.name, `${wrote.get(by.name) ?? ''} ${next}`);
          const live = now!.put.filter((word) => !word.takenOutBy);
          expect(live.map((word) => word.text).join('')).toBe(next);
          expect(now!.struck.map((word) => word.text).join('')).toBe('slowest');
          for (const { text: part, by: writer } of live) {
            for (const word of part.split(/\s+/)) expect(wrote.get(writer.name)).toContain(word);
          }
          for (const { by: writer, takenOutBy } of now!.put) {
            if (takenOutBy) expect(takenOutBy.name).not.toBe(writer.name);
          }
          old = [now!];
        }
        // Back to the agent's text: all of it the agent's again but for what others wrote the same.
        const [back] = editsAfter(
          editsAfter(editsAfter([], [edit('slowest', begun)], claude), [edit('slowest', '')], ana),
          [edit('slowest', begun)],
          ana,
        );
        const theirs = back!.put.filter((word) => /\w/.test(word.text));
        expect(theirs.every((word) => word.by.name === 'claude')).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});

describe('a suggestion records who wrote each part of it (KF D132)', () => {
  function paper(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-writers-'));
    tempDirs.push(dir);
    fs.cpSync(FIXTURE, dir, { recursive: true });
    initProject(dir, { rootTex: 'src/article.tex' });
    return dir;
  }
  const text = (dir: string) => fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
  const op = (dir: string, find: string, replacement: string) => {
    const at = text(dir).indexOf(find);
    expect(at).toBeGreaterThanOrEqual(0);
    return makeOp(text(dir), FINDINGS, at, at + find.length, replacement, 'replace');
  };
  const suggest = (dir: string, by: EventActor, replacement: string, over = {}) =>
    proposeRevisions(dir, by, {
      revisions: [
        {
          explanation: 'Plainer',
          sourceOps: [op(dir, 'the slowest station', replacement)],
          ...over,
        },
      ],
    }).revisions[0]!;
  /** As Document View sends what is typed in a suggestion. */
  const typeIn = (dir: string, by: EventActor, id: string, replacement: string) =>
    supersedeRevisions(dir, by, [id], {
      batchName: 'Suggesting edit',
      origin: 'manual_suggesting',
      revisions: [
        {
          explanation: 'Suggested replace in findings.tex',
          sourceOps: [op(dir, 'the slowest station', replacement)],
        },
      ],
    }).revisions[0]!;
  const stored = (dir: string, id: string) => readCurrentState(dir).revisions.get(id)!;
  const read = (dir: string, id: string) => {
    const { revisions, batches } = readCurrentState(dir);
    const rev = revisions.get(id)!;
    return writtenEdits(rev, batches.get(rev.batchId)).map((edit) => put(edit));
  };

  it('original: words typed in an agent’s change are kept as the person’s, also once it is accepted', () => {
    const dir = paper();
    const agents = suggest(dir, claude, 'the longest walk');
    expect(agents.writtenBy).toBeUndefined();
    const mine = typeIn(dir, ana, agents.revisionId, 'the longest daily walk');
    const fromComputer = idNamePartOf(mine.revisionId);
    expect(mine.writtenBy).toEqual({
      writers: [
        { kind: 'agent', name: 'claude', fromComputer },
        { kind: 'human', name: 'ana', fromComputer },
      ],
      edits: [
        {
          struck: [{ by: 0, length: 19 }],
          put: [
            { by: 0, length: 12 },
            { by: 1, length: 6 },
            { by: 0, length: 4 },
          ],
        },
      ],
    });
    acceptRevisions(dir, ana, [mine.revisionId]);
    expect(read(dir, mine.revisionId)).toEqual(['[claude]the longest [ana]daily [claude]walk']);
  });

  it('v1: words deleted in it are kept as taken out by the person', () => {
    const dir = paper();
    const agents = suggest(dir, claude, 'the longest daily walk');
    const mine = typeIn(dir, ana, agents.revisionId, 'the longest walk');
    acceptRevisions(dir, ana, [mine.revisionId]);
    expect(mine.writtenBy!.edits[0]!.put[1]).toEqual({ by: 0, words: 'daily ', takenOutBy: 1 });
    expect(read(dir, mine.revisionId)).toEqual([
      '[claude]the longest [-claude by ana]daily [claude]walk',
    ]);
  });

  it('v2: it is still the agent’s suggestion: its reason, and the comment it answers', () => {
    const dir = paper();
    const { commentId } = createComment(dir, ana, {
      body: 'Which one?',
      anchor: { relPath: FINDINGS, from: 0, to: 20 },
    });
    const agents = suggest(dir, claude, 'the longest walk', { commentIds: [commentId] });
    const mine = typeIn(dir, ana, agents.revisionId, 'the longest daily walk');
    expect(mine).toMatchObject({ explanation: 'Plainer', commentIds: [commentId] });
    const state = readCurrentState(dir);
    const batch = state.batches.get(mine.batchId)!;
    expect(batch).toMatchObject({
      origin: 'agent_structured',
      provenance: { author: 'ana', agentName: 'claude' },
    });
    expect(writersOf(mine, batch).map((writer) => writer.name)).toEqual(['claude', 'ana']);
    expect(state.comments.get(commentId)).toMatchObject({ status: 'proposed' });
    // Nothing of the agent's left: the person's own.
    const all = typeIn(dir, ana, mine.revisionId, 'the slowest one of all');
    expect(writersOf(all, readCurrentState(dir).batches.get(all.batchId))[0]!.name).toBe('claude');
  });

  it('v3: from the Edit box on its card the same is recorded', () => {
    const dir = paper();
    const agents = suggest(dir, claude, 'the longest walk');
    const { revision } = amendPendingRevision(dir, ana, agents.revisionId, {
      sourceOps: [{ ...agents.sourceOps[0]!, replacement: 'the longest daily walk' }],
    });
    expect(read(dir, revision.revisionId)).toEqual(['[claude]the longest [ana]daily [claude]walk']);
  });

  it('v36: with text typed and not saved, only what the person reworded is theirs', () => {
    const FROM = 'the slowest station';
    // Where the new words are typed, and what an agent put in the place of them.
    const typings: Record<string, (was: string) => string> = {
      'a paragraph above': (was) => `A paragraph typed above, not saved yet.\n\n${was}`,
      'a few words above': (was) => was.replace(/\S/, 'Oh. $&'),
      'right beside it': (was) => was.replace(FROM, `only ${FROM}`),
      'the same words above': (was) => `Once more ${FROM}, typed again.\n\n${was}`,
      'nothing yet': (was) => was,
    };
    for (const [where, type] of Object.entries(typings)) {
      for (const how of ['in the text', 'in the Edit box'] as const) {
        const dir = paper();
        const agents = suggest(dir, claude, 'the busiest one of the whole line');
        const typed = type(text(dir));
        const unsavedTexts = { [FINDINGS]: typed };
        const from = typed.lastIndexOf(FROM);
        const reworded = 'the busiest one of the entire line';
        const seen = makeOp(typed, FINDINGS, from, from + FROM.length, reworded, 'replace');
        const mine =
          how === 'in the text'
            ? supersedeRevisions(dir, ana, [agents.revisionId], {
                revisions: [{ explanation: 'Typed', sourceOps: [seen] }],
                unsavedTexts,
              }).revisions[0]!
            : amendPendingRevision(dir, ana, agents.revisionId, {
                sourceOps: [{ ...agents.sourceOps[0]!, replacement: reworded }],
                unsavedTexts,
              }).revision;
        const whose =
          '[claude]the busiest one of the [-claude by ana]whole[ana]entire[claude] line';
        expect(read(dir, mine.revisionId), `${where}, ${how}`).toEqual([whose]);
        // Recorded in the saved file, where it was; accepted once that is saved, it is where it was seen.
        expect(mine.sourceOps[0]).toMatchObject({ from: agents.sourceOps[0]!.from });
        fs.writeFileSync(path.join(dir, FINDINGS), typed);
        acceptRevisions(dir, ana, [mine.revisionId]);
        expect(text(dir), `${where}, ${how}`).toBe(
          `${typed.slice(0, from)}${reworded}${typed.slice(from + FROM.length)}`,
        );
      }
    }
  });

  it('v4: a person’s own suggestion, and one of a co-author’s, by name', () => {
    const dir = paper();
    const own = suggest(dir, ana, 'the longest walk');
    const longer = typeIn(dir, ana, own.revisionId, 'the longest daily walk');
    expect(longer.writtenBy).toBeUndefined();
    const theirs = typeIn(dir, bo, longer.revisionId, 'the longest daily walk home');
    expect(read(dir, theirs.revisionId)).toEqual(['[ana]the longest daily walk[bo] home']);
    expect(readCurrentState(dir).batches.get(theirs.batchId)!.origin).toBe('manual_suggesting');
  });

  it('v5: an agent’s correction of a person’s change leaves the person’s words theirs', () => {
    const dir = paper();
    const own = suggest(dir, ana, 'the longest dayly walk');
    requestAgent(dir, ana, { items: [], checks: [own.revisionId] });
    const { revisions } = supersedeRevisions(dir, claude, [own.revisionId], {
      revisions: [
        {
          explanation: 'Spelling',
          sourceOps: [op(dir, 'the slowest station', 'the longest daily walk')],
        },
      ],
    });
    expect(read(dir, revisions[0]!.revisionId)).toEqual([
      '[ana]the longest [-ana by claude]dayly[claude]daily[ana] walk',
    ]);
  });

  it('v6: the paper’s text moved in between: still whose they were', () => {
    const dir = paper();
    const agents = suggest(dir, claude, 'the longest walk');
    const file = path.join(dir, FINDINGS);
    fs.writeFileSync(file, `An invented line above.\n\n${text(dir)}`);
    const mine = typeIn(dir, ana, agents.revisionId, 'the longest daily walk');
    expect(read(dir, mine.revisionId)).toEqual(['[claude]the longest [ana]daily [claude]walk']);
  });

  it('v7: one of before 0.2, and one with a record that does not fit it, is its author’s', () => {
    const dir = paper();
    const agents = suggest(dir, claude, 'the longest walk');
    // As 0.1 stored a person's edit of it: the person's batch, and nothing of whose words.
    const like = stored(dir, agents.revisionId);
    const provenance = { author: 'ana', agentName: 'claude', createdAt: like.createdAt };
    transact(dir, ana, () => [
      {
        type: 'batch.created',
        payload: {
          batch: {
            ...{ batchId: 'BATCH-900', name: 'Older', origin: 'agent_structured' },
            ...{ status: 'open', revisionIds: [], provenance },
          },
        },
      },
      {
        type: 'revision.proposed',
        payload: { revision: { ...like, revisionId: 'REV-900', batchId: 'BATCH-900' } },
      },
      {
        type: 'revision.proposed',
        payload: {
          revision: {
            ...like,
            ...{ revisionId: 'REV-901', batchId: 'BATCH-900' },
            writtenBy: {
              writers: [claude],
              edits: [{ struck: [], put: [{ by: 4, length: 3 }] }],
            },
          },
        },
      },
    ]);
    expect(read(dir, 'REV-900')).toEqual(['[ana]the longest walk']);
    expect(read(dir, 'REV-901')).toEqual(['[ana]the longest walk']);
    const mine = typeIn(dir, bo, 'REV-900', 'the longest daily walk');
    expect(read(dir, mine.revisionId)).toEqual(['[ana]the longest [bo]daily [ana]walk']);
  });

  it('KF-D143 v20: put back as it was, as undo does, it is the agent’s again, however far it had been changed', () => {
    const dir = paper();
    const agents = suggest(dir, claude, 'the longest walk');
    const glued = typeIn(dir, ana, agents.revisionId, 'the xlongest\n\nywalk');
    const joined = typeIn(dir, ana, glued.revisionId, 'a short walk');
    const back = typeIn(dir, ana, joined.revisionId, 'the longest walk');
    const { revisions, batches } = readCurrentState(dir);
    const now = revisions.get(back.revisionId)!;
    // Whose it is goes by the computer too.
    const fromComputer = idNamePartOf(agents.revisionId);
    const [agent, person] = [claude, ana].map(({ kind, name }) => ({ kind, name, fromComputer }));
    const own = [{ by: agent, text: 'the longest walk' }];
    expect(writersOf(now, batches.get(now.batchId))).toEqual([agent]);
    expect(writtenEdits(now)[0]!.put).toEqual(own);
    expect(batches.get(now.batchId)!.provenance).toMatchObject({ agentName: 'claude' });
    // The same words typed in another suggestion are whoever typed them.
    const other = suggest(dir, ana, 'the longest walk');
    expect(writersOf(other, readCurrentState(dir).batches.get(other.batchId))).toEqual([person]);
  });

  it('KF-D143 v25: the same while an editor holds other text above it, and by the computer', () => {
    const dir = paper();
    const agents = suggest(dir, claude, 'the longest walk');
    const changed = typeIn(dir, ana, agents.revisionId, 'the longest daily walk');
    const file = fs.readFileSync(path.join(dir, FINDINGS), 'utf8');
    const unsaved = `% Typed and not saved yet.\n${file}`;
    const [was] = agents.sourceOps;
    const from = was!.from + unsaved.length - file.length;
    const to = from + was!.to - was!.from;
    // As ⌘Z stores it from Document View, here at another computer.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-writers-'));
    tempDirs.push(other);
    const back = atComputer(other, () =>
      supersedeRevisions(dir, bo, [changed.revisionId], {
        unsavedTexts: { [FINDINGS]: unsaved },
        revisions: [
          {
            sourceOps: [makeOp(unsaved, FINDINGS, from, to, was!.replacement, 'replace')],
            explanation: 'Taken back',
          },
        ],
      }),
    ).revisions[0]!;
    const fromComputer = idNamePartOf(agents.revisionId);
    const { revisions, batches } = readCurrentState(dir);
    const now = revisions.get(back.revisionId)!;
    expect(writersOf(now, batches.get(now.batchId))).toEqual([
      { kind: 'agent', name: 'claude', fromComputer },
    ]);
  });

  it('v8: rejected, it still says whose the words were; its places move with the paper', () => {
    const dir = paper();
    const agents = suggest(dir, claude, 'the longest walk');
    const mine = typeIn(dir, ana, agents.revisionId, 'the longest daily walk');
    rejectRevision(dir, ana, mine.revisionId);
    const { events } = readEvents(dir);
    const again = events
      .filter(({ type }) => type === 'revision.proposed')
      .map(({ payload }) => payload.revision as Revision)
      .at(-1)!;
    expect(again.writtenBy).toEqual(stored(dir, mine.revisionId).writtenBy);
    expect(read(dir, mine.revisionId)).toEqual(['[claude]the longest [ana]daily [claude]walk']);
  });
});
