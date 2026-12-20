import { type CalmEntry, whatHappened } from './calm-list.js';
import type { SidebarThreadEntry } from './protocol.js';

/** What a thread's buttons do: decide a suggestion, resolve the comment. */
export interface ThreadActions {
  accept(revisionId: string, button: HTMLButtonElement): void;
  reject(revisionId: string, button: HTMLButtonElement): void;
  resolve(button: HTMLButtonElement): void;
  /** Whether a click on this key is still waiting for the host (its button stays disabled). */
  waiting(key: string): boolean;
}

/** When an entry happened: the time today, else the day and time (`short`: the day alone). */
export function entryTime(at: string, now = new Date(), short = false): string {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return '';
  const time = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (when.toDateString() === now.toDateString()) return time;
  const day = when.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return short ? day : `${day}, ${time}`;
}

const arrowSvg = (path: string) =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const FROM_AGENT = arrowSvg('M3 8h10M9 4l4 4-4 4');
const FROM_PERSON = arrowSvg('M13 8H3M7 4 3 8l4 4');

/**
 * Whose words follow, in the calm list (KF D89): an arrow to the right before the agent's, to the
 * left before a person's. The name beside it says the same to a screen reader.
 */
export function fromArrow(byAgent: boolean): HTMLElement {
  const arrow = document.createElement('span');
  arrow.className = 'ptx-sb-from';
  arrow.dataset.from = byAgent ? 'agent' : 'person';
  arrow.innerHTML = byAgent ? FROM_AGENT : FROM_PERSON;
  return arrow;
}

/** A name as the calm list says it: `You` for whoever is looking. */
export function nameFor(name: string, byAgent: boolean, me: string | undefined): string {
  return !byAgent && name === me ? 'You' : name;
}

/** The title of what someone wrote: who, and that it went to the agent (KF D92). */
export function messageTitle(name: string, sentAt: string | undefined): string {
  return sentAt ? `${name} sent to the agent` : name;
}

/** When, in full when pointed at; `short`: the time today, else only the day. */
export function timeOf(at: string, short = false): HTMLElement {
  const time = document.createElement('span');
  time.className = 'ptx-sb-thread-time';
  time.textContent = entryTime(at, new Date(), short);
  time.title = short ? entryTime(at) : at;
  return time;
}

/** What someone wrote, not what happened to it. */
const MESSAGES: ReadonlySet<SidebarThreadEntry['kind']> = new Set(['comment', 'reply', 'proposed']);

function renderEntry(
  commentId: string,
  entry: CalmEntry,
  actions: ThreadActions,
  calm: { me?: string } | undefined,
): HTMLElement {
  const el = document.createElement('div');
  el.className = `ptx-sb-thread-entry${entry.byAgent ? ' agent' : ''}`;
  el.dataset.kind = entry.kind;
  el.dataset.entryId = entry.entryId;

  const line = document.createElement('div');
  line.className = 'ptx-sb-thread-line';
  const who = document.createElement('strong');
  who.textContent = calm
    ? messageTitle(nameFor(entry.who, entry.byAgent, calm.me), entry.sentAt)
    : entry.who;
  if (calm && MESSAGES.has(entry.kind)) line.appendChild(fromArrow(entry.byAgent));
  line.appendChild(who);
  if (entry.byAgent) {
    const badge = document.createElement('span');
    badge.className = 'ptx-sb-thread-badge';
    badge.textContent = 'agent';
    line.appendChild(badge);
  }
  const summary = document.createElement('span');
  summary.className = 'ptx-sb-thread-summary';
  summary.textContent = ` ${calm ? whatHappened(entry) : entry.summary}`;
  line.appendChild(summary);
  if (entry.kind === 'proposed' && entry.revisionStatus) {
    const status = document.createElement('span');
    status.className = 'ptx-sb-pill';
    status.textContent = entry.revisionStatus;
    line.appendChild(status);
  }
  line.appendChild(timeOf(entry.sentAt ?? entry.at, calm !== undefined));
  el.appendChild(line);

  if (entry.text) {
    const text = document.createElement('div');
    text.className = 'ptx-sb-thread-text';
    text.textContent = entry.text;
    el.appendChild(text);
  }
  if (entry.ifApproved) {
    const offer = document.createElement('div');
    offer.className = 'ptx-sb-thread-offer';
    offer.textContent = `If you approve: ${entry.ifApproved}`;
    el.appendChild(offer);
  }
  for (const change of entry.changes ?? []) {
    const row = document.createElement('div');
    row.className = 'ptx-sb-thread-change';
    row.title = change.relPath;
    if (change.removed) {
      const del = document.createElement('del');
      del.textContent = change.removed;
      row.appendChild(del);
    }
    if (change.removed && change.inserted) {
      const arrow = document.createElement('span');
      arrow.className = 'ptx-sb-thread-arrow';
      arrow.textContent = ' → ';
      row.appendChild(arrow);
    }
    if (change.inserted) {
      const ins = document.createElement('ins');
      ins.textContent = change.inserted;
      row.appendChild(ins);
    }
    el.appendChild(row);
  }

  const buttons: HTMLButtonElement[] = [];
  const addButton = (label: string, key: string, run: (button: HTMLButtonElement) => void) => {
    const button = document.createElement('button');
    button.textContent = label;
    button.dataset.action = label.toLowerCase();
    button.disabled = actions.waiting(key);
    button.addEventListener('click', () => run(button));
    buttons.push(button);
    return button;
  };
  if (entry.canDecide && entry.revisionId) {
    const revisionId = entry.revisionId;
    addButton('Accept', `accept:${revisionId}`, (b) => actions.accept(revisionId, b)).className =
      'primary';
    addButton('Reject', `reject:${revisionId}`, (b) => actions.reject(revisionId, b));
  }
  if (entry.canResolve) {
    addButton('Resolve', `resolve:comment:${commentId}`, (b) => actions.resolve(b)).className =
      'primary';
  }
  if (buttons.length > 0) {
    const row = document.createElement('div');
    row.className = 'ptx-sb-actions ptx-sb-thread-actions';
    row.append(...buttons);
    el.appendChild(row);
  }
  return el;
}

/**
 * A comment's thread under its card (KF D31, D35): folded to the newest entry with "N earlier"
 * to unfold it, or every entry when `open` (always on the Review Threads page, `foldable`
 * false). Nothing for a comment with no entries after it. `calm`: as the calm list draws it
 * (KF D89), `me` the name of whoever is looking.
 */
export function renderThread(
  commentId: string,
  entries: readonly CalmEntry[],
  opts: {
    open: boolean;
    foldable: boolean;
    onToggle: () => void;
    actions: ThreadActions;
    calm?: { me?: string };
  },
): HTMLElement | null {
  if (entries.length === 0) return null;
  const thread = document.createElement('div');
  thread.className = 'ptx-sb-thread';
  const folded = opts.foldable && !opts.open && entries.length > 1;
  if (opts.foldable && entries.length > 1) {
    const toggle = document.createElement('button');
    toggle.className = 'ptx-sb-thread-toggle';
    toggle.textContent = folded
      ? `${entries.length - 1} earlier`
      : `Fold to the newest (${entries.length} entries)`;
    toggle.addEventListener('click', opts.onToggle);
    thread.appendChild(toggle);
  }
  for (const entry of folded ? entries.slice(-1) : entries) {
    thread.appendChild(renderEntry(commentId, entry, opts.actions, opts.calm));
  }
  return thread;
}
