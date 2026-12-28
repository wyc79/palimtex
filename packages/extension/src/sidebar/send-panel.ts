import type { CommentPicture } from '@palimtex/core';
import { plural, typedWords } from '@palimtex/core/browser';
import type { PictureTray } from '@palimtex/webview-doc';
import { dictateButton } from './dictate-button.js';
import { formatWords } from './format-card.js';
import type {
  SendDestination,
  SidebarRevisionItem,
  SidebarSnapshot,
  SidebarUnsentItem,
} from './protocol.js';

/** Send to Agent's list while it is open in the sidebar. */
export interface SendPanelState {
  /** '' sends from the whole project; else one document's path. */
  scope: string;
  /** The document of the view in front: first among the documents to narrow to. */
  frontDocument?: string;
  /** Items the person left out (`C003`, or `C003:R002` for a reply). */
  unticked: Set<string>;
  note: string;
  /** Those that go with the note. */
  pictures: readonly CommentPicture[];
  /** Where it can go, the usual one first (KF D128). */
  destinations: readonly SendDestination[];
  /** Where this send goes. */
  to?: SendDestination['id'];
  /** The chat it goes to there, where the person can choose (the desktop app, KF D101). */
  chat?: 'current' | 'new';
  /** The person's own changes are listed too, to be checked (the desktop app, KF D116). */
  checks?: true;
}

const CHATS = [
  ['current', 'Current session', 'The agent goes on with what it knows from this session'],
  ['new', 'New session', 'The agent starts afresh, with what you send and the paper'],
] as const;

/** One of a few, in a line that wraps when it must. */
function choice(
  name: string,
  what: string,
  options: ReadonlyArray<readonly [value: string, label: string, title?: string]>,
  chosen: string | undefined,
  choose: (value: string) => void,
): HTMLElement {
  const row = document.createElement('div');
  row.className = name;
  row.setAttribute('role', 'radiogroup');
  row.setAttribute('aria-label', what);
  for (const [value, text, title] of options) {
    const label = document.createElement('label');
    if (title) label.title = title;
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = name;
    input.value = value;
    input.checked = chosen === value;
    input.addEventListener('change', () => choose(value));
    label.append(input, text);
    row.appendChild(label);
  }
  return row;
}

/** Which session Send sends it to, the usual one chosen. */
function chatChoice(panel: SendPanelState): HTMLElement {
  return choice('ptx-sb-send-chat', 'Which session to send to', CHATS, panel.chat, (value) => {
    panel.chat = value as 'current' | 'new';
  });
}

/** Where Send sends it, by name, and the other one to send it to this time (KF D128). */
function destinationChoice(panel: SendPanelState, changed: () => void): HTMLElement {
  const box = document.createElement('div');
  box.className = 'ptx-sb-send-to';
  const goes = document.createElement('span');
  goes.className = 'ptx-sb-send-context';
  goes.textContent = 'Goes to';
  box.appendChild(goes);
  const [only, ...others] = panel.destinations;
  if (others.length === 0) {
    box.append(' ', only!.name);
    return box;
  }
  const options = panel.destinations.map(({ id, name }) => [id, name] as const);
  box.appendChild(
    choice('ptx-sb-send-where', 'Where to send it', options, panel.to, (value) => {
      const to = panel.destinations.find(({ id }) => id === value)!;
      panel.to = to.id;
      panel.chat = to.chat;
      changed();
    }),
  );
  return box;
}

export const sendItemKey = (item: { commentId: string; replyId?: string }): string =>
  item.replyId ? `${item.commentId}:${item.replyId}` : item.commentId;

/** The unsent items of the whole project (`scope` ''), or of one document. */
export function sendItemsInScope(snapshot: SidebarSnapshot, scope: string): SidebarUnsentItem[] {
  return snapshot.unsent.filter((item) => !scope || item.documents.includes(scope));
}

const checkKey = (revisionId: string) => `check:${revisionId}`;

/** The person's own changes not sent to be checked yet (KF D116), of the whole project or one document. */
export function changesToSend(snapshot: SidebarSnapshot, scope = ''): SidebarRevisionItem[] {
  return snapshot.pendingBatches
    .flatMap((batch) => batch.revisions)
    .filter((rev) => rev.check?.state === 'toSend' && (!scope || rev.documents.includes(scope)));
}

/** Those the panel lists: in its scope, where the person's changes are sent too (the app). */
export function changesInScope(
  snapshot: SidebarSnapshot,
  panel: SendPanelState,
): SidebarRevisionItem[] {
  return panel.checks ? changesToSend(snapshot, panel.scope) : [];
}

/** The changes Send sends to be checked: those in scope still ticked. */
export function chosenChecks(snapshot: SidebarSnapshot, panel: SendPanelState): string[] {
  return changesInScope(snapshot, panel)
    .map((rev) => rev.revisionId)
    .filter((id) => !panel.unticked.has(checkKey(id)));
}

/** A change in a few words: what it puts in, or what it takes out. */
function changeWords(rev: SidebarRevisionItem): string {
  if (rev.format) return formatWords(rev.format);
  const [change] = rev.changes;
  if (!change) return rev.explanation;
  if (!change.inserted) return `Delete “${excerpt(change.removed, 60)}”`;
  if (!change.removed) return `Add “${excerpt(change.inserted, 70)}”`;
  return `“${excerpt(change.removed, 30)}” to “${excerpt(change.inserted, 50)}”`;
}

/** What Send sends: the items in scope still ticked. */
export function chosenSendItems(
  snapshot: SidebarSnapshot,
  panel: SendPanelState,
): SidebarUnsentItem[] {
  return sendItemsInScope(snapshot, panel.scope).filter(
    (item) => !panel.unticked.has(sendItemKey(item)),
  );
}

/** The start of longer words. */
export const excerpt = (text: string, max = 90) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

export interface SendPanelHandlers {
  /** The list changed (scope, a tick): draw it again. */
  changed(): void;
  send(items: SidebarUnsentItem[], checks: string[], button: HTMLButtonElement): void;
  cancel(): void;
  /** What shows and takes the note's pictures in its box, known by `key`. */
  tray(box: HTMLElement, key: string): PictureTray;
  /** Dictate the note, where the page offers it. */
  dictate?(): void;
  /** Send is waiting for the host. */
  waiting: boolean;
}

/**
 * Send to Agent's list (KF D31): a dropdown (the whole project, or one document, the one in
 * front first), each new comment and each reply under the comment it answers, all ticked, a
 * note box, where it goes and which chat when there is a choice, and Send. The note box is an
 * inline editor box, so typing in it survives a redraw.
 */
export function renderSendPanel(
  snapshot: SidebarSnapshot,
  panel: SendPanelState,
  handlers: SendPanelHandlers,
): HTMLElement {
  const nameOf = (id: string) => snapshot.shown[id] ?? id;
  /** What someone wrote, and how many pictures go with it. */
  const itemWords = ({ body, attached }: SidebarUnsentItem) =>
    attached ? `${excerpt(body)} · ${plural(attached, 'picture')}` : excerpt(body);
  const box = document.createElement('div');
  box.className = 'ptx-sb-send';

  const head = document.createElement('div');
  head.className = 'ptx-sb-card-head';
  const title = document.createElement('strong');
  title.textContent = 'Send to Agent';
  head.appendChild(title);
  if (snapshot.documents.length > 1) {
    const select = document.createElement('select');
    select.className = 'ptx-sb-send-scope';
    select.setAttribute('aria-label', 'What to send from');
    const front = snapshot.documents.find((d) => d.path === panel.frontDocument);
    const documents = front
      ? [front, ...snapshot.documents.filter((d) => d !== front)]
      : snapshot.documents;
    for (const [value, label] of [
      ['', 'Whole project'],
      ...documents.map((d) => [d.path, d === front ? `${d.label} (in front)` : d.label]),
    ]) {
      const option = document.createElement('option');
      option.value = value!;
      option.textContent = label!;
      select.appendChild(option);
    }
    select.value = panel.scope;
    select.addEventListener('change', () => {
      panel.scope = select.value;
      handlers.changed();
    });
    head.appendChild(select);
  }
  box.appendChild(head);

  const items = sendItemsInScope(snapshot, panel.scope);
  const changes = changesInScope(snapshot, panel);
  const list = document.createElement('div');
  list.className = 'ptx-sb-send-list';
  if (items.length === 0 && changes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'ptx-sb-empty';
    empty.textContent = 'Nothing new to send: the agent has had every comment and reply here.';
    list.appendChild(empty);
  }
  const comments = new Map(
    [...snapshot.openComments, ...snapshot.historicalComments].map((c) => [c.commentId, c]),
  );
  const tickRow = (key: string, label: string, className = 'ptx-sb-send-item') => {
    const row = document.createElement('label');
    row.className = className;
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.dataset.key = key;
    check.checked = !panel.unticked.has(key);
    check.addEventListener('change', () => {
      if (check.checked) panel.unticked.delete(key);
      else panel.unticked.add(key);
      handlers.changed();
    });
    const text = document.createElement('span');
    text.textContent = label;
    row.append(check, text);
    return row;
  };
  const tick = (item: SidebarUnsentItem, label: string) =>
    tickRow(sendItemKey(item), label, `ptx-sb-send-item${item.replyId ? ' reply' : ''}`);
  const byComment = new Map<string, SidebarUnsentItem[]>();
  for (const item of items) {
    byComment.set(item.commentId, [...(byComment.get(item.commentId) ?? []), item]);
  }
  const commentBlocks = [...byComment].map(([commentId, group]) => {
    const block = document.createElement('div');
    block.className = 'ptx-sb-send-comment';
    block.dataset.commentId = commentId;
    const own = group.find((item) => !item.replyId);
    if (own) {
      block.appendChild(tick(own, `${nameOf(commentId)}: ${itemWords(own)}`));
    } else {
      // Only replies are new: the comment they answer, for context.
      const context = document.createElement('div');
      context.className = 'ptx-sb-send-context';
      const comment = comments.get(commentId);
      context.textContent = `${nameOf(commentId)}${comment ? `: ${excerpt(typedWords(comment.body, comment.checkedQuote))}` : ''}`;
      block.appendChild(context);
    }
    for (const reply of group.filter((item) => item.replyId)) {
      block.appendChild(tick(reply, `Reply · ${reply.author}: ${itemWords(reply)}`));
    }
    return block;
  });
  if (!panel.checks) {
    list.append(...commentBlocks);
  } else {
    // The app: the person's own changes first, for the agent to check their spelling, grammar
    // and facts (KF D116), then the comments, as the list below has them (KF D117).
    const group = (
      title: string,
      what: string,
      keys: string[],
      rows: HTMLElement[],
      className: string,
    ) => {
      if (rows.length === 0) return;
      const block = document.createElement('div');
      block.className = `ptx-sb-send-group ${className}`;
      block.appendChild(groupHead(title, what, keys, panel, handlers));
      block.append(...rows);
      list.appendChild(block);
    };
    group(
      'Your changes, to be checked',
      'change',
      changes.map((rev) => checkKey(rev.revisionId)),
      changes.map((rev) => {
        const row = tickRow(checkKey(rev.revisionId), changeWords(rev));
        if (rev.note) {
          // What it is for goes with it.
          const note = document.createElement('span');
          note.className = 'ptx-sb-send-about';
          note.textContent = excerpt(rev.note, 120);
          row.lastElementChild!.append(note);
        }
        return row;
      }),
      'ptx-sb-send-checks',
    );
    // To-dos apart: Review does not list them, so here a person sees which would go.
    for (const [title, what, todos, className] of [
      ['Comments', 'comment and reply', false, 'ptx-sb-send-comments'],
      ['To-dos', 'to-do and reply', true, 'ptx-sb-send-todos'],
    ] as const) {
      const here = (id: string | undefined) => (comments.get(id ?? '')?.isTodo === true) === todos;
      const keys = items.filter((item) => here(item.commentId)).map(sendItemKey);
      const blocks = commentBlocks.filter((block) => here(block.dataset.commentId));
      group(title, what, keys, blocks, className);
    }
  }
  box.appendChild(list);

  const noteBox = document.createElement('div');
  noteBox.className = 'ptx-sb-inline-editor ptx-sb-send-note';
  noteBox.dataset.editorKey = 'send:note';
  const note = document.createElement('textarea');
  note.rows = 2;
  note.placeholder = 'Note to the agent (optional)';
  note.value = panel.note;
  note.addEventListener('input', () => {
    panel.note = note.value;
  });
  const tray = handlers.tray(noteBox, 'send:note');
  noteBox.append(note, tray.element);
  box.appendChild(noteBox);

  if (panel.destinations.length > 0) box.appendChild(destinationChoice(panel, handlers.changed));
  if (panel.chat) box.appendChild(chatChoice(panel));

  const count = chosenSendItems(snapshot, panel).length + chosenChecks(snapshot, panel).length;
  const actions = document.createElement('div');
  actions.className = 'ptx-sb-actions';
  const send = document.createElement('button');
  send.className = 'primary ptx-sb-send-go';
  send.textContent = `Send ${count}`;
  send.disabled = count === 0 || handlers.waiting;
  send.addEventListener('click', () =>
    tray.whenReady(() =>
      handlers.send(chosenSendItems(snapshot, panel), chosenChecks(snapshot, panel), send),
    ),
  );
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => handlers.cancel());
  actions.append(
    send,
    cancel,
    tray.button,
    ...(handlers.dictate ? [dictateButton(note, handlers.dictate)] : []),
  );
  box.appendChild(actions);
  return box;
}

/**
 * A group's heading in the app's list (KF D117): its name, and with two or more to tick, All and
 * None, each off while it would change nothing. `what`: one of what it lists.
 */
function groupHead(
  title: string,
  what: string,
  keys: string[],
  panel: SendPanelState,
  handlers: SendPanelHandlers,
): HTMLElement {
  const head = document.createElement('div');
  head.className = 'ptx-sb-send-group-head';
  const name = document.createElement('span');
  name.className = 'ptx-sb-send-context';
  name.textContent = title;
  head.appendChild(name);
  if (keys.length < 2) return head;
  const ticked = keys.filter((key) => !panel.unticked.has(key)).length;
  for (const [label, tickAll, said] of [
    ['All', true, `Tick every ${what} here`],
    ['None', false, `Untick every ${what} here`],
  ] as const) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ptx-sb-send-all';
    button.textContent = label;
    button.title = said;
    button.disabled = tickAll ? ticked === keys.length : ticked === 0;
    button.addEventListener('click', () => {
      for (const key of keys) {
        if (tickAll) panel.unticked.delete(key);
        else panel.unticked.add(key);
      }
      handlers.changed();
    });
    head.appendChild(button);
  }
  return head;
}
