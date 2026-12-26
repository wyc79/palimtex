/** Suggesting at the edges of formatted words, and where no words are (KF D133). */
import fc from 'fast-check';
import type { Node as PMNode } from 'prosemirror-model';
import { describe, expect, it } from 'vitest';
import { applyOps } from '@palimtex/core/browser';
import { palimtexSchema, projectLatexToDoc, serializeBlockNode } from '@palimtex/webview-doc';
import { Suggesting } from './support/suggesting.js';

/** How deep braces are open at the end; -1 once one closes that none opened. */
function openBraces(latex: string): number {
  let open = 0;
  for (const [brace] of latex.matchAll(/\\[\\{}]|[{}]/g)) {
    if (brace === '{') open += 1;
    if (brace === '}') open -= 1;
    if (open < 0) return -1;
  }
  return open;
}

/**
 * Halves of pairs whose other half is not there: a brace, an environment's `\\begin` or `\\end`, and
 * in each paragraph a `$` or a format's brace, which LaTeX does not take over its end.
 */
function halves(latex: string): string[] {
  const found: string[] = [];
  const open: string[] = [];
  const token = /\\[\\{}$%]|\\(?:begin|end)\{\w+\}|\\(?:textbf|emph|underline)\{|[{}$]|\n\n/g;
  for (const [sign] of latex.matchAll(token)) {
    if (/^\\[\\{}$%]/.test(sign)) continue;
    const last = open.at(-1) ?? '';
    if (sign === '\n\n') {
      while (/^(?:\$|\\(?!begin))/.test(open.at(-1) ?? '')) found.push(open.pop()!);
    } else if (sign === '$') {
      if (last === '$') open.pop();
      else open.push(sign);
    } else if (sign.startsWith('\\end')) {
      if (last === sign.replace('end', 'begin')) open.pop();
      else found.push(sign);
    } else if (sign === '}') {
      if (last.endsWith('{')) open.pop();
      else found.push(sign);
    } else open.push(sign);
  }
  return [...found, ...open];
}

/** What a document says, formats told in the order of the schema's marks, without empty lines. */
function read(doc: PMNode): string[] {
  const lines: string[] = [];
  doc.descendants((node) => {
    if (!node.isTextblock) return node.isLeaf ? undefined : true;
    const { paragraph } = palimtexSchema.nodes;
    const words: PMNode[] = [];
    node.forEach((child) => {
      const has = (name: string) => child.marks.some((mark) => mark.type.name === name);
      if (has('pending_delete') && !has('pending_insert')) return;
      const marks = child.marks.filter(({ type }) => !type.name.startsWith('pending_'));
      words.push(child.mark(marks));
    });
    const latex = serializeBlockNode(paragraph.create(null, words)).trim();
    if (latex) lines.push(latex);
    return false;
  });
  return lines;
}

/** The file as it is with every stored suggestion accepted, and after each one alone. */
function check(view: Suggesting): void {
  const ops = view.stored().pending();
  for (const op of ops)
    expect([op.expectedOriginal, op.replacement, openBraces(applyOps(view.source, [op]))]).toEqual([
      op.expectedOriginal,
      op.replacement,
      0,
    ]);
  expect(read(projectLatexToDoc(applyOps(view.source, ops)).doc)).toEqual(read(view.state.doc));
  // Nothing is left to store, and nothing is there twice.
  const before = view.revisions.length;
  expect(view.stored().revisions).toHaveLength(before);
}

const FORMATTED = [
  'The slow \\textbf{kettle} boiled over \\emph{at noon}, \\underline{sang \\textbf{very} loudly}.',
  '',
  'Every station was \\emph{timed twice} by \\textbf{one} person.',
  '',
].join('\n');

describe('KF-D137 a heading cut in two, its text on the next line', () => {
  it('Enter in the middle of a heading stores the break alone, and it is drawn as that again', () => {
    const view = new Suggesting('\\section{Boiling water}\nIt sang.\n').after('Boil').enter();
    const shown = view.text;
    check(view);
    expect(view.open()).toEqual([' > }\n\n\\section{']);
    expect(view.reopened().text).toBe(shown);
  });
});

describe('KF-D137 v21: a percent sign typed in Suggesting', () => {
  it.each(['Boiling', 'It sang.', 'Cups', 'A kettle.'])(
    'after “%s” is stored as the sign',
    (words) => {
      const source = [
        '\\section{Boiling}',
        '',
        'It sang.',
        '',
        '\\begin{itemize}\n  \\item Cups\n\\end{itemize}',
        '',
        '\\begin{figure}\n\\includegraphics{kettle}\n\\caption{A kettle.}\n\\end{figure}',
        '',
      ].join('\n');
      const view = new Suggesting(source).after(words).type(' 5%').type(' of');
      check(view);
      expect(view.open()).toEqual([' >  5\\% of']);
      const shown = view.text;
      expect(view.reopened().text).toBe(shown);
      expect(view.undo().undo().undo().undo().undo().undo().stored().open()).toEqual([]);
      expect(view.text).not.toContain('5');
    },
  );

  it('one ⌘Z takes it back, and one Backspace takes it out', () => {
    const view = new Suggesting('It sang.\n').after('sang').type('%');
    expect(view.stored().open()).toEqual([' > \\%']);
    expect(view.undo().stored().open()).toEqual([]);
    expect(view.type('%').backspace().stored().open()).toEqual([]);
  });
});

describe('KF-D133 suggestions at the edges of formatted words', () => {
  it.each<[string, (view: Suggesting) => Suggesting, string]>([
    ['Enter after a bold word', (v) => v.after('kettle').enter(), ' > \n\n'],
    ['Enter and words after it', (v) => v.after('kettle').enter().type('Then'), ' > \n\nThen'],
    ['plain words typed after it', (v) => v.after('kettle').plain().type(' pot'), ' >  pot'],
    ['paragraphs pasted after it', (v) => v.after('kettle').paste('One', 'two'), ''],
    ['words struck across its end', (v) => v.selectFrom('tle', 6).cut(), 'tle} bo > }'],
  ])('%s keeps the braces', (_name, act, stored) => {
    const view = act(new Suggesting(FORMATTED));
    check(view);
    if (stored) expect(view.open()).toEqual([stored]);
    const shown = view.text;
    expect(view.undo().undo().stored().open()).toEqual([]);
    expect(view.redo().redo().text).toBe(shown);
    check(view);
  });

  it('a word typed over the first of formatted ones is stored once after ⌘Z and ⌘Y', () => {
    const view = new Suggesting(FORMATTED).select('timed').type('seen').undo().redo();
    expect(view.text).toContain('[-timed-]{+seen+} twice');
    check(view);
    expect(view.open()).toHaveLength(1);
    expect(view.undo().stored().open()).toEqual([]);
  });

  it('nor is it stored twice when a suggestion or a pull comes in before it is stored', () => {
    for (const comes of [
      (view: Suggesting) => view.arrives(['slow', 'old']),
      (view: Suggesting) => view.others(['The slow', 'One very slow']),
    ]) {
      const view = comes(new Suggesting(FORMATTED).select('timed').type('seen'));
      check(view);
      expect(view.text).toContain('[-timed-]{+seen+} twice');
    }
  });

  it('⌘Z of what was typed after a format was changed stores the format once, no command cut in two', () => {
    for (const [words, stored] of [
      ['very', '\\textbf{very} > very'],
      ['timed', '\\emph{timed > \\textbf{\\emph{timed}}\\emph{'],
    ] as const) {
      const view = new Suggesting(FORMATTED).select(words).bold();
      expect(
        view
          .after(words === 'very' ? 'slow' : 'station')
          .type(' x')
          .undo()
          .stored()
          .open(),
      ).toEqual([stored]);
      check(view);
      expect(view.over).toBe('');
    }
  });

  it.each<[string, (view: Suggesting) => Suggesting, string]>([
    ['Enter over some words', (v) => v.selectFrom('imed twice', 6).enter(), 'Every st'],
    [
      'Enter over the last words after pasted paragraphs',
      (v) => v.before('The slow').paste('One', 'two').across('ery', '.').enter(),
      'One',
    ],
    [
      'Enter over the last words and at the start',
      (v) => v.across('oudly', '.').enter().after('T').enter(),
      'T',
    ],
    [
      'two changes of a paragraph with a format in another',
      (v) => v.before('loudly').backspace().before('he slow').backspace().after('very').type('x y'),
      'T',
    ],
    [
      'two paragraphs joined, and cut there again over some words',
      (v) => v.before('Every').backspace().selectFrom('oudly', 6).enter(),
      'The slow',
    ],
    [
      'two paragraphs joined, and Enter before them',
      (v) => v.before('Every').backspace().before('The slow').enter(),
      'The slow',
    ],
  ])('⌘Z of what was typed after %s leaves that in the text', (_name, act, where) => {
    const view = act(new Suggesting(FORMATTED));
    const { paragraphs } = view;
    expect(view.before(where).type('x y').undo().over).toBe('');
    expect(view.paragraphs).toEqual(paragraphs);
    check(view);
  });

  it('a space typed over a letter is stored once, with ⌘Z of what was typed after it', () => {
    const list = '\\begin{itemize}\n  \\item One pot\n  \\item Two\n\\end{itemize}\n';
    const view = new Suggesting(list).selectFrom('One pot', 1).type(' ').after('Two').type(' more');
    expect(view.undo().stored().open()).toEqual(['O >  ']);
    expect(view.over).toBe('');
  });

  it('is stored as the page shows it also where a line of the file ends', () => {
    const view = new Suggesting('The slow kettle\nboiled over.\n').after('kettle').enter();
    expect(view.paragraphs).toEqual(['The slow kettle', ' boiled over.']);
    expect(view.stored().open()).toEqual([' > \n ']);
    expect(applyOps(view.source, view.pending())).toBe('The slow kettle\n\n boiled over.\n');
  });

  it.each<[string, (view: Suggesting) => Suggesting, Record<string, string[]>]>([
    [
      'typed over across its start',
      (v) => v.across('was', 'tim').type('is'),
      {
        gets: [' > is', 'tim > '],
        once: ['was \\emph{tim > is\\emph{'],
        plain: ['was  > is', 'tim > '],
      },
    ],
    [
      'struck across its end',
      (v) => v.across('wice', ' by').cut(),
      { gets: ['wice} by > }'], once: [' by > '], plain: ['wice > ', ' by > '] },
    ],
    [
      'bold across its start',
      (v) => v.across('was', 'timed').bold(),
      {
        gets: [],
        once: ['was \\emph{timed > \\textbf{was \\emph{timed}}\\emph{'],
        plain: [],
      },
    ],
    [
      'plain words typed in it',
      (v) => v.after('timed').plain().type(' and'),
      {
        gets: [' > } and\\emph{'],
        once: [' > } and\\emph{'],
        plain: [' >  and'],
      },
    ],
  ])('%s keeps no half of the format when others change it there', (_name, act, stored) => {
    const paper = 'The slow kettle boiled.\n\nEvery station was \\emph{timed twice} by one.\n';
    const pulls: Record<string, [string, string]> = {
      gets: ['was', 'gets'],
      once: ['twice', 'once'],
      plain: ['\\emph{timed twice}', 'timed twice'],
    };
    for (const [name, change] of Object.entries(pulls)) {
      const view = act(new Suggesting(paper)).others(change);
      expect([name, view.stored().open()]).toEqual([name, stored[name]]);
      const accepted = applyOps(view.source, view.pending());
      expect([name, openBraces(accepted)]).toEqual([name, 0]);
      // A strike beside words put in at the edge of a format is drawn over the text.
      if (!view.over) check(view);
      else expect(view.over).toMatch(/^[^/]*\[-[a-z ]+-\]\{\+\+\}[^/]*$/);
    }
  });

  it('never leaves a brace open or a word stored that is not shown, whatever is done (property)', () => {
    const acts = fc.oneof(
      fc.record({
        act: fc.constantFrom('type', 'cut', 'back', 'enter'),
        at: fc.nat(),
        to: fc.nat(12),
      }),
      fc.record({
        act: fc.constantFrom('type', 'cut', 'back', 'paste', 'plain'),
        at: fc.nat(),
        to: fc.nat(3),
      }),
      fc.record({ act: fc.constantFrom('undo', 'undo', 'redo', 'store') }),
    );
    fc.assert(
      fc.property(fc.array(acts, { minLength: 1, maxLength: 7 }), (steps) => {
        const view = new Suggesting(FORMATTED);
        for (const step of steps) {
          if (!('at' in step)) {
            if (step.act === 'store') check(view);
            else if (step.act === 'undo') view.undo();
            else view.redo();
            continue;
          }
          view.anywhere(step.at, step.act === 'back' || step.act === 'plain' ? 0 : step.to);
          if (step.act === 'type') view.type('x y');
          else if (step.act === 'cut') view.cut();
          else if (step.act === 'back') view.backspace();
          else if (step.act === 'enter') view.enter();
          else if (step.act === 'paste') view.paste('One', 'two');
          else view.plain().type('q');
        }
        check(view);
      }),
      { numRuns: 400 },
    );
  });

  it('KF-D144 original: Enter over some words, a format there changed by another, then typing at the start', () => {
    const view = new Suggesting(FORMATTED)
      .selectFrom('at noon', 8)
      .enter()
      .others(['at noon', 'at dusk']);
    // The break ends the format, and it begins again in the next paragraph.
    expect(view.paragraphs.slice(0, 2)).toEqual([
      'The slow kettle boiled over at',
      ' dusk, sang very loudly.',
    ]);
    view.before('The slow').type('x y').before('x y').type('x y');
    expect(view.stored().open()).toEqual([' > x yx y', ' > }\n\n\\emph{']);
    for (const op of view.pending()) expect(halves(applyOps(view.source, [op]))).toEqual([]);
    check(view);
    // ⌘Z takes back the break too, as it is now.
    expect(view.undo().undo().undo().stored().open()).toEqual([]);
  });

  it.each<[string, string, string]>([
    ['bold', '\\textbf{boiled over}', ' > }\n\n\\textbf{'],
    ['two formats', '\\emph{\\textbf{boiled over}}', ' > }}\n\n\\emph{\\textbf{'],
    ['a group', '{\\small boiled over}', ' > \n\n'],
    ['a formula', '$boiled over$', ' >  '],
  ])(
    'KF-D144 v1: Enter in words another then puts in %s is stored so that LaTeX builds',
    (_name, by, stored) => {
      const view = new Suggesting('It boiled over at noon.\n').after('boiled').enter();
      view.others(['boiled over', by]);
      expect(view.stored().open()).toEqual([stored]);
      expect(halves(applyOps(view.source, view.pending()))).toEqual([]);
    },
  );

  it.each<[string, string[]]>([
    ['a formula', ['$', 'x', '$']],
    ['a brace', ['{', 'so', '}']],
    ['a format', ['\\emph{', 'so', '}']],
    ['an environment', ['\\begin{center}', 'so', '\\end{center}']],
  ])('KF-D144 v2: %s typed letter by letter is stored once it is whole', (_name, parts) => {
    const view = new Suggesting('It boiled over.\n').after('over').type(' so');
    expect(view.stored().open()).toEqual([' >  so']);
    let typed = ' so';
    parts.forEach((part, i) => {
      view.after(typed).type(part);
      typed += part;
      const isWhole = i === parts.length - 1;
      // Until then it is on the page, and what was stored before it stays stored.
      expect(view.stored().open()).toEqual([` > ${isWhole ? typed : ' so'}`]);
      expect(view.shown.isHeld).toBe(!isWhole);
      expect(view.paragraphs[0]).toBe(`It boiled over${typed}.`);
      // Drawn anew: what is half is there as it was typed.
      view.arrives(['It', 'Water']);
      if (!isWhole) expect(view.paragraphs[0]).toBe(`Water boiled over${typed}.`);
      view.decide('Water', 'rejected');
    });
    expect(view.settled).toEqual([]);
    parts.forEach(() => view.undo());
    expect(view.stored().open()).toEqual([' >  so']);
    expect(view.shown.isHeld).toBe(false);
  });

  it('KF-D144 v2: nor are the names of two environments, both cut short, a pair', () => {
    const view = new Suggesting('It boiled over.\n').after('over').type('\\begin{ce\\end{cen');
    expect(view.stored().open()).toEqual([]);
    expect(view.shown.isHeld).toBe(true);
  });

  it('KF-D144 v3: a sign alone stays on the page through a pull, and goes with ⌘Z', () => {
    const view = new Suggesting('It cost five.\n\nThe timer was red.\n')
      .after('cost')
      .type(' $5 or');
    expect(view.stored().open()).toEqual([]);
    view.others(['red', 'blue']);
    expect(view.paragraphs).toEqual(['It cost $5 or five.', 'The timer was blue.']);
    expect(view.stored().open()).toEqual([]);
    // What else is typed is stored beside it.
    view.after('timer').type(' there');
    expect(view.stored().open()).toEqual([' >  there']);
    expect(view.shown.isHeld).toBe(true);
    expect(view.undo().undo().undo().undo().stored().shown.isHeld).toBe(false);
    expect(view.settled.filter((how) => how.startsWith('rejected'))).toEqual([]);
  });

  it('KF-D144 v4: two halves over each other are no pair: both wait', () => {
    const view = new Suggesting('One \\textbf{cup} here.\n\nThe timer was red.\n');
    view.across('One', 'cup').type('}').others(['red', 'blue']);
    view.before('p').type('{');
    expect(view.stored().open()).toEqual([]);
    expect(view.shown.isHeld).toBe(true);
  });

  it('KF-D144 v4: one end of a format over paragraphs is struck only with the other', () => {
    const paper = 'One line.\n\n{\\small\n\nTwo lines.\n\n}\n\nThe last.\n';
    const view = new Suggesting(paper).choose('{\\small').cut();
    expect(view.stored().open()).toEqual([]);
    expect(view.shown.isHeld).toBe(true);
    view.choose('}').cut();
    expect(view.stored().shown.isHeld).toBe(false);
    const [together, ...others] = view.revisions.filter((rev) => rev.status === 'pending');
    expect(others).toEqual([]);
    expect(together!.sourceOps).toHaveLength(2);
    expect(halves(applyOps(view.source, together!.sourceOps))).toEqual([]);
  });

  it('stores no half of a format either when others change words and formats meanwhile (property)', () => {
    const pulls: [string, string][] = [
      ['was', 'gets'],
      ['twice', 'once'],
      ['\\emph{timed', 'timed \\emph{all'],
      ['\\textbf{kettle}', 'kettle'],
      ['at noon', 'at dusk'],
      ['\\textbf{very} loudly', 'loudly'],
    ];
    const acts = fc.record({
      act: fc.constantFrom(
        'type',
        'cut',
        'bold',
        'plain',
        'enter',
        'undo',
        'store',
        'pull',
        'pull',
      ),
      at: fc.nat(),
      to: fc.nat(12),
    });
    fc.assert(
      fc.property(fc.array(acts, { minLength: 2, maxLength: 7 }), (steps) => {
        const view = new Suggesting(FORMATTED);
        for (const { act, at, to } of steps) {
          const [words, by] = pulls[at % pulls.length]!;
          if (act === 'undo') view.undo();
          else if (act === 'store') view.stored();
          else if (act === 'pull') {
            if (view.saved.includes(words)) view.others([words, by]);
          } else {
            view.anywhere(at, act === 'plain' ? 0 : to);
            if (act === 'type') view.type('x y');
            else if (act === 'cut') view.cut();
            else if (act === 'bold') view.bold();
            else if (act === 'enter') view.enter();
            else view.plain().type('q');
          }
        }
        view.stored();
        for (const { status, sourceOps } of view.revisions)
          if (status === 'pending')
            expect([sourceOps, openBraces(applyOps(view.source, sourceOps))]).toEqual([
              sourceOps,
              0,
            ]);
      }),
      { numRuns: 400 },
    );
  });

  it('KF-D144 stores no half of a pair, whatever is typed and struck and others change (property)', () => {
    const paper = [
      'The \\textbf{slow} kettle cost $x + 1$ pounds \\emph{at noon}.',
      '',
      '{\\small',
      '',
      'Two \\underline{lines \\emph{here}} at once.',
      '',
      '}',
      '',
      '\\begin{itemize}\n  \\item One \\textbf{cup}\n  \\item Two $y$ cups\n\\end{itemize}',
      '',
    ].join('\n');
    const pulls: [string, string][] = [
      ['kettle', '\\emph{kettle}'],
      ['$x + 1$', 'five'],
      ['at noon', 'at dusk'],
      ['\\underline{lines', 'lines \\underline{all'],
      ['lines \\emph{here}', 'words'],
      ['pounds', '$p$ or $q$'],
      ['\\textbf{cup}', 'cup'],
      ['{\\small\n\n', ''],
    ];
    const acts = fc.record({
      act: fc.constantFrom(
        'type',
        'sign',
        'cut',
        'bold',
        'plain',
        'enter',
        'undo',
        'store',
        'pull',
      ),
      at: fc.nat(),
      to: fc.nat(12),
    });
    const signs = ['$', '{', '}', '\\emph{', '\\begin{center}', '\\end{center}'];
    fc.assert(
      fc.property(fc.array(acts, { minLength: 2, maxLength: 7 }), (steps) => {
        const view = new Suggesting(paper);
        const isWhole = () => {
          const lacks = halves(view.source);
          for (const { status, sourceOps } of view.revisions) {
            if (status !== 'pending') continue;
            const left = halves(applyOps(view.source, sourceOps));
            for (const half of lacks) if (left.includes(half)) left.splice(left.indexOf(half), 1);
            expect([sourceOps, left]).toEqual([sourceOps, []]);
          }
        };
        for (const { act, at, to } of steps) {
          const [words, by] = pulls[at % pulls.length]!;
          if (act === 'undo') view.undo();
          else if (act === 'store') {
            view.stored();
            isWhole();
          } else if (act === 'pull') {
            if (view.saved.includes(words)) view.others([words, by]);
          } else {
            view.anywhere(at, act === 'plain' ? 0 : to);
            if (act === 'type') view.type('x y');
            else if (act === 'sign') view.type(signs[at % signs.length]!);
            else if (act === 'cut') view.cut();
            else if (act === 'bold') view.bold();
            else if (act === 'enter') view.enter();
            else view.plain().type('q');
          }
        }
        view.stored();
        isWhole();
      }),
      { numRuns: 400 },
    );
  });
});

describe('KF-D133 suggestions where the file has no words', () => {
  it('a list begun after the last paragraph is stored, and Suggesting goes on', () => {
    const view = new Suggesting('One line.\n').after('line.').enter().list().type('an item');
    check(view);
    expect(view.open()).toHaveLength(1);
    expect(view.open()[0]).toContain('\\item an item');
    view.after('One').type(' more');
    check(view);
    expect(view.undo().undo().undo().undo().stored().open()).toEqual([]);
  });

  it('all of the text deleted, or typed over, is one suggestion', () => {
    for (const act of [
      (view: Suggesting) => view.all().cut(),
      (view: Suggesting) => view.all().type('New.'),
      (view: Suggesting) => view.all().cut().type('New.'),
    ]) {
      const view = act(new Suggesting('One line.\n\nAnother line.\n'));
      check(view);
      expect(view.open()).toHaveLength(1);
      expect(view.undo().undo().stored().open()).toEqual([]);
      expect(view.text).toBe('One line.Another line.');
    }
  });
});
