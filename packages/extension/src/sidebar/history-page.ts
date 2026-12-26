import { drawChange } from '@palimtex/webview-doc';
import type { SidebarHistoryItem } from './protocol.js';
import { editedWords } from './calm-view.js';
import { timeOf } from './thread-view.js';

/** What the History page's rows do (KF D118). */
export interface HistoryActions {
  /** Revert or Bring back: as the person's own change, or asking the agent. */
  restore(item: SidebarHistoryItem, button: HTMLButtonElement): void;
  /** The change in Document View, where its words are now or would go. */
  show(item: SidebarHistoryItem): void;
  /** Whether a click on this change is still waiting for the host. */
  waiting(revisionId: string): boolean;
  /** Long changes in full: something is looked for in them. */
  whole?: boolean;
}

/** The day a decision is listed under: Today, Yesterday, else its date. */
export function dayOf(at: string, now = new Date()): string {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return '';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (when.toDateString() === now.toDateString()) return 'Today';
  if (when.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return when.toLocaleDateString([], {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    ...(when.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

/** Whose change it was and what became of it: `Your change, accepted`. */
export function historyTitle(item: SidebarHistoryItem, me: string | undefined): string {
  const by = item.suggestedBy;
  const whose = by.agent ? 'The agent’s' : by.name === me ? 'Your' : `${by.name}’s`;
  const what = item.restores
    ? item.restores.kind === 'revert'
      ? 'revert'
      : 'suggestion brought back'
    : by.agent || by.name !== me
      ? 'suggestion'
      : 'change';
  const decider = item.decidedBy;
  const decided =
    decider.name === me && !decider.agent
      ? ''
      : decider.agent
        ? ' by the agent'
        : ` by ${decider.name}`;
  // Whoever else had a part in it (KF D132): `The agent’s suggestion, edited by you, accepted`.
  const edited = editedWords(item.editedBy, me)?.replace(/^E/, ', e') ?? '';
  return `${whose} ${what}${edited}, ${item.outcome}${decided}`;
}

/** The row's button: put it back as a change of the person's, or ask the agent to. */
export function restoreButton(
  item: SidebarHistoryItem,
): { label: string; title: string } | undefined {
  if (item.restored) return undefined;
  const revert = item.outcome === 'accepted';
  if (item.simple) {
    return revert
      ? { label: 'Revert', title: 'Put its words back as they were, as a change of yours' }
      : { label: 'Bring back', title: 'Suggest it again, as a change of yours' };
  }
  const why = item.files.length
    ? 'It changed a picture or another file'
    : 'Its words have changed since';
  return revert
    ? { label: 'Ask to revert', title: `${why}: ask the agent to revert it` }
    : { label: 'Ask to bring back', title: `${why}: ask the agent to bring it back` };
}

/** How far putting it back has got. */
export function restoredWords(item: SidebarHistoryItem): string | undefined {
  const restored = item.restored;
  if (!restored) return undefined;
  if (restored.kind === 'revert') {
    return {
      waiting: 'Its revert waits in Review',
      asked: 'Asked the agent to revert it',
      done: 'Reverted',
    }[restored.state];
  }
  return {
    waiting: 'Brought back: waits in Review',
    asked: 'Asked the agent to bring it back',
    done: 'Brought back',
  }[restored.state];
}

const el = (tag: string, className: string, text?: string) => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** One change on the page: who, when, its words, and Revert or Bring back. */
function historyRow(
  item: SidebarHistoryItem,
  me: string | undefined,
  actions: HistoryActions,
): HTMLElement {
  const row = el('div', 'ptx-history-row');
  row.dataset.revisionId = item.revisionId;
  row.dataset.outcome = item.outcome;
  const head = el('div', 'ptx-history-head');
  head.append(el('span', 'ptx-history-title', historyTitle(item, me)), timeOf(item.at));
  row.append(head);
  for (const change of item.changes) {
    if (!change.removed && !change.inserted) continue;
    const words = el('div', 'ptx-sb-change');
    drawChange(words, change, actions.whole ? undefined : 240, me);
    row.append(words);
  }
  if (item.note) row.append(el('div', 'ptx-history-note', item.note));
  if (item.files.length > 0) {
    const files = `${item.files.length === 1 ? 'File' : 'Files'}: ${item.files.join(', ')}`;
    row.append(el('div', 'ptx-history-files', files));
  }
  const state = restoredWords(item);
  const button = restoreButton(item);
  if (state) row.append(el('div', 'ptx-history-state', state));
  else if (button) {
    const press = el('button', 'ptx-history-restore', button.label) as HTMLButtonElement;
    press.type = 'button';
    press.title = button.title;
    press.disabled = actions.waiting(item.revisionId);
    press.addEventListener('click', (ev) => {
      ev.stopPropagation();
      actions.restore(item, press);
    });
    const foot = el('div', 'ptx-history-foot');
    foot.append(press);
    row.append(foot);
  }
  if (item.place) {
    row.classList.add('ptx-history-shows');
    row.tabIndex = 0;
    row.title = 'Show it in Document View';
    row.addEventListener('click', () => actions.show(item));
    row.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && ev.target === row) actions.show(item);
    });
  }
  return row;
}

/**
 * The History page (the desktop app's History tab, KF D118): the changes accepted and the
 * suggestions rejected, newest first, under the day they were decided.
 */
export function renderHistoryPage(
  container: HTMLElement,
  items: readonly SidebarHistoryItem[],
  me: string | undefined,
  actions: HistoryActions,
  now = new Date(),
): void {
  container.replaceChildren();
  if (items.length === 0) {
    container.append(el('div', 'ptx-sb-empty', 'Nothing accepted or rejected yet.'));
    return;
  }
  let day = '';
  for (const item of items) {
    const itemDay = dayOf(item.at, now);
    if (itemDay !== day) {
      day = itemDay;
      container.append(el('div', 'ptx-sb-section-title ptx-history-day', day));
    }
    container.append(historyRow(item, me, actions));
  }
}
