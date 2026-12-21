import * as fc from 'fast-check';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import { applyOps } from '@palimtex/core';
import {
  NativeEditingController,
  diffProjectedBlocksToSourceOps,
  extractTrackedRuns,
  palimtexSchema,
  projectLatexToDoc,
  resolveSelectionToSourceRange,
  rewriteSuggestingTransaction,
  serializeBlockNode,
  toggleBoldCommand,
} from '@palimtex/webview-doc';

/** Formatting the editor holds in its own order, so writing it back would not give the same text. */
const FORMATTED = [
  '\\textbf{a}\\textbf{b}',
  '\\textbf{One \\textbf{two}}',
  '\\emph{\\textbf{r}}',
  '\\textit {x}',
  '\\textbf{}',
  '\\emph{a \\textbf{b} c \\underline{d}}',
  '\\underline{\\textit{r} \\textbf{s}}',
];

function find(doc: PMNode, words: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text!.includes(words)) {
      found = pos + node.text!.indexOf(words);
    }
  });
  if (found < 0) throw new Error(`"${words}" is not in the document`);
  return found;
}

/** What a reader sees: each letter with its formatting, whatever the order of the commands. */
function seen(source: string): string[] {
  const letters: string[] = [];
  projectLatexToDoc(source).doc.descendants((node) => {
    if (!node.isInline) return;
    const marks = node.marks.map((m) => m.type.name).sort();
    const text = node.isText ? node.text! : `<${String(node.attrs.raw)}>`;
    for (const ch of node.isText ? text : [text]) letters.push(`${ch}:${marks.join('+')}`);
  });
  // Spaces left at the end of a paragraph are not seen.
  while (letters.at(-1)?.startsWith(' :')) letters.pop();
  return letters;
}

describe('typing beside nested or neighbouring formatting (KF-D77)', () => {
  it.each(FORMATTED)('%s: words typed after it land where they were typed', (formatted) => {
    for (const [before, after] of [
      ['', ' tail words here.\n'],
      ['Some ', ' tail words here.\n'],
      ['\\section{', ' tail words here.}\n'],
      ['  \\subsection* {', ' tail words here.}\\label{sec:x}\n'],
      ['\\begin{itemize}\n\t\\item ', ' tail words here.\n\t\\item Next.\n\\end{itemize}\n'],
    ]) {
      const source = `${before}${formatted}${after}`;
      const proj = projectLatexToDoc(source);
      expect(proj.doc.firstChild!.type.name).not.toBe('raw_latex_block');
      expect(diffProjectedBlocksToSourceOps(source, 'main.tex', proj, proj.doc)).toEqual([]);
      const controller = new NativeEditingController({ relPath: 'main.tex', source });
      controller.dispatch(
        controller.getState().tr.insertText('new ', find(controller.getState().doc, 'words')),
      );
      expect(controller.getSource()).toBe(source.replace('tail words', 'tail new words'));

      const from = find(proj.doc, 'words');
      const range = resolveSelectionToSourceRange(proj, source, 'main.tex', from, from + 5)!;
      expect(range.from).toBe(source.indexOf('words'));
      expect(range.exactText).toBe('words');
    }
  });

  it.each(FORMATTED)('%s: suggesting after it, typed and deleted, lands there too', (formatted) => {
    const source = `Some ${formatted} tail words here.\n`;
    const proj = projectLatexToDoc(source);
    let state = EditorState.create({ schema: palimtexSchema, doc: proj.doc });
    const at = find(state.doc, 'words');
    state = state.apply(rewriteSuggestingTransaction(state, state.tr.insertText('new ', at)));
    const here = find(state.doc, ' here');
    state = state.apply(rewriteSuggestingTransaction(state, state.tr.delete(here, here + 5)));
    const ops = extractTrackedRuns(source, 'main.tex', proj, state.doc).map((run) => run.op);
    expect(applyOps(source, ops)).toBe(source.replace('words here', 'new words'));
  });

  it('any edit inside the formatting gives what the editor showed', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...FORMATTED),
        fc.constantFrom('', 'Some '),
        fc.constantFrom('', ' tail', '\\emph{z} end'),
        fc.constantFrom('type', 'delete', 'bold'),
        fc.nat(),
        fc.nat(),
        (formatted, before, after, action, a, b) => {
          const source = `${before}${formatted}${after} .\n`;
          const controller = new NativeEditingController({ relPath: 'main.tex', source });
          const size = controller.getState().doc.firstChild!.content.size;
          const from = 1 + (a % (size + 1));
          const to = Math.min(1 + size, from + (b % 4));
          let { tr } = controller.getState();
          if (action === 'type') tr = tr.insertText('Q', from);
          else if (action === 'delete') tr = tr.delete(from, to);
          else {
            const state = controller
              .getState()
              .apply(tr.setSelection(TextSelection.create(tr.doc, from, to)));
            toggleBoldCommand(state, (next) => (tr = next));
          }
          const shown = seen(serializeBlockNode(controller.getState().apply(tr).doc.firstChild!));
          controller.dispatch(tr);
          expect(seen(controller.getSource())).toEqual(shown);
        },
      ),
      { numRuns: 400 },
    );
  });

  it('any suggestion inside the formatting gives what the editor showed', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...FORMATTED),
        fc.constantFrom('type', 'delete'),
        fc.nat(),
        fc.nat(),
        (formatted, action, a, b) => {
          const source = `Some ${formatted} tail.\n`;
          const proj = projectLatexToDoc(source);
          const plain = EditorState.create({ schema: palimtexSchema, doc: proj.doc });
          const size = proj.doc.firstChild!.content.size;
          const from = 1 + (a % (size + 1));
          const to = Math.min(1 + size, from + 1 + (b % 4));
          const tr = action === 'type' ? plain.tr.insertText('Q', from) : plain.tr.delete(from, to);
          const shown = seen(serializeBlockNode(plain.apply(tr).doc.firstChild!));
          const state = plain.apply(rewriteSuggestingTransaction(plain, tr));
          const ops = extractTrackedRuns(source, 'main.tex', proj, state.doc).map((run) => run.op);
          expect(seen(applyOps(source, ops))).toEqual(shown);
        },
      ),
      { numRuns: 400 },
    );
  });
});
