import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type PalimtexEvent,
  type ProjectedState,
  readCurrentState,
  readEvents,
} from '@palimtex/core';

export type EventTailListener = (newEvents: PalimtexEvent[], state: ProjectedState) => void;

/** What an entry is known by: two can have one number. */
const keyOf = (event: PalimtexEvent): string => event.hash || event.eventId;

/**
 * Watches `palimtex/history/events.jsonl` and `palimtex/history/users/*.jsonl`
 * and emits newly appended events from external CLI/agent/collaborator syncs.
 */
export class EventLogTailer {
  private readonly eventsPath: string;
  private readonly usersDir: string;
  private watcher: fs.FSWatcher | null = null;
  private dirWatcher: fs.FSWatcher | null = null;
  private usersWatcher: fs.FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly seen = new Set<string>();

  constructor(
    private readonly projectRoot: string,
    private readonly listener: EventTailListener,
    private readonly debounceMs = 40,
  ) {
    this.eventsPath = path.join(projectRoot, 'palimtex', 'history', 'events.jsonl');
    this.usersDir = path.join(projectRoot, 'palimtex', 'history', 'users');
  }

  private schedulePoll = (): void => {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.poll();
    }, this.debounceMs);
  };

  private attachWatchers(): void {
    const historyDir = path.dirname(this.eventsPath);
    if (!fs.existsSync(historyDir)) return;

    if (!this.watcher && fs.existsSync(this.eventsPath)) {
      try {
        this.watcher = fs.watch(this.eventsPath, this.schedulePoll);
      } catch {
        // Ignore watcher failure on cloud/virtual filesystems.
      }
    }

    if (!this.usersWatcher && fs.existsSync(this.usersDir)) {
      try {
        this.usersWatcher = fs.watch(this.usersDir, this.schedulePoll);
      } catch {
        // Ignore watcher failure on cloud/virtual filesystems.
      }
    }

    if (!this.dirWatcher) {
      try {
        this.dirWatcher = fs.watch(historyDir, (_evt, filename) => {
          if (filename === 'events.jsonl' || filename === 'users') {
            this.attachWatchers();
          }
          this.schedulePoll();
        });
      } catch {
        // Ignore watcher failure on cloud/virtual filesystems.
      }
    }
  }

  start(): ProjectedState {
    const { events } = readEvents(this.projectRoot);
    this.seen.clear();
    for (const ev of events) {
      this.seen.add(keyOf(ev));
    }
    const state = readCurrentState(this.projectRoot, { events });

    const palimtexDir = path.join(this.projectRoot, 'palimtex');
    if (!fs.existsSync(palimtexDir)) {
      return state;
    }

    const historyDir = path.dirname(this.eventsPath);
    try {
      fs.mkdirSync(historyDir, { recursive: true });
    } catch {
      return state;
    }

    this.attachWatchers();
    return state;
  }

  isWatching(): boolean {
    return this.watcher !== null || this.dirWatcher !== null || this.usersWatcher !== null;
  }

  /**
   * Events appended since they were last seen, and the state after them, without telling the
   * listener: the caller handles them (VS Code's one update per change). Undefined when none.
   */
  takeNew(): { newEvents: PalimtexEvent[]; state: ProjectedState } | undefined {
    this.attachWatchers();
    const { events } = readEvents(this.projectRoot);
    const newEvents: PalimtexEvent[] = [];
    for (const ev of events) {
      if (!this.seen.has(keyOf(ev))) {
        this.seen.add(keyOf(ev));
        newEvents.push(ev);
      }
    }
    if (newEvents.length === 0) return undefined;
    return { newEvents, state: readCurrentState(this.projectRoot, { events }) };
  }

  poll(): PalimtexEvent[] {
    const taken = this.takeNew();
    if (!taken) return [];
    this.listener(taken.newEvents, taken.state);
    return taken.newEvents;
  }

  dispose(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.watcher?.close();
    this.watcher = null;
    this.dirWatcher?.close();
    this.dirWatcher = null;
    this.usersWatcher?.close();
    this.usersWatcher = null;
  }
}
