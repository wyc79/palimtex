import {
  baseKeymap,
  chainCommands,
  deleteSelection,
  joinBackward,
  selectNodeBackward,
  toggleMark,
} from 'prosemirror-commands';
import { history, redo, undo } from 'prosemirror-history';

export { redo, undo };
import {
  InputRule,
  inputRules,
  textblockTypeInputRule,
  wrappingInputRule,
} from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import type { Node as PMNode } from 'prosemirror-model';
import { splitListItem } from 'prosemirror-schema-list';
import {
  type Command,
  EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  type Transaction,
} from 'prosemirror-state';
import { type SourceOp, applyOps, loneDollar } from '@palimtex/core/browser';
import {
  type ProjectionResult,
  diffProjectedBlocksToSourceOps,
  projectLatexToDoc,
} from './projection.js';
import type { EditorMode } from './protocol.js';
import { palimtexSchema } from './schema.js';

const ATOMIC_INLINE_NAMES = new Set([
  'inline_math',
  'citation_chip',
  'ref_chip',
  'label_chip',
  'protected_macro',
  'escape_char',
]);

/** A percent or dollar sign among words: one character to a reader, one key takes it out. */
const isSign = (node: PMNode | null): boolean =>
  node?.type.name === 'escape_char' && ['\\%', '\\$'].includes(String(node.attrs.raw));

const PROTECTED_BLOCK_NAMES = new Set(['raw_latex_block', 'figure_block', 'caption_block']);

function findBlockBeforePos(doc: PMNode, pos: number): PMNode | null {
  const $pos = doc.resolve(pos);
  if ($pos.depth < 1) return null;
  const topIndex = $pos.index(0);
  if (topIndex <= 0) return null;
  return doc.child(topIndex - 1);
}

function findBlockAfterPos(doc: PMNode, pos: number): PMNode | null {
  const $pos = doc.resolve(pos);
  if ($pos.depth < 1) return null;
  const topIndex = $pos.index(0);
  if (topIndex + 1 >= doc.childCount) return null;
  return doc.child(topIndex + 1);
}

/**
 * Atomic-macro-safe Backspace:
 * - Never deletes an atomic inline macro/math/cite chip without first selecting it via NodeSelection.
 * - Never merges backwards into a `raw_latex_block` or `figure_block`.
 */
export const safeBackspace: Command = (state, dispatch) => {
  const { selection } = state;
  if (!selection.empty) {
    return deleteSelection(state, dispatch);
  }

  const $cursor = selection.$from;
  if ($cursor.parentOffset === 0) {
    if ($cursor.parent.type.name === 'caption_block') {
      return true;
    }
    const prevBlock = findBlockBeforePos(state.doc, $cursor.pos);
    if (prevBlock && PROTECTED_BLOCK_NAMES.has(prevBlock.type.name)) {
      return true;
    }
    return chainCommands(joinBackward, selectNodeBackward)(state, dispatch);
  }

  const nodeBefore = $cursor.nodeBefore;
  if (isSign(nodeBefore)) {
    dispatch?.(state.tr.delete($cursor.pos - 1, $cursor.pos).scrollIntoView());
    return true;
  }
  if (nodeBefore && ATOMIC_INLINE_NAMES.has(nodeBefore.type.name)) {
    if (dispatch) {
      const atomPos = $cursor.pos - nodeBefore.nodeSize;
      dispatch(state.tr.setSelection(NodeSelection.create(state.doc, atomPos)));
    }
    return true;
  }

  return baseKeymap['Backspace']!(state, dispatch);
};

/**
 * Atomic-macro-safe Delete:
 * - Selects an adjacent atomic inline node first instead of silently deleting it.
 * - Never merges forward into a `raw_latex_block` or `figure_block`.
 */
export const safeDelete: Command = (state, dispatch) => {
  const { selection } = state;
  if (!selection.empty) {
    return deleteSelection(state, dispatch);
  }

  const $cursor = selection.$from;
  if ($cursor.parentOffset === $cursor.parent.content.size) {
    if ($cursor.parent.type.name === 'caption_block') {
      return true;
    }
    const nextBlock = findBlockAfterPos(state.doc, $cursor.pos);
    if (nextBlock && PROTECTED_BLOCK_NAMES.has(nextBlock.type.name)) {
      return true;
    }
  }

  const nodeAfter = $cursor.nodeAfter;
  if (isSign(nodeAfter)) {
    dispatch?.(state.tr.delete($cursor.pos, $cursor.pos + 1).scrollIntoView());
    return true;
  }
  if (nodeAfter && ATOMIC_INLINE_NAMES.has(nodeAfter.type.name)) {
    if (dispatch) {
      dispatch(state.tr.setSelection(NodeSelection.create(state.doc, $cursor.pos)));
    }
    return true;
  }

  return baseKeymap['Delete']!(state, dispatch);
};

export const toggleBoldCommand: Command = toggleMark(palimtexSchema.marks.bold);
export const toggleItalicCommand: Command = toggleMark(palimtexSchema.marks.italic, {
  cmd: 'emph',
});
export const toggleUnderlineCommand: Command = toggleMark(palimtexSchema.marks.underline);

const blockEnterInCaption: Command = (state) =>
  state.selection.$from.parent.type.name === 'caption_block';

/**
 * Enter in a list: the new item is written like the one it came from (same indentation), but
 * without that item's own label (KF-D77).
 */
const splitItem: Command = (state, dispatch, view) =>
  splitListItem(palimtexSchema.nodes.list_item)(
    state,
    dispatch &&
      ((tr) => {
        const { $from } = tr.selection;
        for (let depth = $from.depth; depth > 0; depth--) {
          const item = $from.node(depth);
          if (item.type.name !== 'list_item') continue;
          if (item.attrs.label !== null) {
            const lead = String(item.attrs.lead);
            const bare = `${lead.slice(0, lead.indexOf('\\item'))}\\item `;
            tr.setNodeMarkup($from.before(depth), null, { ...item.attrs, lead: bare, label: null });
          }
          break;
        }
        dispatch(tr);
      }),
    view,
  );

export const safeEnterCommand: Command = chainCommands(
  blockEnterInCaption,
  splitItem,
  baseKeymap['Enter']!,
);

export function createPalimtexInputRules(): InputRule[] {
  const headingRule = textblockTypeInputRule(/^(#{1,3})\s$/, palimtexSchema.nodes.heading, (m) => {
    const level = m[1]!.length;
    const latexCmd = level === 1 ? 'section' : level === 2 ? 'subsection' : 'subsubsection';
    return { level, latexCmd, starred: false };
  });

  const bulletRule = wrappingInputRule(/^\s*([-*])\s$/, palimtexSchema.nodes.bullet_list);
  const orderedRule = wrappingInputRule(/^(\d+)\.\s$/, palimtexSchema.nodes.ordered_list);
  const inlineMathRule = new InputRule(/(?:^|[^\\$])\$([^$\n]+)\$$/, (state, match, start, end) => {
    if (!match[1]!.trim()) return null;
    // The letter before the first `$` is not part of it.
    const from = start + match[0].indexOf('$');
    let isMath = true;
    const written = state.doc.textBetween(from, end, '', (leaf) => {
      isMath &&= leaf.type.name === 'escape_char';
      return String(leaf.attrs.raw);
    });
    if (!isMath) return null;
    // The last `$` is not in the text yet when it is typed.
    const raw = end - start < match[0].length ? `${written}$` : written;
    return state.tr.replaceWith(from, end, palimtexSchema.nodes.inline_math.create({ raw }));
  });

  const refRule = new InputRule(
    /\\(ref|eqref|cref|Cref|autoref|pageref)\{([^{}\s]+)\}$/,
    (state, match, start, end) => {
      const fullRef = match[0]!;
      const target = match[2] ?? '';
      return state.tr.replaceWith(
        start,
        end,
        palimtexSchema.nodes.ref_chip.create({ raw: fullRef, target }),
      );
    },
  );

  const citeRule = new InputRule(
    /\\(cite|citep|citet|citeauthor)\{([^{}]+)\}$/,
    (state, match, start, end) => {
      const fullCite = match[0]!;
      const keys = (match[2] ?? '')
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);
      if (keys.length === 0) return null;
      return state.tr.replaceWith(
        start,
        end,
        palimtexSchema.nodes.citation_chip.create({ raw: fullCite, keys }),
      );
    },
  );

  const inlineMacroRule = new InputRule(
    /\\(texttt|textsc)\{([^{}\n]+)\}$/,
    (state, match, start, end) => {
      const fullMacro = match[0]!;
      const command = match[1]!;
      const inner = match[2] ?? '';
      if (!inner) return null;
      return state.tr.replaceWith(
        start,
        end,
        palimtexSchema.nodes.protected_macro.create({ raw: fullMacro, command }),
      );
    },
  );

  const underlineRule = new InputRule(/\\underline\{([^{}\n]+)\}$/, (state, match, start, end) => {
    const inner = match[1] ?? '';
    if (!inner) return null;
    const mark = palimtexSchema.marks.underline.create();
    return state.tr.replaceWith(start, end, palimtexSchema.text(inner, [mark]));
  });

  return [
    headingRule,
    bulletRule,
    orderedRule,
    inlineMathRule,
    refRule,
    citeRule,
    inlineMacroRule,
    underlineRule,
  ];
}

export const reviewingGuardKey = new PluginKey<{ mode: EditorMode }>('palimtex-reviewing-guard');

export function createReviewingGuardPlugin(getMode: () => EditorMode): Plugin {
  return new Plugin({
    key: reviewingGuardKey,
    filterTransaction(tr) {
      if (getMode() === 'reviewing' && tr.docChanged) {
        return false;
      }
      return true;
    },
  });
}

/** Where in the document they make these transactions put something in, typed or pasted. */
function placesPutIn(transactions: readonly Transaction[]): Array<[number, number]> {
  let ranges: Array<[number, number]> = [];
  for (const tr of transactions) {
    // What an input method is still composing is left alone.
    const skip =
      !tr.docChanged || tr.getMeta('history$') || tr.getMeta('composition') !== undefined;
    for (const step of tr.steps) {
      const map = step.getMap();
      ranges = ranges.map(([from, to]) => [map.map(from, -1), map.map(to, 1)]);
      if (skip) continue;
      map.forEach((_oldFrom, _oldTo, newFrom, newTo) => {
        if (newTo > newFrom) ranges.push([newFrom, newTo]);
      });
    }
  }
  return ranges;
}

const NO_BREAK_SPACE = '\u00a0';

/**
 * Spaces typed in the browser are stored as spaces (known failure D9): contenteditable puts a
 * U+00A0 where a typed space sits next to another space or at the edge of a text node, which
 * is not what the person typed. Only text a transaction puts in is changed: a no-break space
 * the source already had stays, a `~` stays as typed, and IME composition is left alone.
 */
export function createTypedSpacePlugin(): Plugin {
  return new Plugin({
    appendTransaction(transactions, _oldState, newState) {
      const ranges = placesPutIn(transactions);
      const spaces: Array<{ pos: number; node: PMNode }> = [];
      for (const [from, to] of ranges) {
        newState.doc.nodesBetween(from, to, (node, pos) => {
          if (!node.isText || !node.text?.includes(NO_BREAK_SPACE)) return;
          for (let i = 0; i < node.text.length; i++) {
            const at = pos + i;
            if (node.text[i] === NO_BREAK_SPACE && at >= from && at < to)
              spaces.push({ pos: at, node });
          }
        });
      }
      if (spaces.length === 0) return null;
      const tr = newState.tr;
      const done = new Set<number>();
      for (const { pos, node } of spaces.sort((a, b) => b.pos - a.pos)) {
        if (done.has(pos)) continue;
        done.add(pos);
        tr.replaceWith(pos, pos + 1, palimtexSchema.text(' ', node.marks));
      }
      return tr;
    },
  });
}

/** Whether the character at `at` stands behind a backslash of its own: `\%`, and not `\\%`. */
const isEscaped = (text: string, at: number): boolean =>
  /\\*$/.exec(text.slice(0, at))![0].length % 2 === 1;

/** Words as LaTeX has them, for a field they are typed in: a `%` is the sign, `\%`. */
export const percentInWords = (words: string): string =>
  words.replace(/%/g, (sign, at: number) => (isEscaped(words, at) ? sign : `\\${sign}`));

/**
 * The percent signs put in at `ranges` as the sign a reader sees, `\%` in the file. LaTeX's own
 * `%` starts a note: it would leave the rest of the line out of the PDF, and take the brace that
 * closes a heading or a caption with it (KF D137). One typed as `\%` is that already.
 */
export function percentSigns(
  state: EditorState,
  ranges: ReadonlyArray<readonly [number, number]>,
): Transaction | null {
  const signs = new Map<number, { from: number; to: number; node: PMNode }>();
  for (const [start, end] of ranges)
    state.doc.nodesBetween(start, end, (node, pos, parent) => {
      if (!node.isText) return;
      const before = parent!.textBetween(0, pos - state.doc.resolve(pos).start(), '', '\ufffc');
      for (const { index } of node.text!.matchAll(/%/g)) {
        const at = pos + index;
        if (at < start || at >= end) continue;
        const escaped = isEscaped(before + node.text!, before.length + index);
        // Its backslash in other formatting: the two are `\%` in the file as they are.
        if (escaped && index === 0) continue;
        signs.set(at, { from: escaped ? at - 1 : at, to: at + 1, node });
      }
    });
  if (signs.size === 0) return null;
  const { tr } = state;
  const sign = palimtexSchema.nodes.escape_char.create({ raw: '\\%' });
  for (const { from, to, node } of [...signs.values()].sort((a, b) => b.from - a.from))
    tr.replaceWith(from, to, sign.mark(node.marks));
  return tr;
}

/**
 * The first `$` typed or pasted with no other in its paragraph, written as the sign a reader sees,
 * `\\$` in the file, as a `%` is: once the person has left the paragraph, or the text (`hasLeft`);
 * while they are in it, it can begin a formula (KF D144). `isTyped`: whether the `$` at a place was
 * put in here; one of the paper, or that another program suggests, is left as it is.
 */
export function dollarSign(
  { doc, selection, tr }: EditorState,
  hasLeft: boolean,
  isTyped: (at: number, node: PMNode) => boolean,
): Transaction | undefined {
  const sign = palimtexSchema.nodes.escape_char.create({ raw: '\\$' });
  doc.descendants((node, pos) => {
    if (tr.docChanged) return false;
    if (!node.isTextblock) return true;
    const [start, end] = [pos + 1, pos + 1 + node.content.size];
    if (!hasLeft && start <= selection.head && selection.head <= end) return false;
    let words = '';
    node.forEach((child) => {
      const isStruck = child.marks.some(({ type }) => type.name === 'pending_delete');
      words += child.isText && !isStruck ? child.text! : '\ufffc'.repeat(child.nodeSize);
    });
    const alone = loneDollar(words);
    const at = start + (alone ?? 0);
    const there = alone === undefined ? null : doc.nodeAt(at);
    if (there && isTyped(at, there)) tr.replaceWith(at, at + 1, sign.mark(there.marks));
    return false;
  });
  return tr.docChanged ? tr : undefined;
}

/** A `%` typed or pasted among words is the sign (`percentSigns`). */
export function createPercentSignPlugin(): Plugin {
  return new Plugin({
    appendTransaction: (transactions, _oldState, newState) =>
      percentSigns(newState, placesPutIn(transactions)),
  });
}

export function createNativeEditingPlugins(opts: { getMode?: () => EditorMode } = {}): Plugin[] {
  const getMode = opts.getMode ?? (() => 'editing');
  return [
    createReviewingGuardPlugin(getMode),
    createTypedSpacePlugin(),
    createPercentSignPlugin(),
    inputRules({ rules: createPalimtexInputRules() }),
    history(),
    keymap({
      ...baseKeymap,
      Backspace: safeBackspace,
      Delete: safeDelete,
      Enter: safeEnterCommand,
      'Mod-b': toggleBoldCommand,
      'Mod-B': toggleBoldCommand,
      'Mod-i': toggleItalicCommand,
      'Mod-I': toggleItalicCommand,
      'Mod-u': toggleUnderlineCommand,
      'Mod-U': toggleUnderlineCommand,
      'Mod-z': undo,
      'Mod-y': redo,
      'Shift-Mod-z': redo,
    }),
  ];
}

export interface ImeCompositionGuard {
  readonly composing: boolean;
  start(): void;
  end(): void;
}

export function createImeCompositionGuard(): ImeCompositionGuard {
  let composing = false;
  return {
    get composing() {
      return composing;
    },
    start() {
      composing = true;
    },
    end() {
      composing = false;
    },
  };
}

export interface NativeEditingControllerOptions {
  relPath: string;
  source: string;
  mode?: EditorMode;
  onEmitOps?: (ops: SourceOp[]) => void;
}

/**
 * Headless ProseMirror editing controller supporting Native Editing, IME buffering,
 * Markdown-like input rules, protected atomic macros, and byte-exact undo/redo.
 */
export class NativeEditingController {
  readonly relPath: string;
  private source: string;
  private mode: EditorMode;
  private baseProjection: ProjectionResult;
  private state: EditorState;
  private readonly ime = createImeCompositionGuard();
  private readonly onEmitOps?: (ops: SourceOp[]) => void;
  private readonly rules = createPalimtexInputRules();

  constructor(opts: NativeEditingControllerOptions) {
    this.relPath = opts.relPath;
    this.source = opts.source;
    this.mode = opts.mode ?? 'editing';
    this.onEmitOps = opts.onEmitOps;
    this.baseProjection = projectLatexToDoc(this.source);
    this.state = EditorState.create({
      schema: palimtexSchema,
      doc: this.baseProjection.doc,
      plugins: createNativeEditingPlugins({ getMode: () => this.mode }),
    });
  }

  getMode(): EditorMode {
    return this.mode;
  }

  setMode(mode: EditorMode): void {
    this.mode = mode;
  }

  getSource(): string {
    return this.source;
  }

  getState(): EditorState {
    return this.state;
  }

  isComposing(): boolean {
    return this.ime.composing;
  }

  startComposition(): void {
    this.ime.start();
  }

  endComposition(): SourceOp[] {
    this.ime.end();
    return this.flushPendingOps();
  }

  private flushPendingOps(): SourceOp[] {
    if (this.mode !== 'editing') return [];
    const ops = diffProjectedBlocksToSourceOps(
      this.source,
      this.relPath,
      this.baseProjection,
      this.state.doc,
    );
    if (ops.length > 0) {
      this.source = applyOps(this.source, ops);
      this.baseProjection = projectLatexToDoc(this.source);
      this.onEmitOps?.(ops);
    }
    return ops;
  }

  dispatch(tr: Transaction): SourceOp[] {
    const nextState = this.state.apply(tr);
    if (nextState === this.state) {
      return [];
    }
    this.state = nextState;
    if (this.ime.composing || !tr.docChanged) {
      return [];
    }
    return this.flushPendingOps();
  }

  execCommand(cmd: Command): { handled: boolean; ops: SourceOp[] } {
    let emitted: SourceOp[] = [];
    const handled = cmd(this.state, (tr) => {
      emitted = this.dispatch(tr);
    });
    return { handled, ops: emitted };
  }

  /**
   * Simulate typing text at the current cursor (firing input rules when not composing).
   */
  typeText(text: string): SourceOp[] {
    const { from, to } = this.state.selection;
    let ops = this.dispatch(this.state.tr.insertText(text, from, to));
    if (this.ime.composing) {
      return ops;
    }

    const $pos = this.state.selection.$from;
    const textBefore = $pos.parent.textBetween(0, $pos.parentOffset, undefined, '\ufffc');
    for (const rule of this.rules as unknown as Array<{
      match: RegExp;
      handler: (
        state: EditorState,
        match: RegExpExecArray,
        start: number,
        end: number,
      ) => Transaction | null;
    }>) {
      const m = rule.match.exec(textBefore);
      if (m) {
        const end = $pos.pos;
        const start = end - m[0].length;
        const ruleTr = rule.handler(this.state, m, start, end);
        if (ruleTr) {
          ops = [...ops, ...this.dispatch(ruleTr)];
          break;
        }
      }
    }
    return ops;
  }

  undo(): { handled: boolean; ops: SourceOp[] } {
    return this.execCommand(undo);
  }

  redo(): { handled: boolean; ops: SourceOp[] } {
    return this.execCommand(redo);
  }
}
