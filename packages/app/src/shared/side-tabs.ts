/**
 * The tabs of the right side (0.2, Choosing the tabs): which there are, and which the person wants
 * shown and in which order. That is one of their settings, the same for every paper. A tab that is
 * off still comes up when something needs it, until the window closes. For every part of the app.
 */
export type SideTab = 'review' | 'agent' | 'todos' | 'threads' | 'history' | 'terminal' | 'output';

export const SIDE_TABS: readonly {
  id: SideTab;
  label: string;
  title: string;
  /** Not in the row until something needs it, unless the person turns it on. */
  off?: true;
  /** Always in the row. */
  always?: true;
}[] = [
  {
    id: 'review',
    label: 'Review',
    title: 'Review: comments, suggestions and your changes',
    always: true,
  },
  { id: 'agent', label: 'Agent', title: 'Agent: answers what you send it, and questions' },
  { id: 'todos', label: 'To-dos', title: 'To-dos: what you still have to do for the paper' },
  {
    id: 'threads',
    label: 'Threads',
    title: 'Review Threads: every comment thread on one page',
    off: true,
  },
  {
    id: 'history',
    label: 'History',
    title: 'History: changes accepted or rejected, to revert or bring back',
  },
  { id: 'terminal', label: 'Terminal', title: 'Terminal: for Claude Code, Codex or another agent' },
  { id: 'output', label: 'Output', title: 'Output: PalimTeX’s log', off: true },
];

/** Where the choice is kept: `settings.json` in the app's data folder. */
export const SIDE_TABS_SETTING = 'palimtex.app.sideTabs';

export interface SideTabChoice {
  id: SideTab;
  on: boolean;
}

/** A tab as the Settings page lists it. */
export interface SideTabRow extends SideTabChoice {
  label: string;
  always?: true;
}

/**
 * Every tab in the person's order, on or off, from what was saved. That may be from another
 * version, or typed by hand: what is no tab is left out, and a tab it does not name is as it is
 * by default, after the one it follows there.
 */
export function sideTabs(saved: unknown): SideTabChoice[] {
  const chosen: SideTabChoice[] = [];
  for (const entry of Array.isArray(saved) ? (saved as unknown[]) : []) {
    const { id, on } = (entry ?? {}) as Partial<SideTabChoice>;
    const tab = SIDE_TABS.find((known) => known.id === id);
    if (!tab || chosen.some((other) => other.id === id)) continue;
    chosen.push({ id: tab.id, on: tab.always === true || on === true });
  }
  SIDE_TABS.forEach(({ id, off }, index) => {
    if (chosen.some((tab) => tab.id === id)) return;
    const before = SIDE_TABS[index - 1]?.id;
    chosen.splice(chosen.findIndex((tab) => tab.id === before) + 1, 0, { id, on: !off });
  });
  return chosen;
}

export function sideTabRows(saved: unknown): SideTabRow[] {
  return sideTabs(saved).map((tab) => {
    const { label, always } = SIDE_TABS.find(({ id }) => id === tab.id)!;
    return { ...tab, label, ...(always ? { always } : {}) };
  });
}
