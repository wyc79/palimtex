/**
 * The keys of a formatted note (KF D75): emphasis and links around the words chosen, lists that
 * go on with Enter and end on an empty item, marks that Backspace takes whole, Tab for deeper
 * items. Commands on the note's text alone (no DOM, tested).
 */
import {
  EditorSelection,
  type EditorState,
  type StateCommand,
  type TransactionSpec,
} from '@codemirror/state';
import { markdownStructure, type Style } from './markdown-structure.js';

type Target = Parameters<StateCommand>[0];

/** Bold or italic on and off: the words chosen, or the one the cursor is in. */
const toggleStyle =
  (style: Style, mark: string): StateCommand =>
  ({ state, dispatch }) => {
    const { styled } = markdownStructure(state.sliceDoc());
    const spec = state.changeByRange((range) => {
      const on = styled.find((s) => s.style === style && s.from <= range.from && s.to >= range.to);
      const width = mark.length;
      if (on)
        return {
          changes: [
            { from: on.from - width, to: on.from },
            { from: on.to, to: on.to + width },
          ],
          range: EditorSelection.range(range.anchor - width, range.head - width),
        };
      const word = range.empty ? (state.wordAt(range.head) ?? range) : range;
      return {
        changes: [
          { from: word.from, insert: mark },
          { from: word.to, insert: mark },
        ],
        range: EditorSelection.range(range.anchor + width, range.head + width),
      };
    });
    dispatch(state.update(spec, { userEvent: 'input.format', scrollIntoView: true }));
    return true;
  };
export const toggleStrong = toggleStyle('strong', '**');
export const toggleEm = toggleStyle('em', '*');

/** `[words](|)`: the cursor waits where the link goes. */
export const insertLink: StateCommand = ({ state, dispatch }) => {
  const spec = state.changeByRange((range) => {
    const word = range.empty ? (state.wordAt(range.head) ?? range) : range;
    const at = word.empty ? word.from + 1 : word.to + 3;
    return {
      changes: [
        { from: word.from, insert: '[' },
        { from: word.to, insert: ']()' },
      ],
      range: EditorSelection.cursor(at),
    };
  });
  dispatch(state.update(spec, { userEvent: 'input.format', scrollIntoView: true }));
  return true;
};

/** What a line of a list or a quote starts with. */
const START = /^((?:\s{0,3}>\s?)*)(\s*)(?:([-*+])|(\d{1,9})([.)]))(\s+)(\[[ xX]\](?:\s+|$))?/;

/** Enter in a list starts the next item; on an empty item it ends the list. */
export const continueList: StateCommand = (view) => {
  const { state } = view;
  const { main } = state.selection;
  if (!main.empty || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(main.head);
  const item = START.exec(line.text);
  if (!item) {
    const quote = /^(?:\s*>)+\s?/.exec(line.text)?.[0];
    if (!quote || main.head < line.from + quote.length) return false;
    const empty = !line.text.slice(quote.length).trim();
    return apply(
      view,
      empty
        ? { changes: { from: line.from, to: line.to }, selection: { anchor: line.from } }
        : insertAt(main.head, `\n${quote}`),
    );
  }
  if (main.head < line.from + item[0].length) return false;
  const [, quote = '', indent = '', bullet, number, dot = '', space = ' ', task] = item;
  if (!line.text.slice(item[0].length).trim()) {
    // An empty item: out one level, else the list ends.
    const outer = indent.length >= 2 ? indent.slice(0, -2) : undefined;
    const rest = outer === undefined ? quote : line.text.replace(indent, outer);
    return apply(view, {
      changes: { from: line.from, to: line.to, insert: rest },
      selection: { anchor: line.from + rest.length },
    });
  }
  const next = number === undefined ? bullet : `${Number(number) + 1}${dot}`;
  const start = `\n${quote}${indent}${next}${space}${task ? '[ ] ' : ''}`;
  const after = number === undefined ? [] : renumbered(state, line.number, indent, Number(number));
  return apply(view, {
    changes: [{ from: main.head, insert: start }, ...after],
    selection: { anchor: main.head + start.length },
  });
};

/** The numbers of the items that follow, one up. */
function renumbered(state: EditorState, after: number, indent: string, last: number) {
  const changes: { from: number; to: number; insert: string }[] = [];
  let expected = last + 1;
  for (let n = after + 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    if (!line.text.trim()) break;
    const item = START.exec(line.text);
    if (!item || item[2]!.length > indent.length || item[1]) {
      if (/^\s/.test(line.text)) continue;
      break;
    }
    if (item[2]!.length < indent.length || item[4] === undefined) break;
    if (Number(item[4]) !== expected) break;
    const from = line.from + item[2]!.length;
    changes.push({ from, to: from + item[4].length, insert: String(++expected) });
  }
  return changes;
}

/** Backspace right after a heading's, an item's or a quote's mark takes the whole mark. */
export const removeMark: StateCommand = (view) => {
  const { state } = view;
  const { main } = state.selection;
  if (!main.empty || state.selection.ranges.length > 1) return false;
  const line = state.doc.lineAt(main.head);
  const before = line.text.slice(0, main.head - line.from);
  const mark =
    /^\s{0,3}#{1,6}\s+$/.exec(before)?.[0] ??
    (START.exec(line.text)?.[0] === before ? before.replace(/^(\s*(?:>\s?)+)/, '') : undefined) ??
    /(?:^|(?<=>\s?))\s*>\s?$/.exec(before)?.[0];
  if (!mark) return false;
  return apply(view, { changes: { from: main.head - mark.length, to: main.head } }, 'delete.mark');
};

/** Tab moves the items chosen in or out one level; anywhere else it is the editor's. */
const indentItems =
  (step: 1 | -1): StateCommand =>
  (view) => {
    const { state } = view;
    const lines = new Map<number, string>();
    for (const { from, to } of state.selection.ranges)
      for (let n = state.doc.lineAt(from).number; n <= state.doc.lineAt(to).number; n++)
        lines.set(state.doc.line(n).from, state.doc.line(n).text);
    const items = [...lines].filter(([, text]) => START.test(text));
    if (items.length === 0) return false;
    const changes = items.flatMap(([from, text]) => {
      const { 2: indent = '', 4: number } = START.exec(text)!;
      const width = number === undefined ? 2 : 3;
      if (step > 0) return [{ from, insert: ' '.repeat(width) }];
      const out = /^\t| {1,3}/.exec(indent)?.[0].slice(0, width) ?? '';
      return out ? [{ from, to: from + out.length, insert: '' }] : [];
    });
    return apply(view, { changes }, 'input.indent');
  };
export const indentMore = indentItems(1);
export const indentLess = indentItems(-1);

const insertAt = (at: number, insert: string): TransactionSpec => ({
  changes: { from: at, insert },
  selection: { anchor: at + insert.length },
});

function apply(
  { state, dispatch }: Target,
  spec: TransactionSpec,
  userEvent = 'input.list',
): boolean {
  dispatch(state.update(spec, { userEvent, scrollIntoView: true }));
  return true;
}
