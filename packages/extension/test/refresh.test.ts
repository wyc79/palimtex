import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DriveNotAnsweringError,
  type EventLogRead,
  type PalimtexEvent,
  createInitialState,
} from '@palimtex/core';
import type { TakenEvents } from '../src/event-watcher.js';
import { LOOK_EVERY_MS, Refresher, type RefresherOptions } from '../src/refresh.js';
import { resetVscodeState, vscodeState } from './support/vscode-pdf-host.js';

vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);

/** KF-D130: when a look is made and what is said of it (refresh.ts), with a clock of the test's own. */

const NONE: EventLogRead = {
  ...{ events: [], files: [], truncatedTail: false, twice: new Map(), here: undefined },
};
const ben = { kind: 'human', name: 'Ben' } as const;
/** `count` comments of Ben's that a look finds. */
function comments(count: number): TakenEvents {
  const state = createInitialState();
  const newEvents = Array.from({ length: count }, (_none, index) => {
    const commentId = `C-ben-00${index}`;
    const comment = { commentId, status: 'open', body: 'Why?', author: ben, replies: [] };
    state.comments.set(commentId, comment as never);
    return { type: 'comment.created', actor: ben, payload: { comment }, hash: commentId };
  }) as unknown as PalimtexEvent[];
  return { newEvents, state, log: NONE, isAnother: false };
}

/** The looks asked for, each answered when the test says; and the clock, set by it too. */
function window(options: Partial<RefresherOptions> = {}) {
  const looks: Array<{ finds: (taken?: TakenEvents) => void; fails: (error: Error) => void }> = [];
  const waiting: Array<{ fn: () => void; ms: number }> = [];
  const refresher = new Refresher({
    updates: {
      look: () =>
        new Promise((resolve, reject) => {
          looks.push({ finds: resolve, fails: reject });
        }),
      showRest: () => Promise.resolve(),
      lastHistory: () => NONE,
      whileReloading: (reload) => reload(),
    },
    projects: () => ['/invented/paper'],
    lookForPictures: () => Promise.resolve(0),
    me: () => 'Ann',
    log: () => undefined,
    later: (fn, ms) => {
      const next = { fn, ms };
      waiting.push(next);
      return () => void (waiting.includes(next) && waiting.splice(waiting.indexOf(next), 1));
    },
    ...options,
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  return { refresher, looks, waiting, settle, said: vscodeState.statusMessages };
}

beforeEach(() => resetVscodeState());
afterEach(() => vi.restoreAllMocks());

describe('KF-D130 when PalimTeX looks for what co-authors wrote', () => {
  it('v15: pressed again while it looks, there is no second look, and both hear the same', async () => {
    const { refresher, looks, settle, said } = window();
    const [one, two] = [refresher.refresh(), refresher.refresh()];
    await settle();
    expect(looks).toHaveLength(1);
    expect(said).toEqual(['PalimTeX: looking…']);
    looks[0]!.finds(comments(2));
    expect(await one).toMatchObject({ short: '2 new comments' });
    expect(await two).toBe(await one);
    expect(said.at(-1)).toBe('PalimTeX: 2 new comments');
    void refresher.refresh();
    await settle();
    expect(looks).toHaveLength(2);
  });

  it('v16: by itself as the window comes to the front, then a while after each look is over', async () => {
    const { refresher, looks, waiting, settle, said } = window();
    expect(looks).toHaveLength(0);
    refresher.inFront(true);
    await settle();
    expect(looks).toHaveLength(1);
    // A slow drive has not answered: no next look waits behind this one.
    expect(waiting).toEqual([]);
    refresher.inFront(false);
    refresher.inFront(true);
    await settle();
    expect(looks).toHaveLength(1);
    looks[0]!.finds();
    await settle();
    expect(said).toEqual([]);
    expect(waiting.map(({ ms }) => ms)).toEqual([LOOK_EVERY_MS]);
    waiting.shift()!.fn();
    await settle();
    looks[1]!.finds(comments(1));
    await settle();
    expect(said).toEqual(['PalimTeX: 1 new comment']);
    // Behind another window nothing is asked any more.
    refresher.inFront(false);
    expect(waiting).toEqual([]);
    await settle();
    expect(looks).toHaveLength(2);
  });

  it('v17: pressed while it looks by itself, one more look follows for the person', async () => {
    const { refresher, looks, settle, said } = window();
    refresher.inFront(true);
    await settle();
    const asked = refresher.refresh();
    await settle();
    expect(looks).toHaveLength(1);
    looks[0]!.finds();
    await settle();
    expect(looks).toHaveLength(2);
    looks[1]!.finds();
    expect(await asked).toMatchObject({ short: 'Nothing new' });
    expect(said).toEqual(['PalimTeX: looking…', 'PalimTeX: Nothing new']);
    refresher.dispose();
  });

  it('KF-D154 v19: a line that cannot be read: which one is said once by itself, and when asked', async () => {
    const damaged = (line: number): EventLogRead => {
      const lines = [{ line, after: line - 1, hash: `of line ${line}`, text: 'cut' }];
      return { ...NONE, files: [{ name: 'events.jsonl', entries: [], damaged: lines }] };
    };
    let log = damaged(3);
    const updates: RefresherOptions['updates'] = {
      look: () => Promise.resolve({ ...comments(0), log }),
      showRest: () => Promise.resolve(),
      lastHistory: () => log,
      whileReloading: (reload) => reload(),
    };
    const { refresher, waiting, settle, said } = window({ updates });
    refresher.inFront(true);
    await settle();
    expect(said).toEqual(['PalimTeX: A comment may be missing']);
    waiting.shift()!.fn();
    await settle();
    expect(said).toHaveLength(1);
    expect((await refresher.refresh()).full).toMatch(
      /^Line 3 of palimtex\/history\/events\.jsonl cannot be read/,
    );
    // Another line is said again.
    const before = said.length;
    log = damaged(5);
    waiting.shift()!.fn();
    await settle();
    expect(said).toHaveLength(before + 1);
    refresher.dispose();
  });

  it('v18: a drive that does not answer: said when asked, and by itself once, until it answers', async () => {
    const { refresher, looks, waiting, settle, said } = window();
    refresher.inFront(true);
    await settle();
    looks[0]!.fails(new DriveNotAnsweringError('/invented/paper/palimtex/history'));
    await settle();
    expect(said).toEqual(['PalimTeX: The drive does not answer']);
    waiting.shift()!.fn();
    await settle();
    looks[1]!.fails(new DriveNotAnsweringError('/invented/paper/palimtex/history'));
    await settle();
    expect(said).toHaveLength(1);
    const asked = refresher.refresh();
    await settle();
    looks[2]!.finds(comments(1));
    expect(await asked).toMatchObject({ short: '1 new comment' });
    refresher.dispose();
  });
});
