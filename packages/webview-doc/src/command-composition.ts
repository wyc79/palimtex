import { EditorState, Plugin, PluginKey, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { locateTextAnchor } from '@palimtex/core/browser';
import {
  type CommandFilterContext,
  type LatexCommandDef,
  filterLatexCommands,
} from './command-catalog.js';
import type { EditorMode } from './protocol.js';

export type CommandCompositionStage = 'idle' | 'composing' | 'parameterizing';

export interface CommandAnchorSnapshot {
  pmFrom: number;
  pmTo: number;
  sourceFrom: number;
  sourceTo: number;
  quote: string;
  prefix: string;
  suffix: string;
  relPath: string;
  baseSha256: string;
  hasSelection: boolean;
  /** Typed with a card chosen: the command goes in a paragraph after it, and the card stays. */
  isAfterCard?: boolean;
  atBlockStart: boolean;
  insideHeadingOrCaption: boolean;
  blockId: string;
}

export interface CommandCompositionState {
  stage: CommandCompositionStage;
  anchor: CommandAnchorSnapshot | null;
  query: string;
  selectedIndex: number;
  selectedCommand: LatexCommandDef | null;
  preservedParams?: Record<string, unknown>;
  candidates: LatexCommandDef[];
  error?: string;
}

export type RevalidateAnchorResult =
  { ok: true; from: number; to: number; rebased: boolean } | { ok: false; reason: string };

/**
 * Independent pre-edit state machine for backslash LaTeX command composition.
 * Holds composition query, selection cursor, preserved parameter drafts, and anchor snapshot
 * without mutating the ProseMirror document or canonical LaTeX until explicit confirmation.
 */
export class CommandCompositionController {
  private stage: CommandCompositionStage = 'idle';
  private anchor: CommandAnchorSnapshot | null = null;
  private query = '';
  private selectedIndex = 0;
  private selectedCommand: LatexCommandDef | null = null;
  private preservedParams: Record<string, unknown> | undefined = undefined;
  private error: string | undefined = undefined;
  private filterCtx: Omit<
    CommandFilterContext,
    'hasSelection' | 'atBlockStart' | 'insideHeadingOrCaption'
  >;

  constructor(
    initialCtx: Omit<
      CommandFilterContext,
      'hasSelection' | 'atBlockStart' | 'insideHeadingOrCaption'
    > = {
      mode: 'suggesting',
    },
  ) {
    this.filterCtx = initialCtx;
  }

  updateContext(
    ctx: Partial<
      Omit<CommandFilterContext, 'hasSelection' | 'atBlockStart' | 'insideHeadingOrCaption'>
    >,
  ): void {
    this.filterCtx = { ...this.filterCtx, ...ctx };
  }

  private computeCandidates(query = this.query): LatexCommandDef[] {
    if (!this.anchor) return [];
    return filterLatexCommands(query, {
      ...this.filterCtx,
      hasSelection: this.anchor.hasSelection,
      atBlockStart: this.anchor.atBlockStart,
      insideHeadingOrCaption: this.anchor.insideHeadingOrCaption,
    });
  }

  getState(): CommandCompositionState {
    const candidates = this.stage === 'composing' ? this.computeCandidates() : [];
    const boundedIdx =
      candidates.length > 0 ? Math.max(0, Math.min(this.selectedIndex, candidates.length - 1)) : 0;
    return {
      stage: this.stage,
      anchor: this.anchor,
      query: this.query,
      selectedIndex: boundedIdx,
      selectedCommand: this.selectedCommand,
      preservedParams: this.preservedParams,
      candidates,
      error: this.error,
    };
  }

  start(anchor: CommandAnchorSnapshot): CommandCompositionState {
    this.stage = 'composing';
    this.anchor = anchor;
    this.query = '';
    this.selectedIndex = 0;
    this.selectedCommand = null;
    this.preservedParams = undefined;
    this.error = undefined;
    return this.getState();
  }

  setQuery(query: string): CommandCompositionState {
    if (this.stage !== 'composing') return this.getState();
    this.query = query;
    this.selectedIndex = 0;
    this.error = undefined;
    return this.getState();
  }

  moveSelection(delta: number): CommandCompositionState {
    if (this.stage !== 'composing') return this.getState();
    const candidates = this.computeCandidates();
    if (candidates.length === 0) {
      this.selectedIndex = 0;
      return this.getState();
    }
    this.selectedIndex =
      (((this.selectedIndex + delta) % candidates.length) + candidates.length) % candidates.length;
    return this.getState();
  }

  setSelectedIndex(idx: number): CommandCompositionState {
    if (this.stage !== 'composing') return this.getState();
    const candidates = this.computeCandidates();
    this.selectedIndex = Math.max(0, Math.min(idx, Math.max(0, candidates.length - 1)));
    return this.getState();
  }

  confirmCommand(explicitCommand?: LatexCommandDef):
    | { kind: 'none' }
    | { kind: 'commit_direct'; command: LatexCommandDef; anchor: CommandAnchorSnapshot }
    | {
        kind: 'open_parameters';
        command: LatexCommandDef;
        anchor: CommandAnchorSnapshot;
        preservedParams?: Record<string, unknown>;
      } {
    if (this.stage !== 'composing' || !this.anchor) {
      return { kind: 'none' };
    }
    const candidates = this.computeCandidates();
    const chosen = explicitCommand ?? candidates[this.selectedIndex] ?? candidates[0];
    if (!chosen) {
      this.error = `No matching command for "\\${this.query}"`;
      return { kind: 'none' };
    }
    this.selectedCommand = chosen;
    this.error = undefined;
    if (chosen.interaction === 'direct') {
      return { kind: 'commit_direct', command: chosen, anchor: this.anchor };
    }
    this.stage = 'parameterizing';
    return {
      kind: 'open_parameters',
      command: chosen,
      anchor: this.anchor,
      preservedParams: this.preservedParams,
    };
  }

  goBackToCommands(preservedParams?: Record<string, unknown>): CommandCompositionState {
    if (!this.anchor) return this.cancel();
    if (preservedParams) {
      this.preservedParams = preservedParams;
    }
    this.stage = 'composing';
    this.error = undefined;
    return this.getState();
  }

  cancel(): CommandCompositionState {
    this.stage = 'idle';
    this.anchor = null;
    this.query = '';
    this.selectedIndex = 0;
    this.selectedCommand = null;
    this.preservedParams = undefined;
    this.error = undefined;
    return this.getState();
  }

  /**
   * Revalidate or rebase the captured source anchor against live canonical text before commit.
   */
  revalidateAnchor(currentText: string, currentSha256: string): RevalidateAnchorResult {
    const snap = this.anchor;
    if (!snap) {
      return { ok: false, reason: 'No active command anchor snapshot.' };
    }
    if (currentSha256 === snap.baseSha256 && snap.sourceTo <= currentText.length) {
      if (currentText.slice(snap.sourceFrom, snap.sourceTo) === snap.quote) {
        return { ok: true, from: snap.sourceFrom, to: snap.sourceTo, rebased: false };
      }
    }

    // Rebase using surrounding context + quote anchor
    if (snap.quote.length > 0) {
      const located = locateTextAnchor(
        currentText,
        snap.sourceFrom,
        snap.sourceTo,
        snap.quote,
        snap.prefix,
        snap.suffix,
      );
      if (
        (located.status === 'valid' || located.status === 'rebased') &&
        located.from !== undefined &&
        located.to !== undefined
      ) {
        return { ok: true, from: located.from, to: located.to, rebased: true };
      }
      return {
        ok: false,
        reason:
          located.status === 'ambiguous'
            ? 'Source changed externally and original selection now matches multiple locations.'
            : 'Source changed externally and original selection is no longer uniquely anchored.',
      };
    }

    // Collapsed caret insertion: match prefix + suffix around original offset
    const needle = `${snap.prefix}${snap.suffix}`;
    if (snap.prefix.length >= 6 || snap.suffix.length >= 6) {
      const idx = currentText.indexOf(needle);
      if (idx !== -1 && currentText.indexOf(needle, idx + 1) === -1) {
        const rebasedPos = idx + snap.prefix.length;
        return {
          ok: true,
          from: rebasedPos,
          to: rebasedPos,
          rebased: rebasedPos !== snap.sourceFrom,
        };
      }
    }

    return {
      ok: false,
      reason: 'Document changed externally during command composition; re-anchor and try again.',
    };
  }
}

export interface CommandPluginMetaState {
  active: boolean;
  pmFrom: number;
  query: string;
}

export const commandCompositionPluginKey = new PluginKey<CommandPluginMetaState>(
  'palimtex-cmd-composition',
);

export interface CommandCompositionPluginOptions {
  getMode: () => EditorMode;
  isImeComposing: () => boolean;
  isActive: () => boolean;
  /** Whether there is a command to pick for what is typed. */
  isKnown: () => boolean;
  onTrigger: (ctx: { view: EditorView; from: number; to: number }) => void;
  onKeyCommand: (key: CommandKey, char?: string) => void;
  /**
   * The command ends as it is, and what was typed of it is put in the text (KF D167). `isTypedOn`:
   * more was typed, which takes the place of words selected; another key leaves those alone.
   */
  onEnd: (isTypedOn: boolean) => void;
}

export type CommandKey = 'type' | 'backspace' | 'up' | 'down' | 'confirm' | 'escape';

/** What a command's name can be, after its backslash: letters and a star, or one more backslash. */
const NAME = /^(?:[A-Za-z]+\*?|\\)$/;
/** What some keys do in the menu, while it has something to pick. */
const PICKS: Partial<Record<string, CommandKey>> = {
  ArrowDown: 'down',
  ArrowUp: 'up',
  Enter: 'confirm',
  Tab: 'confirm',
};
/** Keys that do nothing by themselves, or begin a letter. */
const SILENT_KEYS = new Set([
  ...['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock', 'Fn'],
  ...['Dead', 'Process', 'Unidentified'],
]);

/** Type a character where the cursor is, as the browser does: whatever takes typed text has it first. */
function typeAgain(view: EditorView, text: string): void {
  const { from, to } = view.state.selection;
  const put = () => view.state.tr.insertText(text).scrollIntoView();
  if (!view.someProp('handleTextInput', (take) => take(view, from, to, text, put)))
    view.dispatch(put());
}

/**
 * Sync non-destructive composition highlight/pre-edit metadata onto ProseMirror without
 * modifying `state.doc` or pushing onto `prosemirror-history`.
 */
export function setCommandCompositionPreedit(view: EditorView, meta: CommandPluginMetaState): void {
  view.dispatch(view.state.tr.setMeta(commandCompositionPluginKey, meta));
}

export function createCommandCompositionPlugin(
  opts: CommandCompositionPluginOptions,
): Plugin<CommandPluginMetaState> {
  return new Plugin<CommandPluginMetaState>({
    key: commandCompositionPluginKey,
    state: {
      init(): CommandPluginMetaState {
        return { active: false, pmFrom: 0, query: '' };
      },
      apply(tr: Transaction, prev: CommandPluginMetaState): CommandPluginMetaState {
        const meta = tr.getMeta(commandCompositionPluginKey) as CommandPluginMetaState | undefined;
        if (meta) {
          return meta;
        }
        if (!prev.active) return prev;
        if (tr.docChanged) {
          return {
            ...prev,
            pmFrom: tr.mapping.map(prev.pmFrom),
          };
        }
        return prev;
      },
    },
    props: {
      handleTextInput(view, from, to, text) {
        if (opts.getMode() === 'reviewing' || opts.isImeComposing() || view.composing) {
          return false;
        }
        if (opts.isActive()) {
          const { query } = commandCompositionPluginKey.getState(view.state)!;
          if (text.length === 1 && NAME.test(query + text)) {
            opts.onKeyCommand('type', text);
            return true;
          }
          // No part of its name: the person goes on with the sentence.
          opts.onEnd(true);
          typeAgain(view, text);
          return true;
        }
        // Only trigger on single native LaTeX backslash `\`, never forward slash `/`.
        if (text === '\\') {
          opts.onTrigger({ view, from, to });
          return true;
        }
        return false;
      },
      handleKeyDown(_view, event) {
        if (!opts.isActive() || opts.isImeComposing()) {
          return false;
        }
        const picks = PICKS[event.key];
        if (picks && opts.isKnown()) {
          event.preventDefault();
          opts.onKeyCommand(picks);
          return true;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          opts.onKeyCommand('escape');
          return true;
        }
        if (event.key === 'Backspace') {
          event.preventDefault();
          opts.onKeyCommand('backspace');
          return true;
        }
        // With both, a letter of some keyboards (AltGr).
        const isShortcut = event.metaKey || (event.ctrlKey && !event.altKey);
        const isLetter = event.key.length === 1 && !isShortcut;
        // Any other key does what it does, in the text with the command in it.
        if (!isLetter && !SILENT_KEYS.has(event.key)) opts.onEnd(event.key === 'Enter');
        return false;
      },
      handlePaste() {
        if (opts.isActive()) opts.onEnd(true);
        return false;
      },
      decorations(state: EditorState) {
        const pluginState = commandCompositionPluginKey.getState(state);
        if (!pluginState?.active) return DecorationSet.empty;
        const pos = Math.max(0, Math.min(pluginState.pmFrom, state.doc.content.size));
        const widget = Decoration.widget(
          pos,
          () => {
            const span = document.createElement('span');
            span.className = 'palimtex-cmd-preedit';
            span.textContent = `\\${pluginState.query}`;
            span.title = 'Command composition (not yet in manuscript)';
            return span;
          },
          { side: -1, key: `cmd-preedit-${pluginState.query}` },
        );
        return DecorationSet.create(state.doc, [widget]);
      },
    },
  });
}
