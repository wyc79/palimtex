/** ⌘Z and ⌘Y in Suggesting (KF D133), without a browser. */
import type { Revision, SourceOp } from '@palimtex/core';
import {
  applyOps,
  changesAfter,
  isChangingRevision,
  makeOp,
  textChanges,
} from '@palimtex/core/browser';
import fc from 'fast-check';
import { joinForward, setBlockType } from 'prosemirror-commands';
import { Fragment, type Node as PMNode, Slice } from 'prosemirror-model';
import { EditorState, NodeSelection, TextSelection, type Transaction } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import {
  SuggestedText,
  createNativeEditingPlugins,
  palimtexSchema,
  patchRevisionIdsOnMarks,
  readRedline,
  redlineOf,
  rewriteSuggestingTransaction,
  safeBackspace,
  safeEnterCommand,
  toggleBoldCommand,
} from '@palimtex/webview-doc';

const SRC = [
  'The slow kettle boiled over at noon.',
  '',
  'Every station was timed twice by the same person.',
  '',
].join('\n');
const FILE = 'kettle.tex';
const NOW = '2026-01-01T00:00:00Z';

/** Document View in Suggesting, without a browser: edits, what the host stores, and redraws. */
class Suggesting {
  source = SRC;
  revisions: Revision[] = [];
  /** Each decision the view asked for: the suggestion's words, and whether ⌘Z took them back. */
  settled: string[] = [];
  readonly shown = new SuggestedText();
  state: EditorState;
  private clock = 0;

  constructor(source = SRC) {
    this.source = source;
    this.state = this.newState(this.shown.read(this.host())!);
  }

  private host = () => ({ relPath: FILE, source: this.source, revisions: this.revisions });
  private newState = (doc: PMNode) =>
    EditorState.create({
      schema: palimtexSchema,
      doc,
      plugins: createNativeEditingPlugins({ getMode: () => 'suggesting' }),
    });
  /** The person did something: a second after what they did before. */
  private act(typing: boolean, change: (dispatch: (tr: Transaction) => void) => void): this {
    this.clock += 1000;
    change((tr) => {
      this.state = this.state.apply(rewriteSuggestingTransaction(this.state, tr));
      if (tr.docChanged) this.shown.edited(this.state.doc, { typing, at: this.clock });
    });
    return this;
  }
  private find(words: string): number {
    let at = -1;
    this.state.doc.descendants((node, pos) => {
      const found = node.isText ? node.text!.indexOf(words) : -1;
      if (at < 0 && found >= 0) at = pos + found;
    });
    if (at < 0) throw new Error(`not in the text: ${words}`);
    return at;
  }
  private put(from: number, to = from): this {
    const selection = TextSelection.create(this.state.doc, from, to);
    this.state = this.state.apply(this.state.tr.setSelection(selection));
    return this;
  }
  select(words: string): this {
    const at = this.find(words);
    return this.put(at, at + words.length);
  }
  selectFrom(words: string, length: number): this {
    const at = this.find(words);
    return this.put(at, at + length);
  }
  after(words: string): this {
    return this.put(this.find(words) + words.length);
  }
  /** The equation, figure or other block that holds `latex`, chosen whole. */
  choose(latex: string): this {
    this.state.doc.forEach((node, pos) => {
      if (!String(node.attrs.rawLatex ?? '').includes(latex)) return;
      const selection = NodeSelection.create(this.state.doc, pos);
      this.state = this.state.apply(this.state.tr.setSelection(selection));
    });
    return this;
  }
  type(words: string): this {
    return this.act(true, (dispatch) => {
      for (const letter of words) dispatch(this.state.tr.insertText(letter));
    });
  }
  /** Paragraphs pasted, as the browser gives them. */
  paste(...paragraphs: string[]): this {
    const { paragraph } = palimtexSchema.nodes;
    const nodes = paragraphs.map((words) => paragraph.create(null, palimtexSchema.text(words)));
    return this.act(false, (dispatch) =>
      dispatch(this.state.tr.replaceSelection(new Slice(Fragment.from(nodes), 1, 1))),
    );
  }
  cut(): this {
    return this.act(false, (dispatch) => dispatch(this.state.tr.deleteSelection()));
  }
  bold(): this {
    return this.act(false, (dispatch) => toggleBoldCommand(this.state, dispatch));
  }
  enter(): this {
    return this.act(false, (dispatch) => safeEnterCommand(this.state, dispatch));
  }
  heading(words: string): this {
    const attrs = { level: 1, latexCmd: 'section', starred: false };
    this.act(false, (dispatch) =>
      setBlockType(palimtexSchema.nodes.heading, attrs)(this.state, dispatch),
    );
    return this.type(words);
  }
  joinNext(): this {
    return this.act(false, (dispatch) => joinForward(this.state, dispatch));
  }
  backspace(): this {
    return this.act(true, (dispatch) => {
      if (safeBackspace(this.state, dispatch)) return;
      const { from } = this.state.selection;
      dispatch(this.state.tr.delete(from - 1, from));
    });
  }
  private press(step: 'undo' | 'redo'): this {
    const doc = this.shown.changeBack(step, this.state.doc);
    if (doc) this.state = this.newState(doc);
    return this;
  }
  undo = () => this.press('undo');
  redo = () => this.press('redo');

  private store(ops: SourceOp[], id = `REV-${this.revisions.length + 1}`): Revision {
    const revision: Revision = {
      revisionId: id,
      batchId: 'BATCH-1',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: ops,
      assetOps: [],
      status: 'pending',
      explanation: '',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: NOW,
      updatedAt: NOW,
    };
    this.revisions = [...this.revisions, revision];
    return revision;
  }
  private settle(id: string, status: Revision['status']): void {
    this.revisions = this.revisions.map((rev) =>
      rev.revisionId === id ? { ...rev, status } : rev,
    );
  }
  /** The view is told what the host has now. */
  private told(created?: ReadonlySet<string>): this {
    const doc = this.shown.read(
      { ...this.host(), ...(created ? { created } : {}) },
      this.state.doc,
    );
    if (doc) this.state = this.newState(doc);
    const patch = patchRevisionIdsOnMarks(this.state, this.shown.proj, FILE, this.shown.toDraw());
    if (patch) this.state = this.state.apply(patch);
    return this;
  }
  /** The view's sync is sent, the person goes on, and then the host answers. */
  stored(meanwhile: () => void = () => {}): this {
    const ops = this.shown.plan(this.state.doc);
    meanwhile();
    const created = new Set<string>();
    for (const item of ops) {
      if (item.action === 'reject') {
        const { replacement } = this.revisions.find((rev) => rev.revisionId === item.revisionId)!
          .sourceOps[0]!;
        this.settled.push(`${item.takenBack ? 'taken back' : 'rejected'}: ${replacement}`);
        this.settle(item.revisionId, 'rejected');
        continue;
      }
      if (item.action === 'supersede')
        item.oldRevisionIds.forEach((id) => this.settle(id, 'superseded'));
      for (const { sourceOps } of item.revisions)
        created.add(this.store(sourceOps as SourceOp[]).revisionId);
    }
    return this.told(created);
  }
  private op(words: string, replacement: string): SourceOp {
    const at = this.source.indexOf(words);
    if (at < 0) throw new Error(`not in the file: ${words}`);
    return makeOp(this.source, FILE, at, at + words.length, replacement, 'replace');
  }
  /** An agent's suggestion comes in. */
  arrives(...changes: [string, string][]): this {
    this.store(
      changes.map(([words, by]) => this.op(words, by)),
      `AGENT-${this.revisions.length + 1}`,
    );
    return this.told();
  }
  decide(replacement: string, status: 'accepted' | 'rejected'): this {
    const rev = this.revisions.find(
      (one) => isChangingRevision(one) && one.sourceOps[0]!.replacement === replacement,
    )!;
    this.settle(rev.revisionId, status);
    return status === 'accepted' ? this.newText(applyOps(this.source, rev.sourceOps)) : this.told();
  }
  /** Someone else changes the file; open suggestions follow their words, as in core. */
  others(...changes: [string, string][]): this {
    return this.newText(
      changes.reduce((text, [words, by]) => {
        expect(text).toContain(words);
        return text.replace(words, by);
      }, this.source),
    );
  }
  private newText(source: string): this {
    const theirs = textChanges(this.source, source);
    this.revisions = this.revisions.map((rev) => {
      if (!isChangingRevision(rev)) return rev;
      const mine = rev.sourceOps.map((op) => ({
        from: op.from,
        removed: op.expectedOriginal,
        inserted: op.replacement,
      }));
      const ops = changesAfter(mine, theirs)?.map(({ from, removed, inserted }) =>
        makeOp(source, FILE, from, from + removed.length, inserted, 'replace'),
      );
      return ops ? { ...rev, sourceOps: ops } : { ...rev, status: 'conflicting' };
    });
    this.source = source;
    return this.told();
  }

  /** The text with what is struck in `[-…-]` and what is put in in `{+…+}`. */
  get text(): string {
    const out: string[] = [];
    this.state.doc.descendants((node) => {
      if (!node.isText) return;
      const has = (name: string) => node.marks.some((mark) => mark.type.name === name);
      const words = has('bold') ? `*${node.text}*` : node.text!;
      out.push(
        has('pending_delete') ? `[-${words}-]` : has('pending_insert') ? `{+${words}+}` : words,
      );
    });
    return out.join('').replaceAll('+}{+', '').replaceAll('-][-', '');
  }
  open(): string[] {
    return this.revisions
      .filter((rev) => rev.status === 'pending')
      .flatMap((rev) => rev.sourceOps.map((op) => `${op.expectedOriginal} > ${op.replacement}`));
  }
}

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

  it('still takes back what was typed after another’s suggestion came in, there or beside it', () => {
    for (const [words, replacement] of [
      ['timed twice', 'timed'],
      ['at noon', 'at lunch'],
      ['The', 'One'],
    ] as const) {
      const view = new Suggesting().select('kettle').type('pan').stored();
      const alone = new Suggesting().arrives([words, replacement]).text;
      view.arrives([words, replacement]);
      expect(view.text).toContain('[-kettle-]{+pan+}');
      expect(view.undo().text).toBe(alone);
      expect(view.redo().text).toContain('[-kettle-]{+pan+}');
    }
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

  it('takes back one’s own around what others changed in the file, stored or not (I1)', () => {
    const view = new Suggesting()
      .select('slow')
      .type('old')
      .stored()
      .after('timed')
      .type(' and noted');
    const theirs: [string, string][] = [
      ['The', 'One'],
      ['kettle', 'big kettle'],
      ['person', 'two people'],
    ];
    const alone = new Suggesting().others(...theirs).text;
    view.others(...theirs);
    expect(view.text).toBe(
      alone.replace('slow', '[-slow-]{+old+}').replace('timed', 'timed{+ and noted+}'),
    );
    expect(view.undo().text).toBe(alone.replace('slow', '[-slow-]{+old+}'));
    expect(view.undo().text).toBe(alone);
    view.redo().redo().stored();
    expect(view.open()).toEqual(['slow > old', ' >  and noted']);
  });

  it('takes back one’s own after another of them was accepted, never the accepted one', () => {
    const view = new Suggesting().select('slow').type('old').stored().select('twice').type('once');
    view.stored().decide('old', 'accepted');
    const accepted = PLAIN.replace('slow', 'old');
    expect(view.undo().text).toBe(accepted);
    expect(view.undo().text).toBe(accepted);
    expect(view.redo().text).toBe(accepted.replace('twice', '[-twice-]{+once+}'));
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

  it('cuts a paragraph in two and takes that back, its other suggestions as they were', () => {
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
    expect(view.state.doc.childCount).toBe(2);
    expect(view.open()).toEqual(['slow > old', 'noon > dusk']);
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
      view.type('!').undo().undo().undo().undo().stored();
      expect(view.open()).toEqual(['Nobody > No one']);
    });

    it('goes back item by item, each in the text until it is taken back', () => {
      const view = new Suggesting(MIXED).after('two pots').enter().type('three pans').stored();
      view.enter().type('four lids').stored();
      expect(view.undo().undo().stored().text).toContain('two pots{+three pans+}Nobody');
      expect(view.open()).toHaveLength(1);
      // Also in a text others have changed.
      view.others(['Nobody', 'No one'], ['slow', 'old']);
      expect(view.text).toContain('two pots{+three pans+}No one');
      expect(view.stored().open()).toHaveLength(1);
      expect(view.undo().undo().stored().open()).toEqual([]);
      expect(view.redo().redo().text).toContain('two pots{+three pans+}No one');
      expect(view.stored().redo().redo().text).toContain('{+three pansfour lids+}No one');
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
      expect(joined.undo().stored().open()).toEqual([]);
      expect(joined.state.doc.childCount).toBe(2);
    });

    it('an item put in a list stays in the text while something else is taken back', () => {
      const view = new Suggesting(MIXED).after('two pots').enter().type('three pans').stored();
      expect(view.text).toContain('three pans');
      expect(view.open()).toHaveLength(1);
      goOn(view);
      expect(view.undo().undo().stored().open()).toEqual(['Nobody > No one']);
      expect(view.text).not.toContain('three pans');
    });
  });

  it('takes paragraphs pasted over words as put in after them, and gives the words back', () => {
    const view = new Suggesting().arrives(['person', 'people']).select('slow').type('old').stored();
    const before = view.text;
    view.select('over').paste('in two', 'Then it sang', 'and ').stored();
    expect(view.text).toContain('boiled [-over-]{+in twoThen it sangand +} at noon');
    expect(view.open()).toEqual([
      'person > people',
      'slow > old',
      'over > in two\n\nThen it sang\n\nand ',
    ]);
    // Drawn anew, it is the same.
    const { text } = view;
    expect(view.arrives(['twice', 'once']).text).toBe(text.replace('twice', '[-twice-]{+once+}'));
    expect(view.undo().stored().text).toBe(before.replace('twice', '[-twice-]{+once+}'));
    expect(view.state.doc.childCount).toBe(2);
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

  it('undoes everything one suggested, in any order with others, and nothing of theirs', () => {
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
            else if (step === 'agent')
              for (const v of [view, alone]) v.arrives([word, `AGENT${i}`]);
            else for (const v of [view, alone]) v.others([word, `FILE${i}`]);
            // What is stored is what is shown.
            if (step === 'store')
              expect(view.open().filter((one) => /MINE|MORE|LATE/.test(one)).length).toBe(
                new Set(view.text.match(/(MINE|MORE|LATE)\d+/g)).size,
              );
          }
          for (let i = 0; i < steps.length * 2; i++) view.undo();
          expect(view.text).toBe(alone.text);
          view.stored().stored();
          expect(view.open()).toEqual(alone.open());
          expect(view.text).toBe(alone.text);
        },
      ),
      { numRuns: 300 },
    );
  });
});
