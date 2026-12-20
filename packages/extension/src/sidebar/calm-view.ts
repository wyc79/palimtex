import { drawChange } from '@palimtex/webview-doc';
import { calmNotice } from './calm-list.js';
import type { SidebarCommentItem, SidebarRevisionItem } from './protocol.js';
import { fromArrow, nameFor } from './thread-view.js';

/**
 * Draws the calm list (the desktop app, KF D58): a card at rest is who, the words it is on and
 * what it says; opened, it also has its place, its whole thread and everything that can be done.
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

/** What a comment on a picture is on (KF D70). */
export function picturesLine(files: readonly string[] | undefined): string | undefined {
  return files && `${files.length === 1 ? 'Picture' : 'Pictures'}: ${files.join(', ')}`;
}

/** On a card itself; the rest is in its menu. */
const ON_CARD = ['reply', 'add-comment', 'resolve', 'reopen', 'accept', 'reject', 'close'];
/** On a card the agent left to the person (KF D71). */
const AFTER_AGENT = ['approve', 'instruct', 'resolve'];
const AFTER_NOTHING = ['send-to-agent', 'instruct', 'resolve'];
/** Fuller names than the buttons have room for, and the menu's groups in order. */
const IN_MENU: Array<Record<string, string | undefined>> = [
  {
    edit: 'Edit',
    'make-todo': 'Make it a to-do',
    supersede: 'Supersede',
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

/** A card's first line: who (and what kind of thing it is), then its ID. */
function headLine(
  who: string,
  kind: string,
  id: string,
  before: ReadonlyArray<HTMLElement | undefined> = [],
): HTMLElement {
  const head = el('div', 'ptx-sb-card-head');
  head.append(...before.filter((element) => element !== undefined), el('strong', '', who));
  if (kind) head.append(el('span', 'ptx-sb-kind', kind));
  const name = el('span', 'ptx-sb-id', id);
  name.title = `Say ${id} to the agent to mean this one`;
  head.append(name);
  return head;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export interface CalmCommentParts {
  open: boolean;
  /** The name of whoever is looking. */
  me?: string;
  actions: readonly CardAction[];
  /** A to-do's checkbox. */
  check?: HTMLElement;
  /** Its words being edited, in their place. */
  edit?: HTMLElement;
  /** A reply being written. */
  reply?: HTMLElement;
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
  /** Where it is, and whether it has gone to an agent: said when it is opened. */
  place: string;
  sent?: string;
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
  const who = nameFor(c.author, byAgent, parts.me);
  card.append(headLine(who, kind, c.commentId, [fromArrow(byAgent), parts.check]));
  const notice = calmNotice(c, parts.answering);
  if (notice) {
    card.append(el('div', `ptx-sb-notice${notice.warn ? ' warn' : ''}`, notice.text));
  }
  const page = c.page ? `Page ${c.page}` : undefined;
  const quote = picturesLine(c.pictures) ?? c.quote ?? c.nearbyText ?? page;
  if (quote) card.append(el('div', 'ptx-sb-quote', oneLine(quote)));
  if (open && parts.candidates) card.append(parts.candidates);
  if (parts.edit) card.append(parts.edit);
  else if (c.body) card.append(el('div', 'ptx-sb-words', c.body));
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
    for (const line of [parts.place, c.externalSource, parts.sent]) {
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
  open: boolean;
  who: string;
  byAgent: boolean;
  me?: string;
  actions: readonly CardAction[];
  /** Its text being edited. */
  edit?: HTMLElement;
  /** What to do next being written, in place of its buttons (KF D86). */
  instruct?: HTMLElement;
  /** Where the project's files are loaded from; without it new pictures are only named. */
  projectUri?: string;
}

/** A suggestion's new picture beside the one it replaces (KF D81): seen before it is accepted. */
function drawPictures(rev: SidebarRevisionItem, projectUri: string): HTMLElement[] {
  const picture = (relPath: string, label: string, alt: string) => {
    const figure = document.createElement('figure');
    const img = document.createElement('img');
    img.alt = alt;
    // The file's name stays the same when the paper's picture changes; what is drawn must not.
    const file = relPath.split('/').map(encodeURIComponent).join('/');
    img.src = `${projectUri}/${file}?v=${encodeURIComponent(rev.updatedAt)}`;
    // Not on this computer, or no picture after all: its name above says which it is.
    img.addEventListener('error', () => figure.remove());
    const caption = document.createElement('figcaption');
    caption.textContent = label;
    figure.append(img, caption);
    return figure;
  };
  return (rev.newPictures ?? []).map((file) => {
    const row = el('div', 'ptx-sb-pictures');
    if (file.replaces) row.append(picture(file.relPath, 'Now', `${file.relPath} as it is now`));
    row.append(picture(file.staged, 'New', `${file.relPath} as suggested`));
    return row;
  });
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
  const decided = rev.decided ?? (rev.decisionReason ? rev.status : undefined);
  const suggester = nameFor(parts.who, parts.byAgent, parts.me);
  card.append(
    decided
      ? headLine(decided.charAt(0).toUpperCase() + decided.slice(1), '', rev.revisionId)
      : headLine(suggester, suggester === 'You' ? 'suggest' : 'suggests', rev.revisionId, [
          fromArrow(parts.byAgent),
        ]),
  );
  if (rev.conflictReasons?.length) {
    line('ptx-sb-notice warn', `Conflict: ${rev.conflictReasons.join('; ')}`);
  }
  if (rev.status === 'already_applied') {
    line('ptx-sb-notice', `Already in the file: ${rev.appliedReason ?? 'its change is there.'}`);
  }
  for (const change of rev.changes ?? []) {
    const words = el('div', 'ptx-sb-change');
    drawChange(words, change.removed, change.inserted, parts.open ? undefined : 240);
    card.append(words);
  }
  const replaces = decided ? 'Replaced' : 'Replaces';
  for (const file of rev.assetFiles ?? []) {
    line('ptx-sb-file', `${file.kind === 'import_new' ? 'New' : replaces}: ${file.relPath}`);
  }
  if (parts.projectUri) card.append(...drawPictures(rev, parts.projectUri));
  line('ptx-sb-why', rev.explanation);
  if (parts.open) {
    if (rev.citedHistoryIds.length > 0) {
      line('ptx-sb-where', `Cited history: ${rev.citedHistoryIds.join(', ')}`);
    }
    line('ptx-sb-where', rev.relPath);
  }
  if (parts.instruct) card.append(parts.instruct);
  else if (parts.actions.length > 0) card.append(actionRow(parts.actions, parts.open));
  if (parts.edit) card.append(parts.edit);
}
