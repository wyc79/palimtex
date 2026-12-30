/** ⌘Z and ⌘Y in Suggesting (KF D133), without a browser. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applyOps } from '@palimtex/core/browser';
import { readRedline, redlineOf } from '@palimtex/webview-doc';
import { MOVES } from './support/moves.js';
import { SRC, Suggesting } from './support/suggesting.js';

const PLAIN =
  'The slow kettle boiled over at noon.Every station was timed twice by the same person.';

describe('KF-D133 undo and redo in Suggesting', () => {
  it('takes back words struck out, also once they are stored as a suggestion', () => {
    const view = new Suggesting().select('slow ').cut().stored();
    expect(view.text).toContain('The [-slow -]kettle');
    expect(view.undo().text).toBe(PLAIN);
    expect(view.stored().open()).toEqual([]);
    expect(view.redo().text).toContain('The [-slow -]kettle');
    expect(view.stored().open()).toHaveLength(1);
  });

  it('takes back words typed over others whole: what was typed goes, what was struck comes back', () => {
    const view = new Suggesting().select('slow').type('old').stored();
    expect(view.text).toContain('The [-slow-]{+old+} kettle');
    expect(view.undo().text).toBe(PLAIN);
  });

  it('takes back bold once it is stored', () => {
    const view = new Suggesting().select('noon').bold();
    expect(view.text).toContain('*noon*');
    expect(view.stored().undo().text).toBe(PLAIN);
  });

  it('gives back an earlier strike that a longer one went over', () => {
    const view = new Suggesting().select('kettle').cut().stored();
    const before = view.text;
    view.selectFrom('slow ', 11).cut().stored();
    expect(view.text).toContain('[-slow kettle-]');
    expect(view.undo().text).toBe(before);
  });

  it('stops ⌘Z at an incoming suggestion, and still takes back what is typed after it', () => {
    for (const [words, replacement] of [
      ['timed twice', 'timed'],
      ['at noon', 'at lunch'],
      ['The', 'One'],
    ] as const) {
      const view = new Suggesting().select('kettle').type('pan').stored();
      view.arrives([words, replacement]);
      expect(view.text).toContain('[-kettle-]{+pan+}');
      // ⌘Z stops at the incoming suggestion (does not undo before it).
      const atArrives = view.text;
      expect(view.undo().text).toBe(atArrives);
      // Typing after the incoming suggestion is still undoable up to it.
      view.after('person').type(' here').stored();
      expect(view.undo().text).toBe(atArrives);
      expect(view.redo().text).toContain('person{+ here+}');
    }
  });

  it('still takes back a change a note was put on, which has another number since', () => {
    const view = new Suggesting().select('slow').type('old').stored();
    view.noted('old').after('twice').type(' or more').stored();
    expect(view.text).toContain('The [-slow-]{+old+} kettle');
    expect(view.undo().text).not.toContain('or more');
    expect(view.undo().text).toBe(PLAIN);
    expect(view.stored().open()).toEqual([]);
    expect(view.redo().text).toContain('The [-slow-]{+old+} kettle');
  });

  it('goes on to the change before when one is gone already', () => {
    const view = new Suggesting().select('noon').type('dusk').stored().select('twice').type('once');
    // The newest one was rejected in the review list: its words are as they were.
    view.stored().decide('once', 'rejected');
    expect(view.text).toContain('[-noon-]{+dusk+}');
    expect(view.undo().text).toBe(PLAIN);
  });

  it('has nothing to bring back after a new change', () => {
    const view = new Suggesting().select('slow').type('old').stored().undo().select('noon');
    view.type('dusk');
    const { text } = view;
    expect(view.redo().text).toBe(text);
  });

  it('keeps stored edits and drops colliding unstored edits around what others changed, stopping ⌘Z there (I1)', () => {
    const view = new Suggesting()
      .select('slow')
      .type('old')
      .stored()
      .after('timed')
      .type(' and noted');
    const theirs: [string, string][] = [
      ['Every', 'Each and every'],
      ['noon', 'midday'],
      ['person', 'two people'],
    ];
    const alone = new Suggesting().others(...theirs).text;
    view.others(...theirs);
    // Stored suggestion stays; colliding unstored typing in the changed paragraph is dropped.
    expect(view.text).toBe(alone.replace('slow', '[-slow-]{+old+}'));
    expect(view.droppedBanner).toContain('and noted');
    // ⌘Z stops at the outside change.
    expect(view.undo().text).toBe(alone.replace('slow', '[-slow-]{+old+}'));
    view.after('kettle').type(' here').stored();
    expect(view.undo().text).toBe(alone.replace('slow', '[-slow-]{+old+}'));
    expect(view.redo().stored().open()).toEqual(['slow > old', ' >  here']);
  });

  it('takes back one’s own after another of them was accepted, never the accepted one', () => {
    for (const [words, by] of [
      ['slow', 'old'],
      ['slow', 'rather old and dented'],
      ['The slow', 'One'],
    ] as const) {
      const view = new Suggesting().select(words).type(by).stored().select('twice').type('once');
      const accepted = PLAIN.replace(words, by);
      view.stored().decide(by, 'accepted', () => {
        // Told of it, with the text as it was before.
        expect(view.text).toBe(PLAIN.replace('twice', '[-twice-]{+once+}'));
      });
      expect(view.text).toBe(accepted.replace('twice', '[-twice-]{+once+}'));
      expect(view.undo().stored().text).toBe(accepted);
      expect(view.undo().text).toBe(accepted);
      expect(view.redo().text).toBe(accepted.replace('twice', '[-twice-]{+once+}'));
      expect(view.stored().open()).toEqual(['twice > once']);
      expect(view.settled).toEqual(['taken back: once']);
    }
  });

  it('stores and takes back what is typed between an accept and its text', () => {
    const view = new Suggesting().arrives(['The slow', 'One']).select('twice').type('once');
    view.decide('One', 'accepted', () => {
      view.stored();
      expect(view.text).toBe(PLAIN.replace('twice', '[-twice-]{+once+}'));
      view.after('kettle').type(' here').stored();
    });
    const accepted = PLAIN.replace('The slow', 'One');
    const both = accepted
      .replace('twice', '[-twice-]{+once+}')
      .replace('kettle', 'kettle{+ here+}');
    expect(view.text).toBe(both);
    expect(view.stored().open()).toEqual(['twice > once', ' >  here']);
    expect(view.refused).toBe(0);
    expect(view.undo().undo().stored().text).toBe(accepted);
    expect(view.open()).toEqual([]);
  });

  it('keeps one’s own stored suggestion in its place when a pull changes the words right beside it (I1b)', () => {
    const view = new Suggesting().after('The').type(' really').stored();
    // Core cannot follow the suggestion: the words before and after it are other ones.
    view.others(['The slow', 'One very slow and old']);
    const alone = PLAIN.replace('The slow', 'One very slow and old');
    expect([view.text, view.over]).toEqual([alone, 'One[--]{+ really+} ver']);
    // ⌘Z stops at the pull.
    view.undo().stored();
    expect([view.text, view.over, view.open()]).toEqual([
      alone,
      'One[--]{+ really+} ver',
      [' >  really'],
    ]);
  });

  it('drops colliding unstored words typed over others that somebody rewrote before they were stored', () => {
    const view = new Suggesting().select('timed').type('watched').others(['timed', 'clocked']);
    const alone = PLAIN.replace('timed', 'clocked');
    expect(view.text).toBe(alone);
    expect(view.droppedBanner).toContain('watched');
    expect(view.stored().open()).toEqual([]);
  });

  it('keeps the place of what is stored in a file that changed before the view heard of it', () => {
    const view = new Suggesting('A cup and a pot.\n\nA cup and a lid.\n')
      .after('a lid')
      .type(' or');
    view.selectFrom('cup and a lid', 3).type('mug');
    // The same words are there twice: only what was sent tells which of them it was.
    view.stored(() => view.changed(['A cup and a pot.', 'So.']));
    expect(view.text).toBe('A cup and a pot.A [-cup-]{+mug+} and a lid{+ or+}.');
    expect(view.stored().reloaded().text).toBe('So.A [-cup-]{+mug+} and a lid{+ or+}.');
    expect(view.stored().open()).toEqual(['cup > mug', ' >  or']);
    // ⌘Z stops at the reload (.source change).
    expect(view.undo().text).toBe('So.A [-cup-]{+mug+} and a lid{+ or+}.');
  });

  it('two of the same words at once, the first refused: colliding unstored edit is dropped and the stored one stays', () => {
    const view = new Suggesting('A slow kettle.\n\nA slow pot.\n').select('slow').type('old');
    view.selectFrom('slow pot', 4).type('old');
    view.stored(() => view.changed(['A slow kettle', 'A quick kettle']));
    expect([view.refused, view.open()]).toEqual([1, ['slow > old']]);
    expect(view.text).toBe('A [-slow-]{+old+} kettle.A [-slow-]{+old+} pot.');
    expect(view.reloaded().stored().text).toBe('A quick kettle.A [-slow-]{+old+} pot.');
    expect(view.droppedBanner).toContain('old');
    expect(applyOps(view.source, view.pending())).toBe('A quick kettle.\n\nA old pot.\n');
  });

  it('never takes back an agent’s suggestion, also when it is the same as one’s own (I3)', () => {
    const view = new Suggesting().select('slow').type('old').stored().arrives(['slow', 'old']);
    expect(view.text).toBe(PLAIN.replace('slow', '[-slow-]{+old+}'));
    // ⌘Z stops at the incoming agent suggestion, leaving both REV-1 and AGENT-2 intact.
    view.undo().stored();
    expect(view.settled).toEqual([]);
    expect(view.revisions.map(({ revisionId, status }) => [revisionId, status])).toEqual([
      ['REV-1', 'pending'],
      ['AGENT-2', 'pending'],
    ]);
    expect(view.text).toBe(PLAIN.replace('slow', '[-slow-]{+old+}'));
  });

  it('keeps every other suggestion when a paragraph is put in, and takes it back alone (I3)', () => {
    const view = new Suggesting()
      .arrives(['person', 'people'])
      .after('over')
      .type(' slowly')
      .stored();
    const before = view.text;
    view.after('noon.').enter().type('Then it sang.').stored();
    expect(view.text).toContain('noon.{+Then it sang.+}Every');
    expect(view.open()).toEqual(['person > people', ' >  slowly', ' > \n\nThen it sang.']);
    // Typed on after a pause, and something suggested elsewhere: it is still there, once.
    view.type(' Loudly.').stored().select('twice').type('once').stored();
    expect(view.open().at(-2)).toBe(' > \n\nThen it sang. Loudly.');
    view.undo().undo().undo();
    expect(view.text).toBe(before);
    expect(view.undo().state.doc.childCount).toBe(2);
    view.undo();
    expect(view.stored().open()).toEqual(['person > people']);
    expect(view.settled.every((one) => one.startsWith('taken back'))).toBe(true);
  });

  it('cuts a paragraph in two and stops ⌘Z at another’s suggestion that arrives after', () => {
    const view = new Suggesting()
      .select('slow')
      .type('old')
      .stored()
      .after('boiled')
      .enter()
      .stored();
    expect(view.state.doc.childCount).toBe(3);
    expect(view.open()).toEqual(['slow > old', ' > \n\n']);
    // Drawn anew with another's suggestion in the part after the cut.
    view.arrives(['noon', 'dusk']);
    expect(view.state.doc.childCount).toBe(3);
    expect(view.text).toContain('at [-noon-]{+dusk+}');
    view.undo().stored();
    expect(view.state.doc.childCount).toBe(3);
    expect(view.open()).toEqual(['slow > old', ' > \n\n', 'noon > dusk']);
  });

  describe('with headings, equations, figures and lists', () => {
    const MIXED = [
      '\\section{Method}',
      '',
      'The slow kettle boiled.',
      '',
      '\\begin{equation}',
      't = 4',
      '\\end{equation}',
      '',
      '\\begin{figure}',
      '\\includegraphics{kettle}',
      '\\caption{A kettle on a stove.}',
      '\\end{figure}',
      '',
      '\\begin{itemize}',
      '\\item one cup',
      '\\item two pots',
      '\\end{itemize}',
      '',
      'Nobody noticed.',
      '',
    ].join('\n');
    /** Something else is suggested and taken back, and an agent suggests elsewhere. */
    const goOn = (view: Suggesting) => {
      const [text, open] = [view.text, view.open()];
      view.select('slow').type('old').stored().undo().stored();
      expect([view.text, view.open()]).toEqual([text, open]);
      view.arrives(['Nobody', 'No one']);
      expect(view.text).toBe(text.replace('Nobody', '[-Nobody-]{+No one+}'));
      expect(view.open()).toEqual([...open, 'Nobody > No one']);
    };

    it.each([
      ['a heading', (view: Suggesting) => view.after('Method').enter(), 'Method}'],
      ['an equation', (view: Suggesting) => view.choose('t = 4').enter(), '{equation}'],
      ['a figure', (view: Suggesting) => view.choose('kettle').enter(), '{figure}'],
    ])('a paragraph put in after %s stays in the text, after it in the file', (_, enter, end) => {
      const view = enter(new Suggesting(MIXED)).type('It held.').stored();
      expect(view.text).toContain('{+It held.+}');
      expect(view.open()).toEqual([' > \n\nIt held.']);
      const { from } = view.revisions[0]!.sourceOps[0]!;
      expect(MIXED.slice(0, from).endsWith(end)).toBe(true);
      goOn(view);
      // ⌘Z undoes typing made after `arrives`, then stops at `arrives`.
      view.type('!').undo().undo().stored();
      expect(view.open()).toEqual([' > \n\nIt held.', 'Nobody > No one']);
    });

    it('goes back item by item, and stops at an outside change', () => {
      const view = new Suggesting(MIXED).after('two pots').enter().type('three pans').stored();
      view.enter().type('four lids').stored();
      expect(view.undo().undo().stored().text).toContain('two pots{+three pans+}Nobody');
      expect(view.open()).toHaveLength(1);
      // Also in a text others have changed.
      view.others(['Nobody', 'No one'], ['slow', 'old']);
      expect(view.text).toContain('two pots{+three pans+}No one');
      expect(view.stored().open()).toHaveLength(1);
      expect(view.undo().stored().open()).toHaveLength(1);
    });

    it('a heading typed after a paragraph is one in the file, and two paragraphs can be joined', () => {
      const view = new Suggesting(MIXED).after('boiled.').enter().heading('Results').stored();
      expect(view.open()).toEqual([' > \n\n\\section{Results}']);
      goOn(view);
      expect(view.text).toContain('boiled.{+Results+}');

      const joined = new Suggesting().after('noon.').joinNext().stored();
      expect(joined.state.doc.childCount).toBe(1);
      expect(joined.open()).toHaveLength(1);
      joined.select('slow').type('old').stored().undo().stored();
      expect(joined.state.doc.childCount).toBe(1);
      joined.others(['twice', 'once']);
      expect(joined.state.doc.childCount).toBe(1);
      // ⌘Z stops at `others`.
      expect(joined.undo().stored().open()).toEqual(['\n\n > ']);
      expect(joined.state.doc.childCount).toBe(1);
    });

    it('an item put in a list stays in the text while something else is taken back', () => {
      const view = new Suggesting(MIXED).after('two pots').enter().type('three pans').stored();
      expect(view.text).toContain('three pans');
      expect(view.open()).toHaveLength(1);
      goOn(view);
      // ⌘Z stops at `arrives` inside `goOn`.
      expect(view.undo().stored().open()).toHaveLength(2);
      expect(view.text).toContain('three pans');
    });
  });

  it('takes paragraphs pasted over words as put in after them, and stops ⌘Z at an incoming suggestion', () => {
    const view = new Suggesting().arrives(['person', 'people']).select('slow').type('old').stored();
    view.select('over').paste('in two', 'Then it sang', 'and ').stored();
    expect(view.text).toContain('boiled [-over-]{+in twoThen it sangand +} at noon');
    expect(view.open()).toEqual([
      'person > people',
      'slow > old',
      'over > in two\n\nThen it sang\n\nand ',
    ]);
    // Drawn anew, it is the same, and ⌘Z stops at `arrives`.
    const { text } = view;
    expect(view.arrives(['twice', 'once']).text).toBe(text.replace('twice', '[-twice-]{+once+}'));
    expect(view.undo().stored().text).toBe(text.replace('twice', '[-twice-]{+once+}'));
    expect(view.state.doc.childCount).toBe(4);
  });

  it('says what was taken back with ⌘Z, also while it was being stored; not what was deleted', () => {
    const view = new Suggesting().after('kettle').type(' here');
    view.stored(() => void view.undo());
    expect(view.text).toBe(PLAIN);
    expect(view.stored().settled).toEqual(['taken back:  here']);
    view.after('kettle').type('s').stored().backspace().stored();
    expect(view.settled).toEqual(['taken back:  here', 'rejected: s']);
    expect(view.open()).toEqual([]);
  });

  it('goes on with what was typed while it was being stored', () => {
    const view = new Suggesting().after('kettle').type(' over');
    view.stored(() => void view.type(' there')).stored();
    expect(view.open()).toEqual([' >  over there']);
    expect(view.undo().text).toBe(PLAIN.replace('kettle', 'kettle{+ over+}'));
    expect(view.undo().text).toBe(PLAIN);
    expect(view.stored().open()).toEqual([]);
  });

  it('leaves two suggestions of others that touch as they are', () => {
    const view = new Suggesting().arrives(['slow ', '']).arrives(['kettle', 'pot']);
    view.after('noon').type(' sharp').stored();
    expect(view.open()).toEqual(['slow  > ', 'kettle > pot', ' >  sharp']);
    view.undo().stored();
    expect(view.open()).toEqual(['slow  > ', 'kettle > pot']);
  });
});

describe('KF-D133 paragraphs joined, struck across and put in', () => {
  const FIRST = 'The slow kettle boiled over at noon.';
  const SECOND = 'Every station was timed twice by one person.';
  const PAPER = `${FIRST}\n\n${SECOND}\n\nA third line.\n`;
  const accepted = (view: Suggesting) => applyOps(view.source, view.stored().pending());

  it('a join or a strike across two is all that is deleted, whatever comes in in one of them', () => {
    const edits: [(view: Suggesting) => Suggesting, string, string][] = [
      [(view) => view.before('Every').backspace(), '\n\n', `${FIRST}${SECOND}`],
      [
        (view) => view.across('over at', 'station').cut(),
        'over at noon.\n\nEvery station',
        'The slow kettle boiled  was timed twice by one person.',
      ],
    ];
    for (const [act, removed, joined] of edits) {
      for (const [words, by] of [
        ['boiled', 'sang'],
        ['twice', 'once'],
      ] as const) {
        for (const isStoredFirst of [true, false]) {
          const view = act(new Suggesting(PAPER));
          if (isStoredFirst) view.stored();
          view.arrives([words, by]).after('third').type(' and last').stored();
          if (isStoredFirst) {
            expect(view.open().sort()).toEqual(
              [`${removed} > `, `${words} > ${by}`, ' >  and last'].sort(),
            );
            expect(view.paragraphs.join(' ').split('by one person').length).toBe(2);
            expect(accepted(view)).toBe(`${joined.replace(words, by)}\n\nA third and last line.\n`);
            // ⌘Z undoes typing after `arrives`, then stops at `arrives` (keeps stored join/strike).
            view.undo().undo();
            expect(view.stored().open().sort()).toEqual(
              [`${removed} > `, `${words} > ${by}`].sort(),
            );
          } else {
            // Colliding unstored join/strike is dropped when agent suggestion arrives in same paragraph.
            expect(view.droppedBanner).toBeTruthy();
            expect(view.open().sort()).toEqual([`${words} > ${by}`, ' >  and last'].sort());
            view.undo();
            expect(view.stored().open()).toEqual([`${words} > ${by}`]);
            expect(view.paragraphs).toEqual([
              FIRST.replace(words, by),
              SECOND.replace(words, by),
              'A third line.',
            ]);
          }
        }
      }
    }
  });

  it('a paragraph put in and typed on in two goes is stored once after ⌘Z', () => {
    const put = () => new Suggesting(PAPER).after('noon.').enter().type('Then').stored();
    const pasted = () => new Suggesting(PAPER).after('noon.').paste('', 'One.', 'Two.').stored();
    for (const [name, view, expected] of [
      ['typed on twice', put().type(' more').type(' yet'), ' > \n\nThen more'],
      ['two Backspaces', put().backspace().backspace(), ' > \n\nThe'],
      [
        'a word elsewhere in between',
        put().type(' more').after('third').type(' and last'),
        ' > \n\nThen more',
      ],
      ['pasted paragraphs', pasted().after('Two.').type(' a').type(' b'), ' > \n\nOne.\n\nTwo. a'],
    ] as const)
      expect([name, ...view.undo().stored().open()]).toEqual([name, expected]);
    const agents = new Suggesting(PAPER).arrives(['noon.', 'noon.\n\nIt sang.']);
    agents.after('sang.').type(' more').type(' yet').undo().stored();
    expect(agents.open()).toEqual(['noon. > noon.\n\nIt sang. more']);
  });

  it('words moved to another block are stored once, however the page is drawn anew', () => {
    const item =
      'Before it.\n\n\\begin{itemize}\n  \\item One pot\n  \\item Two pans\n\\end{itemize}\n';
    const heading = 'Before it.\n\n\\section{Results}\n\nOne pot sang.\n\nTwo pans.\n';
    for (const [paper, moved] of [
      [
        `${item}\nThe end came late.\n`,
        'One pot\n\n\\begin{itemize}\n  \\item Two x pans\n\\end{itemize}',
      ],
      [`${heading}\nThe end came late.\n`, '\\section{ResultsOne pot sang.}\n\nTwo x pans.'],
    ] as const) {
      for (const [name, drawAnew] of [
        ['another mode and back', (view: Suggesting) => view.reopened()],
        ['⌘Z ⌘Y', (view: Suggesting) => view.undo().redo()],
        ['a pull', (view: Suggesting) => view.others(['late', 'soon'])],
      ] as const) {
        const view = new Suggesting(paper).before('One pot').backspace().stored();
        drawAnew(view).after('Two').type(' x');
        const end = `The end came ${name === 'a pull' ? 'soon' : 'late'}.`;
        expect([name, accepted(view)]).toEqual([name, `Before it.\n\n${moved}\n\n${end}\n`]);
        // Not in one place as if it were in both.
        expect(view.paragraphs.filter((words) => words.includes('One pot'))).toHaveLength(1);
      }
    }
  });

  it('⌘Z and ⌘Y never reject an agent’s suggestion whose words are in one’s own now', () => {
    for (const [name, act] of [
      ['⌘Z', (view: Suggesting) => view.after('kettle').type('s').undo()],
      ['⌘Z ⌘Y', (view: Suggesting) => view.undo().redo()],
    ] as const) {
      for (const [words, isInIt] of [
        ['The', false],
        ['noon.', true],
      ] as const) {
        const view = new Suggesting(PAPER).arrivesAfter(words, ' Big').before('Every').backspace();
        act(view).stored();
        expect([name, view.settled]).toEqual([name, []]);
        // Right where the paragraphs were joined; one further from there stays the agent's (D143).
        expect(view.revisions[0]!.status).toBe(isInIt ? 'superseded' : 'pending');
        expect(accepted(view)).toBe(
          `${FIRST.replace(words, `${words} Big`)}${SECOND}\n\nA third line.\n`,
        );
      }
    }
  });

  it('a strike over two paragraphs stays when a word is typed at it, or in it', () => {
    const struck = 'at noon.\n\nEvery station';
    const own = (view: Suggesting) => view.across('at noon', 'station').cut().stored().reopened();
    const agents = (view: Suggesting) => view.arrives([struck, '']);
    for (const strike of [own, agents]) {
      for (const place of [
        (view: Suggesting) => view.before('at noon'),
        (view: Suggesting) => view.after('noon.'),
        (view: Suggesting) => view.after('station'),
      ]) {
        const view = place(strike(new Suggesting(PAPER)))
          .type('X')
          .stored();
        expect(view.open().sort()).toEqual([' > X', `${struck} > `].sort());
      }
    }
    const joined = new Suggesting(PAPER).before('Every').backspace().stored();
    joined.arrives(['boiled', 'sang']).after('noon.').type('X').stored();
    expect(joined.open().sort()).toEqual([' > X', '\n\n > ', 'boiled > sang'].sort());
  });

  it('⌘Z after Backspace at the start of a list leaves the list as it was (I-1)', () => {
    const list = '\\begin{itemize}\n  \\item One \\textbf{bold} item\n  \\item Two\n\\end{itemize}';
    for (const isStoredFirst of [false, true]) {
      const view = new Suggesting(`Before it.\n\n${list}\n\nAfter.\n`);
      const { paragraphs } = view;
      view.before('One').backspace();
      if (isStoredFirst) view.stored();
      expect(view.undo().paragraphs).toEqual(paragraphs);
      expect(view.stored().open()).toEqual([]);
      const before = 'Before it.\n\nOne \\textbf{bold} item\n\n\\begin{itemize}\n  \\item Two\n';
      expect(accepted(view.redo())).toBe(`${before}\\end{itemize}\n\nAfter.\n`);
      expect(view.undo().stored().open()).toEqual([]);
    }
  });
});

describe('KF-D133 the redline ⌘Z in Suggesting goes by', () => {
  const edits = fc
    .array(fc.tuple(fc.nat(6), fc.nat(4), fc.constantFrom('', 'x', 'two words', '\n\nNew.')), {
      maxLength: 6,
    })
    .map((parts) => {
      let at = 0;
      return parts.flatMap(([gap, length, replacement]) => {
        const from = Math.min(at + gap, SRC.length);
        const to = Math.min(from + length, SRC.length);
        at = to;
        return to > from || replacement ? [{ from, to, replacement }] : [];
      });
    });

  it('is read back as the text and the edits it was made of', () => {
    fc.assert(
      fc.property(edits, (made) => {
        expect(readRedline(redlineOf(SRC, made))).toEqual({ source: SRC, edits: made });
      }),
    );
  });

  it('undoes everything typed since the last outside change, and nothing of theirs', () => {
    // No word is in another one.
    const text =
      'Amber kettles boiled over while tired cooks timed every single cup.\n\n' +
      'Nobody noticed until someone brought fresh water upstairs.\n';
    const words = text.match(/\w+/g)!;
    const acts = fc.constantFrom(
      'type',
      'add',
      'cut',
      'enter',
      'store',
      'store',
      'undo',
      'redo',
      'agent',
      'pull',
      'late',
    );
    fc.assert(
      fc.property(
        fc.shuffledSubarray(words, { minLength: words.length }),
        fc.array(acts, { minLength: 4, maxLength: 16 }),
        (order, steps) => {
          const free = [...order];
          const view = new Suggesting(text);
          const alone = new Suggesting(text);
          let boundaryText = alone.text;
          let boundaryId = 0;
          let lastBoundaryId = 0;
          for (const [i, step] of steps.entries()) {
            const word = free.pop();
            if (step === 'undo' || step === 'redo') view[step]();
            else if (step === 'store') view.stored();
            else if (!word) break;
            else if (step === 'type') view.select(word).type(`MINE${i}`);
            else if (step === 'add') view.after(word).type(` MORE${i}`);
            else if (step === 'cut') view.select(word).cut();
            else if (step === 'enter') view.after(word).enter();
            else if (step === 'late') view.stored(() => void view.after(word).type(` LATE${i}`));
            else if (step === 'agent') {
              view.arrives([word, `AGENT${i}`]);
              alone.arrives([word, `AGENT${i}`]);
              boundaryText = view.text;
              lastBoundaryId = boundaryId = i + 1;
            } else {
              view.others([word, `FILE${i}`]);
              alone.others([word, `FILE${i}`]);
              boundaryText = view.text;
              lastBoundaryId = boundaryId = i + 1;
            }
            // What is stored is what is shown.
            if (step === 'store')
              expect(view.open().filter((one) => /MINE|MORE|LATE/.test(one)).length).toBe(
                new Set(`${view.text} ${view.over}`.match(/(MINE|MORE|LATE)\d+/g)).size,
              );
          }
          for (let i = 0; i < steps.length * 2; i++) view.undo();
          expect(view.text).toBe(boundaryText);
          view.stored().stored();
          if (boundaryId === 0) expect(view.open()).toEqual(alone.open());
          else {
            const afterBoundary = view.open().filter((one) => {
              const m = /(?:MINE|MORE|LATE)(\d+)/.exec(one);
              return m !== null && Number(m[1]) >= lastBoundaryId;
            });
            expect(afterBoundary).toEqual([]);
          }
          expect(view.text).toBe(boundaryText);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('KF-D143 what is put in before the first words of a file', () => {
  it('v21: stays when something further down is taken back, and is taken back itself', () => {
    const paper = '\\section{Boiling}\n\nIt sang.\n\nThe end.\n';
    const view = new Suggesting(paper).before('Boiling').enter().after('B').enter();
    const { paragraphs } = view;
    expect(paragraphs).toEqual(['', 'B', 'oiling', 'It sang.', 'The end.']);
    view.before('The end').type('x').stored().undo();
    expect(view.paragraphs).toEqual(paragraphs);
    expect(view.undo().undo().stored().open()).toEqual([]);
    expect(view.paragraphs).toEqual(['Boiling', 'It sang.', 'The end.']);
  });
});

describe('KF-D143 ⌘Z of what is changed beside the text', () => {
  const EQUATION = '\\begin{equation}\n t = 4\n\\end{equation}';
  const FIGURE =
    '\\begin{figure}[t]\n\\centering\n\\includegraphics[width=\\linewidth]{kettle}\n\\caption{A red kettle.}\n\\label{fig:k}\n\\end{figure}';
  const PAPER = `It boiled.\n\n${EQUATION}\n\nAt noon.\n\n${FIGURE}\n\nThe end.\n`;
  const inEquation = (by: string) => EQUATION.replace('t = 4', by);
  const wide = FIGURE.replace('\\linewidth', '4cm');

  it('v5: each change of an equation is one step, with what is typed before and after it', () => {
    for (const stored of [(view: Suggesting) => view.stored(), (view: Suggesting) => view]) {
      const view = stored(new Suggesting(PAPER).after('It').type(' slowly'));
      stored(view.beside(EQUATION, inEquation('t = 5')));
      stored(view.beside(EQUATION, inEquation('t = 5 + s')));
      stored(view.after('At').type(' about'));
      // One suggestion on the equation, not one for each pause.
      expect(view.stored().open().sort()).toEqual([
        ' >  about',
        ' >  slowly',
        `${EQUATION} > ${inEquation('t = 5 + s')}`,
      ]);
      expect(view.undo().stored().open()).toHaveLength(2);
      expect(view.undo().stored().open()).toEqual([
        ' >  slowly',
        `${EQUATION} > ${inEquation('t = 5')}`,
      ]);
      expect(view.undo().stored().open()).toEqual([' >  slowly']);
      expect(view.redo().redo().stored().open()).toEqual([
        ' >  slowly',
        `${EQUATION} > ${inEquation('t = 5 + s')}`,
      ]);
      expect(view.undo().undo().undo().stored().open()).toEqual([]);
      expect(view.settled.filter((how) => how.startsWith('rejected'))).toEqual([]);
    }
  });

  it('v6: an equation typed back as the file has it leaves no suggestion, one half typed waits', () => {
    const view = new Suggesting(PAPER).beside(EQUATION, inEquation('t = 5')).stored();
    expect(view.beside(EQUATION, EQUATION).stored().open()).toEqual([]);
    view.beside(EQUATION, inEquation('t = \\frac{5}{'));
    expect(view.stored().open()).toEqual([]);
    expect(view.shown.isHeld).toBe(true);
    expect(view.beside(EQUATION, inEquation('t = \\frac{5}{2}')).stored().open()).toHaveLength(1);
    expect(view.shown.isHeld).toBe(false);
  });

  it('v7: a figure’s card changed, and a figure put in with + Figure', () => {
    const put = `\n\n${FIGURE.replace('fig:k', 'fig:new')}`;
    const view = new Suggesting(PAPER).beside(FIGURE, wide).stored();
    expect(view.open()).toEqual([`${FIGURE} > ${wide}`]);
    view.figureAfter('At noon.', put);
    expect(view.stored().open()).toHaveLength(2);
    expect(view.undo().stored().open()).toEqual([`${FIGURE} > ${wide}`]);
    expect(view.undo().stored().open()).toEqual([]);
    expect(view.redo().redo().stored().open().sort()).toEqual([` > ${put}`, `${FIGURE} > ${wide}`]);
    expect(view.settled.every((how) => how.startsWith('taken back'))).toBe(true);
  });

  it('v8: a figure whose picture came with it is taken back, and not brought back without one', () => {
    const put = '\n\n\\begin{figure}\n\\includegraphics{cup}\n\\end{figure}';
    const view = new Suggesting(PAPER).figureAfter('At noon.', put, 'cup.png');
    expect(view.undo().stored().open()).toEqual([]);
    expect(view.redo().stored().open()).toEqual([]);
    expect(view.after('At').type(' about').stored().undo().stored().open()).toEqual([]);
  });

  it('v9: an agent’s suggestions on the equation and in the caption wait through all of it', () => {
    const agents = [`${EQUATION} > ${inEquation('t = 9')}`, 'red > blue'];
    const view = new Suggesting(PAPER).arrives([EQUATION, inEquation('t = 9')], ['red', 'blue']);
    const isAgents = () => view.revisions[0]!.status === 'pending' && view.open().slice(0, 2);
    view.beside(EQUATION, inEquation('t = 5')).stored();
    expect(isAgents()).toEqual(agents);
    view.beside(FIGURE, wide).stored();
    expect(isAgents()).toEqual(agents);
    expect(view.open()).toHaveLength(4);
    view.undo().stored();
    expect(view.open()).toHaveLength(3);
    view.undo().stored();
    expect(view.open()).toEqual(agents);
    expect(view.undo().stored().open()).toEqual(agents);
  });
});

describe('KF-D205 what is typed after ⌘Z, before the host has answered that it is stored', () => {
  type Act = (view: Suggesting) => Suggesting;
  const quickly: Act = (view) => view.after('noon').type(' quickly');
  /** `act` stored as a suggestion and taken back with ⌘Z, which the host has not been told yet. */
  const takenBack = (act: Act) => act(new Suggesting()).stored().undo();
  /** `words` typed where the cursor is, and when the host answers. */
  const ANSWERS: [string, (view: Suggesting, words: string) => Suggesting][] = [
    ['stored, before the typing', (view, words) => view.stored().type(words)],
    [
      'stored, during it',
      (view, words) => view.stored(() => void view.type(words.slice(0, 3))).type(words.slice(3)),
    ],
    ['stored, after it', (view, words) => view.stored(() => void view.type(words))],
    ['not stored, before the typing', (view, words) => view.notStored().type(words)],
    ['not stored, after it', (view, words) => view.notStored(() => void view.type(words))],
  ];
  /** The text and what is stored are those of a paper where nothing was taken back before. */
  const isAs = (view: Suggesting, alone: Suggesting, when: string) => {
    alone.stored();
    expect([when, view.text]).toEqual([when, alone.text]);
    expect([when, view.stored().open().sort()]).toEqual([when, alone.open().sort()]);
    expect([when, view.text]).toEqual([when, alone.text]);
  };

  it.each(ANSWERS)('v1: it is stored letter for letter (%s)', (_when, answered) => {
    const all = [' quietly', ' softly', ' now', ' quick', ' quickly', ' quickly on', 'y', 'X'];
    for (const words of all) {
      const view = takenBack(quickly).after('noon');
      expect(view.text).toBe(PLAIN);
      answered(view, words);
      const typed = PLAIN.replace('noon', `noon{+${words}+}`);
      expect(view.text).toBe(typed);
      expect(view.stored().open()).toEqual([` > ${words}`]);
      expect(view.text).toBe(typed);
    }
  });

  it.each(ANSWERS)('v2: one letter before the place, and one after it (%s)', (_when, answered) => {
    for (const place of ['noo', 'noon.']) {
      const view = answered(takenBack(quickly).after(place), ' quietly');
      isAs(view, new Suggesting().after(place).type(' quietly'), place);
    }
  });

  it.each(ANSWERS)('v3: after a replacement: over its words, or beside (%s)', (_, answered) => {
    const old: Act = (view) => view.select('slow').type('old');
    for (const words of ['odd', 'old', 'mute']) {
      const view = answered(takenBack(old).select('slow'), words);
      isAs(view, new Suggesting().select('slow').type(words), words);
      expect(view.open()).toEqual([`slow > ${words}`]);
    }
    const beside = answered(takenBack(old).after('slow'), 'ish');
    isAs(beside, new Suggesting().after('slow').type('ish'), 'beside it');
  });

  it.each(ANSWERS)('v4: after a deletion: over its words, or beside (%s)', (_, answered) => {
    const cut: Act = (view) => view.select('slow').cut();
    const over = answered(takenBack(cut).select('slow'), 'old');
    isAs(over, new Suggesting().select('slow').type('old'), 'typed over');
    const beside = answered(takenBack(cut).after('slow'), 'ish');
    isAs(beside, new Suggesting().after('slow').type('ish'), 'beside it');
  });

  it('v4: a deletion taken back, and the same words struck again', () => {
    const cut: Act = (view) => view.select('slow').cut();
    const view = takenBack(cut);
    view.stored(() => void cut(view));
    isAs(view, cut(new Suggesting()), 'struck again');
  });

  it('v5: two suggestions taken back in a row, and something typed at each', () => {
    const view = quickly(new Suggesting()).stored().after('kettle').type(' here').stored();
    expect(view.undo().undo().text).toBe(PLAIN);
    const act: Act = (paper) => paper.after('noon').type(' quietly').after('kettle').type(' there');
    view.stored(() => void act(view));
    isAs(view, act(new Suggesting()), 'in two places');
  });

  it('v5: one typed in two goes and taken back in two, the host told between them or not', () => {
    for (const isToldBetween of [false, true]) {
      const view = quickly(new Suggesting()).stored().type(' and softly').stored();
      expect(view.open()).toEqual([' >  quickly and softly']);
      view.undo();
      if (isToldBetween) view.stored(() => void view.undo());
      else view.undo();
      expect(view.text).toBe(PLAIN);
      view.after('noon').stored(() => void view.type(' quietly and on'));
      isAs(view, new Suggesting().after('noon').type(' quietly and on'), `${isToldBetween}`);
    }
  });

  it('v6: ⌘⇧Z does not bring the old words back, and ⌘Z and ⌘⇧Z of the new ones have them whole', () => {
    const typed = PLAIN.replace('noon', 'noon{+ quietly+}');
    const view = takenBack(quickly).after('noon');
    view.stored(() => {
      expect(view.type(' quietly').redo().text).toBe(typed);
    });
    expect(view.redo().text).toBe(typed);
    expect(view.undo().text).toBe(PLAIN);
    expect(view.redo().text).toBe(typed);
    expect(view.stored().open()).toEqual([' >  quietly']);

    const quick = takenBack(quickly).after('noon');
    quick.stored(() => void quick.type(' quietly').undo().redo());
    expect(quick.text).toBe(typed);
    expect(quick.stored().open()).toEqual([' >  quietly']);
    expect(quick.undo().stored().open()).toEqual([]);
    expect(quick.settled).toEqual(['taken back:  quickly', 'taken back:  quietly']);
  });

  it('v7: whatever the words are, and whenever the host answers (property)', () => {
    const words = fc
      .tuple(
        fc.constantFrom('', ' '),
        fc.array(fc.constantFrom('w', 'x', 'y', 'z'), { minLength: 1, maxLength: 6 }),
      )
      .map(([space, letters]) => space + letters.join(''));
    fc.assert(
      fc.property(words, words, fc.constantFrom(...ANSWERS), (old, typed, [, answered]) => {
        const view = takenBack((paper) => paper.after('noon').type(old)).after('noon');
        answered(view, typed);
        expect(view.text).toBe(PLAIN.replace('noon', `noon{+${typed}+}`));
        expect(view.stored().open()).toEqual([` > ${typed}`]);
      }),
      { numRuns: 200 },
    );
  });

  it.each(MOVES)('v8: a sentence moved and taken back: typed where it was put ($name)', (move) => {
    const { paper, words, after } = move;
    const typed = words.replace('.', '').replace('was', 'were');
    const view = new Suggesting(paper).select(words).drag('after', after).stored().undo();
    view.after(after).stored(() => void view.type(typed));
    isAs(view, new Suggesting(paper).after(after).type(typed), typed);
  });

  it('v9: rejected in Review: typed on in one not taken back, that stays alone, as before', () => {
    for (const isUndoneElsewhere of [false, true]) {
      const view = quickly(new Suggesting()).stored().type(' and softly');
      if (isUndoneElsewhere) view.after('kettle').type(' here').undo();
      view.decide(' quickly', 'rejected');
      expect(view.text).toBe(PLAIN.replace('noon', 'noon{+ and softly+}'));
      expect(view.stored().open()).toEqual([' >  and softly']);
    }
  });

  it('v10: rejected in Review just after ⌘Z: what is typed there since is whole', () => {
    const view = takenBack(quickly).after('noon').type(' quietly').decide(' quickly', 'rejected');
    isAs(view, new Suggesting().after('noon').type(' quietly'), 'rejected in Review');
  });

  /** A key pressed once for each letter of “ quickly”. */
  const eachLetter = (key: () => void) => [...' quickly'].forEach(() => key());
  /** “ quickly” stored as a suggestion, and deleted again with Backspace. */
  const deleted = () => {
    const view = quickly(new Suggesting()).stored();
    eachLetter(() => view.backspace());
    expect(view.text).toBe(PLAIN);
    return view;
  };

  it.each(ANSWERS)('v19: deleted with Backspace, not ⌘Z, then typed there (%s)', (_, answered) => {
    for (const words of [' quietly', ' now', ' quickly', 'y']) {
      const view = answered(deleted(), words);
      isAs(view, new Suggesting().after('noon').type(words), words);
      expect(view.settled.filter((how) => how.startsWith('taken back'))).toEqual([]);
    }
  });

  const BACK: [string, (view: Suggesting) => Suggesting, (view: Suggesting) => void][] = [
    ['⌘Z, then ⌘⇧Z', (view) => view.undo(), (view) => void view.redo()],
    [
      'Backspace, then ⌘Z',
      (view) => {
        view.after('quickly');
        eachLetter(() => view.backspace());
        return view;
      },
      (view) => eachLetter(() => view.undo()),
    ],
  ];
  it.each(BACK)('v20: brought back before the answer, it stays (%s)', (_, away, back) => {
    const text = PLAIN.replace('noon', 'noon{+ quickly+}');
    for (const isStored of [true, false]) {
      const view = away(quickly(new Suggesting()).stored());
      expect(view.text).toBe(PLAIN);
      if (isStored) view.stored(() => back(view));
      else view.notStored(() => back(view));
      expect([isStored, view.text]).toEqual([isStored, text]);
      expect([isStored, view.stored().open()]).toEqual([isStored, [' >  quickly']]);
      expect(view.text).toBe(text);
      // It is one’s own to go on with, and to take back.
      view.after('quickly').type(' on').stored();
      expect(view.open()).toEqual([' >  quickly on']);
      expect(view.undo().text).toBe(text);
    }
  });

  it('v20: brought back with ⌘⇧Z and typed on in, before the answer: all of it stays', () => {
    const view = takenBack(quickly);
    view.stored(() => void view.redo().after('quickly').type(' on'));
    isAs(view, new Suggesting().after('noon').type(' quickly on'), 'typed on');
  });

  it('v20: a replacement, a deletion and a sentence moved, brought back before the answer', () => {
    const { paper, words, after } = MOVES[1]!;
    const acts: [string, string, Act][] = [
      ['replacement', SRC, (view) => view.select('slow').type('old')],
      ['deletion', SRC, (view) => view.select('slow').cut()],
      ['move', paper, (view) => view.select(words).drag('after', after)],
    ];
    for (const [name, source, act] of acts) {
      const view = act(new Suggesting(source)).stored().undo();
      view.stored(() => void view.redo());
      isAs(view, act(new Suggesting(source)), name);
      expect([name, view.pending().length]).toEqual([name, name === 'move' ? 2 : 1]);
      expect(view.revisions.filter((rev) => rev.status === 'pending')).toHaveLength(1);
    }
  });

  it('v23: ⌘Z while more of a suggestion is being stored: what was stored before stays', () => {
    const cases: [string, string, Act, Act][] = [
      ['typed on', SRC, quickly, (view) => view.type(' and softly')],
      ['typed over', SRC, (view) => view.select('slow').type('old'), (view) => view.type('er')],
      [
        'cut, then pasted',
        MOVES[1]!.paper,
        (view) => view.select(MOVES[1]!.words).cut(),
        (view) => view.after(MOVES[1]!.after).pasteCut(),
      ],
    ];
    for (const [how, source, first, more] of cases) {
      const view = more(first(new Suggesting(source)).stored());
      view.stored(() => void view.undo());
      isAs(view, first(new Suggesting(source)), how);
      const all = more(first(new Suggesting(source)));
      expect(view.redo().text).toBe(all.text);
      isAs(view, all, `${how}, and ⌘⇧Z`);
    }
  });

  it('v21: closed before the answer, and opened again: what was typed there is whole', () => {
    for (const [how, view] of [
      ['deleted with Backspace', deleted()],
      ['taken back with ⌘Z', takenBack(quickly).after('noon')],
    ] as const) {
      const ops = view.beginSync();
      view.type(' quietly').away(() => void view.commitSync(ops));
      isAs(view, new Suggesting().after('noon').type(' quietly'), how);
    }
  });

  it('v21: closed before ⌘Z was sent, and rejected in Review while it is closed: the same', () => {
    const view = takenBack(quickly).after('noon').type(' quietly');
    view.away(() => void view.decide(' quickly', 'rejected'));
    isAs(view, new Suggesting().after('noon').type(' quietly'), 'rejected while closed');
  });

  it('v22: the host’s answer changes nothing on the page, whatever one does before it (property)', () => {
    const places = ['slow', 'kettle', 'noon', 'station', 'twice'];
    const act = fc.tuple(
      fc.constantFrom('type', 'type', 'over', 'cut', 'delete', 'undo', 'undo', 'redo'),
      fc.constantFrom(...places),
      fc.constantFrom(' quickly', ' quietly', ' now', 'y'),
    );
    const does = (view: Suggesting, [what, place, words]: [string, string, string]) => {
      if (what === 'undo') return void view.undo();
      if (what === 'redo') return void view.redo();
      // Struck, or typed over: not there to be found any more.
      if (!view.text.includes(place)) return;
      if (what === 'type') view.after(place).type(words);
      else if (what === 'over') view.select(place).type(words.trim());
      else if (what === 'cut') view.select(place).cut();
      else view.after(place).backspace().backspace();
    };
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.array(act, { maxLength: 4 }), fc.boolean()), {
          minLength: 2,
          maxLength: 6,
        }),
        (rounds) => {
          const view = new Suggesting();
          for (const [acts, isStored] of rounds) {
            let shown = '';
            const meanwhile = () => {
              for (const one of acts) does(view, one);
              shown = view.text;
            };
            if (isStored) view.stored(meanwhile);
            else view.notStored(meanwhile);
            expect(view.text).toBe(shown);
          }
          const { text } = view;
          view.stored().stored();
          expect(view.text).toBe(text);
          expect(applyOps(view.source, view.pending())).toBe(`${view.paragraphs.join('\n\n')}\n`);
        },
      ),
      { numRuns: 300 },
    );
  });
});
