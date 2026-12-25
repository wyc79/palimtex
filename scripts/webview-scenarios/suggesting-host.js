/**
 * A stand-in for the extension host beside Document View in Suggesting mode, for the pages that
 * need one: a small review store answering `suggest.sync` when the page lets it (late, out of
 * order or at once), and the text typed, selected and read as a person does. Load
 * suggesting-host-inbox.js before the bundle: it keeps what the view sends.
 */
const { check, clearPosted, wait } = window;

export const NBSP = '\u00a0';

// A small review store answering suggest.sync as the extension host does (extension.ts).
export const store = new Map();
let revSeq = 0;
const isActive = (r) => ['pending', 'draft', 'conflicting'].includes(r.status);
export const propose = (inputs, batchName) =>
  inputs.map((input) => {
    revSeq += 1;
    const id = `REV-${String(revSeq).padStart(3, '0')}`;
    const rev = {
      revisionId: id,
      batchId: `BATCH-${id}`,
      commentIds: [],
      dependsOnRevisionIds: [],
      sourceOps: input.sourceOps,
      assetOps: [],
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
export const applySync = (msg) => {
  const created = [];
  const settled = [];
  const settle = (id, status) => {
    const rev = store.get(id);
    if (!rev || !isActive(rev)) return;
    rev.status = status;
    settled.push({ revisionId: id, status });
  };
  for (const item of msg.ops) {
    if (item.action === 'reject') {
      settle(item.revisionId, 'rejected');
      continue;
    }
    if (item.action === 'supersede') {
      for (const id of item.oldRevisionIds) settle(id, 'superseded');
    }
    created.push(...propose(item.revisions, item.batchName));
  }
  return { created, settled };
};
export const snapshot = () => [...store.values()].map((r) => JSON.parse(JSON.stringify(r)));
export const stateUpdate = (revisions = snapshot()) => ({
  type: 'state.update',
  comments: [],
  revisions,
});
export const deliver = (msg) => window.postMessage(msg, '*');
/** Take the syncs Document View sent and the host has not read yet. */
export const takeSyncs = () => {
  const syncs = window.__hostInbox.filter((m) => m.type === 'suggest.sync');
  window.__hostInbox.length = 0;
  return syncs;
};
/** The host reads one sync: its state update first, then its reply (extension.ts order). */
export const answer = (sync) => {
  const { created, settled } = applySync(sync);
  return [stateUpdate(), { type: 'suggest.synced', syncId: sync.syncId, created, settled }];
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
/** Show U+00A0 in failure messages (it prints like a space). */
export const visible = (value) => JSON.stringify(value).replace(/\u00a0/g, '<U+00A0>');
export const allSent = [];
export const recordSent = () => {
  for (const m of window.__posted) if (m.type === 'suggest.sync') allSent.push(m);
};

export const editor = () => document.querySelector('.ProseMirror');
/** A fresh document (the earlier scenarios' suggestions rejected, as a person would). */
export const loadDoc = async (relPath, text, revisions = []) => {
  for (const rev of store.values()) if (isActive(rev)) rev.status = 'rejected';
  for (const rev of revisions) store.set(rev.revisionId, rev);
  recordSent();
  clearPosted();
  window.__hostInbox.length = 0;
  deliver({
    type: 'document.load',
    relPath,
    text,
    baseSha256: 'x',
    mode: 'suggesting',
    viewMode: 'redline',
    outline: [],
    comments: [],
    revisions: snapshot(),
  });
  await wait(400);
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
/** Type as a keyboard does: one character at a time through the browser's editing. */
export const type = async (text) => {
  for (const ch of text) {
    document.execCommand('insertText', false, ch);
    await wait(40);
  }
};
export const backspace = async (count) => {
  for (let i = 0; i < count; i++) {
    document.execCommand('delete');
    await wait(40);
  }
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
