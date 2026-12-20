/**
 * KF-D75: a Markdown note shown formatted in the middle of the window. Where everything in a
 * note is, what is hidden and drawn around the cursor, and the keys of lists and emphasis: all
 * of it on the note's own text, which stays the file's character for character (no DOM).
 */
import {
  EditorSelection,
  EditorState,
  type StateCommand,
  type TransactionSpec,
} from '@codemirror/state';
import { EditorView, type DecorationSet } from '@codemirror/view';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { formattedMarkdown } from '../src/workbench/markdown-editor.js';
import {
  continueList,
  indentLess,
  indentMore,
  insertLink,
  removeMark,
  toggleEm,
  toggleStrong,
} from '../src/workbench/markdown-keys.js';
import {
  headingSlug,
  linkTarget,
  markdownStructure,
  type Span,
} from '../src/workbench/markdown-structure.js';

const cut = (text: string, { from, to }: Span) => text.slice(from, to);
/** The lines of a kind, as their text. */
const linesOf = (text: string, kind: string) =>
  markdownStructure(text)
    .lines.filter((line) => line.kind === kind)
    .map(({ at, level }) => `${level} ${text.slice(at).split('\n')[0]}`);
const styled = (text: string) =>
  markdownStructure(text).styled.map(
    (s) => `${s.style} ${cut(text, s)}${s.href ? ` → ${s.href}` : ''}`,
  );
const marks = (text: string) => markdownStructure(text).marks.map((mark) => cut(text, mark));

describe('KF-D75: where everything in a note is', () => {
  it('headings of both kinds, with their marks', () => {
    const text = '# Reading list #\n\nFirst things\n===\n\n### Deeper *still*\n#hashtag\n';
    expect(linesOf(text, 'heading')).toEqual([
      '1 # Reading list #',
      '1 First things',
      '1 ===',
      '3 ### Deeper *still*',
    ]);
    expect(marks(text)).toEqual(['# ', ' #', '===', '### ', '*', '*']);
  });

  it('emphasis, code, links and strikes, also one inside another and over a line end', () => {
    expect(styled('**Two** things: *one*, _the other_, ~~none~~ and `a * b`')).toEqual([
      'strong Two',
      'em one',
      'em the other',
      'strike none',
      'code a * b',
    ]);
    expect(styled('**bold with *italic* in it**')).toEqual([
      'strong bold with *italic* in it',
      'em italic',
    ]);
    expect(styled('**over\ntwo lines**')).toEqual(['strong over\ntwo lines']);
    expect(
      styled('See [the **guide**](notes/guide.md "Guide") and <https://example.org/a>.'),
    ).toEqual([
      'link the **guide** → notes/guide.md',
      'strong guide',
      'link https://example.org/a → https://example.org/a',
    ]);
    expect(styled('https://example.org/a_b_c, and [two](a(1).md)')).toEqual([
      'link https://example.org/a_b_c → https://example.org/a_b_c',
      'link two → a(1).md',
    ]);
  });

  it('leaves alone what only looks like Markdown', () => {
    for (const text of [
      'snake_case_name and 2 * 3 * 4',
      'a \\*star\\* and \\_under\\_',
      'costs $5 and $6',
      '#tag and 1998. was a year',
      '\\citep{smith_2020} and \\label{fig_a_b}',
    ])
      expect([text, ...styled(text), ...marks(text)]).toEqual([text]);
    expect(styled('$x_i * y_i$ and $$a_b$$')).toEqual(['math $x_i * y_i$', 'math $$a_b$$']);
  });

  it('lists inside lists, numbered and to-do', () => {
    const text = [
      '- apples',
      '  goes on',
      '  - pears',
      '    1. first',
      '    2. second',
      '- [ ] to do',
      '- [x] done',
      '',
      'After it.',
    ].join('\n');
    expect(linesOf(text, 'item')).toEqual([
      '0 - apples',
      '1   - pears',
      '2     1. first',
      '2     2. second',
      '0 - [ ] to do',
      '0 - [x] done',
    ]);
    expect(linesOf(text, 'item-more')).toEqual(['0   goes on']);
    const { bullets } = markdownStructure(text);
    expect(bullets.map((bullet) => [cut(text, bullet), bullet.task?.done])).toEqual([
      ['- ', undefined],
      ['- ', undefined],
      ['- [ ] ', false],
      ['- [x] ', true],
    ]);
    expect(bullets.flatMap(({ task }) => (task ? [text[task.at]] : []))).toEqual([' ', 'x']);
    expect(styled(text)).toEqual(['number 1. ', 'number 2. ']);
  });

  it('quotes, rules, code blocks and a block of keys at the top', () => {
    const text = [
      '---',
      'title: Plan',
      '---',
      '> said **once**',
      '>> and again',
      '',
      '---',
      '```python title',
      '# not a heading',
      '```',
      'end',
    ].join('\n');
    expect(linesOf(text, 'front-matter')).toHaveLength(3);
    expect(linesOf(text, 'quote')).toEqual(['1 > said **once**', '2 >> and again']);
    expect(linesOf(text, 'heading')).toEqual([]);
    expect(linesOf(text, 'code-first')).toEqual(['0 ```python title']);
    expect(linesOf(text, 'code-last')).toEqual(['0 ```']);
    const found = markdownStructure(text);
    expect(found.codeBlocks.map(({ language }) => language)).toEqual(['python']);
    expect(found.rules.map((rule) => cut(text, rule))).toEqual(['---']);
  });

  it('a code block that is not closed yet goes to the end', () => {
    const text = 'before\n~~~\n**as typed**';
    expect(linesOf(text, 'code-last')).toEqual(['0 **as typed**']);
    expect(styled(text)).toEqual([]);
    expect(marks(text)).toEqual(['~~~']);
  });

  it('a code block in a quote ends with the quote; ```one line``` is words in code', () => {
    const text = '> ```\n> a\n> ```\n> **b**\n\n> ```\n> c\n**d**\n\n```e```';
    expect(linesOf(text, 'code-last')).toEqual(['0 > ```', '0 > c']);
    expect(styled(text)).toEqual(['strong b', 'strong d', 'code e']);
  });

  it('tables with their cells, and pictures', () => {
    const text = [
      '| Dish | Cost |',
      '|:-----|-----:|',
      '| Soup \\| bread | 4 |',
      '| Cake |',
      '',
      '![The plan](figures/plan%20a.png)',
      'text ![small](x.png) text',
    ].join('\n');
    const { tables, pictures } = markdownStructure(text);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.rows.map((row) => row.map((cell) => cut(text, cell)))).toEqual([
      ['Dish', 'Cost'],
      ['Soup \\| bread', '4'],
      ['Cake'],
    ]);
    expect(tables[0]!.align).toEqual(['left', 'right']);
    expect(pictures.map(({ src, alt, alone }) => [src, alt, alone])).toEqual([
      ['figures/plan%20a.png', 'The plan', true],
      ['x.png', 'small', false],
    ]);
  });

  it('any text: every position is in it, in order, and marks are only Markdown’s own characters', () => {
    const piece = fc.constantFrom(
      ...[
        '# ',
        '- ',
        '1. ',
        '> ',
        '**',
        '*',
        '_',
        '`',
        '```',
        '~~',
        '|',
        '|-|',
        '[',
        '](',
        ')',
        '![',
      ],
      ...[
        '\n',
        '\n\n',
        '  ',
        '\t',
        'word',
        'é漢',
        'x.png',
        '---',
        '[ ] ',
        '$',
        '\\',
        'https://a.org',
      ],
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 40 }), (pieces) => {
        const text = pieces.join('');
        const found = markdownStructure(text);
        const spans: Span[] = [
          ...found.styled,
          ...found.marks,
          ...found.bullets,
          ...found.pictures,
          ...found.tables,
          ...found.codeBlocks,
          ...found.rules,
        ];
        for (const { from, to } of spans) {
          expect(from).toBeGreaterThanOrEqual(0);
          expect(to).toBeGreaterThanOrEqual(from);
          expect(to).toBeLessThanOrEqual(text.length);
        }
        for (const line of found.lines)
          expect(line.at === 0 || text[line.at - 1] === '\n').toBe(true);
        // Words never disappear, except in a link's address, a picture or a code block's first line.
        for (const mark of found.marks)
          if (/word|é漢/.test(cut(text, mark)))
            expect(cut(text, mark)).toMatch(/^\]\(.*\)$|^\s*(?:```|~~~)/s);
      }),
      { numRuns: 500 },
    );
  });
});

describe('KF-D75: where a note’s links go', () => {
  it('files are found from the note, web pages stay web pages, nothing leaves the folder', () => {
    expect(linkTarget('notes/plan.md', 'guide.md#Set%20up')).toEqual({
      kind: 'file',
      path: 'notes/guide.md',
      heading: 'Set up',
    });
    expect(linkTarget('notes/plan.md', '../figures/a%20b.png')).toEqual({
      kind: 'file',
      path: 'figures/a b.png',
    });
    expect(linkTarget('plan.md', '/main.tex')).toEqual({ kind: 'file', path: 'main.tex' });
    expect(linkTarget('plan.md', '#next-steps')).toEqual({
      kind: 'heading',
      heading: 'next-steps',
    });
    expect(linkTarget('plan.md', 'https://example.org/a')).toEqual({
      kind: 'web',
      url: 'https://example.org/a',
    });
    for (const href of ['../outside.md', 'javascript:alert(1)', 'file:///etc/hosts', '', 'a/..'])
      expect(linkTarget('plan.md', href)).toBeUndefined();
    expect(linkTarget('plan.md', '100%.md')).toEqual({ kind: 'file', path: '100%.md' });
  });

  it('names a heading as links write it', () => {
    expect(headingSlug('Next steps: the *plan* (v2)')).toBe('next-steps-the-plan-v2');
  });
});

/** A state from text with `‸` where the cursor is, or `«` and `»` around what is chosen. */
function stateOf(marked: string, extensions: ReturnType<typeof formattedMarkdown>[] = []) {
  const text = marked.replace(/[‸«»]/g, '');
  const [from, to] = marked.includes('‸')
    ? [marked.indexOf('‸'), marked.indexOf('‸')]
    : [marked.indexOf('«'), marked.indexOf('»') - 1];
  return EditorState.create({
    doc: text,
    selection: from < 0 ? undefined : EditorSelection.range(from, to),
    extensions,
  });
}

/** What a key makes of a text; undefined when it leaves the key to the editor. */
function press(command: StateCommand, marked: string): string | undefined {
  let state = stateOf(marked);
  const taken = command({ state, dispatch: (tr) => (state = tr.state) });
  if (!taken) return undefined;
  const { from, to, empty } = state.selection.main;
  const text = state.sliceDoc();
  return empty
    ? `${text.slice(0, from)}‸${text.slice(from)}`
    : `${text.slice(0, from)}«${text.slice(from, to)}»${text.slice(to)}`;
}

describe('KF-D75: the keys of a note', () => {
  it('⌘B and ⌘I put marks around the words chosen or the word at the cursor, and take them off', () => {
    expect(press(toggleStrong, 'one «two» three')).toBe('one **«two»** three');
    expect(press(toggleStrong, 'one **«two»** three')).toBe('one «two» three');
    expect(press(toggleEm, 'one tw‸o three')).toBe('one *tw‸o* three');
    expect(press(toggleEm, 'one *tw‸o* three')).toBe('one tw‸o three');
    expect(press(toggleEm, '**«bold»**')).toBe('***«bold»***');
    expect(press(toggleStrong, 'a ‸ b')).toBe('a **‸** b');
  });

  it('⌘K makes a link of the words and waits for where it goes', () => {
    expect(press(insertLink, 'see «the guide» now')).toBe('see [the guide](‸) now');
    expect(press(insertLink, 'see ‸')).toBe('see [‸]()');
  });

  it('Enter goes on with a list, a to-do list, a numbered one and a quote', () => {
    expect(press(continueList, '- one‸')).toBe('- one\n- ‸');
    expect(press(continueList, '  * on‸e')).toBe('  * on\n  * ‸e');
    expect(press(continueList, '- [x] done‸')).toBe('- [x] done\n- [ ] ‸');
    expect(press(continueList, '> said‸')).toBe('> said\n> ‸');
    expect(press(continueList, '> - said‸')).toBe('> - said\n> - ‸');
    expect(press(continueList, '1. one‸\n2. two\n   more\n3. three\n\n4. other')).toBe(
      '1. one\n2. ‸\n3. two\n   more\n4. three\n\n4. other',
    );
    expect(press(continueList, 'plain‸')).toBeUndefined();
    expect(press(continueList, '‸- one')).toBeUndefined();
  });

  it('Enter on an empty item ends the list, one level at a time', () => {
    expect(press(continueList, '- one\n- ‸')).toBe('- one\n‸');
    expect(press(continueList, '- one\n  - ‸')).toBe('- one\n- ‸');
    expect(press(continueList, '- [ ] ‸')).toBe('‸');
    expect(press(continueList, '> said\n> ‸')).toBe('> said\n‸');
    expect(press(continueList, '> - ‸')).toBe('> ‸');
  });

  it('Backspace after a mark takes the whole mark, and only there', () => {
    expect(press(removeMark, '## ‸Title')).toBe('‸Title');
    expect(press(removeMark, '- ‸one')).toBe('‸one');
    expect(press(removeMark, '  - [ ] ‸one')).toBe('‸one');
    expect(press(removeMark, '> ‸said')).toBe('‸said');
    expect(press(removeMark, '> - ‸said')).toBe('> ‸said');
    expect(press(removeMark, '## T‸itle')).toBeUndefined();
    expect(press(removeMark, 'a - ‸b')).toBeUndefined();
  });

  it('Tab and ⇧Tab move items in and out; elsewhere they are the editor’s', () => {
    expect(press(indentMore, '- one\n- tw‸o')).toBe('- one\n  - tw‸o');
    expect(press(indentMore, '1. one\n2. tw‸o')).toBe('1. one\n   2. tw‸o');
    expect(press(indentLess, '- one\n  - tw‸o')).toBe('- one\n- tw‸o');
    expect(press(indentMore, 'wor‸ds')).toBeUndefined();
  });
});

describe('KF-D75: what a note looks like around the cursor', () => {
  const deps = {
    note: 'notes/plan.md',
    picture: () => Promise.resolve(undefined),
    openFile: () => undefined,
    openWeb: () => undefined,
  };
  /** The text as drawn: hidden characters left out, what is drawn in their place in ⟨⟩. */
  function drawn(state: EditorState): string {
    const text = state.sliceDoc();
    const gone: { from: number; to: number; put: string }[] = [];
    for (const set of state.facet(EditorView.decorations) as readonly DecorationSet[]) {
      for (const at = set.iter(); at.value; at.next()) {
        const { widget } = at.value.spec as { widget?: { constructor: { name: string } } };
        const name = widget?.constructor.name.replace('Widget', '').toLowerCase();
        if (at.to > at.from && !at.value.spec.class) {
          if (name || !at.value.spec.attributes)
            gone.push({ from: at.from, to: at.to, put: name ? `⟨${name}⟩` : '' });
        } else if (widget) gone.push({ from: at.from, to: at.to, put: `⟨${name}⟩` });
      }
    }
    let out = '';
    let from = 0;
    for (const { from: start, to, put } of gone.sort((a, b) => a.from - b.from || b.to - a.to)) {
      if (start < from) continue;
      out += text.slice(from, start) + put;
      from = to;
    }
    return out + text.slice(from);
  }
  const open = (marked: string) => stateOf(marked, [formattedMarkdown(deps)]);
  const focused = (state: EditorState) => {
    const [effect] = state.facet(EditorView.focusChangeEffect);
    return state.update({ effects: effect!(state, true)! }).state;
  };
  const go = (state: EditorState, at: number, more: TransactionSpec = {}) =>
    focused(state).update({ selection: { anchor: at }, userEvent: 'select', ...more }).state;

  const NOTE = '# Plan\n\nSee **this** and [that](a.md).\n\n- one\n- [ ] two';

  it('opens clean, also with the keyboard in it: the cursor at the start unfolds nothing', () => {
    const clean = 'Plan\n\nSee this and that.\n\n⟨bullet⟩one\n⟨bullet⟩two';
    expect(drawn(open(NOTE))).toBe(clean);
    expect(drawn(focused(open(NOTE)))).toBe(clean);
  });

  it('shows the marks of what the cursor is in, and hides them when it leaves', () => {
    const state = go(open(NOTE), NOTE.indexOf('this'));
    expect(drawn(state)).toContain('See **this** and that.');
    expect(drawn(go(state, NOTE.indexOf('that')))).toContain('See this and [that](a.md).');
    const [effect] = state.facet(EditorView.focusChangeEffect);
    expect(drawn(state.update({ effects: effect!(state, false)! }).state)).toContain(
      'See this and that.',
    );
  });

  it('a heading’s and an item’s marks stay hidden while its words are written', () => {
    expect(drawn(go(open(NOTE), 4))).toMatch(/^Plan\n/);
    expect(drawn(go(open(NOTE), 0))).toMatch(/^# Plan\n/);
    const item = NOTE.indexOf('one');
    expect(drawn(go(open(NOTE), item))).toContain('⟨bullet⟩one');
    expect(drawn(go(open(NOTE), item - 1))).toContain('- one');
  });

  it('draws tables, pictures and rules, and gives their Markdown back to write in', () => {
    const note = 'a\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n![p](p.png)\n\n---\n\nb';
    expect(drawn(open(note))).toBe('a\n\n⟨table⟩\n\n⟨picture⟩\n\n\n\nb');
    expect(drawn(go(open(note), note.indexOf('x |')))).toContain('| x | y |\n|---|---|\n| 1 | 2 |');
    // The picture stays below its Markdown.
    expect(drawn(go(open(note), note.indexOf('p.png')))).toContain('![p](p.png)⟨picture⟩');
    expect(drawn(go(open(note), note.indexOf('---\n\nb')))).toContain('\n---\n');
  });

  it('follows typing: what is written becomes formatted once it is complete', () => {
    let state = go(open(''), 0);
    const type = (text: string) => {
      for (const char of text) {
        const at = state.selection.main.head;
        state = state.update({
          changes: { from: at, insert: char },
          selection: { anchor: at + 1 },
          userEvent: 'input.type',
        }).state;
      }
    };
    type('## Ne');
    expect(drawn(state)).toBe('Ne');
    type('xt\n- **one** ');
    expect(drawn(state)).toBe('Next\n⟨bullet⟩one ');
    expect(state.sliceDoc()).toBe('## Next\n- **one** ');
  });
});
