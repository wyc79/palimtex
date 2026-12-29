/**
 * A stand-in for the extension host beside Document View in Editing mode, for the pages that need
 * one: it applies each edit to its own copy of the file, in turn, and sends the text back a little
 * later (`host.delay`), saves, and has the file changed by others, as the extension does. Typing,
 * keys and words from an input method are real ones (scenario-kit.js). Load after the kit.
 */
import { opsAfter } from '/core/source/edit-history.js';
import { applyOps, makeOp } from '/core/source/ops.js';

const { button, check, clearPosted, composeWord, posted, pressKey, typeKeys, wait } = window;

export const FILE = 'kettle.tex';
export const START = [
  'The slow kettle boiled over at noon.',
  '',
  'Every station was timed \\emph{twice} by the same person.',
  '',
].join('\n');
export const host = {
  ...{ text: '', delay: 20, refuse: false, refused: 0, editId: undefined },
  /** The open comments and the suggestions, where they are in a text. */
  comments: () => [],
  revisions: () => [],
};

/** The texts the view had, and those its edits made, by their hash: an edit says which it is on. */
const texts = new Map();
const hashOf = (text) => makeOp(text, FILE, 0, 0, '', 'insert').baseSha256;
const keep = (text) => texts.set(hashOf(text), text);
/** The text with this hash, which a message says its places are in. */
export const textWith = (hash) => texts.get(hash);

/** The file as the view's edits and the person's accepts left it: another text is by others. */
let ours = '';
let changesByOthers = 0;
const countOthers = () => {
  if (host.text !== ours) changesByOthers += 1;
  ours = host.text;
};

export const load = () => {
  countOthers();
  keep(host.text);
  window.postMessage(
    {
      type: 'document.load',
      relPath: FILE,
      text: host.text,
      changesByOthers,
      baseSha256: hashOf(host.text),
      mode: posted('mode.changed').at(-1)?.mode ?? 'editing',
      viewMode: 'redline',
      outline: [],
      comments: host.comments(host.text),
      revisions: host.revisions(host.text),
      latexIndex: {
        bibEntries: [
          {
            key: 'amber2020kettle',
            entryType: 'article',
            title: 'Kettles and their corners',
            author: 'Amber, A.',
            shortAuthor: 'Amber',
            year: '2020',
            venue: 'Invented Letters',
            bibFile: 'refs.bib',
            registered: true,
            hasDuplicateKey: false,
            duplicateFiles: [],
          },
        ],
        registeredBibFiles: ['refs.bib'],
        unregisteredBibFiles: [],
        duplicateKeys: {},
        labels: [],
        packages: { packages: [], citationPackage: 'standard', citationStyle: 'numeric' },
      },
      ...(host.editId === undefined ? {} : { editId: host.editId }),
    },
    '*',
  );
};
let read = 0;
let queue = Promise.resolve();
let held;
let answer = () => undefined;
/** The host answers nothing until the function given back is called, or another paper is opened. */
export const holdAnswers = () => {
  held = new Promise((resolve) => (answer = resolve));
  return answer;
};
/** The host reads each edit in turn, around what others did; one whose words they changed is refused. */
const serve = () => {
  const edits = posted('edit.applyOps');
  for (; read < edits.length; read += 1) {
    const { ops, editId } = edits[read];
    queue = queue.then(async () => {
      await wait(host.delay);
      await held;
      countOthers();
      const made = texts.get(ops[0].baseSha256) ?? host.text;
      keep(applyOps(made, ops));
      const now = host.refuse ? undefined : opsAfter(ops, made, host.text);
      if (now) {
        // A file has one kind of line ending: what is put in gets it too.
        const eol = host.text.includes('\r\n') ? '\r\n' : '\n';
        for (const op of now.sort((a, b) => b.from - a.from))
          host.text =
            host.text.slice(0, op.from) +
            op.replacement.replace(/\r?\n/g, eol) +
            host.text.slice(op.to);
      } else host.refused += 1;
      ours = host.text;
      host.editId = editId;
      load();
    });
  }
};
setInterval(serve, 5);
export const settled = async () => {
  await wait(30);
  await queue;
  await wait(host.delay + 80);
  await queue;
};
/** Saved: the text is the same, and VS Code says it changed all the same (its unsaved mark). */
export const save = async () => {
  await settled();
  load();
  await wait(40);
};
/**
 * A suggestion the person accepts in the review list: its words are in the file. `isTold` false:
 * the view has not heard of it yet.
 */
export const accepted = async (change, isTold = true) => {
  countOthers();
  host.text = change(host.text);
  ours = host.text;
  if (!isTold) return;
  load();
  await wait(80);
};
/** A co-author's change, or one an agent accepted in a terminal: the file is another text now. */
export const others = async (change) => {
  host.text = change(host.text);
  load();
  await wait(80);
};

export const editor = () => document.querySelector('.ProseMirror');
export const shownText = () => editor().textContent;
export const open = async (text = START) => {
  answer();
  await settled();
  clearPosted();
  read = 0;
  Object.assign(host, { refuse: false, refused: 0, delay: 20 });
  Object.assign(host, { comments: () => [], revisions: () => [] });
  // Another file first: what was done to the last one is not this one's.
  host.text = 'Nothing yet.\n';
  load();
  await wait(60);
  host.text = text;
  load();
  await wait(250);
};
export const select = async (words, how = {}) => {
  editor().focus();
  const walker = document.createTreeWalker(editor(), NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const at = node.data.indexOf(words);
    if (at < 0) continue;
    const sel = getSelection();
    if (how.after) sel.collapse(node, at + words.length);
    else sel.setBaseAndExtent(node, at, node, at + words.length);
    await wait(60);
    return;
  }
  throw new Error(`not in the text: ${words}`);
};
export const type = typeKeys;
/** Press a key with ⌘ where the focus is; false when the view left it to the window. */
export const press = async (key, shift = false) => {
  const taken = await pressKey(key, { mod: true, shift });
  await wait(20);
  return taken;
};
/** Click with the mouse at a place of the window, as the runner does it. */
const click = async (x, y) => {
  for (const type of ['mousePressed', 'mouseReleased'])
    window.__devtools(
      JSON.stringify({
        id: 0,
        method: 'Input.dispatchMouseEvent',
        params: { type, x, y, button: 'left', clickCount: 1 },
      }),
    );
  await wait(60);
};
/** Words from an input method, one after the other at speed: `[letters, word]` each. */
export const compose = async (words, gap = 0) => {
  for (const [letters, word] of words) await composeWord(letters, word, gap);
};
export const clipboard = (kind, words) => {
  const data = new DataTransfer();
  if (words !== undefined) data.setData('text/plain', words);
  editor().dispatchEvent(
    new ClipboardEvent(kind, { clipboardData: data, bubbles: true, cancelable: true }),
  );
  return data;
};
export const visible = (text) => JSON.stringify(text);
/** The file (once the host has answered) and the page both say so. */
export const isText = async (expected, when) => {
  await settled();
  check(host.text === expected, `${when}: the file has ${visible(host.text)}`);
  const words = expected.split('\n')[0].replace(/\\(textbf|emph|underline)\{|\}/g, '');
  check(shownText().startsWith(words), `${when}: the page shows ${visible(shownText())}`);
  check(host.refused === 0, `${when}: ${host.refused} edits refused`);
};

// --- For the pages about where typed words land (KF D137).

/** In the app the file is saved by itself too, which sends the text once more. */
let isApp = false;
/** The host has answered. */
export const pause = async (ms = 0) => {
  await settled();
  if (isApp) await save();
  await wait(ms);
};
/** The host has answered all that was typed so far, and the page is drawn anew from its text. */
export const drawn = async () => {
  while (read < posted('edit.applyOps').length) await wait(1);
  await queue;
  if (isApp) load();
  // The page reads its messages in turn: this one after the text.
  await new Promise((resolve) => {
    const hear = ({ data }) => {
      if (data?.type !== 'scenario.drawn') return;
      window.removeEventListener('message', hear);
      resolve();
    };
    window.addEventListener('message', hear);
    window.postMessage({ type: 'scenario.drawn' }, '*');
  });
};
/** Type as a person does, slower than the host answers: the page is drawn anew after every key. */
export const typeDrawn = async (words) => {
  for (const key of words) {
    await pressKey(key);
    await drawn();
  }
};
/** A scenario in VS Code's page, and in the app's with its stylesheet and saving by itself. */
export const both = (name, fn) => {
  const look = document.getElementById('app-look');
  for (const where of ['VS Code', 'the app, which saves by itself'])
    window.scenario(`${name} (${where})`, async () => {
      isApp = where !== 'VS Code';
      look.disabled = !isApp;
      try {
        await fn();
      } finally {
        isApp = false;
        look.disabled = true;
      }
    });
};
/** Press Enter where the cursor is, and wait for the host. */
export const enter = async (ms) => {
  await pressKey('Enter');
  await pause(ms);
};
/** The file is `expected`, once the host has answered. */
export const isFile = async (expected, when) => {
  await settled();
  check(host.text === expected, `${when}: the file has ${visible(host.text)}`);
  check(host.refused === 0, `${when}: ${host.refused} edits refused`);
};
/** The blocks on the page, by their words. */
export const blocks = () => [...editor().children].map((block) => block.textContent);
/** Click with the mouse in a block of the page, at its start. */
export const clickBlock = async (n) => {
  const box = editor().children[n].getBoundingClientRect();
  await click(box.left + 1, box.top + box.height / 2);
};

// --- For the pages about a comment made on what was just typed (KF D135, D138).

/** The box that opens on selected words. */
export const popover = () => document.querySelector('.palimtex-popover');
export const box = () => popover().querySelector('textarea');
export const isShown = () => getComputedStyle(popover()).display !== 'none';
export const write = (words) => {
  box().focus();
  document.execCommand('insertText', false, words);
};
/** Save what is in the box: the words it says it is on, in the text it says they are in. */
export const saveComment = async () => {
  (button(popover(), 'Save Comment') ?? button(popover(), 'Save To-do')).click();
  const { requestId, from, to, baseSha256, todo } = posted('comment.create').at(-1);
  window.postMessage({ type: 'comment.saved', requestId }, '*');
  await settled();
  const text = textWith(baseSha256);
  check(text !== undefined, 'on a text nobody had');
  return { from, words: text.slice(from, to), text, isTodo: Boolean(todo) };
};

// --- For the pages about what Backspace or Delete beside a formula chose (KF D145).

/** What Document View shows as one unit in a line. */
export const UNITS = [
  '$t = 4$',
  '\\cite{amber2020kettle}',
  '\\ref{sec:boiling}',
  '\\label{par:one}',
  '\\LaTeX{}',
  '\\footnote{Twice.}',
  '~',
  '\\&',
];
export const inWords = (unit) => `One pot ${unit} sang.\n\nTwo cups.\n`;
/** What it shows as a card of its own, by name. */
export const CARDS = {
  'a displayed equation': '\\begin{equation}\n  t = 4\n\\end{equation}',
  'a figure': '\\begin{figure}\n  \\includegraphics{kettle}\n  \\caption{A kettle.}\n\\end{figure}',
  'a table': '\\begin{table}\n  \\begin{tabular}{l}\n    Cups \\\\\n  \\end{tabular}\n\\end{table}',
  'a note': '% Counted twice.',
};
export const apart = (card) => `One pot.\n\n${card}\n\nTwo cups.\n`;
/** One unit is chosen on the page, whatever has been drawn anew. */
export const isChosen = (when) => {
  const chosen = editor().querySelectorAll('.ProseMirror-selectednode');
  check(chosen.length === 1, `${when}: ${chosen.length} units chosen`);
};
/** Press Backspace right after the unit between these words, or Delete right before it. */
export const pressBeside = async (key, before = 'One pot ', after = ' sang.') => {
  await select(key === 'Delete' ? before : after, { after: key === 'Delete' });
  if (key === 'Backspace') getSelection().collapseToStart();
  await wait(60);
  await pressKey(key);
  isChosen(key);
};
/** Choose the card between these paragraphs with an arrow key. */
export const chooseCard = async () => {
  await select('One pot.', { after: true });
  await pressKey('ArrowDown');
  await wait(60);
  isChosen('ArrowDown');
};

// --- For the pages about what a look or a save by itself brings meanwhile (KF D130).

/** `words` typed on the card of a paper made with `apart`. */
export const afterCard = (text, words) => text.replace('Two', () => `${words}\n\nTwo`);
/** What can be chosen: its name, a paper with it, how, and that paper with a word put in for it. */
export const CHOICES = [
  ['a formula', inWords('$t = 4$'), () => pressBeside('Backspace'), inWords],
  ...Object.entries(CARDS).map(([name, card]) => [
    ...[name, apart(card), chooseCard, (words) => afterCard(apart(card), words)],
  ]),
];
/** A co-author's lines, above what one reads and below it. */
export const bens = (text) => `Ben adds a line.\n\nAnd another.\n\n${text.replace('cups', 'mugs')}`;
