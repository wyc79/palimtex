/**
 * KF-D195: what the person accepts or changes beside Document View (the review list, History, PDF
 * View, Source) is their own doing and no change from outside, where Proposal C applies (KF-D192):
 * ⌘Z goes back past it, never takes it back, and nothing typed and not stored leaves the page.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Revision } from '@palimtex/core';
import { EditHistory, applyTextChanges, textChanges } from '@palimtex/core/browser';
import { resolveEditingOutsideChange } from '@palimtex/webview-doc';
import { ANA, CLAUDE, SRC, Suggesting } from './support/suggesting.js';

const PLAIN =
  'The slow kettle boiled over at noon.Every station was timed twice by the same person.';
const BO = { kind: 'human' as const, name: 'bo' };

describe('KF-D195 one’s own accept in Suggesting', () => {
  it('of an agent’s suggestion: ⌘Z takes back one’s own in the other paragraph', () => {
    const view = new Suggesting().arrives(['person', 'people']).select('slow').type('old').stored();
    view.decide('people', 'accepted');
    expect(view.undo().stored().text).toBe(PLAIN.replace('person', 'people'));
    expect([view.open(), view.banners]).toEqual([[], []]);
    expect(view.redo().stored().open()).toEqual(['slow > old']);
  });

  it.each<[string, (view: Suggesting) => void, string]>([
    ['typed before it', (v) => v.after('kettle').type(' here'), 'kettle{+ here+}'],
    [
      'typed before it, half of a pair',
      (v) => v.after('kettle').type(' {5 or'),
      'kettle{+ {5 or+}',
    ],
    ['struck before it', (v) => v.selectFrom('kettle boiled', 7).cut(), '[-kettle -]'],
    ['a paragraph cut in two', (v) => v.after('kettle').enter(), 'kettle'],
  ])(
    '%s in its paragraph and not stored: it stays, stored once, and ⌘Z takes it back',
    (_, act, has) => {
      for (const isBetween of [false, true]) {
        const view = new Suggesting().arrives(['The slow', 'One']);
        if (!isBetween) act(view);
        view.decide('One', 'accepted', () => void (isBetween && act(view)));
        expect(view.banners).toEqual([]);
        expect(view.text.startsWith(`One ${has}`)).toBe(true);
        const shown = view.paragraphs;
        expect(view.stored().paragraphs).toEqual(shown);
        expect(view.open().length).toBe(view.shown.isHeld ? 0 : 1);
        const accepted = new Suggesting(SRC.replace('The slow', 'One')).paragraphs;
        const isBack = () => view.paragraphs.join('\n') === accepted.join('\n');
        for (let i = 0; i < 5 && !isBack(); i++) view.undo();
        expect(view.paragraphs).toEqual(accepted);
        expect(view.stored().open()).toEqual([]);
      }
    },
  );

  it('of words typed on since they were stored: what was typed since stays', () => {
    const view = new Suggesting().select('slow').type('old').stored().after('old').type('er');
    view.decide('old', 'accepted');
    expect(view.banners).toEqual([]);
    expect(view.paragraphs[0]).toBe('The older kettle boiled over at noon.');
    expect(view.stored().open()).toEqual([' > er']);
  });

  it('with other words typed over what it puts in: they stay, suggested in its place', () => {
    const view = new Suggesting().arrives(['slow kettle', 'pot']).across('kettle', 'boiled');
    view.type('sang').decide('pot', 'accepted');
    expect(view.banners).toEqual([]);
    expect(view.text).toContain('The [-pot boiled-]{+sang+} over');
    expect(view.stored().open()).toEqual(['pot boiled > sang']);
  });

  it('that gives another suggestion its place in the text: ⌘Z goes back past that too', () => {
    // The agent's second one is on words that only its first one puts in: nowhere in the text yet.
    const view = new Suggesting().arrives(['slow', 'old copper']).arrivesOn('old copper', 'tin');
    expect(view.text).not.toContain('tin');
    view.after('twice').type(' or more').stored().after('noon').type(' sharp');
    view.decide('old copper', 'accepted');
    expect(view.text).toContain('old [-copper-]{+tin+} kettle boiled over at noon{+ sharp+}');
    expect(view.banners).toEqual([]);
    expect(view.undo().undo().stored().open()).toEqual(['copper > tin']);
  });

  it('by an agent in a terminal or a co-author, it is from outside: ⌘Z stops, the words are told', () => {
    const view = new Suggesting()
      .arrives(['The slow', 'One'])
      .select('twice')
      .type('once')
      .stored();
    view.after('kettle').type(' here').decideElsewhere('One', 'accepted');
    expect(view.banners).toEqual([' here'.trim()]);
    const now = PLAIN.replace('The slow', 'One').replace('twice', '[-twice-]{+once+}');
    expect(view.text).toBe(now);
    expect(view.undo().stored().text).toBe(now);
  });

  it('after which a co-author changes the file: ⌘Z stops at theirs', () => {
    const view = new Suggesting().arrives(['person', 'people']).select('slow').type('old').stored();
    view.decide('people', 'accepted').others(['noon', 'dusk']);
    expect(view.undo().stored().open()).toEqual(['slow > old']);
  });
});

describe('KF-D195 one’s own suggestions made beside the text', () => {
  it('another wording in the Edit box: ⌘Z takes back one’s other one, typed words stay', () => {
    const view = new Suggesting().select('slow').type('old').stored().select('twice').type('once');
    view.stored().after('noon').type(' sharp').amended('old', 'worn');
    expect(view.banners).toEqual([]);
    expect(view.text).toContain('[-slow-]{+worn+} kettle boiled over at noon{+ sharp+}');
    expect(view.undo().undo().stored().open()).toEqual(['slow > worn']);
  });

  it('another wording for an agent’s suggestion is one’s own doing; an agent’s for one’s own is not', () => {
    const mine = new Suggesting().arrives(['slow', 'old']).select('twice').type('once').stored();
    expect(mine.amended('old', 'worn').undo().stored().open()).toEqual(['slow > worn']);
    const theirs = new Suggesting()
      .select('slow')
      .type('old')
      .select('twice')
      .type('once')
      .stored();
    theirs.amended('old', 'worn', CLAUDE);
    expect(theirs.undo().stored().open().sort()).toEqual(['slow > worn', 'twice > once']);
  });

  it('a change reverted in History, or replaced in PDF View: ⌘Z takes back what was typed, not that', () => {
    const view = new Suggesting().after('noon').type(' sharp').suggestedBeside(['slow', 'old']);
    expect(view.banners).toEqual([]);
    expect(view.stored().open().sort()).toEqual([' >  sharp', 'slow > old']);
    expect(view.undo().stored().open()).toEqual(['slow > old']);
    expect(view.undo().stored().open()).toEqual(['slow > old']);
  });

  it('nobody known here yet: what a co-author suggests is theirs all the same', () => {
    const view = new Suggesting();
    view.shown.me = { kind: 'human', name: '' };
    view.select('slow').type('old').stored().arrivesFrom(BO, ['twice', 'once']);
    expect(view.undo().stored().open()).toEqual(['slow > old', 'twice > once']);
    expect(ANA.name).not.toBe(BO.name);
  });
});

describe('KF-D195 the text changed in another mode', () => {
  it('by the person in Editing: back in Suggesting, ⌘Z takes back what was suggested before', () => {
    const view = new Suggesting().select('slow').type('old').stored();
    expect(view.editedHere(['noon', 'dusk']).reopened().undo().stored().open()).toEqual([]);
    expect(view.text).toBe(PLAIN.replace('noon', 'dusk'));
  });

  it('by others meanwhile: ⌘Z stops there', () => {
    const view = new Suggesting().select('slow').type('old').stored().changed(['noon', 'dusk']);
    expect(view.retold().reopened().undo().stored().open()).toEqual(['slow > old']);
  });
});

describe('KF-D195 nothing but the person’s own doing (property)', () => {
  it('nothing typed is lost or told in a banner, and ⌘Z leads back to what was accepted', () => {
    // No word is in another one, and each is changed once.
    const text =
      'Amber kettles boiled over while tired cooks timed every single cup.\n\n' +
      'Nobody noticed until someone brought fresh water upstairs.\n';
    const words = text.match(/\w+/g)!;
    const step = fc.constantFrom(
      ...['type', 'add', 'enter', 'store', 'store', 'late'],
      ...['agent', 'accept', 'accept', 'mine', 'edit'],
    );
    fc.assert(
      fc.property(
        fc.shuffledSubarray(words, { minLength: words.length }),
        fc.array(step, { minLength: 4, maxLength: 14 }),
        (order, steps) => {
          const free = [...order];
          const view = new Suggesting(text);
          const typed: string[] = [];
          /** What is put in beside the text: ⌘Z there leaves it. */
          const beside: string[] = [];
          for (const [i, act] of steps.entries()) {
            // Agents first: what comes from them later is a change from outside.
            if (act === 'agent' && steps.slice(0, i).some((before) => before !== 'agent')) continue;
            const word = free.pop();
            if (!word) break;
            const put = `NEW${String.fromCharCode(65 + i)}`;
            const waits = ({ status }: Revision) => status === 'pending';
            const open = view.revisions.filter(waits);
            const [picked] = open[i % Math.max(1, open.length)]?.sourceOps ?? [];
            if (act === 'agent' || act === 'mine') beside.push(put);
            if (act === 'agent') view.arrives([word, put]);
            else if (act === 'store') view.stored();
            else if (act === 'enter') view.after(word).enter();
            else if (act === 'accept' && picked && !/\n/.test(picked.replacement))
              view.decide(picked.replacement, 'accepted');
            else if (act === 'edit' && picked && !/\n/.test(picked.replacement)) {
              beside.push(`${picked.replacement}x`);
              view.stored().amended(picked.replacement, `${picked.replacement}x`);
            } else {
              if (act === 'type') view.select(word).type(put);
              else if (act === 'add') view.after(word).type(` ${put}`);
              else if (act === 'late') view.stored(() => void view.after(word).type(` ${put}`));
              else if (act === 'mine') view.suggestedBeside([word, put]);
              else continue;
              typed.push(put);
            }
          }
          view.stored().stored();
          expect(view.banners).toEqual([]);
          const page = `${view.paragraphs.join(' ')} ${view.over}`;
          for (const put of typed) expect([put, page.split(put).length - 1]).toEqual([put, 1]);
          const file = view.saved;
          for (let i = 0; i < steps.length * 2; i++) view.undo();
          view.stored().stored();
          expect(view.saved).toBe(file);
          for (const { replacement } of view.pending())
            expect([replacement, beside.some((put) => replacement.includes(put))]).toEqual([
              replacement,
              true,
            ]);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('KF-D195 one’s own accept in Editing', () => {
  const PAPER =
    'The slow kettle boiled over at noon.\n\nEvery station was timed twice by one clerk.\n';
  const resolved = (nextSource: string, typed: ReturnType<typeof textChanges>, isOwn: boolean) =>
    resolveEditingOutsideChange({
      currentSource: PAPER,
      sentText: null,
      nextSource,
      typed,
      editHistory: new EditHistory().record(textChanges(PAPER.replace('slow', 'old'), PAPER), {
        typing: true,
        at: 1000,
      }),
      textOfOthers: PAPER,
      isOwn,
    });

  it('keeps what ⌘Z takes back, and what is typed and not sent, in its paragraph too', () => {
    const accepted = PAPER.replace('noon', 'dusk');
    const typed = textChanges(PAPER, PAPER.replace('boiled', 'just boiled'));
    const own = resolved(accepted, typed, true);
    expect([own.hasCollision, own.droppedWords]).toEqual([false, null]);
    expect(applyTextChanges(accepted, own.keptTyped)).toBe(
      accepted.replace('boiled', 'just boiled'),
    );
    const back = own.nextEditHistory.undo()!;
    expect(applyTextChanges(accepted, back.changes)).toBe(accepted.replace('slow', 'old'));
    // The same from outside is what Proposal C has it be.
    const theirs = resolved(accepted, typed, false);
    expect([theirs.hasCollision, theirs.nextEditHistory.undo()]).toEqual([true, undefined]);
  });

  it('puts words typed over those it replaced right after what was accepted', () => {
    const accepted = PAPER.replace('slow kettle', 'copper pot');
    const typed = textChanges(PAPER, PAPER.replace('kettle', 'tin'));
    const own = resolved(accepted, typed, true);
    expect(own.hasCollision).toBe(false);
    expect(applyTextChanges(accepted, own.keptTyped)).toBe(
      PAPER.replace('slow kettle', 'copper pottin'),
    );
  });
});
