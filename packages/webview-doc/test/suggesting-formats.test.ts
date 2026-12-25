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
