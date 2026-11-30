import { undoDepth } from 'prosemirror-history';
import { EditorState } from 'prosemirror-state';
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
      onKeyCommand: () => undefined,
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
});
