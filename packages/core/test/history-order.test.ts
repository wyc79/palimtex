import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type PalimtexEvent, buildCommentThreads, projectState } from '@palimtex/core';
import { afterSubjects, byFile, inOrder, inReadingOrder } from '../src/events/order.js';
import { markOf } from '../src/events/seen.js';
import { MINUTE, START, entryAfter, person } from './support/history.js';

describe('the order of files from before steps', () => {
  it('a merge on each of two git branches: neither says anything of what the other one found', () => {
    const at = (clock: number) => ({ at: new Date(START + clock * MINUTE).toISOString() });
    const shared = (before: PalimtexEvent | undefined, clock: number) => {
      const { streamId, ...entry } = entryAfter(before, 'none', at(clock));
      return { ...entry, hash: `${streamId} ${clock}` };
    };
    const merge = (clock: number, ownEntries: number) =>
      entryAfter(undefined, 'merged-a-1', {
        ...at(clock),
        type: 'project.consolidated',
        payload: { ownEntries },
      });
    const base = shared(undefined, 0);
    const [one, two] = [shared(base, 5), shared(base, 10)];
    const third = shared(two, 15);
    const ben = entryAfter(undefined, 'human-ben', at(8));
    // One branch merged at 6, with two entries; the other at 20, with three.
    const merges = [merge(20, 3), merge(6, 2)];
    const ordered = inOrder([
      { name: 'events.jsonl', entries: [base, one, two, third] },
      { name: 'users/human-ben.jsonl', entries: [ben] },
      { name: 'users/merged-a-1.jsonl', entries: merges },
    ]);
    const mine = ordered.filter((event) => !merges.includes(event));
    expect(mine).toEqual([base, one, ben, two, third]);
  });
});

describe('entries that stand before what they are about', () => {
  it('two files that wait for each other: each entry after its subject, and what follows from it', () => {
    const files = [
      [
        'human-ann',
        'revision.proposed',
        { revision: { revisionId: 'REV-1', commentIds: ['C-2'] } },
      ],
      ['human-ann', 'revision.accepted', { revisionId: 'REV-1' }],
      ['human-ann', 'comment.created', { comment: { commentId: 'C-1' } }],
      ['human-ben', 'comment.replied', { commentId: 'C-1', reply: { replyId: 'REP-1' } }],
      ['human-ben', 'comment.created', { comment: { commentId: 'C-2' } }],
    ] as const;
    const last = new Map<string, PalimtexEvent>();
    const entries = files.map(([who, type, payload], index) => {
      const at = new Date(START + index * MINUTE).toISOString();
      const entry = entryAfter(last.get(who), who, { type, payload, at });
      last.set(who, entry);
      return entry;
    });
    const [proposed, accepted, one, reply, two] = entries;
    const ordered = inOrder(byFile(entries));
    expect(ordered).toHaveLength(entries.length);
    const follows = (a?: PalimtexEvent, b?: PalimtexEvent) =>
      expect(ordered.indexOf(a!)).toBeLessThan(ordered.indexOf(b!));
    follows(two, proposed);
    follows(proposed, accepted);
    follows(one, reply);
  });

  it('two entries that are about each other are both there', () => {
    const [a, b] = ['C-1', 'C-2'].map((commentId, index, ids) =>
      entryAfter(undefined, `human-${index}`, {
        type: 'comment.created',
        payload: { comment: { commentId, conflictsWithCommentIds: [ids[1 - index]] } },
      }),
    );
    expect(afterSubjects([a!, b!])).toEqual([a, b]);
  });
});

describe('the order of entries with steps', () => {
  /** Files being written by people who read some of the others' entries before each of theirs. */
  class Papers {
    readonly files = new Map<string, PalimtexEvent[]>();
    /** What each has read of each file. */
    private readonly read = new Map<string, Map<string, number>>();

    /** `who` reads the others' files, as far as `upTo` says of each (by default all). */
    look(who: string, upTo: Record<string, number> = {}): void {
      const read = this.read.get(who) ?? new Map<string, number>();
      for (const [name, entries] of this.files) {
        read.set(name, Math.max(read.get(name) ?? 0, upTo[name] ?? entries.length));
      }
      this.read.set(who, read);
    }

    write(
      who: string,
      clock: number,
      type: string,
      payload: Record<string, unknown>,
      actor = person('Ann'),
    ): string {
      const isOld = who.startsWith('human-');
      const name = `users/${who}.jsonl`;
      const own = this.files.get(name) ?? [];
      const read = [...(this.read.get(who) ?? [])]
        .filter(([other]) => other !== name)
        .map(([other, count]) => [other, this.files.get(other)!.slice(0, count)] as const);
      const known = [...own, ...read.flatMap(([, entries]) => entries)];
      const said = new Map(own.flatMap(({ seen = {} }) => Object.entries(seen)));
      const seen = Object.fromEntries(
        read.flatMap(([other, entries]) => {
          const mark = markOf(entries);
          return mark && mark !== said.get(other) ? [[other, mark]] : [];
        }),
      );
      const event = entryAfter(own.at(-1), who, {
        ...{ type, payload, actor, at: new Date(START + clock * MINUTE).toISOString() },
        ...(isOld ? {} : { step: Math.max(0, ...known.map(({ step = 0 }) => step)) + 1, seen }),
      });
      this.files.set(name, [...own, event]);
      return event.hash;
    }

    order(names = [...this.files.keys()]): PalimtexEvent[] {
      return inOrder(names.map((name) => ({ name, entries: [...this.files.get(name)!] })));
    }
  }
  const commented = (commentId: string) => ({ comment: { commentId } });
  const hashes = (events: PalimtexEvent[]) => events.map(({ hash }) => hash);

  it('no clock has a part in it: what somebody had read comes before what they wrote', () => {
    const papers = new Papers();
    const written = [papers.write('w-aaaa', 500, 'comment.created', commented('C-aaaa-001'))];
    for (const [who, clock] of [
      ['w-bbbb', 3],
      ['w-aaaa', -900],
      ['w-cccc', 77],
      ['w-bbbb', 0],
    ] as const) {
      papers.look(who);
      written.push(papers.write(who, clock, 'comment.replied', { commentId: 'C-aaaa-001' }));
    }
    expect(hashes(papers.order())).toEqual(written);
  });

  it('two that knew nothing of each other: the same order on every computer', () => {
    const papers = new Papers();
    const a = papers.write('w-aaaa', 9, 'round.started', { roundId: 'R-aaaa-001' });
    const b = papers.write('w-bbbb', 1, 'round.started', { roundId: 'R-bbbb-001' });
    const names = [...papers.files.keys()];
    expect(hashes(papers.order(names))).toEqual([a, b]);
    expect(hashes(papers.order(names.reverse()))).toEqual([a, b]);
  });

  it('what somebody decided stands before what a look at the files found meanwhile', () => {
    const check = { kind: 'system', name: 'vscode-extension' } as const;
    for (const [looked, decided] of [
      ['w-aaaa', 'w-bbbb'],
      ['w-bbbb', 'w-aaaa'],
    ] as const) {
      const papers = new Papers();
      const suggested = papers.write('w-cccc', 0, 'revision.proposed', {
        revision: { revisionId: 'REV-cccc-001' },
      });
      papers.look('w-aaaa');
      papers.look('w-bbbb');
      const about = { revisionId: 'REV-cccc-001' };
      const found = papers.write(looked, 1, 'revision.conflicted', about, check);
      const decision = papers.write(decided, 2, 'revision.rejected', about);
      expect(hashes(papers.order())).toEqual([suggested, decision, found]);
    }
  });

  it('beside a file of 0.1: after what its writer had read of it, whatever the clocks say', () => {
    const papers = new Papers();
    const old = papers.write('human-ben', 800, 'comment.created', commented('C-ben-001'));
    papers.look('w-aaaa');
    const answer = papers.write('w-aaaa', 1, 'revision.accepted', { revisionId: 'REV-ben-009' });
    const later = papers.write('human-ben', 801, 'comment.status_changed', {
      commentId: 'C-ben-001',
    });
    expect(hashes(papers.order())).toEqual([old, answer, later]);
  });

  it('an entry of 0.1 about a new thing waits for it', () => {
    const papers = new Papers();
    const made = papers.write('w-aaaa', 60, 'comment.created', commented('C-aaaa-001'));
    const reply = papers.write('human-ben', 2, 'comment.replied', { commentId: 'C-aaaa-001' });
    expect(hashes(papers.order())).toEqual([made, reply]);
  });

  it('people read a thread by time, and no answer before its question', () => {
    const papers = new Papers();
    const id = 'C-aaaa-001';
    const say = (who: string, clock: number, body: string) =>
      papers.write(who, clock, 'comment.replied', { commentId: id, reply: { body } });
    papers.write('w-aaaa', 0, 'comment.created', commented(id));
    papers.look('w-bbbb');
    papers.look('w-cccc');
    // Ann and Ben go on for a while; Cara, away, answers late, and has few steps.
    say('w-aaaa', 10, 'Is this right?');
    papers.look('w-bbbb');
    say('w-bbbb', 5, 'Yes.'); // Ben's clock is behind.
    papers.look('w-aaaa');
    say('w-aaaa', 20, 'Thanks.');
    say('w-cccc', 5000, 'I would cut it.');
    const events = papers.order();
    const said = (list: readonly PalimtexEvent[]) =>
      list.flatMap(({ payload }) => (payload.reply as { body: string } | undefined)?.body ?? []);
    expect(said(events)).toEqual(['Is this right?', 'I would cut it.', 'Yes.', 'Thanks.']);
    const read = inReadingOrder(events);
    expect(said(read)).toEqual(['Is this right?', 'Yes.', 'Thanks.', 'I would cut it.']);
    const state = projectState(events);
    const thread = buildCommentThreads(events, state).get(id)!;
    expect(thread.map((entry) => ('body' in entry ? entry.body : ''))).toEqual([
      undefined,
      ...said(read),
    ]);
  });

  it('any people, clocks and half-read files: nothing is lost, nothing comes before what it knew', () => {
    const step = fc.record({
      who: fc.constantFrom('w-aaaa', 'w-bbbb', 'w-cccc', 'human-ann', 'human-ben'),
      clock: fc.integer({ min: -600, max: 600 }),
      looks: fc.option(fc.array(fc.nat(8), { minLength: 5, maxLength: 5 }), { nil: undefined }),
    });
    fc.assert(
      fc.property(fc.array(step, { minLength: 2, maxLength: 40 }), (steps) => {
        const papers = new Papers();
        steps.forEach(({ who, clock, looks }, index) => {
          if (looks) {
            const names = [...papers.files];
            papers.look(
              who,
              Object.fromEntries(
                names.map(([name, entries], n) => [name, Math.min(looks[n]!, entries.length)]),
              ),
            );
          }
          papers.write(who, clock, 'round.started', { roundId: `R${index + 1}` });
        });
        const ordered = papers.order();
        const placeOf = new Map(ordered.map(({ hash }, index) => [hash, index]));
        const readAt = new Map(inReadingOrder(ordered).map(({ hash }, index) => [hash, index]));
        expect(ordered).toHaveLength(steps.length);
        for (const [name, entries] of papers.files) {
          // Each file's own order holds.
          const places = entries.map(({ hash }) => placeOf.get(hash)!);
          expect([...places].sort((a, b) => a - b)).toEqual(places);
          for (const entry of entries) {
            for (const [other, mark] of Object.entries(entry.seen ?? {})) {
              const read = papers.files.get(other)![Number(mark.split(':')[0]) - 1]!;
              const [before, after] = [read.hash, entry.hash];
              expect(placeOf.get(before)!, `${name}: ${other}`).toBeLessThan(placeOf.get(after)!);
              expect(readAt.get(before)!, `${name}: ${other}`).toBeLessThan(readAt.get(after)!);
            }
          }
        }
        expect(hashes(papers.order([...papers.files.keys()].reverse()))).toEqual(hashes(ordered));
      }),
      { numRuns: 150 },
    );
  });
});
