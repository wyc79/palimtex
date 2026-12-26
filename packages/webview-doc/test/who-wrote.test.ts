import { describe, expect, it } from 'vitest';
import { CHANGE_COLORS, type Writer, colorsStyle, readColors } from '@palimtex/core/browser';
import { writerTitle } from '@palimtex/webview-doc';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SRC, Suggesting } from './support/suggesting.js';

const BO: Writer = { kind: 'human', name: 'bo' };

/** The first paragraph of the text, as its changes are coloured. */
const first = (view: Suggesting) => view.colored.split('.')[0]!;

describe('KF-D132 changes typed inside an agent’s suggestion keep whose they are, in the text', () => {
  const agents = () => new Suggesting().arrives(['slow kettle', 'large old kettle']);

  it('original: what a person types in an agent’s words has their colour at once, and once it is stored', () => {
    const view = agents();
    expect(first(view)).toBe('The [-@slow kettle-]{+@large old kettle+} boiled over at noon');
    view.before('old kettle').type('very ');
    const typed = 'The [-@slow kettle-]{+@large +}{+very +}{+@old kettle+} boiled over at noon';
    expect(first(view)).toBe(typed);
    view.stored();
    expect(first(view)).toBe(typed);
    expect(view.open()).toEqual(['slow kettle > large very old kettle']);
    // Drawn anew from what is stored.
    expect(first(view.reopened())).toBe(typed);
  });

  it('v9: words deleted from it stay in sight, struck by the person', () => {
    const view = agents().select('old ').cut();
    const taken = 'The [-@slow kettle-]{+@large +}(-old -){+@kettle+} boiled over at noon';
    expect(first(view)).toBe(taken);
    expect(first(view.stored().reopened())).toBe(taken);
    expect(view.paragraphs[0]).toBe('The large kettle boiled over at noon.');
  });

  it('v10: ⌘Z gives the agent its words back, and ⌘Y the person theirs', () => {
    const view = agents().select('large').type('huge').stored();
    const edited = 'The [-@slow kettle-](-large-){+huge+}{+@ old kettle+} boiled over at noon';
    expect(first(view)).toBe(edited);
    view.undo();
    expect(first(view)).toBe('The [-@slow kettle-]{+@large old kettle+} boiled over at noon');
    view.stored();
    expect(first(view.reopened())).toBe(
      'The [-@slow kettle-]{+@large old kettle+} boiled over at noon',
    );
    expect(first(view.redo())).toBe(edited);
  });

  it('v11: beside it: the paper’s words the person strikes are struck by them', () => {
    const view = agents().select(' boiled').cut().stored();
    expect(first(view)).toBe('The [-@slow kettle-]{+@large old kettle+}[- boiled-] over at noon');
  });

  it('v12: one of an agent’s several changes edited: the others stay the agent’s, and all one suggestion', () => {
    const view = new Suggesting()
      .arrives(['slow', 'large'], ['noon', 'midday'], ['timed', 'measured'])
      .after('mid')
      .type('sum');
    view.stored();
    expect(view.open()).toEqual(['slow > large', 'noon > midsumday', 'timed > measured']);
    expect(view.revisions.filter((rev) => rev.status === 'pending')).toHaveLength(1);
    expect(view.reopened().colored).toBe(
      'The [-@slow-]{+@large+} kettle boiled over at [-@noon-]{+@mid+}{+sum+}{+@day+}.' +
        'Every station was [-@timed-]{+@measured+} twice by the same person.',
    );
  });

  it('v13: a co-author’s words have a person’s colour, and say whose they are', () => {
    const view = new Suggesting().arrivesFrom(BO, ['slow kettle', 'large old kettle']);
    view.select('old ').cut().stored();
    expect(first(view)).toBe('The [-slow kettle-]{+large +}(-old -){+kettle+} boiled over at noon');
    expect(writerTitle({ by: BO }, 'ana')).toBe('bo’s words');
    expect(writerTitle({ by: BO, takenOutBy: { kind: 'human', name: 'ana' } }, 'ana')).toBe(
      'bo’s words, taken out by you',
    );
    expect(writerTitle({ by: { kind: 'human', name: 'ana' } }, 'ana')).toBe('Your words');
  });

  it('v14: formatted words, a formula and a citation in an agent’s suggestion', () => {
    const view = new Suggesting(SRC).arrives([
      'over at noon',
      'over \\emph{by the hour} $t = 12$ \\cite{ward2019} here',
    ]);
    view.after('by the ').type('quiet ').stored();
    expect(first(view.reopened())).toBe(
      'The slow kettle boiled [-@over at noon-]{+@over by the +}{+quiet +}{+@hour $t = 12$ \\cite{ward2019} here+}',
    );
    expect(view.open()).toEqual([
      'over at noon > over \\emph{by the quiet hour} $t = 12$ \\cite{ward2019} here',
    ]);
  });

  it('v37: a percent sign in an agent’s suggestion is one sign: typed beside, taken out, and one typed into it', () => {
    const is = (edit: (view: Suggesting) => Suggesting, now: string, colored: string) => {
      const view = edit(new Suggesting().arrives(['at noon', 'at noon, 50\\% more']));
      const shown = first(view);
      expect(shown).toBe(`The slow kettle boiled over [-@at noon-]${colored}`);
      view.stored();
      expect(view.open()).toEqual([`at noon > ${now}`]);
      expect(first(view.reopened())).toBe(shown);
    };
    is(
      (view) => view.after(' more').type(' of it'),
      'at noon, 50\\% more of it',
      '{+@at noon, 50\\% more+}{+ of it+}',
    );
    is(
      (view) => view.before(' more').backspace(),
      'at noon, 50 more',
      '{+@at noon, 50+}(-\\%-){+@ more+}',
    );
    is(
      (view) => view.after(' more').type(', 5%'),
      'at noon, 50\\% more, 5\\%',
      '{+@at noon, 50\\% more+}{+, 5\\%+}',
    );
  });

  it('v15: typing one’s own changes nothing of how it is drawn', () => {
    const view = new Suggesting().after('slow').type(' and old').stored();
    expect(first(view)).toBe('The slow{+ and old+} kettle boiled over at noon');
  });
});

describe('the colours of changes a person can choose (KF D132)', () => {
  it('v16: the usual ones are those of the stylesheet every view has', () => {
    const file = fileURLToPath(new URL('../src/change-colors.css', import.meta.url));
    const css = fs.readFileSync(file, 'utf8');
    for (const { css: name, usual } of Object.values(CHANGE_COLORS)) {
      expect(css).toContain(`${name}: ${usual};`);
    }
  });

  it('v17: takes what is a colour from what was saved, and nothing else', () => {
    expect(
      readColors({ agentAdded: '#123ABC', comment: 'red', other: '#ffffff', todo: 4 }),
    ).toEqual({ agentAdded: '#123abc' });
    expect(readColors({ personAdded: CHANGE_COLORS.personAdded.usual })).toEqual({});
    for (const nothing of [undefined, null, 'x', []]) expect(readColors(nothing)).toEqual({});
    expect(colorsStyle({ agentAdded: '#123abc', todo: '#000001' })).toBe(
      '--ptx-agent-added: #123abc; --ptx-todo: #000001',
    );
  });
});
