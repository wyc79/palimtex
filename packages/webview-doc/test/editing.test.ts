import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fragment, Slice } from 'prosemirror-model';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Revision } from '@palimtex/core';
import { applyOps, type SourceOp } from '@palimtex/core/browser';
import {
  NativeEditingController,
  SuggestedText,
  createNativeEditingPlugins,
  diffProjectedBlocksToSourceOps,
  palimtexSchema,
  percentInWords,
  projectLatexToDoc,
  rewriteSuggestingTransaction,
  safeBackspace,
  safeDelete,
  safeEnterCommand,
  toggleBoldCommand,
  toggleItalicCommand,
  toggleUnderlineCommand,
  wordsAsLatex,
} from '@palimtex/webview-doc';
import { Page } from './support/editing.js';
import { markOf } from '../src/layout.js';
import { drawnAnew, formatsAfter, selectionAfter, textOfPage } from '../src/redrawn.js';

const FIXTURES_DIR = fileURLToPath(new URL('../../../tests/fixtures', import.meta.url));

function findTextCursor(
  controller: NativeEditingController,
  substring: string,
  atEnd = true,
): number {
  let found = -1;
  controller.getState().doc.descendants((node, pos) => {
    if (node.isText && node.text?.includes(substring)) {
      const idx = node.text.indexOf(substring);
      found = pos + idx + (atEnd ? substring.length : 0);
      return false;
    }
    return true;
  });
  return found;
}

describe('ProseMirror Native Editing mode (T2.3 / Experiment A)', () => {
  it('types prose adjacent to \\method{}, protects atomic macros and raw blocks, and restores byte-exact via undo', () => {
    const methodsPath = path.join(FIXTURES_DIR, 'basic-paper', 'sections', 'methods.tex');
    const original = fs.readFileSync(methodsPath, 'utf8');
    const ctrl = new NativeEditingController({
      relPath: 'sections/methods.tex',
      source: original,
      mode: 'editing',
    });

    // Place cursor right after "adjacent to " (immediately before \method{})
    const posBeforeMacro = findTextCursor(ctrl, 'adjacent to ', true);
    expect(posBeforeMacro).toBeGreaterThan(0);
    ctrl.dispatch(
      ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, posBeforeMacro)),
    );

    const ops1 = ctrl.typeText('cleanly ');
    expect(ops1.length).toBeGreaterThanOrEqual(1);
    expect(ctrl.getSource()).toContain('adjacent to cleanly \\method{}');
    expect(ctrl.getSource()).toContain('\\begin{proofsketch}');
    expect(ctrl.getSource()).toContain('\\begin{equation}');

    // Position cursor right AFTER \method{} atomic node and press Backspace:
    // First Backspace must select the atom (NodeSelection) without corrupting or deleting \method{}
    let afterMacroPos = -1;
    ctrl.getState().doc.descendants((node, pos) => {
      if (node.type.name === 'protected_macro' && node.attrs.raw === '\\method{}') {
        afterMacroPos = pos + node.nodeSize;
        return false;
      }
      return true;
    });
    expect(afterMacroPos).toBeGreaterThan(0);
    ctrl.dispatch(
      ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, afterMacroPos)),
    );
    const bs = ctrl.execCommand(safeBackspace);
    expect(bs.handled).toBe(true);
    expect(bs.ops).toEqual([]);
    expect(ctrl.getSource()).toContain('\\method{}');

    // Undo restores byte-exact original methods.tex
    const u = ctrl.undo();
    expect(u.handled).toBe(true);
    expect(ctrl.getSource()).toBe(original);

    // Redo re-applies cleanly
    const r = ctrl.redo();
    expect(r.handled).toBe(true);
    expect(ctrl.getSource()).toContain('adjacent to cleanly \\method{}');
  });

  it('buffers CJK + emoji IME composition with 0 commits until compositionend', () => {
    const cjkPath = path.join(FIXTURES_DIR, 'cjk-paper', 'main.tex');
    const original = fs.readFileSync(cjkPath, 'utf8');
    const emittedBatches: number[] = [];

    const ctrl = new NativeEditingController({
      relPath: 'main.tex',
      source: original,
      mode: 'editing',
      onEmitOps: (ops) => emittedBatches.push(ops.length),
    });

    const cursorPos = findTextCursor(ctrl, '测试文本编辑与分词。', true);
    expect(cursorPos).toBeGreaterThan(0);
    ctrl.dispatch(
      ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, cursorPos)),
    );

    ctrl.startComposition();
    expect(ctrl.isComposing()).toBe(true);
    expect(ctrl.typeText('ni')).toEqual([]);
    expect(ctrl.typeText('你')).toEqual([]);
    // Replace intermediate pinyin with final composed string
    const curSel = ctrl.getState().selection.from;
    ctrl.dispatch(ctrl.getState().tr.insertText('你好 (中文测试 🧪)', curSel - 3, curSel));
    expect(emittedBatches).toEqual([]);
    expect(ctrl.getSource()).toBe(original);

    const flushed = ctrl.endComposition();
    expect(ctrl.isComposing()).toBe(false);
    expect(flushed).toHaveLength(1);
    expect(emittedBatches).toHaveLength(1);
    expect(ctrl.getSource()).toContain('你好 (中文测试 🧪)');

    // Undo reverts cleanly
    ctrl.undo();
    expect(ctrl.getSource()).toBe(original);
  });

  it('supports bold/italic formatting, Markdown input rules, and raw-block delete guard', () => {
    const source = 'Target word.\n\nSecond paragraph.\n';
    const ctrl = new NativeEditingController({
      relPath: 'doc.tex',
      source,
      mode: 'editing',
    });

    // Toggle bold on "Target"
    const start = findTextCursor(ctrl, 'Target', false);
    ctrl.dispatch(
      ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, start, start + 6)),
    );
    ctrl.execCommand(toggleBoldCommand);
    expect(ctrl.getSource()).toContain('\\textbf{Target}');

    // Toggle italic on "word"
    const wStart = findTextCursor(ctrl, 'word', false);
    ctrl.dispatch(
      ctrl
        .getState()
        .tr.setSelection(TextSelection.create(ctrl.getState().doc, wStart, wStart + 4)),
    );
    ctrl.execCommand(toggleItalicCommand);
    expect(ctrl.getSource()).toContain('\\emph{word}');

    // Input rules: "## " -> heading, "- " -> bullet_list, "1. " -> ordered_list
    const mdCtrl = new NativeEditingController({
      relPath: 'md.tex',
      source: 'intro\n',
      mode: 'editing',
    });
    const docStart = 1;
    mdCtrl.dispatch(
      mdCtrl.getState().tr.setSelection(TextSelection.create(mdCtrl.getState().doc, docStart)),
    );
    mdCtrl.typeText('## ');
    expect(mdCtrl.getSource()).toContain('\\subsection{intro}');

    const listCtrl = new NativeEditingController({
      relPath: 'list.tex',
      source: 'item one\n',
      mode: 'editing',
    });
    listCtrl.dispatch(
      listCtrl.getState().tr.setSelection(TextSelection.create(listCtrl.getState().doc, 1)),
    );
    listCtrl.typeText('- ');
    expect(listCtrl.getSource()).toContain('\\begin{itemize}');

    const ordCtrl = new NativeEditingController({
      relPath: 'ord.tex',
      source: 'step one\n',
      mode: 'editing',
    });
    ordCtrl.dispatch(
      ordCtrl.getState().tr.setSelection(TextSelection.create(ordCtrl.getState().doc, 1)),
    );
    ordCtrl.typeText('1. ');
    expect(ordCtrl.getSource()).toContain('\\begin{enumerate}');

    // Protected raw block cannot be merged into by Backspace or Delete
    const rawDoc = '\\begin{equation}\nx=1\n\\end{equation}\n\nAfter.\n';
    const rawCtrl = new NativeEditingController({
      relPath: 'raw.tex',
      source: rawDoc,
      mode: 'editing',
    });
    const afterStart = findTextCursor(rawCtrl, 'After', false);
    rawCtrl.dispatch(
      rawCtrl.getState().tr.setSelection(TextSelection.create(rawCtrl.getState().doc, afterStart)),
    );
    rawCtrl.execCommand(safeBackspace);
    rawCtrl.execCommand(safeDelete);
    expect(rawCtrl.getSource()).toContain('\\begin{equation}');

    // Reviewing mode blocks all mutations
    rawCtrl.setMode('reviewing');
    expect(rawCtrl.typeText('blocked')).toEqual([]);
    expect(rawCtrl.getSource()).not.toContain('blocked');
  });

  it('converts $10*a$ via inline math InputRule immediately without triggering on escaped \\$100 and keeps captions unsplit', () => {
    const mathCtrl = new NativeEditingController({
      relPath: 'math.tex',
      source: 'Value ',
      mode: 'editing',
    });
    const endPos = 1 + 'Value '.length;
    mathCtrl.dispatch(
      mathCtrl.getState().tr.setSelection(TextSelection.create(mathCtrl.getState().doc, endPos)),
    );
    mathCtrl.typeText('$10*a$');

    let inlineMathRaw = '';
    mathCtrl.getState().doc.descendants((node) => {
      if (node.type.name === 'inline_math') {
        inlineMathRaw = String(node.attrs.raw);
        return false;
      }
      return true;
    });
    expect(inlineMathRaw).toBe('$10*a$');
    expect(mathCtrl.getSource()).toBe('Value $10*a$');

    // Escaped dollar price stays plain text
    const priceCtrl = new NativeEditingController({
      relPath: 'price.tex',
      source: 'Cost ',
      mode: 'editing',
    });
    priceCtrl.dispatch(
      priceCtrl
        .getState()
        .tr.setSelection(TextSelection.create(priceCtrl.getState().doc, 1 + 'Cost '.length)),
    );
    priceCtrl.typeText('\\$100$');
    let escapedMathCount = 0;
    priceCtrl.getState().doc.descendants((node) => {
      if (node.type.name === 'inline_math') escapedMathCount += 1;
    });
    expect(escapedMathCount).toBe(0);

    // Enter inside caption_block never splits the caption node
    const capDoc =
      '\\begin{figure}[t]\n\\includegraphics{fig.png}\n\\caption{Caption sentence.}\n\\end{figure}\n';
    const capCtrl = new NativeEditingController({
      relPath: 'cap.tex',
      source: capDoc,
      mode: 'editing',
    });
    const capCursor = findTextCursor(capCtrl, 'Caption', true);
    capCtrl.dispatch(
      capCtrl.getState().tr.setSelection(TextSelection.create(capCtrl.getState().doc, capCursor)),
    );
    const enterRes = capCtrl.execCommand(safeEnterCommand);
    expect(enterRes.handled).toBe(true);
    expect(enterRes.ops).toEqual([]);
    expect(capCtrl.getSource()).toBe(capDoc);
  });

  it('converts typed \\ref, \\cite, and \\texttt sequences via live InputRules losslessly', () => {
    const initial = 'See Equation~';
    const ctrl = new NativeEditingController({ relPath: 'main.tex', source: initial });
    const end1 = ctrl.getState().doc.content.size - 1;
    ctrl.dispatch(ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, end1)));
    ctrl.typeText('\\ref{eqn:lambda_eff}');

    let hasRefChip = false;
    ctrl.getState().doc.descendants((node) => {
      if (node.type.name === 'ref_chip' && node.attrs.target === 'eqn:lambda_eff') {
        hasRefChip = true;
      }
    });
    expect(hasRefChip).toBe(true);
    expect(ctrl.getSource()).toBe('See Equation~\\ref{eqn:lambda_eff}');

    const end2 = ctrl.getState().doc.content.size - 1;
    ctrl.dispatch(ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, end2)));
    ctrl.typeText(' and \\cite{a2020, b2021}');

    let hasCiteChip = false;
    ctrl.getState().doc.descendants((node) => {
      if (
        node.type.name === 'citation_chip' &&
        Array.isArray(node.attrs.keys) &&
        node.attrs.keys.join(',') === 'a2020,b2021'
      ) {
        hasCiteChip = true;
      }
    });
    expect(hasCiteChip).toBe(true);

    const end3 = ctrl.getState().doc.content.size - 1;
    ctrl.dispatch(ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, end3)));
    ctrl.typeText(' with \\texttt{scikit-optimize}');

    let hasCodeMacro = false;
    ctrl.getState().doc.descendants((node) => {
      if (
        node.type.name === 'protected_macro' &&
        node.attrs.command === 'texttt' &&
        node.attrs.raw === '\\texttt{scikit-optimize}'
      ) {
        hasCodeMacro = true;
      }
    });
    expect(hasCodeMacro).toBe(true);
    expect(ctrl.getSource()).toBe(
      'See Equation~\\ref{eqn:lambda_eff} and \\cite{a2020, b2021} with \\texttt{scikit-optimize}',
    );
  });

  it('toggles first-class underline marks via toggleUnderlineCommand, InputRule, and Mod-u keymap', () => {
    const initial = 'Mark key term here.';
    const ctrl = new NativeEditingController({ relPath: 'main.tex', source: initial });
    const termStart = findTextCursor(ctrl, 'key term', false);
    ctrl.dispatch(
      ctrl
        .getState()
        .tr.setSelection(TextSelection.create(ctrl.getState().doc, termStart, termStart + 8)),
    );

    const onRes = ctrl.execCommand(toggleUnderlineCommand);
    expect(onRes.handled).toBe(true);
    expect(ctrl.getSource()).toBe('Mark \\underline{key term} here.');

    // Selecting inside the underlined word and toggling off unwraps \underline{...}
    const afterStart = findTextCursor(ctrl, 'key term', false);
    ctrl.dispatch(
      ctrl
        .getState()
        .tr.setSelection(TextSelection.create(ctrl.getState().doc, afterStart, afterStart + 8)),
    );
    ctrl.execCommand(toggleUnderlineCommand);
    expect(ctrl.getSource()).toBe('Mark key term here.');

    // Live \underline{...} InputRule produces underlined text rather than an opaque chip
    const endPos = ctrl.getState().doc.content.size - 1;
    ctrl.dispatch(
      ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, endPos)),
    );
    ctrl.typeText(' \\underline{note}');
    let hasUnderlineMark = false;
    ctrl.getState().doc.descendants((node) => {
      if (
        node.isText &&
        node.text?.includes('note') &&
        node.marks.some((m) => m.type.name === 'underline')
      ) {
        hasUnderlineMark = true;
      }
    });
    expect(hasUnderlineMark).toBe(true);
    expect(ctrl.getSource()).toBe('Mark key term here. \\underline{note}');

    // Verify Mod-u binding is registered in native editing keymap
    const plugins = createNativeEditingPlugins();
    const hasKeymap = plugins.some((p) => {
      const handleKeyDown = (p.props as { handleKeyDown?: unknown }).handleKeyDown;
      return typeof handleKeyDown === 'function';
    });
    expect(hasKeymap).toBe(true);
  });

  it('creates a normal paragraph rather than a \\section heading on Enter', () => {
    const initial = 'First sentence.';
    const ctrl = new NativeEditingController({ relPath: 'main.tex', source: initial });
    const endPos = ctrl.getState().doc.content.size - 1;
    ctrl.dispatch(
      ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, endPos)),
    );

    const enterRes = ctrl.execCommand(safeEnterCommand);
    expect(enterRes.handled).toBe(true);
    expect(ctrl.getState().doc.childCount).toBe(2);
    expect(ctrl.getState().doc.child(0).type.name).toBe('paragraph');
    expect(ctrl.getState().doc.child(1).type.name).toBe('paragraph');

    ctrl.typeText('Second line.');
    expect(ctrl.getSource().trimEnd()).toBe('First sentence.\n\nSecond line.');
    expect(ctrl.getSource()).not.toContain('\\section');

    // Pressing Enter at the end of a heading also creates a paragraph, not another heading
    const headingCtrl = new NativeEditingController({
      relPath: 'sec.tex',
      source: '\\section{Intro}',
    });
    const hEnd = headingCtrl.getState().doc.content.size - 1;
    headingCtrl.dispatch(
      headingCtrl
        .getState()
        .tr.setSelection(TextSelection.create(headingCtrl.getState().doc, hEnd)),
    );
    headingCtrl.execCommand(safeEnterCommand);
    expect(headingCtrl.getState().doc.childCount).toBe(2);
    expect(headingCtrl.getState().doc.child(0).type.name).toBe('heading');
    expect(headingCtrl.getState().doc.child(1).type.name).toBe('paragraph');
  });
});

describe('spaces typed in the browser are stored as spaces (D9)', () => {
  const NBSP = '\u00a0';
  const typeAfter = (ctrl: NativeEditingController, find: string, text: string) => {
    const pos = findTextCursor(ctrl, find, true);
    expect(pos).toBeGreaterThan(0);
    ctrl.dispatch(ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, pos)));
    return ctrl.typeText(text);
  };

  it('turns the no-break spaces contenteditable puts at text-node edges into spaces', () => {
    const ctrl = new NativeEditingController({
      relPath: 'a.tex',
      source: 'The first layout cut the wait.\n',
    });
    // Chrome types a space next to another, or at the end of a text node, as U+00A0.
    const ops = typeAfter(ctrl, 'The first layout', `${NBSP}here${NBSP}`);
    expect(ops.map((op) => op.replacement).join('')).not.toContain(NBSP);
    expect(ctrl.getSource()).toBe('The first layout here  cut the wait.\n');
    expect(ctrl.getState().doc.textContent).not.toContain(NBSP);
  });

  it('keeps a no-break space the source already had, and a typed ~', () => {
    const source = `Width${NBSP}of 3 cm.\n`;
    const ctrl = new NativeEditingController({ relPath: 'a.tex', source });
    typeAfter(ctrl, `Width${NBSP}of `, '~');
    expect(ctrl.getSource()).toBe(`Width${NBSP}of ~3 cm.\n`);
  });
});

describe('KF-D137 v17: a percent sign typed or pasted among words is the sign', () => {
  const PAPER = [
    '\\section{Boiling}',
    '',
    'It \\textbf{sang} by $t^2$.',
    '',
    '\\begin{itemize}',
    '  \\item Cups',
    '\\end{itemize}',
    '',
    '\\begin{figure}',
    '\\includegraphics{kettle}',
    '\\caption{A kettle.}',
    '\\end{figure}',
    '',
    'It cooled. % later',
    'And rested.',
    '',
  ].join('\n');
  const at = (words: string, source = PAPER) => {
    const controller = new NativeEditingController({ relPath: 'main.tex', source });
    const { doc, tr } = controller.getState();
    const place = findTextCursor(controller, words);
    controller.dispatch(tr.setSelection(TextSelection.create(doc, place)));
    return controller;
  };
  const kinds = (source: string) =>
    projectLatexToDoc(source).doc.children.map((node) => node.type.name);

  it.each(['Boiling', 'It ', 'sang', 'Cups', 'A kettle.'])('after “%s”', (words) => {
    const controller = at(words);
    controller.typeText(' 5% of');
    expect(controller.getSource()).toBe(PAPER.replace(words, `${words} 5\\% of`));
    expect(kinds(controller.getSource())).toEqual(kinds(PAPER));
  });

  it.each([
    ['1% and 2%', '1\\% and 2\\%'],
    ['5\\% as LaTeX has it', '5\\% as LaTeX has it'],
    ['a line\\\\% broken', 'a line\\\\\\% broken'],
    ['100%%', '100\\%\\%'],
  ])('pasted “%s” is “%s” in the file', (pasted, written) => {
    const controller = at('Cups');
    controller.typeText(` ${pasted}`);
    expect(controller.getSource()).toBe(PAPER.replace('Cups', `Cups ${written}`));
    expect(percentInWords(pasted)).toBe(written);
  });

  it.each([
    ['costs $5, up 5%', 'costs \\$5, up 5\\%'],
    ['so $x$ at $5', 'so $x$ at \\$5'],
    ['so $x$ is long, at \\$5', 'so $x$ is long, at \\$5'],
  ])('KF-D172: “%s” in a field of words is “%s”', (typed, written) => {
    expect(wordsAsLatex(typed)).toBe(written);
  });

  it('KF-D172: a dollar sign of the words it began as is left alone', () => {
    expect(wordsAsLatex('for $5 each', 'for $5')).toBe('for $5 each');
    expect(wordsAsLatex('$x$ at $5', '$x$')).toBe('$x$ at \\$5');
  });

  it('a note already in the file stays one', () => {
    const controller = at('Boiling');
    controller.typeText(' 5%');
    expect(controller.getSource()).toContain('It cooled. % later\nAnd rested.');
  });

  it('one ⌘Z takes it back, one Backspace or Delete takes it out', () => {
    const controller = at('Cups');
    controller.typeText('%');
    controller.undo();
    expect(controller.getSource()).toBe(PAPER);
    controller.typeText('%');
    controller.execCommand(safeBackspace);
    expect(controller.getSource()).toBe(PAPER);
    controller.typeText('%');
    const { doc, selection, tr } = controller.getState();
    controller.dispatch(tr.setSelection(TextSelection.create(doc, selection.head - 1)));
    controller.execCommand(safeDelete);
    expect(controller.getSource()).toBe(PAPER);
  });

  it('math typed with one in it keeps it, and the words before it', () => {
    let { state } = { state: at('Cups').getState() };
    const type = (text: string) => {
      const dispatch = (tr: Transaction) => (state = state.apply(tr));
      const view = { state, dispatch, composing: false } as unknown as EditorView;
      const { from, to } = state.selection;
      const taken = state.plugins.some((plugin) =>
        plugin.props.handleTextInput?.call(plugin, view, from, to, text, () => state.tr),
      );
      if (!taken) dispatch(state.tr.insertText(text));
    };
    for (const key of ' at $5%$.') type(key);
    const words = (doc: EditorState['doc']) => {
      let found = '';
      doc.descendants((node) => {
        if (node.isTextblock && node.textContent.startsWith('Cups'))
          found = node.textBetween(0, node.content.size, '', (leaf) => `<${leaf.attrs.raw}>`);
      });
      return found;
    };
    expect(words(state.doc)).toBe('Cups at <$5\\%$>.');
  });
});

describe('M7: \\underline{...} typed by hand ends underline after }', () => {
  const TYPED = ' Hot \\underline{red cup} and on.';
  const CASES: ReadonlyArray<readonly [string, string, string, string]> = [
    [
      'in a plain paragraph',
      'It sang.\n',
      'It sang.',
      'It sang. Hot \\underline{red cup} and on.\n',
    ],
    [
      'in a list item',
      '\\begin{itemize}\n  \\item It sang.\n\\end{itemize}\n',
      'It sang.',
      '\\begin{itemize}\n  \\item It sang. Hot \\underline{red cup} and on.\n\\end{itemize}\n',
    ],
    [
      'inside \\textbf{...}',
      '\\textbf{It sang. more.}\n',
      'It sang.',
      '\\textbf{It sang. Hot \\underline{red cup} and on. more.}\n',
    ],
  ];

  const findEndOf = (doc: EditorState['doc'], words: string): number => {
    let at = -1;
    doc.descendants((node, pos) => {
      const idx = node.isText ? node.text!.indexOf(words) : -1;
      if (at < 0 && idx >= 0) at = pos + idx + words.length;
    });
    if (at < 0) throw new Error(`not found: ${words}`);
    return at;
  };

  const typeKeysWithPlugins = (
    initial: EditorState,
    text: string,
    mode: 'editing' | 'suggesting',
    onStep?: (state: EditorState, key: string) => EditorState,
  ): EditorState => {
    let state = initial;
    const dispatch = (tr: Transaction) => {
      const effective =
        mode === 'suggesting' && tr.docChanged ? rewriteSuggestingTransaction(state, tr) : tr;
      state = state.apply(effective);
    };
    const view = {
      get state() {
        return state;
      },
      dispatch,
      composing: false,
    } as unknown as EditorView;
    for (const key of text) {
      const { from, to } = state.selection;
      const taken = state.plugins.some((plugin) =>
        plugin.props.handleTextInput?.call(plugin, view, from, to, key, () => state.tr),
      );
      if (!taken) dispatch(state.tr.insertText(key));
      if (onStep) state = onStep(state, key);
    }
    return state;
  };

  it.each(CASES)('in Editing (fast & redrawn after }): %s', (_where, source, anchor, expected) => {
    for (const redrawEveryKey of [false, true]) {
      let proj = projectLatexToDoc(source);
      const makeState = (doc: EditorState['doc']) =>
        EditorState.create({
          schema: palimtexSchema,
          doc,
          plugins: createNativeEditingPlugins({ getMode: () => 'editing' }),
        });
      let state = makeState(proj.doc);
      const at = findEndOf(state.doc, anchor);
      state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, at)));

      state = typeKeysWithPlugins(state, TYPED, 'editing', (cur) => {
        if (!redrawEveryKey) return cur;
        const pageText = textOfPage(proj, cur.doc);
        const next = drawnAnew({ proj, doc: cur.doc, cursor: cur.selection.head }, pageText);
        const sel = selectionAfter(cur, next.proj.doc, next.cursor);
        proj = next.proj;
        let rebuilt = makeState(proj.doc);
        if (sel) rebuilt = rebuilt.apply(rebuilt.tr.setSelection(sel));
        const fmts = formatsAfter(cur, rebuilt);
        if (fmts) rebuilt = rebuilt.apply(rebuilt.tr.setStoredMarks(fmts));
        return rebuilt;
      });

      expect(textOfPage(proj, state.doc)).toBe(expected);
    }
  });

  it.each(CASES)(
    'in Editing via NativeEditingController: %s',
    (_where, source, anchor, expected) => {
      const ctrl = new NativeEditingController({ relPath: 'main.tex', source });
      const at = findEndOf(ctrl.getState().doc, anchor);
      ctrl.dispatch(ctrl.getState().tr.setSelection(TextSelection.create(ctrl.getState().doc, at)));
      ctrl.typeText(' Hot \\underline{red cup}');
      ctrl.typeText(' and on.');
      expect(ctrl.getSource()).toBe(expected);
    },
  );

  it.each(CASES)(
    'in Suggesting (key-by-key, stored & accepted): %s',
    (_where, source, anchor, expected) => {
      const shown = new SuggestedText();
      shown.me = { kind: 'human', name: 'ana' };
      const revisions: Revision[] = [];
      const host = {
        relPath: 'kettle.tex',
        source,
        revisions,
        isOwn: () => true,
      };
      const initialDoc = shown.read(host)!;
      let state = EditorState.create({
        schema: palimtexSchema,
        doc: initialDoc,
        plugins: createNativeEditingPlugins({ getMode: () => 'suggesting' }),
      });
      const at = findEndOf(state.doc, anchor);
      state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, at)));

      let clock = 1000;
      state = typeKeysWithPlugins(state, TYPED, 'suggesting', (cur) => {
        clock += 1000;
        shown.edited(cur.doc, { typing: true, at: clock });
        return cur;
      });

      const actions = shown.plan(state.doc);
      const ops = actions.flatMap((a) =>
        a.action === 'reject' ? [] : a.revisions.flatMap((r) => (r.sourceOps ?? []) as SourceOp[]),
      );
      expect(applyOps(source, ops)).toBe(expected);
    },
  );
});

describe('KF-D189 (207): &, #, _, ^ typed among words in Editing are written as LaTeX signs', () => {
  const PAPER = [
    '\\section{Boiling}',
    '',
    'It \\textbf{sang} by $t^2$.',
    '',
    '\\begin{itemize}',
    '  \\item Cups',
    '\\end{itemize}',
    '',
    '\\begin{figure}',
    '\\includegraphics{kettle}',
    '\\caption{A kettle.}',
    '\\end{figure}',
    '',
    '\\begin{equation}',
    '  a = b^2',
    '\\end{equation}',
    '',
  ].join('\n');

  const at = (words: string, source = PAPER, mode: 'editing' | 'suggesting' = 'editing') => {
    const controller = new NativeEditingController({ relPath: 'main.tex', source, mode });
    const { doc, tr } = controller.getState();
    const place = findTextCursor(controller, words);
    controller.dispatch(tr.setSelection(TextSelection.create(doc, place)));
    return controller;
  };

  it.each(['Boiling', 'It ', 'sang', 'Cups', 'A kettle.'])(
    'escapes typed &, #, _, ^ after “%s” and round-trips losslessly',
    (words) => {
      const controller = at(words);
      controller.typeText(' R&D #1 a_b x^2');
      const expected = PAPER.replace(words, `${words} R\\&D \\#1 a\\_b x\\textasciicircum{}2`);
      expect(controller.getSource()).toBe(expected);
      const proj = projectLatexToDoc(controller.getSource());
      expect(diffProjectedBlocksToSourceOps(expected, 'main.tex', proj, proj.doc)).toEqual([]);
      expect(markOf('\\textasciicircum{}')).toBe('^');

      const page = new Page(PAPER, { nativePlugins: true }).at(words);
      for (const ch of ' R&D #1 a_b x^2') page.typeKeys(ch).drawn();
      expect(page.text).toBe(expected);
    },
  );

  it('does not escape &, #, _, ^ when pasted', () => {
    const controller = at('Cups');
    const { tr } = controller.getState();
    controller.dispatch(
      tr.insertText(' & # _ ^ 5%').setMeta('paste', true).setMeta('uiEvent', 'paste'),
    );
    expect(controller.getSource()).toBe(PAPER.replace('Cups', 'Cups & # _ ^ 5\\%'));
  });

  it('does not escape &, #, _, ^ in Suggesting mode', () => {
    const controller = at('Cups', PAPER, 'suggesting');
    for (const ch of ' & # _ ^') controller.typeText(ch);
    const words = controller.getState().doc.textBetween(0, controller.getState().doc.content.size);
    expect(words).toContain('Cups & # _ ^');
  });

  it('never escapes inside math ($...$, \\(...\\), \\[...\\])', () => {
    const dollar = at('It ');
    for (const ch of '$x_1^2 & #1$ ') dollar.typeText(ch);
    expect(dollar.getSource()).toContain('It $x_1^2 & #1$ \\textbf{sang}');

    const paren = at('It ');
    for (const ch of '\\(a_1^2\\) ') paren.typeText(ch);
    expect(paren.getSource()).toContain('It \\(a_1^2\\) \\textbf{sang}');

    const bracket = at('It ');
    for (const ch of '\\[b_1^2\\] ') bracket.typeText(ch);
    expect(bracket.getSource()).toContain('It \\[b_1^2\\] \\textbf{sang}');
  });

  it('never escapes inside URLs', () => {
    const url = at('It ');
    for (const ch of 'See https://example.com/a_b?x=1&y=2#sec then a_b') url.typeText(ch);
    expect(url.getSource()).toContain('See https://example.com/a_b?x=1&y=2#sec then a\\_b');

    const www = at('Cups');
    for (const ch of ' www.example.org/foo^bar&q=1') www.typeText(ch);
    expect(www.getSource()).toContain('Cups www.example.org/foo^bar&q=1');
  });

  it('never escapes inside \\verb or command names/arguments or \\^', () => {
    const verb = at('It ');
    for (const ch of '\\verb|a_b#c&d^e| and x_1') verb.typeText(ch);
    expect(verb.getSource()).toContain('\\verb|a_b#c&d^e| and x\\_1');

    const cite = at('It ');
    for (const ch of '\\cite{smith_2020} \\ref{sec_1} \\foo[opt_1]{arg_1#2} \\^o')
      cite.typeText(ch);
    expect(cite.getSource()).toContain(
      '\\cite{smith_2020} \\ref{sec_1} \\foo[opt_1]{arg_1#2} \\^o',
    );
  });
});

describe('KF-D196: a sign typed in LaTeX written by hand stays as typed, however often it is drawn', () => {
  const PAPER = 'One pot here.\n\nTwo cups.\n';
  /** What is typed; with what the file has, where that is not the same. */
  const AS_TYPED: Array<string | [string, string]> = [
    // Code.
    '\\verb|a_b|',
    '\\verb*+a&b+',
    '\\verb_a#b_',
    '\\lstinline|a_b|',
    '\\lstinline[language=C]|a_b|',
    '\\lstinline[language=C]{a_b}',
    '\\mintinline{c}|a_b|',
    // Names and files.
    '\\includegraphics{fig_one.png}',
    '\\includegraphics[width=0.5\\textwidth]{fig_one.png}',
    '\\input{sec_two}',
    '\\label{sec:a_b}',
    '\\ref{fig:a_b}',
    '\\cite{amber_2020}',
    '\\cite[p.~5]{amber_2020}',
    '\\url{http://a.b/c_d#e}',
    '\\href{http://a.b/c_d}{the site}',
    ['\\href{http://a.b/c_d}{A&B}', '\\href{http://a.b/c_d}{A\\&B}'],
    '\\newcommand{\\x}[2]{#1_#2}',
    '\\renewcommand{\\vec}[1]{\\mathbf{#1}}',
    '\\def\\y#1#2{#1_#2}',
    '\\foo[opt_1]{arg_1}{arg#2}',
    // Formulas.
    '$x_i^2$',
    '\\(a_b\\)',
    '\\[a^2\\]',
    '\\begin{equation} a_b = c^2 \\end{equation}',
    '\\begin{align} a &= b_1 \\\\ c &= d^2 \\end{align}',
    '\\begin{gather*} a_b \\end{gather*}',
    '\\begin{verbatim} a_b & c \\end{verbatim}',
    // Between cells an & is LaTeX's own; in them there are words.
    '\\begin{tabular}{ll} a & b \\\\ c & d \\end{tabular}',
    [
      '\\begin{tabular}{l} a_b & #1 \\end{tabular}',
      '\\begin{tabular}{l} a\\_b & \\#1 \\end{tabular}',
    ],
    ['\\begin{quote} A&B \\end{quote}', '\\begin{quote} A\\&B \\end{quote}'],
    // A sign that is one already.
    'A\\&B',
    'r\\^{o}le',
  ];
  const CASES = AS_TYPED.map((one) => (typeof one === 'string' ? ([one, one] as const) : one));
  /**
   * The file once `keys` are typed, the page drawn anew after those that `isDrawn` says; not in the
   * middle of a command's name, which is in the text once it is whole (KF-D167).
   */
  const typed = (page: Page, keys: string, isDrawn: () => boolean) => {
    [...keys].forEach((key, i) => {
      page.typeKeys(key);
      if (!/(?<!\\)\\[A-Za-z]*$/.test(keys.slice(0, i + 1)) && isDrawn()) page.drawn();
    });
    return page.text;
  };

  it.each(CASES)('%s among words, and words after it', (keys, latex) => {
    const file = PAPER.replace('pot', () => `pot ${latex} R\\&D x\\_1`);
    for (const isDrawn of [() => true, () => false]) {
      const page = new Page(PAPER, { nativePlugins: true }).at('pot');
      expect(typed(page, ` ${keys} R&D x_1`, isDrawn)).toBe(file);
    }
  });

  it.each(CASES)('%s in a paragraph of its own', (keys, latex) => {
    for (const isDrawn of [() => true, () => false]) {
      const page = new Page(PAPER, { nativePlugins: true }).at('here.').enter().drawn();
      expect(typed(page, keys, isDrawn)).toBe(PAPER.replace('here.', () => `here.\n\n${latex}`));
    }
  });

  it('whichever keys it is drawn anew between', () => {
    fc.assert(
      fc.property(fc.constantFrom(...CASES), fc.infiniteStream(fc.boolean()), (one, draws) => {
        const page = new Page(PAPER, { nativePlugins: true }).at('pot');
        const file = typed(page, ` ${one[0]} x_1`, () => draws.next().value);
        expect(file).toBe(PAPER.replace('pot', () => `pot ${one[1]} x\\_1`));
      }),
      { numRuns: 300 },
    );
  });

  it.each([
    ['\\begin{align}', 'a_1 &= b', 'a_1 &= b', '\\end{align}'],
    ['\\begin{tabular}{ll}', 'a_1 & b', 'a\\_1 & b', '\\end{tabular}'],
    ['\\[', 'a_1 = b', 'a_1 = b', '\\]'],
    ['\\begin{quote}', 'A&B', 'A\\&B', '\\end{quote}'],
  ])('%s, and Enter before what is in it', (begin, keys, latex, end) => {
    const page = new Page(PAPER, { nativePlugins: true }).at('here.').enter().drawn();
    for (const line of [begin, keys, end]) {
      typed(page, line, () => true);
      if (line !== end) page.enter().drawn();
    }
    expect(page.text).toBe(PAPER.replace('here.', () => ['here.', begin, latex, end].join('\n\n')));
    page.at('Two');
    expect(typed(page, ' x_1', () => true)).toContain('Two x\\_1 cups.');
  });

  it.each([
    ['\\verb|a_b|', '|a_b'],
    ['\\lstinline[language=C]|c_d|', '|c_d'],
  ])('in %s that the paper has', (code, place) => {
    const page = new Page(`Use ${code} here.\n`, { nativePlugins: true }).at(place);
    expect(typed(page, '_x', () => true)).toBe(`Use ${code.slice(0, -1)}_x| here.\n`);
    page.at('here');
    expect(typed(page, ' R&D', () => true)).toContain('| here R\\&D.');
  });

  it.each([
    '\\texttt{a\\_b}',
    '\\texttt{50\\%}',
    '\\texttt{Fig.~1}',
    '\\cite{a\\_b}',
    '\\underline{R\\&D}',
    '\\underline{see \\cite{amber_2020}}',
  ])('%s: what is a unit already when the command ends is still in it', (keys) => {
    for (const isDrawn of [() => true, () => false]) {
      const page = new Page(PAPER, { nativePlugins: true }).at('pot');
      expect(typed(page, ` ${keys}`, isDrawn)).toBe(PAPER.replace('pot', () => `pot ${keys}`));
    }
  });

  it('a # that begins a paragraph and was pasted, or is the paper’s, stays as it is', () => {
    const pasted = new Page(PAPER, { nativePlugins: true }).at('here.').enter().drawn();
    const words = palimtexSchema.nodes.paragraph.create(null, palimtexSchema.text('#tag'));
    pasted.pasteSlice(new Slice(Fragment.from(words), 1, 1)).drawn();
    expect(typed(pasted, 's on', () => true)).toBe(PAPER.replace('here.', 'here.\n\n#tags on'));
    const paper = new Page('#tag here.\n', { nativePlugins: true }).at('here');
    expect(typed(paper, ' now', () => true)).toBe('#tag here now.\n');
  });
});
