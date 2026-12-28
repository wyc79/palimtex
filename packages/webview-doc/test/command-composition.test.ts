import { undoDepth } from 'prosemirror-history';
import { EditorState, TextSelection } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import {
  CommandCompositionController,
  commandCompositionPluginKey,
  createCommandCompositionPlugin,
  createNativeEditingPlugins,
  filterLatexCommands,
  projectLatexToDoc,
} from '@palimtex/webview-doc';

function buildSnapshot(text: string, posOffset = text.length) {
  return {
    pmFrom: Math.max(1, posOffset),
    pmTo: Math.max(1, posOffset),
    sourceFrom: posOffset,
    sourceTo: posOffset,
    quote: '',
    prefix: text.slice(Math.max(0, posOffset - 40), posOffset),
    suffix: text.slice(posOffset, Math.min(text.length, posOffset + 40)),
    relPath: 'sections/intro.tex',
    baseSha256: 'hash-v1',
    hasSelection: false,
    atBlockStart: posOffset === 0,
    insideHeadingOrCaption: false,
    blockId: 'blk-1',
  };
}

describe('Backslash LaTeX command composition & context filtering (Part A)', () => {
  it('triggers ONLY on backslash `\\` and leaves `/` ordinary in A/B, and/or, URLs, ratios, and paths', () => {
    let triggerCount = 0;
    let imeComposing = false;
    const plugin = createCommandCompositionPlugin({
      getMode: () => 'suggesting',
      isImeComposing: () => imeComposing,
      isActive: () => false,
      onTrigger: () => {
        triggerCount += 1;
      },
      isKnown: () => false,
      onKeyCommand: () => undefined,
      onEnd: () => undefined,
    });

    const proj = projectLatexToDoc(
      'Compare A/B and/or https://example.com/a/b ratio 3/4 in src/main.tex.',
    );
    const state = EditorState.create({
      doc: proj.doc,
      plugins: [...createNativeEditingPlugins({ getMode: () => 'suggesting' }), plugin],
    });

    const fakeView = { composing: false } as never;
    const handleTextInput = plugin.props.handleTextInput!;

    // Forward slash must NEVER trigger command composition
    expect(handleTextInput.call(plugin, fakeView, 5, 5, '/', () => state.tr)).toBe(false);
    expect(triggerCount).toBe(0);

    // Backslash triggers command composition and absorbs the char before mutating doc
    expect(handleTextInput.call(plugin, fakeView, 5, 5, '\\', () => state.tr)).toBe(true);
    expect(triggerCount).toBe(1);
    expect(undoDepth(state)).toBe(0);

    // Meta-only transaction keeps document and undo history completely untouched
    const tr = state.tr.setMeta(commandCompositionPluginKey, {
      active: true,
      pmFrom: 5,
      query: 'cit',
    });
    expect(tr.docChanged).toBe(false);
    const nextState = state.apply(tr);
    expect(undoDepth(nextState)).toBe(0);

    // IME composing must suppress backslash command interception
    imeComposing = true;
    expect(handleTextInput.call(plugin, fakeView, 5, 5, '\\', () => state.tr)).toBe(false);
    expect(triggerCount).toBe(1);
  });

  it('filters commands by manuscript packages & editor mode and supports navigation, back/cancel, and revalidation', () => {
    const natbibCmds = filterLatexCommands('cit', {
      mode: 'suggesting',
      packages: { packages: ['natbib'], citationPackage: 'natbib', citationStyle: 'author-year' },
      hasSelection: false,
      atBlockStart: false,
      insideHeadingOrCaption: false,
    }).map((c) => c.cmdKey);
    expect(natbibCmds).toContain('cite');
    expect(natbibCmds).toContain('citep');
    expect(natbibCmds).toContain('citet');
    expect(natbibCmds).not.toContain('parencite');

    const biblatexCmds = filterLatexCommands('cit', {
      mode: 'editing',
      packages: { packages: ['biblatex'], citationPackage: 'biblatex', citationStyle: 'numeric' },
      hasSelection: false,
      atBlockStart: false,
      insideHeadingOrCaption: false,
    }).map((c) => c.cmdKey);
    expect(biblatexCmds).toContain('parencite');
    expect(biblatexCmds).toContain('textcite');
    expect(biblatexCmds).not.toContain('citep');

    // Reviewing mode allows zero mutation commands
    expect(
      filterLatexCommands('cite', {
        mode: 'reviewing',
        hasSelection: false,
        atBlockStart: true,
        insideHeadingOrCaption: false,
      }),
    ).toEqual([]);

    const ctrl = new CommandCompositionController({
      mode: 'suggesting',
      packages: { packages: ['natbib'], citationPackage: 'natbib', citationStyle: 'author-year' },
    });
    const source = 'Previous studies confirm that  models improve over baselines.';
    ctrl.start(buildSnapshot(source, 30));

    ctrl.setQuery('cit');
    const st1 = ctrl.getState();
    expect(st1.stage).toBe('composing');
    const citepIdx = st1.candidates.findIndex((c) => c.cmdKey === 'citep');
    expect(citepIdx).toBeGreaterThanOrEqual(0);
    ctrl.setSelectedIndex(citepIdx);

    // Selecting parameterized command transitions cleanly to parameterizing without mutating text
    const confirmed = ctrl.confirmCommand();
    expect(confirmed.kind).toBe('open_parameters');
    expect(ctrl.getState().stage).toBe('parameterizing');

    // Returning to command selection preserves previously entered parameters
    ctrl.goBackToCommands({ keys: ['vaswani2017attention'], postnote: 'p. 4' });
    expect(ctrl.getState().stage).toBe('composing');
    expect(ctrl.getState().preservedParams).toEqual({
      keys: ['vaswani2017attention'],
      postnote: 'p. 4',
    });

    // External edit shifting offsets is rebased via surrounding prefix+suffix anchor
    const shifted = `Intro sentence.\n\n${source}`;
    const revalOk = ctrl.revalidateAnchor(shifted, 'hash-v2');
    expect(revalOk).toEqual({
      ok: true,
      from: 'Intro sentence.\n\n'.length + 30,
      to: 'Intro sentence.\n\n'.length + 30,
      rebased: true,
    });

    // Destructive external edit removing surrounding context is explicitly caught
    const deleted = 'Completely unrelated text.';
    const revalErr = ctrl.revalidateAnchor(deleted, 'hash-v3');
    expect(revalErr.ok).toBe(false);

    // Cancelling returns to idle without side effects
    ctrl.cancel();
    expect(ctrl.getState().stage).toBe('idle');
    expect(ctrl.getState().anchor).toBeNull();
  });

  it('intercepts Enter to confirm the selected \\ command before ProseMirror keymap splits the paragraph', () => {
    const proj = projectLatexToDoc('Alpha beta');
    const keyCommands: string[] = [];
    let composingActive = true;

    const cmdPlugin = createCommandCompositionPlugin({
      getMode: () => 'suggesting',
      isImeComposing: () => false,
      isActive: () => composingActive,
      onTrigger: () => undefined,
      isKnown: () => true,
      onKeyCommand: (key) => keyCommands.push(key),
      onEnd: () => undefined,
    });

    // Command composition plugin MUST precede native editing plugins so Enter confirms instead of splitting
    const plugins = [cmdPlugin, ...createNativeEditingPlugins({ getMode: () => 'suggesting' })];
    let state = EditorState.create({ doc: proj.doc, plugins });
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 6)));

    const fakeView = {
      get state() {
        return state;
      },
      dispatch(tr: Parameters<typeof state.apply>[0]) {
        state = state.apply(tr);
      },
    } as never;

    const enterEvent = {
      key: 'Enter',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      preventDefault: () => undefined,
    } as unknown as KeyboardEvent;

    let handled = false;
    for (const plugin of state.plugins) {
      const fn = plugin.props.handleKeyDown;
      if (fn && fn.call(plugin, fakeView, enterEvent)) {
        handled = true;
        break;
      }
    }

    expect(handled).toBe(true);
    expect(keyCommands).toEqual(['confirm']);
    expect(state.doc.childCount).toBe(1);

    composingActive = false;
  });

  it('maps explicit supported command variants like \\citep and \\cref even without detected package preambles', () => {
    const standardCtx = {
      mode: 'suggesting' as const,
      packages: {
        packages: [],
        citationPackage: 'standard' as const,
        citationStyle: 'numeric' as const,
      },
      hasSelection: false,
      atBlockStart: true,
      insideHeadingOrCaption: false,
    };

    const variantCases: Array<{ query: string; expectedCmd: string; paramKind: string }> = [
      { query: 'citep', expectedCmd: 'citep', paramKind: 'citation' },
      { query: 'citet', expectedCmd: 'citet', paramKind: 'citation' },
      { query: 'citeauthor', expectedCmd: 'citeauthor', paramKind: 'citation' },
      { query: 'citeyear', expectedCmd: 'citeyear', paramKind: 'citation' },
      { query: 'citealp', expectedCmd: 'citealp', paramKind: 'citation' },
      { query: 'citealt', expectedCmd: 'citealt', paramKind: 'citation' },
      { query: 'parencite', expectedCmd: 'parencite', paramKind: 'citation' },
      { query: 'textcite', expectedCmd: 'textcite', paramKind: 'citation' },
      { query: 'autocite', expectedCmd: 'autocite', paramKind: 'citation' },
      { query: 'footcite', expectedCmd: 'footcite', paramKind: 'citation' },
      { query: 'cref', expectedCmd: 'cref', paramKind: 'reference' },
      { query: 'Cref', expectedCmd: 'Cref', paramKind: 'reference' },
      { query: 'autoref', expectedCmd: 'autoref', paramKind: 'reference' },
      { query: 'pageref', expectedCmd: 'pageref', paramKind: 'reference' },
      { query: 'subsubsection', expectedCmd: 'subsubsection', paramKind: 'section' },
    ];

    for (const tc of variantCases) {
      const matches = filterLatexCommands(tc.query, standardCtx);
      expect(matches.length).toBeGreaterThan(0);
      expect(matches[0]!.cmdKey).toBe(tc.expectedCmd);
      expect(matches[0]!.paramKind).toBe(tc.paramKind);
    }

    // Confirming \citep transitions directly to the citation picker with 'citep' selected
    const ctrl = new CommandCompositionController({
      mode: 'suggesting',
      packages: standardCtx.packages,
    });
    const src = 'Previous work  supports this.';
    ctrl.start(buildSnapshot(src, 14));
    ctrl.setQuery('citep');
    const st = ctrl.getState();
    expect(st.candidates[0]?.cmdKey).toBe('citep');
    const confirmed = ctrl.confirmCommand();
    expect(confirmed.kind).toBe('open_parameters');
    if (confirmed.kind === 'open_parameters') {
      expect(confirmed.command.cmdKey).toBe('citep');
      expect(confirmed.command.paramKind).toBe('citation');
    }
  });
});
