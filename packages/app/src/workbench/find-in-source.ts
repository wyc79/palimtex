/**
 * ⌘F in Source and in a note: CodeMirror's own search (what it marks, how it goes to a match), with
 * the window's box in place of its panel. As in other editors of code, the cursor goes along: after
 * Escape one types where the words were found.
 */
import {
  closeSearchPanel,
  openSearchPanel,
  search,
  searchKeymap,
  SearchQuery,
  setSearchQuery,
} from '@codemirror/search';
import type { Extension } from '@codemirror/state';
import { EditorView, type KeyBinding } from '@codemirror/view';
import { MOST_FOUND, wordsPattern, type Found } from '../shared/find-words.js';
import type { FindTarget } from './find.js';

/** Who hears that a text, or the place in it, changed while it is looked through. */
const looking = new WeakMap<EditorView, () => void>();

/** It marks matches only while a panel is open: an empty one. */
export const sourceFind: Extension = [
  search({
    top: true,
    createPanel: () => {
      const dom = document.createElement('div');
      dom.className = 'hidden';
      return { dom, top: true };
    },
  }),
  EditorView.updateListener.of(({ view, docChanged, selectionSet }) => {
    if (docChanged || selectionSet) looking.get(view)?.();
  }),
];

/** Its keys but those the window's box has. */
const THE_BOX_HAS = new Set(['Mod-f', 'Mod-g', 'F3', 'Escape']);
export const sourceFindKeys: readonly KeyBinding[] = searchKeymap.filter(
  ({ key }) => !THE_BOX_HAS.has(key ?? ''),
);

export function findInSource(view: EditorView, tell: (found: Found) => void): FindTarget {
  let query: SearchQuery | undefined;
  let matches: { from: number; to: number }[] = [];
  let from = view.state.selection.main.from;
  const read = () => {
    matches = [];
    if (!query) return;
    const cursor = query.getCursor(view.state);
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      matches.push({ from: next.value.from, to: next.value.to });
      if (matches.length === MOST_FOUND) break;
    }
  };
  const chosenNow = () => {
    const { main } = view.state.selection;
    return matches.findIndex((match) => match.from === main.from && match.to === main.to);
  };
  const say = () => {
    const at = chosenNow();
    tell({ count: matches.length, ...(at < 0 ? {} : { at: at + 1 }) });
  };
  const goTo = (match: { from: number; to: number } | undefined) => {
    if (!match) return say();
    const range = { anchor: match.from, head: match.to };
    view.dispatch({
      selection: range,
      effects: EditorView.scrollIntoView(match.from, { yMargin: 64 }),
      userEvent: 'select.search',
    });
    say();
  };
  /** The first at or after a place, else the first of all. */
  const after = (place: number) => matches.find((match) => match.from >= place) ?? matches[0];
  let text = view.state.doc;
  looking.set(view, () => {
    if (view.state.doc !== text) {
      text = view.state.doc;
      read();
    }
    say();
  });
  openSearchPanel(view);
  return {
    chosen: () => {
      const { main } = view.state.selection;
      return view.state.sliceDoc(main.from, main.to);
    },
    look(words, go) {
      const pattern = wordsPattern(words);
      query = pattern && new SearchQuery({ search: pattern.source, regexp: true });
      view.dispatch({ effects: setSearchQuery.of(query ?? new SearchQuery({ search: '' })) });
      read();
      if (go) goTo(after(from));
      else say();
    },
    step(backwards) {
      const { main } = view.state.selection;
      const next = backwards
        ? (matches.filter((match) => match.to <= main.from).at(-1) ?? matches.at(-1))
        : after(main.to);
      if (next) from = next.from;
      goTo(next);
    },
    stop() {
      looking.delete(view);
      closeSearchPanel(view);
    },
  };
}
