import { listed } from '@palimtex/core/browser';
import { drawChange, drawChanges, drawCorrection } from '@palimtex/webview-doc';
import { calmNotice, quoteWords } from './calm-list.js';
import { drawFormatChange } from './format-card.js';
import type { SidebarCommentItem, SidebarRevisionItem } from './protocol.js';
import { fromArrow, messageTitle, nameFor, timeOf } from './thread-view.js';

/**
 * Draws the calm list (the desktop app, KF D58): a card at rest is the words it is on, who
 * wrote and what they say; opened, it also has its place, its whole thread and everything that can be done.
 * `webview.ts` decides what is open and what the buttons do.
 */

/** Something that can be done on a card: a button in VS Code's list, or in a card's menu here. */
export interface CardAction {
  /** Its `data-action`. */
  name: string;
  label: string;
  title?: string;
  className?: string;
  disabled?: boolean;
  run: (button: HTMLButtonElement) => void;
  /** Other ways to do it, behind an arrow beside its button (the calm list). */
  others?: { label: string; actions: readonly CardAction[] };
}

export function actionButton(action: CardAction): HTMLButtonElement {
  const button = document.createElement('button');
  button.textContent = action.label;
  button.dataset.action = action.name;
  if (action.title) button.title = action.title;
  if (action.className) button.className = action.className;
  button.disabled = action.disabled === true;
  button.addEventListener('click', () => action.run(button));
  return button;
}

function el(tag: 'div' | 'span' | 'strong', className: string, text = ''): HTMLElement {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

let closeMenu: (() => void) | undefined;

/**
 * A menu under a button (over it when there is no room below), one group of actions after a line
 * from the next. Arrow keys move in it; Escape, a click elsewhere or a choice closes it.
 */
export function openMenu(
  anchor: HTMLButtonElement,
  groups: ReadonlyArray<readonly CardAction[]>,
): void {
  closeMenu?.();
  const menu = el('div', 'ptx-sb-menu');
  menu.setAttribute('role', 'menu');
  for (const group of groups) {
    if (group.length === 0) continue;
    if (menu.childElementCount > 0) menu.append(el('div', 'ptx-sb-menu-line'));
    for (const action of group) {
      const item = actionButton({
        ...action,
        run: () => {
          close();
          action.run(anchor);
        },
      });
      item.setAttribute('role', 'menuitem');
      menu.append(item);
    }
  }
  const items = () => [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  const onKey = (ev: KeyboardEvent) => {
    const at = items().indexOf(document.activeElement as HTMLButtonElement);
    if (ev.key === 'Escape' || ev.key === 'Tab') close();
    else if (ev.key === 'ArrowDown') items()[(at + 1) % items().length]?.focus();
    else if (ev.key === 'ArrowUp')
      items()
        .at(at <= 0 ? -1 : at - 1)
        ?.focus();
    else return;
    ev.preventDefault();
    ev.stopPropagation();
  };
  const onPress = (ev: Event) => {
    if (menu.contains(ev.target as Node)) return;
    // A press on the button itself closes the menu; its click then must not open it again.
    if (anchor.contains(ev.target as Node)) {
      anchor.addEventListener('click', (click) => click.stopImmediatePropagation(), {
        once: true,
        capture: true,
      });
    }
    close();
  };
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointerdown', onPress, true);
    window.removeEventListener('blur', close);
    menu.remove();
    anchor.setAttribute('aria-expanded', 'false');
    closeMenu = undefined;
    if (anchor.isConnected) anchor.focus({ preventScroll: true });
  };
  closeMenu = close;
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onPress, true);
  window.addEventListener('blur', close);
  anchor.setAttribute('aria-expanded', 'true');
  document.body.append(menu);
  const at = anchor.getBoundingClientRect();
  const size = menu.getBoundingClientRect();
  const below = at.bottom + 4;
  menu.style.left = `${Math.max(8, Math.min(at.right - size.width, window.innerWidth - size.width - 8))}px`;
  menu.style.top = `${below + size.height + 8 <= window.innerHeight ? below : Math.max(8, at.top - 4 - size.height)}px`;
  items()[0]?.focus({ preventScroll: true });
}

/** A button that opens a menu of what else there is. */
export function moreButton(groups: ReadonlyArray<readonly CardAction[]>): HTMLButtonElement {
  const button = actionButton({ name: 'more', label: 'More', run: (b) => openMenu(b, groups) });
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  return button;
}

const CHEVRON = `<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5 6 7.5l3-3"/></svg>`;

/** A button with other ways to do the same behind an arrow on its right (KF D86). */
function splitButton(action: CardAction, others: NonNullable<CardAction['others']>): HTMLElement {
  const arrow = actionButton({
    name: 'accept-more',
    label: '',
    title: others.label,
    disabled: action.disabled,
    run: (button) => openMenu(button, [others.actions]),
  });
  arrow.innerHTML = CHEVRON;
  arrow.setAttribute('aria-label', others.label);
  arrow.setAttribute('aria-haspopup', 'menu');
  arrow.setAttribute('aria-expanded', 'false');
  const split = el('span', 'ptx-sb-split');
  split.append(actionButton(action), arrow);
  return split;
}

/** On a card itself; the rest is in its menu. */
const ON_CARD = [
  ...['reply', 'add-comment', 'take-back', 'resolve', 'reopen'],
  ...['accept', 'reject', 'close', 'show-files', 'note', 'show-proposed'],
];
/** On a card the agent left to the person (KF D71). */
const AFTER_AGENT = ['approve', 'instruct', 'resolve'];
const AFTER_NOTHING = ['send-to-agent', 'instruct', 'resolve'];
/** Fuller names than the buttons have room for, and the menu's groups in order. */
const IN_MENU: Array<Record<string, string | undefined>> = [
  {
    'edit-reply': undefined,
    edit: undefined,
    'make-todo': 'Make it a to-do',
    supersede: 'Supersede',
    'source-lines': undefined,
  },
  { doc: 'Show in the document', source: 'Show in the LaTeX source', pdf: 'Show in the PDF' },
  { 'send-to-agent': undefined },
  { delete: undefined },
];

/** A card's row of buttons: what is done on it all the time, then More. */
function actionRow(
  actions: readonly CardAction[],
  open: boolean,
  onCard: readonly string[] = ON_CARD,
): HTMLElement {
  const row = el('div', 'ptx-sb-actions');
  const shown = onCard.flatMap((name) => actions.filter((action) => action.name === name));
  row.append(
    ...shown.map((action) =>
      action.others ? splitButton(action, action.others) : actionButton(action),
    ),
  );
  if (open) {
    const groups = IN_MENU.map((names) =>
      actions
        .filter((a) => a.name in names && !shown.includes(a))
        .map((a) => ({ ...a, label: names[a.name] ?? a.label })),
    );
    if (groups.some((group) => group.length > 0)) row.append(moreButton(groups));
  }
  return row;
}

/** What a card is called, `Ann · 12`. */
export interface CardNumber {
  name: string;
  /** Copies the thing's whole number. */
  copy: () => void;
}

/** Makes what a thing is called copy its whole number when it is clicked, and says so. */
export function copiesNumber(tag: HTMLElement, { name, copy }: CardNumber): HTMLElement {
  tag.classList.add('ptx-sb-number');
  tag.title = [
    ...(tag.title ? [tag.title] : []),
    'Click to copy its number for an agent or the command line',
  ].join('\n');
  tag.setAttribute('role', 'button');
  tag.addEventListener('click', (event) => {
    // Not a click on its card, which would open it.
    event.stopPropagation();
    copy();
    tag.textContent = 'Copied';
    setTimeout(() => (tag.textContent = name), 1200);
  });
  return tag;
}

/** What to name a card to the agent by. */
const idTag = (number: CardNumber): HTMLElement =>
  copiesNumber(el('span', 'ptx-sb-id', number.name), number);

/** Beside it, a triangle the stylesheet draws (KF D95): opens the card, and closes it (KF D97). */
function openSign(open: boolean, toggle: () => void): HTMLElement {
  const sign = document.createElement('button');
  sign.className = 'ptx-sb-open';
  sign.setAttribute('aria-label', open ? 'Close' : 'Open');
  sign.setAttribute('aria-expanded', String(open));
  // On the card itself Enter does the same.
  sign.tabIndex = -1;
  sign.addEventListener('click', toggle);
  return sign;
}

/** A message's title: who (and what kind of thing it is), then when, and the card's number. */
function headLine(
  who: string,
  kind: string,
  before: ReadonlyArray<HTMLElement | undefined>,
  after: ReadonlyArray<HTMLElement | undefined>,
): HTMLElement {
  const there = (parts: ReadonlyArray<HTMLElement | undefined>) =>
    parts.filter((element) => element !== undefined);
  const head = el('div', 'ptx-sb-card-head');
  head.append(...there(before), el('strong', '', who));
  if (kind) head.append(el('span', 'ptx-sb-kind', kind));
  head.append(...there(after));
  return head;
}

export interface CalmCommentParts {
  number: CardNumber;
  open: boolean;
  /** Opens the card, or closes it: its triangle. */
  toggle: () => void;
  /** Told of its title and words when they are the person's own to edit (KF D96). */
  own?: (message: HTMLElement) => void;
  /** The name of whoever is looking. */
  me?: string;
  actions: readonly CardAction[];
  /** A to-do's checkbox. */
  check?: HTMLElement;
  /** What it says, drawn. */
  said: readonly HTMLElement[];
  /** Its words being edited, in their place. */
  edit?: HTMLElement;
  /** A reply being written. */
  reply?: HTMLElement;
  /** Other comments on its words, where they are not listed with it (the To-dos page). */
  clash?: string;
  /** Whether the agent has it, where no heading says so (the To-dos page). */
  sending?: string;
  /** Choosing one of the passages its words match. */
  candidates?: HTMLElement;
  /** An agent's suggestion to make it a to-do, or the to-do types to choose from. */
  todo?: HTMLElement;
  thread?: HTMLElement | null;
  /** Replies before the one shown. */
  more: number;
  /** Cards of the pending suggestions that answer it. */
  answers: readonly HTMLElement[];
  answering: readonly SidebarRevisionItem[];
  /** Where it is: said when it is opened. */
  place: string;
  /** When it was sent, if it was. */
  sentAt?: string;
  /** The pictures that go with its words. */
  attached?: HTMLElement;
}

/** Fills a comment's card. */
export function drawCalmComment(
  card: HTMLElement,
  c: SidebarCommentItem,
  parts: CalmCommentParts,
): void {
  const { open } = parts;
  const kind = c.isHighlight ? 'Highlight' : c.isTodo ? (c.todoLabel ?? 'To-do') : '';
  const byAgent = c.byAgent === true;
  // What it is on, over everything said about it, with the number of it all (KF D92).
  const quote = quoteWords(c);
  if (quote) {
    const on = el('div', 'ptx-sb-on');
    const passage = el('span', 'ptx-sb-quote', quote);
    if (c.quote) passage.title = c.quote;
    on.append(passage, idTag(parts.number), openSign(open, parts.toggle));
    card.append(on);
  }
  // What is wrong is wrong with that; anything else unusual is said after the words.
  const notice = calmNotice(c, parts.answering);
  const noticed = notice && el('div', `ptx-sb-notice${notice.warn ? ' warn' : ''}`, notice.text);
  if (noticed && notice.warn) card.append(noticed);
  if (parts.clash) card.append(el('div', 'ptx-sb-notice warn', parts.clash));
  if (open && parts.candidates) card.append(parts.candidates);
  const who = messageTitle(nameFor(c.author, byAgent, parts.me), open ? parts.sentAt : undefined);
  const title = headLine(
    who,
    kind,
    [fromArrow(byAgent), parts.check],
    [
      open ? timeOf(parts.sentAt ?? c.createdAt, true) : undefined,
      ...(quote ? [] : [idTag(parts.number), openSign(open, parts.toggle)]),
    ],
  );
  card.append(title, ...(parts.edit ? [parts.edit] : parts.said));
  if (!parts.edit) for (const message of [title, ...parts.said]) parts.own?.(message);
  if (parts.attached) card.append(parts.attached);
  if (parts.sending) card.append(el('div', 'ptx-sb-notice ptx-sb-sending', parts.sending));
  if (noticed && !notice.warn) card.append(noticed);
  if (parts.todo) card.append(parts.todo);
  if (parts.more > 0) {
    const replies = `${parts.more} earlier ${parts.more === 1 ? 'reply' : 'replies'}`;
    card.append(el('div', 'ptx-sb-earlier', replies));
  }
  if (parts.thread) card.append(parts.thread);
  // In full at rest too: it is what Approve agrees to.
  const offer = c.agentSaid?.kind === 'waits' ? c.agentSaid.ifApproved : undefined;
  if (offer) card.append(el('div', 'ptx-sb-offer', `If you approve: ${offer}`));
  card.append(...parts.answers);
  if (open) {
    for (const line of [parts.place, c.externalSource]) {
      if (line) card.append(el('div', 'ptx-sb-where', line));
    }
  }
  if (parts.reply) card.append(parts.reply);
  else if (parts.actions.length > 0) {
    const left = c.agentSaid && (c.agentSaid.kind === 'waits' ? AFTER_AGENT : AFTER_NOTHING);
    card.append(actionRow(parts.actions, open, left));
  }
}

export interface CalmRevisionParts {
  number: CardNumber;
  open: boolean;
  /** Opens the card, or closes it: its triangle. */
  toggle: () => void;
  who: string;
  byAgent: boolean;
  me?: string;
  actions: readonly CardAction[];
  /** A format change: whether its lines of LaTeX are shown. */
  sources?: boolean;
  /** Its text being edited. */
  edit?: HTMLElement;
  /** What to do next being written, in place of its buttons (KF D86). */
  instruct?: HTMLElement;
  /** The other places changed with it (KF D126). */
  also?: HTMLElement;
  /** The files it would replace, with what goes with it, that were changed since (KF D158). */
  changed?: readonly string[];
  /** Where the project's files are loaded from; without it new pictures are only named. */
  projectUri?: string;
  /** Its words in full, though it is not open: something is looked for in them. */
  whole?: boolean;
}

/** A suggestion's new picture beside the one it replaces (KF D81): seen before it is accepted. */
function drawPictures(rev: SidebarRevisionItem, projectUri: string): HTMLElement[] {
  const picture = (relPath: string, label: string, alt: string, version = rev.updatedAt) => {
    const figure = document.createElement('figure');
    const img = document.createElement('img');
    img.alt = alt;
    // The file's name stays the same when the paper's picture changes; what is drawn must not.
    const file = relPath.split('/').map(encodeURIComponent).join('/');
    img.src = `${projectUri}/${file}?v=${encodeURIComponent(version)}`;
    // Not on this computer, or no picture after all: its name above says which it is.
    img.addEventListener('error', () => figure.remove());
    const caption = document.createElement('figcaption');
    caption.textContent = label;
    figure.append(img, caption);
    return figure;
  };
  return (rev.newPictures ?? []).map((file) => {
    const row = el('div', 'ptx-sb-pictures');
    if (file.replaces) {
      const changed = rev.changedFiles?.find(({ relPath }) => relPath === file.relPath);
      row.append(picture(file.relPath, 'Now', `${file.relPath} as it is now`, changed?.sha256));
    }
    row.append(picture(file.staged, 'New', `${file.relPath} as suggested`));
    return row;
  });
}

/** On the card of a table or a text that waits as a whole file (T28). */
export const WHOLE_FILE =
  'Accepting replaces the whole file. If it is changed before that, you are told first.';
/** The same, where nobody noted which file it was made to replace. */
export const WHOLE_FILE_KEPT =
  'Accepting replaces the whole file. The one there now is kept as an earlier version of the paper.';

/** On the card once a file was changed after its replacement was suggested (KF D158). */
export const changedWords = (files: readonly string[]): string =>
  files.length === 1
    ? `${files[0]} was changed after this was suggested. Accept anyway puts the suggested file in its place, and the one there now is kept as an earlier version of the paper.`
    : `${listed(files)} were changed after this was suggested. Accept anyway puts the suggested files in their place, and those there now are kept as an earlier version of the paper.`;

/** What PalimTeX records for itself of a change typed in a view: no reason to be read. */
const RECORDED = /^Suggested [a-z_]+ in \S+$/;
/** Why a change is suggested, where somebody said so. */
export const reasonOf = ({ explanation }: SidebarRevisionItem): string | undefined =>
  RECORDED.test(explanation) ? undefined : explanation;

/** Who else changed a suggestion while it waited, by name (KF D132): `Edited by ana and you`. */
export function editedWords(
  editedBy: SidebarRevisionItem['editedBy'],
  me: string | undefined,
): string | undefined {
  if (!editedBy?.length) return undefined;
  const names = editedBy.map(({ name, agent }) => {
    const said = nameFor(name, agent, me);
    return said === 'You' ? 'you' : said;
  });
  return `Edited by ${listed(names)}`;
}

/** Fills a suggestion's card, pending or settled: its change in the paper's words, then why. */
export function drawCalmRevision(
  card: HTMLElement,
  rev: SidebarRevisionItem,
  parts: CalmRevisionParts,
): void {
  const line = (className: string, text: string | undefined) => {
    if (text) card.append(el('div', className, text));
  };
  const decided = (rev.decided ?? (rev.decisionReason ? rev.status : undefined))?.replace(
    / by (.*?)(?=: |$)/,
    (by, name: string) => (name === parts.me ? ' by you' : by),
  );
  // The agent's wording in the place of the person's own change stays theirs (KF D116).
  const check = rev.check;
  const corrected = check?.state === 'corrected';
  const suggester = corrected ? 'You' : nameFor(parts.who, parts.byAgent, parts.me);
  const number = [idTag(parts.number), openSign(parts.open, parts.toggle)];
  card.append(
    decided
      ? headLine(decided.charAt(0).toUpperCase() + decided.slice(1), '', [], number)
      : headLine(
          suggester,
          suggester === 'You' ? 'suggest' : 'suggests',
          [fromArrow(corrected ? false : parts.byAgent)],
          number,
        ),
  );
  if (rev.conflictReasons?.length) {
    line('ptx-sb-notice warn', `Conflict: ${rev.conflictReasons.join('; ')}`);
  }
  for (const doubt of rev.doubts ?? []) line('ptx-sb-notice warn', doubt);
  if (rev.status === 'already_applied') {
    line('ptx-sb-notice', `Already in the file: ${rev.appliedReason ?? 'its change is there.'}`);
  }
  // The agent's correction is one change: the paper's words, the person's in amber, its own
  // (KF D118).
  const yours = corrected ? check.yours : undefined;
  const most = parts.open || parts.whole ? undefined : 240;
  const row = () => el('div', 'ptx-sb-change');
  if (yours?.some((theirs) => theirs != null)) {
    (rev.changes ?? []).forEach((change, index) => {
      const words = row();
      const theirs = yours[index];
      if (theirs != null) drawCorrection(words, change.removed, theirs, change.inserted, most);
      else drawChange(words, change, most, parts.me);
      card.append(words);
    });
  } else card.append(...drawChanges(rev.changes ?? [], row, most, parts.me));
  if (rev.format) card.append(drawFormatChange(rev.format, rev, parts.sources === true));
  const replaces = decided ? 'Replaced' : 'Replaces';
  for (const file of rev.assetFiles ?? []) {
    line('ptx-sb-file', `${file.kind === 'import_new' ? 'New' : replaces}: ${file.relPath}`);
    if (file.whole && !parts.changed?.length) {
      line('ptx-sb-notice', file.keptFirst ? WHOLE_FILE_KEPT : WHOLE_FILE);
    }
  }
  if (parts.changed?.length) line('ptx-sb-notice warn', changedWords(parts.changed));
  if (parts.projectUri) card.append(...drawPictures(rev, parts.projectUri));
  const edited = corrected ? undefined : editedWords(rev.editedBy, parts.me);
  if (edited) line('ptx-sb-edited', edited);
  if (corrected) {
    // Where the person's words could not be placed in the agent's, they are said apart.
    for (const was of yours?.some((words) => words != null) ? [] : (check.was ?? [])) {
      const yours = el('div', 'ptx-sb-change ptx-sb-was');
      const words = document.createElement('del');
      words.textContent = was.inserted || was.removed;
      yours.append(el('span', 'ptx-sb-was-who', 'You wrote'), ' ', words);
      card.append(yours);
    }
    line('ptx-sb-why', `Corrected by the agent: ${check.note ?? rev.explanation}`);
  } else if (!rev.format) {
    line('ptx-sb-why', reasonOf(rev));
  }
  if (check?.state === 'right') {
    line('ptx-sb-why ptx-sb-checked', `Checked by the agent: ${check.note ?? 'right as it is.'}`);
  }
  if (parts.also) card.append(parts.also);
  if (parts.open) {
    if (rev.cited.length > 0) line('ptx-sb-where', `Cited history: ${rev.cited.join(', ')}`);
    if (!rev.format) line('ptx-sb-where', rev.relPath);
  }
  if (parts.instruct) card.append(parts.instruct);
  else if (parts.actions.length > 0) card.append(actionRow(parts.actions, parts.open));
  if (parts.edit) card.append(parts.edit);
}
