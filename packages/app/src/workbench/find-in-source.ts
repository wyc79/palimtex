/**
 * ⌘F in Source and in a note: CodeMirror's own search (what it marks, how it goes to a match, how
 * it replaces), with the window's box in place of its panel and, after the box, what else that
 * panel has: match case, a regular expression, whole words, Replace. As in other editors of code,
 * the cursor goes along: after Escape one types where the words were found.
 */
import {
  closeSearchPanel,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  searchKeymap,
  SearchQuery,
  selectMatches,
  setSearchQuery,
} from '@codemirror/search';
import type { EditorState, Extension } from '@codemirror/state';
import { EditorView, type Command, type KeyBinding } from '@codemirror/view';
import { editStep, type EditStep } from '../shared/edit-keys.js';
import { MOST_FOUND, typedPattern, type Found } from '../shared/find-words.js';
import { h } from './dom.js';
import type { FindTarget } from './find.js';
import { changeBack } from './source-history.js';

/** Who hears that a text, or the place in it, changed while it is looked through. */
const looking = new WeakMap<EditorView, () => void>();

const toMatch = (from: number) => EditorView.scrollIntoView(from, { yMargin: 64 });

/** It marks matches only while a panel is open: an empty one. */
export const sourceFind: Extension = [
  search({
    top: true,
    scrollToMatch: ({ from }) => toMatch(from),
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

/** Closes the window's box over a text that is looked through. */
const closing = new WeakMap<EditorView, () => void>();

/** Its keys but those the window has for the box. Escape in the text closes that too. */
const THE_WINDOW_HAS = new Set(['Mod-f', 'Mod-g', 'F3', 'Escape']);
export const sourceFindKeys: readonly KeyBinding[] = [
  ...searchKeymap.filter(({ key }) => !THE_WINDOW_HAS.has(key ?? '')),
  {
    key: 'Escape',
    run: (view) => {
      const close = closing.get(view);
      close?.();
      return close !== undefined;
    },
  },
];

export interface SourceFindOptions {
  matchCase: boolean;
  regexp: boolean;
  wholeWords: boolean;
  /** What goes in place of what is found. */
  replace: string;
}

const COMMENT = /(?<!\\)(?:\\\\)*%/;
/** The words after a line that ends in a comment are not the comment's, nor is it theirs. */
function staysOutOfComments(match: string, state: EditorState, from: number, to: number) {
  if (!match.includes('\n')) return true;
  for (let line = state.doc.lineAt(from); line.to < to; line = state.doc.line(line.number + 1))
    if (COMMENT.test(line.text)) return false;
  return true;
}

/**
 * What CodeMirror is to look for. Both boxes are taken as typed: read as its own panel reads them,
 * `\textbf` begins with a tab. With `regexp`, `$1` and `$&` in Replace stand for what was found,
 * and `\n` before no letter is a new line; LaTeX's own `\\` and commands stay what they are. In
 * LaTeX, where the end of a line is a space, words are found across it.
 */
export function sourceQuery(
  words: string,
  options: SourceFindOptions,
  isLatex = false,
): SearchQuery {
  const { matchCase, regexp, wholeWords, replace } = options;
  return new SearchQuery({
    search: regexp ? words : typedPattern(words, isLatex),
    regexp: true,
    literal: true,
    caseSensitive: matchCase,
    wholeWord: wholeWords,
    ...(isLatex && !regexp ? { test: staysOutOfComments } : {}),
    replace: regexp
      ? replace.replace(/\\\\|\\n(?![a-zA-Z])/g, (sign) => (sign === '\\n' ? '\n' : sign))
      : replace.replaceAll('$', '$$$$'),
  });
}

/** As they were last, for each open text. */
const kept = new WeakMap<EditorView, SourceFindOptions>();

export function findInSource(
  view: EditorView,
  isLatex: boolean,
  tell: (found: Found) => void,
  close: () => void,
): FindTarget {
  const options = kept.get(view) ?? {
    matchCase: false,
    regexp: false,
    wholeWords: false,
    replace: '',
  };
  kept.set(view, options);
  let words = '';
  let query = sourceQuery(words, options, isLatex);
  let matches: { from: number; to: number }[] = [];
  let from = view.state.selection.main.from;
  /** Replacements just made in the box, and those of them taken back: what ⌘Z and ⌘Y are for there. */
  let made = 0;
  let takenBack = 0;
  let isReplacing = false;
  const read = () => {
    matches = [];
    if (!query.valid) return;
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
    if (words && !query.valid) return tell({ count: 0, says: 'Not a valid regexp' });
    const at = chosenNow();
    tell({ count: matches.length, ...(at < 0 ? {} : { at: at + 1 }) });
  };
  const goTo = (match: { from: number; to: number } | undefined) => {
    if (!match) return say();
    view.dispatch({
      selection: { anchor: match.from, head: match.to },
      effects: toMatch(match.from),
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
      if (!isReplacing) made = takenBack = 0;
      read();
    }
    say();
  });
  closing.set(view, close);
  openSearchPanel(view);

  const look = (go: boolean) => {
    made = takenBack = 0;
    query = sourceQuery(words, options, isLatex);
    view.dispatch({ effects: setSearchQuery.of(query) });
    read();
    if (go) goTo(after(from));
    else say();
  };
  /** Whether it changed the text: Replace only goes to a match when it is not at one. */
  const change = (command: Command): boolean => {
    const before = view.state.doc;
    isReplacing = true;
    command(view);
    isReplacing = false;
    return view.state.doc !== before;
  };
  const replace = (command: Command): boolean => {
    if (!change(command)) return false;
    made += 1;
    takenBack = 0;
    return true;
  };
  const replaceEvery = () => {
    const { length } = matches;
    if (replace(replaceAll)) tell({ count: 0, says: `${length.toLocaleString('en-US')} replaced` });
  };
  const back = (step: EditStep): boolean => {
    if ((step === 'undo' ? made : takenBack) === 0) return false;
    change(changeBack(step));
    const by = step === 'undo' ? 1 : -1;
    made -= by;
    takenBack += by;
    return true;
  };

  const button = (label: string, title: string, press: () => void) =>
    h('button', { class: 'button quiet small', type: 'button', title, onclick: press }, label);
  const option = (
    name: 'matchCase' | 'regexp' | 'wholeWords',
    label: string,
    title: string,
  ): HTMLElement => {
    const box = h('input', {
      type: 'checkbox',
      checked: options[name],
      onchange: () => {
        options[name] = box.checked;
        look(true);
      },
    });
    return h('label', { class: 'find-option', title }, box, label);
  };
  const replaceField = h('input', {
    class: 'find-input find-replace',
    type: 'text',
    placeholder: 'Replace with',
    title: 'With Regexp on, $1 is what the first brackets found, and \\n a new line',
    'aria-label': 'Replace with',
    spellcheck: false,
    oninput: () => {
      options.replace = replaceField.value;
      look(false);
    },
  });
  replaceField.value = options.replace;
  const more = [
    h(
      'div',
      { class: 'find-options' },
      option('matchCase', 'Match case', 'Tell capitals from small letters'),
      option('regexp', 'Regexp', 'Read the words as a regular expression'),
      option('wholeWords', 'Whole words', 'Leave out what is only a part of a word'),
    ),
    h(
      'div',
      { class: 'find-more' },
      ...(view.state.readOnly
        ? []
        : [
            replaceField,
            button('Replace', 'Replace this one and go to the next (Enter)', () =>
              replace(replaceNext),
            ),
            button('Replace all', 'Replace every match in this file', replaceEvery),
          ]),
      button('Select all', 'Select every match in this file, to type over them', () =>
        selectMatches(view),
      ),
    ),
  ];
  const platform = /Mac/.test(navigator.platform) ? 'darwin' : 'win32';

  return {
    more,
    chosen: () => {
      const { main } = view.state.selection;
      return view.state.sliceDoc(main.from, main.to);
    },
    look(looked, go) {
      words = looked;
      look(go);
    },
    step(backwards) {
      const { main } = view.state.selection;
      const next = backwards
        ? (matches.filter((match) => match.to <= main.from).at(-1) ?? matches.at(-1))
        : after(main.to);
      if (next) from = next.from;
      goTo(next);
    },
    takes(event) {
      const step = editStep(event, platform);
      if (step) return back(step);
      if (event.key !== 'Enter' || event.target !== replaceField) return false;
      replace(replaceNext);
      return true;
    },
    stop() {
      looking.delete(view);
      closing.delete(view);
      closeSearchPanel(view);
    },
  };
}
