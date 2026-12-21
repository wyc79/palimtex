import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import { type Revision, type SourceOp, applyOps, makeOp } from '@palimtex/core';
import {
  NativeEditingController,
  diffProjectedBlocksToSourceOps,
  extractTrackedRuns,
  hydrateInlineRevisionsIntoDoc,
  palimtexSchema,
  patchRevisionIdsOnMarks,
  projectLatexToDoc,
  resolvePmPosToSourceOffset,
  resolveSelectionToSourceRange,
  resolveSourceRangeToPmRange,
  rewriteSuggestingTransaction,
  safeEnterCommand,
} from '@palimtex/webview-doc';

const BRIEF = fs.readFileSync(
  fileURLToPath(new URL('../../../tests/fixtures/design-brief/main.tex', import.meta.url)),
  'utf8',
);

/** The position of `words` in the document (its start, or its end). */
function find(doc: PMNode, words: string, end = false): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text!.includes(words)) {
      found = pos + node.text!.indexOf(words) + (end ? words.length : 0);
    }
  });
  if (found < 0) throw new Error(`"${words}" is not in the document`);
  return found;
}

function typeAt(source: string, words: string, typed: string, end = true): string {
  const controller = new NativeEditingController({ relPath: 'main.tex', source });
  const at = find(controller.getState().doc, words, end);
  controller.dispatch(
    controller.getState().tr.setSelection(TextSelection.create(controller.getState().doc, at)),
  );
  controller.typeText(typed);
  return controller.getSource();
}

function enterAt(source: string, words: string): NativeEditingController {
  const controller = new NativeEditingController({ relPath: 'main.tex', source });
  const { doc } = controller.getState();
  controller.dispatch(
    controller.getState().tr.setSelection(TextSelection.create(doc, find(doc, words, true))),
  );
  controller.execCommand(safeEnterCommand);
  return controller;
}

const LISTS: Record<string, string> = {
  'two spaces': '\\begin{itemize}\n  \\item First thing.\n  \\item Second thing.\n\\end{itemize}\n',
  tabs: '\\begin{itemize}\n\t\\item First thing.\n\t\\item Second thing.\n\\end{itemize}\n',
  'no indentation':
    '\\begin{enumerate}\n\\item First thing.\n\\item Second thing.\n\\end{enumerate}\n',
  'options and labels':
    '\\begin{description}[leftmargin=0pt, style=nextline]\n\t\\item[One.] First thing.\n\t\\item[Two.] Second thing.\n\\end{description}\n',
  'blank lines, and words on the next line':
    '  \\begin{itemize}\n\n    \\item\n      First thing.\n\n\n    \\item  Second thing.  \n\n  \\end{itemize}\n',
  'Windows line ends':
    '\\begin{itemize}\r\n\t\\item First thing.\r\n\t\\item Second thing.\r\n\\end{itemize}\r\n',
  'on one line': '\\begin{itemize}\\item First thing. \\item Second thing.\\end{itemize}\n',
  'spacing set first':
    '\\begin{itemize}\n  \\setlength{\\itemsep}{0pt}\n  \\setlength\\parskip{2pt}\n  \\item First thing.\n  \\item Second thing.\n\\end{itemize}\n',
  'a label in brackets after a space':
    '\\begin{itemize}\n  \\item [--] First thing.\n  \\item [\\textbf{Two}] Second thing.\n\\end{itemize}\n',
};

describe('lists keep every character outside the words typed (KF-D77)', () => {
  it.each(Object.entries(LISTS))('a list with %s is shown as a list', (_name, list) => {
    const source = `Before.\n\n${list}\nAfter.\n`;
    const proj = projectLatexToDoc(source);
    expect(proj.doc.child(1).type.name).toMatch(/_list$/);
    expect(proj.doc.child(1).childCount).toBe(2);
    expect(diffProjectedBlocksToSourceOps(source, 'main.tex', proj, proj.doc)).toEqual([]);
  });

  it.each(Object.entries(LISTS))(
    'typing in a list with %s lands where it was typed',
    (_n, list) => {
      const source = `Before.\n\n${list}\nAfter.\n`;
      expect(typeAt(source, 'Second', ' good')).toBe(source.replace('Second', 'Second good'));
      expect(typeAt(source, 'First', ' very')).toBe(source.replace('First', 'First very'));
      expect(typeAt(source, 'First', 'The ', false)).toBe(source.replace('First', 'The First'));
      expect(typeAt(source, 'Second thing.', ' Done.')).toBe(
        source.replace('Second thing.', 'Second thing. Done.'),
      );
    },
  );

  it('a description list shows its labels', () => {
    const { doc } = projectLatexToDoc(LISTS['options and labels']!);
    const labels: unknown[] = [];
    doc.firstChild!.forEach((item) => labels.push(item.attrs.label));
    expect(labels).toEqual(['One.', 'Two.']);
    expect(doc.firstChild!.textContent).toBe('First thing.Second thing.');
  });

  it('Enter at the end of an item adds one written like its neighbours, without their label', () => {
    const after = (list: string) => {
      const controller = enterAt(list, 'First thing.');
      controller.typeText('New thing.');
      return controller.getSource();
    };
    expect(after(LISTS.tabs!)).toBe(
      LISTS.tabs!.replace('First thing.', 'First thing.\n\t\\item New thing.'),
    );
    expect(after(LISTS['no indentation']!)).toBe(
      LISTS['no indentation']!.replace('First thing.', 'First thing.\n\\item New thing.'),
    );
    expect(after(LISTS['options and labels']!)).toBe(
      LISTS['options and labels']!.replace('First thing.', 'First thing.\n\t\\item New thing.'),
    );
  });

  it('Enter in the middle of an item splits it there', () => {
    expect(enterAt(LISTS['options and labels']!, 'Second').getSource()).toBe(
      LISTS['options and labels']!.replace('Second thing.', 'Second\n\t\\item  thing.'),
    );
  });

  it('a list made in the editor is written as before', () => {
    const controller = new NativeEditingController({ relPath: 'main.tex', source: 'Words.\n' });
    controller.dispatch(
      controller
        .getState()
        .tr.setSelection(TextSelection.create(controller.getState().doc, 'Words.'.length + 1)),
    );
    controller.execCommand(safeEnterCommand);
    controller.typeText('- ');
    controller.typeText('One');
    expect(controller.getSource()).toBe(
      'Words.\n\n\\begin{itemize}\n  \\item One\n\\end{itemize}\n\n\n',
    );
  });

  it('lists PalimTeX cannot write back exactly stay raw LaTeX', () => {
    for (const body of [
      '  \\item One.\n  % a note\n  \\item Two.',
      '  \\item One.\n  \\begin{itemize}\n    \\item Inner.\n  \\end{itemize}',
      '  Words before any item.\n  \\item One.',
      '  no items',
    ]) {
      const source = `\\begin{itemize}\n${body}\n\\end{itemize}\n`;
      expect([body, projectLatexToDoc(source).doc.firstChild!.type.name]).toEqual([
        body,
        'raw_latex_block',
      ]);
    }
  });

  it('every word typed into a generated list lands after the character it was typed at', () => {
    const word = fc.constantFrom('alpha', 'beta \\emph{gamma}', 'a $x$ b', 'it~is', 'caf\u00e9');
    const item = fc.record({
      lead: fc.constantFrom('\n  ', '\n\t', '\n', '\n\n    ', ' '),
      label: fc.constantFrom('', '[A.]', ' [\\textbf{B}]'),
      gap: fc.constantFrom(' ', '  ', '\n    ', '\t'),
      text: word,
    });
    fc.assert(
      fc.property(
        fc.constantFrom('itemize', 'enumerate', 'description'),
        fc.constantFrom('', '[leftmargin=*]', '[label={(\\alph*)}]'),
        fc.array(item, { minLength: 1, maxLength: 4 }),
        fc.nat(),
        (env, options, items, pick) => {
          const list = items.map((i) => `${i.lead}\\item${i.label}${i.gap}${i.text}`).join('');
          const source = `Start.\n\n\\begin{${env}}${options}${list}\n\\end{${env}}\n`;
          const controller = new NativeEditingController({ relPath: 'main.tex', source });
          const spots: number[] = [];
          controller
            .getState()
            .doc.child(1)
            .descendants((node, pos) => {
              if (node.isText) for (let i = 0; i <= node.text!.length; i++) spots.push(pos + i);
            });
          const before = controller.getState().doc.child(0).nodeSize + 1;
          const at = before + spots[pick % spots.length]!;
          const proj = projectLatexToDoc(source);
          const offset = resolvePmPosToSourceOffset(proj, at)!;
          const tr = controller.getState().tr.insertText('Q', at);
          controller.dispatch(tr);
          const next = controller.getSource();
          // One letter more, and nothing else moved or changed.
          expect(next.length).toBe(source.length + 1);
          expect(next.replace('Q', '')).toBe(source);
          expect(Math.abs(next.indexOf('Q') - offset)).toBeLessThanOrEqual('\\textbf{'.length);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('a selection in a list is those words, not the whole list (KF-D77)', () => {
  const relPath = 'main.tex';

  it('the words selected in an item map to the source and back', () => {
    const proj = projectLatexToDoc(BRIEF);
    for (const words of ['as the water warms', 'Depth comes from ', ' the dial turns, never']) {
      const from = find(proj.doc, words);
      const range = resolveSelectionToSourceRange(proj, BRIEF, relPath, from, from + words.length)!;
      expect(range.exactText).toBe(words);
      expect(range.from).toBe(BRIEF.indexOf(words));
      expect(resolveSourceRangeToPmRange(proj, range.from, range.to)).toEqual({
        from,
        to: from + words.length,
        inline: true,
      });
    }
  });

  it('a selection over two items runs from the first word to the last', () => {
    const proj = projectLatexToDoc(BRIEF);
    const range = resolveSelectionToSourceRange(
      proj,
      BRIEF,
      relPath,
      find(proj.doc, 'with the first quarter.'),
      find(proj.doc, 'Depth comes', true),
    )!;
    expect(range.exactText).toBe('with the first quarter.\n\t\\item[One dial.] Depth comes');
    const back = resolveSourceRangeToPmRange(proj, range.from, range.to)!;
    expect(proj.doc.textBetween(back.from, back.to, '|')).toBe(
      'with the first quarter.|Depth comes',
    );
  });

  it('a caret in an item is at its own place in the source', () => {
    const proj = projectLatexToDoc(BRIEF);
    expect(resolvePmPosToSourceOffset(proj, find(proj.doc, 'never from'))).toBe(
      BRIEF.indexOf('never from'),
    );
  });

  it('a place between the items maps to the item that follows', () => {
    const proj = projectLatexToDoc(BRIEF);
    const offset = BRIEF.indexOf('\\item[One dial.]');
    const back = resolveSourceRangeToPmRange(proj, offset, offset + 5)!;
    expect(back.from).toBe(find(proj.doc, 'Depth comes'));
  });
});

describe('a heading right under another block (KF-D73)', () => {
  it('its place is the heading, not the end of the block above it', () => {
    const proj = projectLatexToDoc(BRIEF);
    const from = BRIEF.indexOf('\\subsection{Design Pillars}');
    expect(BRIEF.slice(from - '\\clearpage\n'.length, from)).toBe('\\clearpage\n');
    const range = resolveSourceRangeToPmRange(proj, from, from + 1)!;
    expect(proj.doc.resolve(range.from).parent.textContent).toBe('Design Pillars');
  });
});

describe('Suggesting in a list (KF-D77)', () => {
  const relPath = 'main.tex';
  const proj = projectLatexToDoc(BRIEF);
  const start = (doc = proj.doc) => EditorState.create({ schema: palimtexSchema, doc });
  const apply = (state: EditorState, tr: Transaction) =>
    state.apply(rewriteSuggestingTransaction(state, tr));
  const ops = (state: EditorState, source = BRIEF, from = proj): SourceOp[] =>
    extractTrackedRuns(source, relPath, from, state.doc).map((run) => run.op);
  const suggestion = (revisionId: string, op: SourceOp): Revision =>
    ({
      revisionId,
      batchId: 'BATCH-001',
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: [op],
      assetOps: [],
      status: 'pending',
      explanation: 'A change',
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }) as Revision;
  const replace = (from: string, to: string) =>
    makeOp(BRIEF, relPath, BRIEF.indexOf(from), BRIEF.indexOf(from) + from.length, to, 'replace');
  const marked = (doc: PMNode, mark: string) => {
    const words: string[] = [];
    doc.descendants((node) => {
      if (node.marks.some((m) => m.type.name === mark)) words.push(node.text ?? '');
    });
    return words;
  };

  it('words typed and words deleted in two items are two suggestions at their own places', () => {
    let state = start();
    const at = find(state.doc, 'as the water', false);
    state = apply(state, state.tr.insertText('slowly ', at));
    const del = find(state.doc, ', never from more buttons');
    state = apply(state, state.tr.delete(del, del + ', never from more buttons'.length));
    const made = ops(state);
    expect(made.map((op) => [op.kind, op.expectedOriginal, op.replacement])).toEqual([
      ['insert', '', 'slowly '],
      ['delete', ', never from more buttons', ''],
    ]);
    expect(applyOps(BRIEF, made)).toBe(
      BRIEF.replace('as the water', 'slowly as the water').replace(', never from more buttons', ''),
    );
  });

  it('a pending suggestion in an item is struck and added in the item itself', () => {
    const { doc, hydratedRevisionIds } = hydrateInlineRevisionsIntoDoc(BRIEF, relPath, proj, [
      suggestion('REV-001', replace('the dial turns', 'the dial stops')),
      suggestion('REV-002', replace('The rim fills', 'The rim glows')),
    ]);
    expect([...hydratedRevisionIds]).toEqual(['REV-001', 'REV-002']);
    expect(marked(doc, 'pending_delete')).toEqual(['The rim fills', 'the dial turns']);
    expect(marked(doc, 'pending_insert')).toEqual(['The rim glows', 'the dial stops']);
    // Read back, they are the same two suggestions.
    expect(ops(start(doc)).map((op) => [op.from, op.expectedOriginal, op.replacement])).toEqual([
      [BRIEF.indexOf('The rim fills'), 'The rim fills', 'The rim glows'],
      [BRIEF.indexOf('the dial turns'), 'the dial turns', 'the dial stops'],
    ]);
    // Places after them still map to their own words.
    const never = find(doc, ', never from');
    expect(resolvePmPosToSourceOffset(proj, never, doc)).toBe(BRIEF.indexOf(', never from'));
    expect(
      resolveSourceRangeToPmRange(
        proj,
        BRIEF.indexOf('never from'),
        BRIEF.indexOf('never from') + 5,
        doc,
      ),
    ).toEqual({ from: never + 2, to: never + 7, inline: true });
  });

  it('a suggestion over two items is not drawn inside one', () => {
    const from = BRIEF.indexOf('quarter.\n\t\\item[One dial.]');
    const op = makeOp(BRIEF, relPath, from, BRIEF.indexOf('Depth comes'), 'x', 'replace');
    const { hydratedRevisionIds } = hydrateInlineRevisionsIntoDoc(BRIEF, relPath, proj, [
      suggestion('REV-003', op),
    ]);
    expect(hydratedRevisionIds.size).toBe(0);
  });

  it('words typed get the ID of the suggestion they became', () => {
    let state = start();
    state = apply(state, state.tr.insertText('slowly ', find(state.doc, 'as the water')));
    const rev = suggestion('REV-004', ops(state)[0]!);
    state = state.apply(patchRevisionIdsOnMarks(state, proj, relPath, [rev])!);
    const ids: unknown[] = [];
    state.doc.descendants((node) => {
      const mark = node.marks.find((m) => m.type.name === 'pending_insert');
      if (mark) ids.push(mark.attrs.revisionId);
    });
    expect(ids).toEqual(['REV-004']);
  });

  it('words typed right after a bare \\item do not run into it, nor become its label', () => {
    const source = '\\begin{itemize}\n\\item$x$ starts.\n\\item\n\\item End.\n\\end{itemize}\n';
    const from = projectLatexToDoc(source);
    const beforeMath = 3;
    let state = start(from.doc);
    state = apply(state, state.tr.insertText('New ', beforeMath));
    expect(applyOps(source, ops(state, source, from))).toBe(
      source.replace('\\item$x$', '\\item New $x$'),
    );

    const type = (at: number, words: string) => {
      const controller = new NativeEditingController({ relPath, source });
      controller.dispatch(controller.getState().tr.insertText(words, at));
      return controller.getSource();
    };
    expect(type(beforeMath, 'New ')).toBe(source.replace('\\item$x$', '\\item New $x$'));
    expect(type(find(from.doc, 'End.') - 4, 'Two')).toBe(
      source.replace('\\item\n\\item End', '\\item Two\n\\item End'),
    );
    expect(type(find(from.doc, 'End.'), '[a] ')).toBe(
      source.replace('\\item End', '\\item {}[a] End'),
    );
  });
});
