import type { SidebarChangeSummary } from './protocol.js';
import { entryTime } from './thread-view.js';

/** Which summaries are open: the newest unless folded, earlier ones when shown and opened. */
export interface SummaryFolds {
  /** Summaries the person folded or opened, by request ID: `true` open, `false` folded. */
  open: Map<string, boolean>;
  /** Whether the earlier summaries are listed under the newest. */
  earlier: boolean;
}

function summaryBox(
  summary: SidebarChangeSummary,
  open: boolean,
  onToggle: () => void,
  calm: boolean,
  nameOf: (id: string) => string,
): HTMLElement {
  const box = document.createElement('div');
  box.className = `ptx-sb-summary${open ? ' open' : ''}`;
  box.dataset.requestId = summary.requestId;
  const head = document.createElement('button');
  head.className = 'ptx-sb-summary-head';
  head.setAttribute('aria-expanded', String(open));
  const title = document.createElement('strong');
  title.textContent = `${calm ? '' : open ? '▾ ' : '▸ '}Summary of the agent’s changes`;
  const meta = document.createElement('span');
  meta.className = 'ptx-sb-summary-meta';
  const comments = summary.commentIds.length;
  meta.textContent = [
    summary.who,
    // Which request it was says nothing to a person (KF D91).
    calm ? '' : nameOf(summary.requestId),
    `${comments} comment${comments === 1 ? '' : 's'}`,
    entryTime(summary.at),
  ]
    .filter(Boolean)
    .join(' · ');
  head.title = summary.at;
  head.append(title, meta);
  head.addEventListener('click', onToggle);
  box.appendChild(head);
  if (open) {
    const text = document.createElement('div');
    text.className = 'ptx-sb-summary-text';
    text.textContent = summary.text;
    box.appendChild(text);
  } else {
    // Folded, all of it opens it (KF D102); open, its words are there to be selected.
    box.addEventListener('click', (event) => {
      if (!head.contains(event.target as Node) && getSelection()?.isCollapsed !== false) onToggle();
    });
  }
  return box;
}

/**
 * The agent's summaries of its changes (KF D52), first in the list: what it said it did when it
 * finished each request, to read. Not a comment: no pin, reply, edit or resolve. The newest is
 * open until folded (`preview`: its first lines until opened or folded, the calm list); earlier
 * ones are listed folded behind "N earlier summaries". Nothing when no agent has written one.
 */
export function renderChangeSummaries(
  summaries: readonly SidebarChangeSummary[],
  folds: SummaryFolds,
  redraw: () => void,
  /** What a request is called on screen. */
  nameOf: (id: string) => string,
  preview = false,
  /** Whether a text has the words looked for (⌘F in the app): it is open then. */
  isFound: (text: string) => boolean = () => false,
): HTMLElement | null {
  if (summaries.length === 0) return null;
  const section = document.createElement('section');
  section.className = 'ptx-sb-summaries';
  const [newest, ...earlier] = summaries;
  const toggle = (summary: SidebarChangeSummary, open: boolean) => () => {
    folds.open.set(summary.requestId, !open);
    redraw();
  };
  const newestOpen = isFound(newest!.text) || (folds.open.get(newest!.requestId) ?? !preview);
  const box = summaryBox(newest!, newestOpen, toggle(newest!, newestOpen), preview, nameOf);
  if (preview && !newestOpen && !folds.open.has(newest!.requestId)) {
    const start = document.createElement('div');
    start.className = 'ptx-sb-summary-text preview';
    start.textContent = newest!.text;
    box.appendChild(start);
  }
  section.appendChild(box);
  if (earlier.length > 0) {
    const isEarlierShown = folds.earlier || earlier.some(({ text }) => isFound(text));
    const more = document.createElement('button');
    more.className = 'ptx-sb-summary-earlier';
    more.textContent = isEarlierShown
      ? 'Hide earlier summaries'
      : `${earlier.length} earlier summar${earlier.length === 1 ? 'y' : 'ies'}`;
    more.addEventListener('click', () => {
      folds.earlier = !isEarlierShown;
      redraw();
    });
    section.appendChild(more);
    if (isEarlierShown) {
      for (const summary of earlier) {
        const open = isFound(summary.text) || (folds.open.get(summary.requestId) ?? false);
        section.appendChild(summaryBox(summary, open, toggle(summary, open), preview, nameOf));
      }
    }
  }
  return section;
}
