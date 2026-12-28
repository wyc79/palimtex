import { EditorState } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import {
  canEditSnippetAsRichDoc,
  computeMinimalSnippetDiff,
  computeSnippetLatexFromDoc,
  halfPairMessage,
  palimtexSchema,
  projectLatexToDoc,
} from '@palimtex/webview-doc';

function findTextSpan(doc: EditorState['doc'], target: string): { from: number; to: number } {
  let result: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (node.isText && node.text?.includes(target)) {
      const idx = node.text.indexOf(target);
      result = { from: pos + idx, to: pos + idx + target.length };
      return false;
    }
    return true;
  });
  if (!result) {
    throw new Error(`Text "${target}" not found in projected ProseMirror document`);
  }
  return result;
}

describe('Doc snippet editor helpers (single-region PDF replace)', () => {
  it('detects whether projected LaTeX snippets can be edited richly in Doc View', () => {
    expect(
      canEditSnippetAsRichDoc(
        projectLatexToDoc('We show that $E=mc^2$ improves \\textbf{robustness} \\cite{a2024}.'),
      ),
    ).toBe(true);

    expect(canEditSnippetAsRichDoc(projectLatexToDoc('\\section{Results Overview}'))).toBe(true);
    expect(
      canEditSnippetAsRichDoc(
        projectLatexToDoc('\\begin{itemize}\n  \\item First item\n  \\item Second\n\\end{itemize}'),
      ),
    ).toBe(true);

    expect(
      canEditSnippetAsRichDoc(projectLatexToDoc('\\begin{equation}\nx = y + 1\n\\end{equation}')),
    ).toBe(false);
    expect(
      canEditSnippetAsRichDoc(
        projectLatexToDoc(
          '\\begin{figure}[t]\n\\includegraphics{fig.png}\n\\caption{Overview}\n\\end{figure}',
        ),
      ),
    ).toBe(false);
    expect(canEditSnippetAsRichDoc(projectLatexToDoc('% just a comment line'))).toBe(false);
    expect(canEditSnippetAsRichDoc(projectLatexToDoc('   '))).toBe(false);
  });

  it('preserves untouched soft newlines and inline LaTeX atoms when editing in ProseMirror', () => {
    const baseRaw = [
      'Every station slowed down on $x_i$',
      'and timing remained slow \\cite{doe2025},',
      'especially on the night shift.',
    ].join('\n');

    const proj = projectLatexToDoc(baseRaw);
    expect(canEditSnippetAsRichDoc(proj)).toBe(true);

    const unchanged = computeSnippetLatexFromDoc(baseRaw, 'sections/results.tex', proj, proj.doc);
    expect(unchanged).toEqual({
      nextLatex: baseRaw,
      changedFromBase: false,
    });

    const state = EditorState.create({
      schema: palimtexSchema,
      doc: proj.doc,
    });
    const span = findTextSpan(state.doc, 'remained slow');
    const nextState = state.apply(state.tr.insertText('held steady', span.from, span.to));

    const updated = computeSnippetLatexFromDoc(
      baseRaw,
      'sections/results.tex',
      proj,
      nextState.doc,
    );
    expect(updated.changedFromBase).toBe(true);
    expect(updated.nextLatex).toBe(
      [
        'Every station slowed down on $x_i$',
        'and timing held steady \\cite{doe2025},',
        'especially on the night shift.',
      ].join('\n'),
    );
  });

  it('computes minimal single-span byte diffs for replacement, insertion, deletion, and no-op', () => {
    const original = [
      'The head-only model transferred',
      'well across datasets and stayed calibrated.',
    ].join('\n');

    expect(computeMinimalSnippetDiff(120, original, original)).toBeNull();

    const replaced = [
      'The head-only model transferred',
      'cleanly across datasets and stayed calibrated.',
    ].join('\n');
    const replaceDiff = computeMinimalSnippetDiff(120, original, replaced);
    expect(replaceDiff).toEqual({
      from: 120 + 'The head-only model transferred\n'.length,
      to: 120 + 'The head-only model transferred\nwell'.length,
      expectedOriginal: 'well',
      replacement: 'cleanly',
    });

    const inserted = [
      'The head-only model transferred',
      'remarkably well across datasets and stayed calibrated.',
    ].join('\n');
    const insertDiff = computeMinimalSnippetDiff(10, original, inserted);
    expect(insertDiff).toEqual({
      from: 10 + 'The head-only model transferred\n'.length,
      to: 10 + 'The head-only model transferred\n'.length,
      expectedOriginal: '',
      replacement: 'remarkably ',
    });

    const deleted = ['The head-only model transferred', 'well across datasets.'].join('\n');
    const deleteDiff = computeMinimalSnippetDiff(50, original, deleted);
    expect(deleteDiff).toEqual({
      from: 50 + 'The head-only model transferred\nwell across datasets'.length,
      to: 50 + original.length - 1,
      expectedOriginal: ' and stayed calibrated',
      replacement: '',
    });
  });

  it('KF-D190 (250): holds back half of a pair in Edit/Replace boxes while allowing balanced pairs and $5', () => {
    expect(halfPairMessage('fast kettle', 'fast {kettle')).toBe(
      'Not a suggestion yet: the { before “kettle” has no }. What you typed there is kept here, and is suggested once you type the }, or take the { out.',
    );
    expect(halfPairMessage('One line.', '\\begin{itemize}\n  \\item One line.')).toBe(
      'Not a suggestion yet: the \\begin{itemize} has no \\end{itemize}. What you typed there is kept here, and is suggested once you type the \\end{itemize}, or take the \\begin{itemize} out.',
    );
    expect(halfPairMessage('fast kettle', 'fast} kettle')).toBe(
      'Not a suggestion yet: the } after “fast” has no {. What you typed there is kept here, and is suggested once you type the {, or take the } out.',
    );
    expect(halfPairMessage('fast kettle', 'fast {kettle}')).toBeUndefined();
    expect(halfPairMessage('costs five', 'costs $5')).toBeUndefined();
    expect(halfPairMessage('left {open', 'left {open')).toBeUndefined();
  });
});
