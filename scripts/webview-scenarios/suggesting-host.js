/**
 * A stand-in for the extension host beside Document View in Suggesting mode, for the pages that
 * need one: a small review store answering `suggest.sync` when the page lets it (late, out of
 * order or at once), and the text typed, selected and read as a person does. Load
 * suggesting-host-inbox.js before the bundle: it keeps what the view sends.
 */
import {
  editsAfter,
  madeFrom,
  recordWriters,
  writersOf,
  writtenEdits,
} from '/core/revisions/writers.js';
import { opsAfter } from '/core/source/edit-history.js';
import { makeOp, rebaseOp, validateOp } from '/core/source/ops.js';
import { sha256Pure } from '/core/util/sha256-pure.js';

const { check, clearPosted, pressKey, typeKeys, wait } = window;

export const NBSP = '\u00a0';

// A small review store answering suggest.sync as the extension host does (extension.ts).
export const store = new Map();
let revSeq = 0;
const isActive = (r) => ['pending', 'draft', 'conflicting'].includes(r.status);
/** Whoever types in the view, which is told no name, and an agent (KF D132). */
const PERSON = { kind: 'human', name: '' };
export const AGENT = { kind: 'agent', name: 'claude' };
/** Stored as core stores them, with whose their words are: `by` made them of the suggestions `old`. */
export const propose = (inputs, batchName, by = PERSON, old = []) =>
  inputs.map((input) => {
    revSeq += 1;
    const id = `REV-${String(revSeq).padStart(3, '0')}`;
    const replaced = old.map((one) => one.revisionId);
    const earlier = madeFrom(store.values(), replaced);
    const rev = {
      revisionId: id,
      batchId: `BATCH-${id}`,
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: input.sourceOps,
      writtenBy: recordWriters(
        editsAfter(
          old.flatMap((one) => writtenEdits(one)),
          input.sourceOps,
          by,
          earlier.flatMap((one) => writtenEdits(one)),
        ),
        [...[...old, ...earlier].flatMap((one) => writersOf(one)), by],
      ),
      assetOps: input.assetOps ?? [],
      status: 'pending',
      explanation: input.explanation ?? batchName,
      citedHistoryIds: [],
      verificationFindings: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    store.set(id, rev);
    return rev;
  });
/** The file as it is saved, which can be another than Document View has been told of. */
let saved = '';
/** The texts Document View had: a suggestion says by its hash which one it was made on. */
const texts = new Map();
/** The text an editor holds, typed and not saved; undefined while the file has all of it. */
let unsaved;
/**
 * What a sync suggests, in the file as it is saved, or, where that does not have its words or they
 * do not lead back, in the text not saved yet; undefined when its words are other ones.
 */
const placed = (revisions) => {
  // Stored while another file is shown: nobody has changed its own since.
  if (revisions.some((rev) => rev.sourceOps[0].relPath !== shown.relPath)) return revisions;
  const inFile = revisions.map((rev) => {
    const now = unsaved ?? saved;
    const made = texts.get(rev.sourceOps[0].baseSha256) ?? now;
    const sourceOps = opsAfter(rev.sourceOps, made, now);
    if (!sourceOps?.every((op) => validateOp(now, op).ok)) return undefined;
    const inSaved = opsAfter(sourceOps, now, saved);
    const leadsBack = inSaved?.every((op, i) => rebaseOp(now, op).op?.from === sourceOps[i].from);
    return { ...rev, sourceOps: leadsBack ? inSaved : sourceOps };
  });
  return inFile.every(Boolean) ? inFile : undefined;
};
/** While it is on, nothing can be stored: PalimTeX's folder beside the paper cannot be written to. */
export const records = { isReadOnly: false };
/** Why accented letters cannot be stored in the file, while they cannot. */
export const letters = { why: undefined };
export const applySync = (msg) => {
  const created = [];
  const settled = [];
  const refused = [];
  let why;
  if (records.isReadOnly)
    return { created, settled, refused: msg.ops.map((_op, i) => i), isFailed: true };
  const settle = (id, status) => {
    const rev = store.get(id);
    if (!rev || !isActive(rev)) return;
    rev.status = status;
    settled.push({ revisionId: id, status });
  };
  for (const [i, item] of msg.ops.entries()) {
    if (item.action === 'reject') {
      settle(item.revisionId, 'rejected');
      store.get(item.revisionId).takenBack = item.takenBack === true;
      continue;
    }
    const revisions = placed(item.revisions);
    const isOdd = letters.why && /[^\0-\x7f]/.test(JSON.stringify(revisions ?? ''));
    if (!revisions || isOdd) {
      refused.push(i);
      why = isOdd ? letters.why : why;
      continue;
    }
    const old = item.action === 'supersede' ? item.oldRevisionIds : [];
    for (const id of old) settle(id, 'superseded');
    const replaced = old.flatMap((id) => store.get(id) ?? []);
    const made = propose(revisions, item.batchName, PERSON, replaced);
    const supersededBy = made.map((rev) => rev.revisionId);
    for (const rev of replaced)
      rev.decision = { outcome: 'superseded', actor: PERSON, at: rev.updatedAt, supersededBy };
    created.push(...made);
  }
  return {
    ...{ created, settled },
    ...(refused.length > 0 ? { refused } : {}),
    ...(why ? { why } : {}),
  };
};
export const snapshot = () => [...store.values()].map((r) => JSON.parse(JSON.stringify(r)));
export const stateUpdate = (revisions = snapshot()) => ({
  type: 'state.update',
  comments: [],
  revisions,
});
export const deliver = (msg) => window.postMessage(msg, '*');
/** How often others have changed the file, and that number in the text Document View was sent. */
let changesByOthers = 0;
let shown = { relPath: '', text: '', changesByOthers };
const loadMessage = () => ({
  type: 'document.load',
  ...shown,
  baseSha256: sha256Pure(shown.text),
  mode: 'suggesting',
  viewMode: 'redline',
  outline: [],
  comments: [],
  revisions: snapshot(),
});
/** The open suggestions on the file, each edit where `place` says; one that has no place conflicts. */
const move = (place) => {
  for (const rev of store.values()) {
    if (!isActive(rev) || rev.sourceOps[0]?.relPath !== shown.relPath) continue;
    const ops = rev.sourceOps.map(place);
    if (ops.every(Boolean)) rev.sourceOps = ops;
    else rev.status = 'conflicting';
  }
};
/** The file is saved as another text, by others: suggestions follow their words, as core has it. */
export const changeSaved = (change) => {
  saved = change(saved);
  changesByOthers += 1;
  move((op) => rebaseOp(saved, op).op);
};
/** Document View is told the text as it is saved: what was typed and not saved with `typed` is. */
export const reload = async (typed) => {
  saved = typed ?? saved;
  unsaved = undefined;
  shown = { ...shown, text: saved, changesByOthers };
  texts.set(sha256Pure(saved), saved);
  deliver(loadMessage());
  await wait(200);
};
/** The text is changed in an editor and not saved: Document View is told, the file stays as it is. */
export const typedElsewhere = async (change) => {
  unsaved = change(shown.text);
  shown = { ...shown, text: unsaved };
  texts.set(sha256Pure(unsaved), unsaved);
  deliver(loadMessage());
  await wait(200);
  return { text: unsaved };
};
export const changeText = async (change) => {
  changeSaved(change);
  await reload();
};
/**
 * Accepted by the person in the review list: its words are the file's. As the extension has it, the view hears
 * of the decision with the text it has, the other suggestions already where they are in the new
 * one, and gets that text a tenth of a second later.
 */
export const accept = async (rev, meanwhile = async () => {}) => {
  rev.status = 'accepted';
  const after = [...rev.sourceOps]
    .sort((a, b) => b.from - a.from)
    .reduce((all, op) => all.slice(0, op.from) + op.replacement + all.slice(op.to), saved);
  const before = saved;
  move((op) => opsAfter([op], before, after)?.[0]);
  saved = after;
  deliver(loadMessage());
  await wait(100);
  await meanwhile();
  await reload();
};
/** The same by somebody else: an agent in a terminal, a co-author in the paper's folder. */
export const acceptElsewhere = async (rev) => {
  changesByOthers += 1;
  await accept(rev);
};
/**
 * A suggestion the person made beside Document View: `old` with other words from the review list's
 * Edit box, or, without `old`, one of their own (Revert in History, Replace in PDF View).
 */
export const suggestedInList = async (words, replacement, old) => {
  const from = old?.sourceOps[0].from ?? saved.indexOf(words);
  const op = makeOp(saved, shown.relPath, from, from + words.length, replacement, 'replace');
  const [rev] = propose([{ sourceOps: [op] }], 'by hand', PERSON, old ? [old] : []);
  if (old) {
    const supersededBy = [rev.revisionId];
    old.status = 'superseded';
    old.decision = { outcome: 'superseded', actor: PERSON, at: old.updatedAt, supersededBy };
  }
  deliver(stateUpdate());
  await wait(300);
  return rev;
};
/** Every open suggestion on a file accepted, one by one: the text of the file then. */
export const acceptAll = async (relPath) => {
  for (const rev of activeOn(relPath)) await accept(rev);
  return saved;
};
/** An agent's suggestion comes in: each `words` of the file to be the other. */
export const suggestedByAgent = async (...changes) => {
  const sourceOps = changes.map(([words, replacement], i) => {
    const from = saved.indexOf(words);
    const to = from + words.length;
    return {
      opId: `OP-agent-${revSeq}-${i}`,
      kind: 'replace',
      relPath: shown.relPath,
      from,
      to,
      expectedOriginal: words,
      replacement,
      baseSha256: 'x',
      contextPrefix: saved.slice(Math.max(0, from - 40), from),
      contextSuffix: saved.slice(to, to + 40),
    };
  });
  const [rev] = propose([{ sourceOps }], 'agent', AGENT);
  deliver(stateUpdate());
  await wait(300);
  return rev;
};
/** Take the syncs Document View sent and the host has not read yet. */
export const takeSyncs = () => {
  const syncs = window.__hostInbox.filter((m) => m.type === 'suggest.sync');
  window.__hostInbox.length = 0;
  return syncs;
};
/** The host reads one sync: its state update first, then its reply (extension.ts order). */
export const answer = (sync) => {
  const done = applySync(sync);
  return [stateUpdate(), { type: 'suggest.synced', syncId: sync.syncId, ...done }];
};
/**
 * A host that has come back: answers every sync as it arrives, until Document View has
 * sent nothing for longer than its typing pause (1 s).
 */
export const settleHost = async () => {
  let quiet = 0;
  let answered = 0;
  while (quiet < 1300) {
    await wait(100);
    const syncs = takeSyncs();
    if (syncs.length === 0) {
      quiet += 100;
      continue;
    }
    quiet = 0;
    answered += syncs.length;
    check(answered <= 8, 'Document View kept syncing');
    for (const sync of syncs) for (const msg of answer(sync)) deliver(msg);
  }
};
/** A host that answers each sync `delay` ms after it came, until the function given back is called. */
export const answerAfter = (delay) => {
  const timer = setInterval(() => {
    for (const sync of takeSyncs())
      setTimeout(() => {
        for (const msg of answer(sync)) deliver(msg);
      }, delay);
  }, 10);
  return () => clearInterval(timer);
};
/** Show U+00A0 in failure messages (it prints like a space). */
export const visible = (value) => JSON.stringify(value).replace(/\u00a0/g, '<U+00A0>');
export const allSent = [];
export const recordSent = () => {
  for (const m of window.__posted) if (m.type === 'suggest.sync') allSent.push(m);
};

export const editor = () => document.querySelector('.ProseMirror');
/** A fresh document (the earlier scenarios' suggestions rejected, as a person would). */
export const loadDoc = async (relPath, text, revisions = [], more = {}) => {
  for (const rev of store.values()) if (isActive(rev)) rev.status = 'rejected';
  for (const rev of revisions) store.set(rev.revisionId, rev);
  recordSent();
  clearPosted();
  window.__hostInbox.length = 0;
  shown = { relPath, text, changesByOthers, ...more };
  saved = text;
  unsaved = undefined;
  texts.set(sha256Pure(text), text);
  deliver(loadMessage());
  await wait(400);
};
/** Another file is shown in the view, or one again, with all that is stored or on its way as it is. */
export const showFile = async (relPath, text) => {
  shown = { relPath, text, changesByOthers };
  saved = text;
  unsaved = undefined;
  texts.set(sha256Pure(text), text);
  deliver(loadMessage());
  await wait(300);
};
/** Select words of one paragraph, as a drag over them does. */
export const select = async (words) => {
  await caretIn(words, 0);
  for (let i = 0; i < words.length; i++) getSelection().modify('extend', 'forward', 'character');
  await wait(60);
  check(getSelection().toString() === words, `selected ${getSelection()}`);
};
/** The text with what is struck in [-…-], what is put in in {+…+}, and paragraphs apart by /. */
export const drawn = () => {
  const copy = editor().cloneNode(true);
  // What one took out of another's words is in neither text (KF D132).
  for (const el of copy.querySelectorAll('.palimtex-rev-gone')) el.remove();
  for (const el of copy.querySelectorAll('.palimtex-rev-del')) {
    if (el.textContent) el.textContent = `[-${el.textContent}-]`;
  }
  for (const el of copy.querySelectorAll('.palimtex-rev-ins'))
    el.textContent = `{+${el.textContent}+}`;
  return [...copy.children]
    .map((el) => el.textContent.replace(/\+\}\{\+/g, '').replace(/-\]\[-/g, ''))
    .join(' / ');
};
/** Put the caret in the text node holding `find`, `at` characters into it. */
export const caretIn = async (find, at, root = editor()) => {
  editor().focus();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const i = node.textContent.indexOf(find);
    if (i < 0) continue;
    const r = document.createRange();
    r.setStart(node, i + at);
    r.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    await wait(60);
    return;
  }
  throw new Error(`text not found: ${find}`);
};
/** Type with the keys of a keyboard. */
export const type = (text) => typeKeys(text, 40);
export const backspace = async (count = 1) => {
  for (let i = 0; i < count; i++) {
    await pressKey('Backspace');
    await wait(40);
  }
};
/** Press a key with ⌘ in the text; false when it was left to the window. */
export const press = async (key, shift = false) => {
  const taken = await pressKey(key, { mod: true, shift });
  await wait(40);
  return taken;
};
export const activeOn = (relPath) =>
  [...store.values()].filter(
    (r) => isActive(r) && r.sourceOps.some((op) => op.relPath === relPath),
  );
export const occurrences = (text, word) => text.split(word).length - 1;
export const paragraphText = (find) =>
  [...editor().querySelectorAll('p')].find((p) => p.textContent.includes(find))?.textContent ?? '';
/** No U+00A0 in anything Document View sent to be stored. */
export const checkNoNbsp = () => {
  recordSent();
  const replacements = allSent.flatMap((m) =>
    m.ops.flatMap((op) =>
      (op.revisions ?? []).flatMap((r) => r.sourceOps.map((s) => s.replacement)),
    ),
  );
  const bad = replacements.filter((r) => r.includes(NBSP));
  check(bad.length === 0, `U+00A0 sent: ${visible(bad)}`);
};
/** Exactly one open suggestion on the file, putting in `expected`. */
export const checkOne = (relPath, expected) => {
  const open = activeOn(relPath);
  check(
    open.length === 1,
    `${open.length} open suggestions: ${visible(open.map((r) => [r.revisionId, r.sourceOps[0].replacement]))}`,
  );
  const replacement = open[0].sourceOps.map((op) => op.replacement).join('');
  check(replacement === expected, `stored ${visible(replacement)}, typed ${visible(expected)}`);
};
export const text = [
  'The first layout cut the wait in half.',
  '',
  'Each station was timed over one week.',
  '',
].join('\n');
/** The open suggestions on a file, by who has words in them: an agent, or whoever types (`me`). */
export const whose = (relPath) =>
  activeOn(relPath)
    .map((rev) => {
      const who = rev.writtenBy.writers.map(({ kind }) => (kind === 'agent' ? 'agent' : 'me'));
      const edits = rev.sourceOps.map((op) => `${op.expectedOriginal}>${op.replacement}`);
      return `${who.join('+')}: ${edits.join(' ; ')}`;
    })
    .sort();
export const isStored = (relPath, expected, when) =>
  check(
    JSON.stringify(whose(relPath)) === JSON.stringify([...expected].sort()),
    `${when}: ${visible(whose(relPath))}, not ${visible(expected)}`,
  );
export const enter = async () => {
  await pressKey('Enter');
  await wait(60);
};
/**
 * An agent's suggestion on “layout” waits while the person does something elsewhere in `paper`,
 * which is `mine`, and takes it back with `back` ⌘Z.
 */
export const beside = async (relPath, paper, act, mine, back = 1) => {
  await loadDoc(relPath, paper);
  const agents = await suggestedByAgent(['layout', 'plan']);
  await settleHost();
  const before = drawn();
  await act();
  await settleHost();
  isStored(relPath, ['agent: layout>plan', ...mine.map((edit) => `me: ${edit}`)], 'stored');
  check(agents.status === 'pending', `the agent’s is ${agents.status}`);
  for (let i = 0; i < back; i++) await press('z');
  check(drawn() === before, `after ⌘Z: ${visible(drawn())}, not ${visible(before)}`);
  await settleHost();
  isStored(relPath, ['agent: layout>plan'], 'after ⌘Z');
  check(agents.status === 'pending', `the agent’s is ${agents.status} after ⌘Z`);
};
/** The next sync Document View sends; undefined when none comes. */
const nextSync = async () => {
  for (let i = 0; i < 60; i++) {
    const [sync] = takeSyncs();
    if (sync) return sync;
    await wait(50);
  }
  return undefined;
};
/** The host reads one sync. As in core, what ⌘Z took back is in no state after that (KF D133). */
const readSync = async (sync) => {
  const done = applySync(sync);
  deliver(stateUpdate(snapshot().filter((rev) => !rev.takenBack)));
  deliver({ type: 'suggest.synced', syncId: sync.syncId, ...done });
  await wait(100);
};
/** The host answers until the open suggestions on a file are the expected ones, as in `whose`. */
export const storedAs = async (relPath, ...expected) => {
  const isDone = () => JSON.stringify(whose(relPath)) === JSON.stringify([...expected].sort());
  for (let i = 0; i < 8 && !isDone(); i++) {
    const sync = await nextSync();
    if (!sync) break;
    await readSync(sync);
  }
  isStored(relPath, expected, 'stored');
};
/**
 * What Document View sends to be stored next: the host's answer waits until the scenario has it
 * store that, or say that it could not be stored.
 */
export const heldSync = async () => {
  const sync = await nextSync();
  check(sync, 'nothing was sent to be stored');
  return {
    actions: sync.ops.map(({ action }) => action).join(),
    store: () => readSync(sync),
    refuse: async () => {
      const refused = sync.ops.map((_op, i) => i);
      deliver({ type: 'suggest.synced', syncId: sync.syncId, created: [], settled: [], refused });
      await wait(100);
    },
  };
};
/** ⌘Z, or another key, pressed until the text is `expected`. */
export const pressUntil = async (expected, key = () => press('z')) => {
  for (let i = 0; i < 12 && drawn() !== expected; i++) await key();
  check(drawn() === expected, `pressed: ${visible(drawn())}, not ${visible(expected)}`);
};
/** What is stored taken back until the text is `before` again: that is sent, and not answered yet. */
export const takeBack = async (before, key) => {
  await pressUntil(before, key);
  const held = await heldSync();
  check(/^reject(,reject)*$/.test(held.actions), `sent once it is gone: ${held.actions}`);
  return held;
};
