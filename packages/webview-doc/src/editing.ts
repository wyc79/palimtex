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
import type { Attrs, MarkType, Node as PMNode, ResolvedPos } from 'prosemirror-model';
import { splitListItem } from 'prosemirror-schema-list';
import {
  type Command,
  EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Transaction,
} from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { type SourceOp, applyOps, loneDollar, withDollarSigns } from '@palimtex/core/browser';
import {
  type ProjectionResult,
  captionBlockId,
  diffProjectedBlocksToSourceOps,
  projectLatexToDoc,
} from './projection.js';
import { isFoldedBlock } from './preview.js';
import type { EditorMode } from './protocol.js';
import { chooseFormats } from './redrawn.js';
import { palimtexSchema } from './schema.js';
import { rewriteSuggestingTransaction } from './track-changes.js';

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
 * What is selected taken out, but for the folded preamble and `\end{document}`: without them the
 * paper does not build, and one Backspace too many at its end took them (KF D175). With all of the
 * paper selected, what is between them goes, and the cursor is there.
 */
const takeOutSelected: Command = (state, dispatch) => {
  const { doc, selection, tr } = state;
  if (selection.empty) return false;
  let { from, to } = selection;
  doc.forEach((node, pos) => {
    const end = pos + node.nodeSize;
    if (!isFoldedBlock(node) || end <= from || to <= pos) return;
    if (pos <= from) from = end;
    else to = pos;
  });
  if (from === selection.from && to === selection.to) return deleteSelection(state, dispatch);
  if (from < to) {
    tr.replaceWith(from, to, palimtexSchema.nodes.paragraph.create());
    dispatch?.(tr.setSelection(TextSelection.create(tr.doc, from + 1)).scrollIntoView());
  }
  return true;
};

const isCard = (node: PMNode | null): boolean =>
  node !== null && PROTECTED_BLOCK_NAMES.has(node.type.name);

/** Whether the cursor is at the start of its words with a card before them, or of a caption. */
const isRightAfterCard = ({ doc, selection: { $from, empty } }: EditorState): boolean =>
  empty &&
  $from.parentOffset === 0 &&
  ($from.parent.type.name === 'caption_block' || isCard(findBlockBeforePos(doc, $from.pos)));

/** Whether it is at their end with a card after them, or at that of a caption. */
const isRightBeforeCard = ({ doc, selection: { $from, empty } }: EditorState): boolean =>
  empty &&
  $from.parentOffset === $from.parent.content.size &&
  ($from.parent.type.name === 'caption_block' || isCard(findBlockAfterPos(doc, $from.pos)));

/**
 * Atomic-macro-safe Backspace:
 * - Never deletes an atomic inline macro/math/cite chip without first selecting it via NodeSelection.
 * - Never merges backwards into a `raw_latex_block` or `figure_block`.
 */
export const safeBackspace: Command = (state, dispatch) => {
  if (takeOutSelected(state, dispatch) || isRightAfterCard(state)) return true;

  const $cursor = state.selection.$from;
  if ($cursor.parentOffset === 0) {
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
  if (takeOutSelected(state, dispatch) || isRightBeforeCard(state)) return true;

  const $cursor = state.selection.$from;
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

/** What the page shows as letters and LaTeX reads as one: a line break, a space, an accent. */
const READ_AS_ONE =
  /\\(?:\\\*?(?:\[[^\]]*\])?|[A-Za-z]+|["'`^=.\ufffc]\s*(?:\{[^{}]*\}|[A-Za-z])|[\s\S])/g;

/** The letters of a line up to and from a place, one for each thing in it that is no letter. */
const around = ({ parent, parentOffset: at }: ResolvedPos): [string, string] => {
  const text = (from: number, to: number) => parent.textBetween(from, to, undefined, '\ufffc');
  return [text(0, at), text(at, parent.content.size)];
};

/** Where what LaTeX reads as one starts and ends that `at` of a line is inside of. */
function commandAround(line: string, at: number): [number, number] | undefined {
  for (const { 0: one, index } of line.matchAll(READ_AS_ONE))
    if (index < at && at < index + one.length) return [index, index + one.length];
  return undefined;
}

/** Where a format begins that is to begin here: after a command, not inside it. */
function formatStart($from: ResolvedPos): number {
  const [before, after] = around($from);
  return $from.start() + (commandAround(before + after, before.length)?.[1] ?? before.length);
}

/** Where one ends: before a command, also when a format leaves out the space at its end. */
function formatEnd($to: ResolvedPos): number {
  const [before, after] = around($to);
  let end = before.length;
  for (;;) {
    const inside = commandAround(before + after, before.slice(0, end).trimEnd().length);
    if (!inside) return $to.start() + end;
    [end] = inside;
  }
}

/**
 * A format put on the words selected, or taken off them, but for half of a command at their edges:
 * the format's own brace would come right after a backslash, and end nothing (KF D170). With none
 * selected it is for what is typed next, but inside a command.
 */
const toggleFormat = (mark: MarkType, attrs?: Attrs): Command => {
  const toggle = toggleMark(mark, attrs);
  return (state, dispatch, view) => {
    const { doc, selection, tr } = state;
    if (!(selection instanceof TextSelection)) return toggle(state, dispatch, view);
    const { $from, $to, empty } = selection;
    const from = formatStart($from);
    const to = empty ? $to.pos : formatEnd($to);
    const choose = (made: Transaction) => {
      if (empty && made.storedMarks) chooseFormats(made.storedMarks);
      dispatch!(made);
    };
    if (from === $from.pos && to === $to.pos) return toggle(state, dispatch && choose, view);
    // Nothing but a part of one.
    if (from >= to) return true;
    return toggle(
      state.apply(tr.setSelection(TextSelection.create(doc, from, to))),
      dispatch,
      view,
    );
  };
};

export const toggleBoldCommand: Command = toggleFormat(palimtexSchema.marks.bold);
export const toggleItalicCommand: Command = toggleFormat(palimtexSchema.marks.italic, {
  cmd: 'emph',
});
export const toggleUnderlineCommand: Command = toggleFormat(palimtexSchema.marks.underline);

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

const splitHere: Command = chainCommands(blockEnterInCaption, splitItem, baseKeymap['Enter']!);

/**
 * Enter: a formula, a citation or other unit that Backspace or Delete chose stays, in a list too.
 * The new line is put in before it, and so is what is typed next (KF D145, D168).
 */
export const safeEnterCommand: Command = (state, dispatch, view) => {
  const { doc, selection } = state;
  const hasCaption = doc.nodeAt(selection.to)?.type.name === 'caption_block';
  // After a figure's caption, and not between the two; above the first card of a paper as ever.
  if (isCardChosen(state) && ((hasCaption && selection.from > 0) || isEndChosen(state))) {
    dispatch?.(paragraphAfterCard(state)!.scrollIntoView());
    return true;
  }
  const isUnit = selection instanceof NodeSelection && selection.node.isInline;
  const from = isUnit
    ? state.apply(state.tr.setSelection(TextSelection.create(doc, selection.from)))
    : state;
  return splitHere(from, dispatch, view);
};

/** Whether a figure's card, a displayed equation, a table or a note is chosen, as a whole. */
export const isCardChosen = ({ selection }: EditorState): boolean =>
  selection instanceof NodeSelection && selection.node.isBlock && selection.node.isAtom;

/** Whether the card that is chosen is `\end{document}`: nothing written after it is in the PDF. */
export const isEndChosen = ({ selection }: EditorState): boolean =>
  selection instanceof NodeSelection && selection.node.attrs.blockKind === 'postamble';

/**
 * A new paragraph after the card that is chosen, with the cursor in it, as Enter makes there: what is
 * typed, pasted or composed goes in it, and the card stays (KF D145). Null when no card is chosen.
 */
export function paragraphAfterCard(state: EditorState): Transaction | null {
  if (!isCardChosen(state)) return null;
  const { from, to } = state.selection;
  // A figure's or a table's caption goes on with it.
  const next = state.doc.resolve(to).nodeAfter;
  const after = next?.type.name === 'caption_block' ? to + next.nodeSize : to;
  const at = isEndChosen(state) ? from : after;
  const tr = state.tr.insert(at, palimtexSchema.nodes.paragraph.create());
  return tr.setSelection(TextSelection.create(tr.doc, at + 1));
}

/** `edit` made in a new paragraph after the card that is chosen; null when none is. */
export function editAfterCard(
  state: EditorState,
  edit: (state: EditorState) => Transaction,
): Transaction | null {
  const tr = paragraphAfterCard(state);
  if (!tr) return null;
  const { steps, selection } = edit(state.apply(tr));
  steps.forEach((step) => tr.step(step));
  return tr.setSelection(Selection.fromJSON(tr.doc, selection.toJSON()));
}

/** What is typed or pasted while a card is chosen goes in a paragraph after it (KF D145). */
export function createChosenCardPlugin(getMode: () => EditorMode): Plugin {
  const put = (view: EditorView, edit: (state: EditorState) => Transaction): boolean => {
    if (getMode() === 'reviewing') return false;
    const isSuggested = getMode() === 'suggesting';
    const tr = editAfterCard(view.state, (state) =>
      isSuggested ? rewriteSuggestingTransaction(state, edit(state)) : edit(state),
    );
    if (tr) view.dispatch(tr.scrollIntoView());
    return tr !== null;
  };
  const type = (view: EditorView, words: string) => put(view, ({ tr }) => tr.insertText(words));
  return new Plugin({
    props: {
      handleTextInput: (view, _from, _to, words) => type(view, words),
      handlePaste: (view, _event, slice) => {
        // A picture from elsewhere has no words: it does not take the card's place either.
        if (slice.size === 0) return isCardChosen(view.state);
        return put(view, ({ tr }) =>
          tr.replaceSelection(slice).setMeta('paste', true).setMeta('uiEvent', 'paste'),
        );
      },
      handleDOMEvents: {
        // Words put in without a key: dictated, or picked in the panel of emoji.
        beforeinput: (view, event) => {
          const isTyped = event.inputType === 'insertText' && !event.isComposing;
          if (!isTyped || !event.data || !type(view, event.data)) return false;
          event.preventDefault();
          return true;
        },
      },
    },
  });
}

/**
 * A figure or a table that is taken out goes with its caption, in the same step (KF D169): it stood
 * on the page until the text was back, and what was typed next went in it and was lost. Words copied
 * from a caption and pasted are a caption of no figure, and stay.
 */
export function createCaptionPlugin(): Plugin {
  const captionsOf = (doc: PMNode) =>
    new Set(doc.children.map(({ attrs }) => captionBlockId(String(attrs.blockId))));
  return new Plugin({
    appendTransaction(transactions, { doc: before }, { doc, tr }) {
      if (!transactions.some((one) => one.docChanged)) return null;
      const [had, has] = [captionsOf(before), captionsOf(doc)];
      doc.forEach((node, pos) => {
        const id = String(node.attrs.blockId);
        if (node.type.name !== 'caption_block' || !had.has(id) || has.has(id)) return;
        tr.delete(tr.mapping.map(pos), tr.mapping.map(pos + node.nodeSize));
      });
      return tr.docChanged ? tr : null;
    },
  });
}

/**
 * What is selected taken out before a word of an input method begins, when a formula, a citation or
 * other unit is among it (KF D148). The browser would put the word's first letter in the unit,
 * which nothing can be written in, and stop there. A card stays, and the word has a paragraph after
 * it. Null when only words are selected: the browser takes those out itself.
 */
export function roomForWord(state: EditorState): Transaction | null {
  if (isCardChosen(state)) return paragraphAfterCard(state);
  const { doc, selection, tr } = state;
  const { $from, $to } = selection;
  let hasUnit = false;
  doc.nodesBetween($from.pos, $to.pos, (node) => {
    hasUnit ||= node.isInline && !node.isText;
  });
  if (!hasUnit) return null;
  // The word has the formatting a letter typed there has.
  const marks = $from.marksAcross($to);
  tr.deleteSelection();
  return marks ? tr.ensureMarks(marks) : tr;
}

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
    const baseMarks = state.doc.resolve(start).nodeAfter?.marks ?? [];
    const mark = palimtexSchema.marks.underline.create();
    const tr = state.tr.replaceWith(
      start,
      end,
      palimtexSchema.text(inner, mark.addToSet(baseMarks)),
    );
    tr.removeStoredMark(palimtexSchema.marks.underline);
    if (tr.storedMarks) chooseFormats(tr.storedMarks);
    return tr;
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
function placesPutIn(
  transactions: readonly Transaction[],
  skipPaste = false,
): Array<[number, number]> {
  let ranges: Array<[number, number]> = [];
  for (const tr of transactions) {
    // What an input method is still composing is left alone.
    const isPaste = Boolean(tr.getMeta('paste')) || tr.getMeta('uiEvent') === 'paste';
    const skip =
      !tr.docChanged ||
      tr.getMeta('history$') ||
      tr.getMeta('composition') !== undefined ||
      (skipPaste && isPaste);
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
 * What is typed in a field of words, a footnote's or a new caption's, as LaTeX has it: a `%` is the
 * sign, and so is a `$` with no other in its paragraph (KF D172). `was`: the LaTeX it began as.
 */
export const wordsAsLatex = (words: string, was = ''): string =>
  withDollarSigns(percentInWords(words), was);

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
 * The first `$` typed or pasted with no other in its paragraph, or none on its side of a formula,
 * written as the sign a reader sees, `\\$` in the file, as a `%` is: once the person has left the
 * paragraph, or the text (`hasLeft`); while they are in it, it can begin a formula (KF D144).
 * `isTyped`: whether the `$` at a place was put in here; one of the paper, or that another program
 * suggests, is left as it is.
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
    // A formula ends and begins between these: a `$` on one side of it has none on the other.
    const parts = [{ from: start, words: '' }];
    node.forEach((child, offset) => {
      const isStruck = child.marks.some(({ type }) => type.name === 'pending_delete');
      const isFormula = child.type.name === 'inline_math' && !isStruck;
      if (isFormula) parts.push({ from: start + offset + child.nodeSize, words: '' });
      else
        parts.at(-1)!.words +=
          child.isText && !isStruck ? child.text! : '\ufffc'.repeat(child.nodeSize);
    });
    for (const { from, words } of parts) {
      const alone = loneDollar(words);
      const at = from + (alone ?? 0);
      const there = alone === undefined ? null : doc.nodeAt(at);
      if (!there || !isTyped(at, there)) continue;
      tr.replaceWith(at, at + 1, sign.mark(there.marks));
      break;
    }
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

const URL_IN_PROGRESS = /(?:^|[\s(<[{"'\ufffc])(?:https?:\/\/|ftp:\/\/|mailto:|www\.)\S*$/i;

/** Whether `before` ends inside a raw `\verb`/`\lstinline` span, math, or command arguments. */
function isInsideRawLatex(before: string): boolean {
  let inDollar = false;
  let inDoubleDollar = false;
  let inParenMath = false;
  let inBracketMath = false;
  const cmdArgs: string[] = [];
  let expectCmdArg = false;

  for (let i = 0; i < before.length; i += 1) {
    const c = before[i]!;
    if (c === '\\') {
      const rest = before.slice(i);
      const verb = /^\\(?:verb|lstinline)\*?/.exec(rest);
      if (verb) {
        const delimAt = i + verb[0].length;
        if (delimAt >= before.length) return true;
        const closeAt = before.indexOf(before[delimAt]!, delimAt + 1);
        if (closeAt === -1) return true;
        i = closeAt;
        expectCmdArg = false;
        continue;
      }
      const next = before[i + 1];
      if (next === '(') {
        inParenMath = true;
        i += 1;
        expectCmdArg = false;
        continue;
      }
      if (next === ')') {
        inParenMath = false;
        i += 1;
        expectCmdArg = false;
        continue;
      }
      if (next === '[') {
        inBracketMath = true;
        i += 1;
        expectCmdArg = false;
        continue;
      }
      if (next === ']') {
        inBracketMath = false;
        i += 1;
        expectCmdArg = false;
        continue;
      }
      if (next && /[A-Za-z]/.test(next)) {
        let end = i + 2;
        while (end < before.length && /[A-Za-z]/.test(before[end]!)) end += 1;
        if (before[end] === '*') end += 1;
        i = end - 1;
        expectCmdArg = true;
        continue;
      }
      if (next !== undefined) i += 1;
      expectCmdArg = false;
      continue;
    }
    if (c === '$') {
      if (before[i + 1] === '$') {
        inDoubleDollar = !inDoubleDollar;
        i += 1;
      } else {
        inDollar = !inDollar;
      }
      expectCmdArg = false;
      continue;
    }
    if (c === '{' && (expectCmdArg || cmdArgs.length > 0)) {
      cmdArgs.push('}');
      expectCmdArg = false;
      continue;
    }
    if (c === '[' && expectCmdArg) {
      cmdArgs.push(']');
      expectCmdArg = false;
      continue;
    }
    if ((c === '}' || c === ']') && cmdArgs.at(-1) === c) {
      cmdArgs.pop();
      expectCmdArg = true;
      continue;
    }
    if (!/\s/.test(c)) expectCmdArg = false;
  }
  return inDollar || inDoubleDollar || inParenMath || inBracketMath || cmdArgs.length > 0;
}

/**
 * `&`, `#`, `_`, and `^` typed among words in Editing mode as the LaTeX signs a reader sees
 * (`\&`, `\#`, `\_`, `\textasciicircum{}`). Never escapes inside math, URLs, `\verb`, or command
 * names/arguments, and callers skip pastes (KF D189).
 */
export function typedSigns(
  state: EditorState,
  ranges: ReadonlyArray<readonly [number, number]>,
): Transaction | null {
  const signs = new Map<number, { from: number; to: number; replacement: PMNode }>();
  for (const [start, end] of ranges)
    state.doc.nodesBetween(start, end, (node, pos, parent) => {
      if (!node.isText || !parent?.isTextblock) return;
      const blockStart = state.doc.resolve(pos).start();
      const beforeNode = parent.textBetween(0, pos - blockStart, '', '\ufffc');
      const atBlockStart = pos === blockStart;
      // If a paragraph begins with `#`s (e.g. `#1`), re-check them once non-heading text follows.
      const checkFrom =
        atBlockStart && parent.type.name === 'paragraph' && /^#+/.test(node.text!) ? pos : start;
      const textToCursor =
        atBlockStart && parent.type.name === 'paragraph' && state.selection.$from.parent === parent
          ? parent.textBetween(0, state.selection.$from.parentOffset, '', '\ufffc')
          : '';
      for (const { 0: ch, index } of node.text!.matchAll(/[&#_^]/g)) {
        const at = pos + index;
        if (at < checkFrom || at >= end) continue;
        const before = beforeNode + node.text!.slice(0, index);
        if (
          ch === '#' &&
          parent.type.name === 'paragraph' &&
          /^#{0,2}$/.test(before) &&
          /^#{1,3}\s?$/.test(textToCursor)
        ) {
          continue;
        }
        const escaped = isEscaped(before, before.length);
        if (escaped && (ch === '^' || index === 0)) continue;
        if (!escaped && (URL_IN_PROGRESS.test(before) || isInsideRawLatex(before))) continue;
        const replacement =
          ch === '^'
            ? palimtexSchema.nodes.protected_macro.create(
                { raw: '\\textasciicircum{}', command: 'textasciicircum' },
                undefined,
                node.marks,
              )
            : palimtexSchema.nodes.escape_char.create({ raw: `\\${ch}` }, undefined, node.marks);
        signs.set(at, { from: escaped ? at - 1 : at, to: at + 1, replacement });
      }
    });
  if (signs.size === 0) return null;
  const { tr } = state;
  for (const { from, to, replacement } of [...signs.values()].sort((a, b) => b.from - a.from))
    tr.replaceWith(from, to, replacement);
  return tr;
}

/** `&`, `#`, `_`, `^` typed among words in Editing mode become LaTeX signs (`typedSigns`). */
export function createTypedSignPlugin(getMode: () => EditorMode): Plugin {
  return new Plugin({
    appendTransaction: (transactions, _oldState, newState) =>
      getMode() === 'editing' ? typedSigns(newState, placesPutIn(transactions, true)) : null,
  });
}

/**
 * The keys for a word or a line (⌥⌫, ⌘⌫) and others that are Backspace or Delete to the editor (⌃H):
 * they leave the card beside them too, and the end of the paper (KF D175).
 */
const otherDeleteKeys: Record<string, Command> = Object.fromEntries(
  Object.entries(baseKeymap).flatMap(([key, command]): [string, Command][] => {
    if (command !== baseKeymap['Backspace'] && command !== baseKeymap['Delete']) return [];
    const isBeside = command === baseKeymap['Backspace'] ? isRightAfterCard : isRightBeforeCard;
    return [[key, chainCommands(takeOutSelected, isBeside, command)]];
  }),
);

export function createNativeEditingPlugins(opts: { getMode?: () => EditorMode } = {}): Plugin[] {
  const getMode = opts.getMode ?? (() => 'editing');
  return [
    createReviewingGuardPlugin(getMode),
    createTypedSpacePlugin(),
    createPercentSignPlugin(),
    createTypedSignPlugin(getMode),
    createChosenCardPlugin(getMode),
    createCaptionPlugin(),
    inputRules({ rules: createPalimtexInputRules() }),
    history(),
    keymap({
      ...baseKeymap,
      ...otherDeleteKeys,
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
