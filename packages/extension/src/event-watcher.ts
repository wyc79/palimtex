import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventLogRead,
  type HistoryReader,
  type PalimtexEvent,
  type ProjectedState,
  historyReader,
  readCurrentState,
} from '@palimtex/core';

/** What is new in the history since it was last handed on. */
export interface TakenEvents {
  newEvents: PalimtexEvent[];
  state: ProjectedState;
  log: EventLogRead;
  /** The history as it was handed on before. */
  before?: EventLogRead;
  /** Not only added to: entries are gone, or are read with other names now. */
  isAnother: boolean;
}

export type EventTailListener = (
  newEvents: PalimtexEvent[],
  state: ProjectedState,
  taken: TakenEvents,
) => void;

/** What an entry is known by: two can have one number. */
const keyOf = (event: PalimtexEvent): string => event.hash || event.eventId;

/**
 * Watches `palimtex/history/events.jsonl` and `palimtex/history/users/*.jsonl`
 * and emits newly appended events from external CLI/agent/collaborator syncs. Where the system
 * says nothing of a changed file, as on many network drives, `look` finds the same (KF D130).
 */
export class EventLogTailer {
  private readonly eventsPath: string;
  private readonly usersDir: string;
  private watcher: fs.FSWatcher | null = null;
  private dirWatcher: fs.FSWatcher | null = null;
  private usersWatcher: fs.FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly seen = new Set<string>();
  private readonly reader: HistoryReader;
  private log: EventLogRead | undefined;

  constructor(
    private readonly projectRoot: string,
    private readonly listener: EventTailListener,
    private readonly debounceMs = 40,
  ) {
    this.eventsPath = path.join(projectRoot, 'palimtex', 'history', 'events.jsonl');
    this.usersDir = path.join(projectRoot, 'palimtex', 'history', 'users');
    this.reader = historyReader(projectRoot);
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
    const log = (this.log = this.reader.now());
    this.seen.clear();
    for (const ev of log.events) {
      this.seen.add(keyOf(ev));
    }
    const state = readCurrentState(this.projectRoot, log);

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

  /** The history as it was last handed on. */
  get lastRead(): EventLogRead | undefined {
    return this.log;
  }

  /** Whether there was a history when it was last read. */
  hasHistory(): boolean {
    return (this.log?.files.length ?? 0) > 0;
  }

  /**
   * Events appended since they were last seen, and the state after them, without telling the
   * listener: the caller handles them (VS Code's one update per change). Undefined when nothing
   * is another than it was.
   */
  takeNew(): TakenEvents | undefined {
    this.attachWatchers();
    return this.take(this.reader.now());
  }

  /** The same without waiting for a word of the system, and without blocking: `HistoryReader`. */
  async look(): Promise<TakenEvents | undefined> {
    return this.take(await this.reader.later());
  }

  private take(log: EventLogRead): TakenEvents | undefined {
    const before = this.log;
    if (log === before) return undefined;
    this.log = log;
    const newEvents: PalimtexEvent[] = [];
    for (const ev of log.events) {
      if (!this.seen.has(keyOf(ev))) {
        this.seen.add(keyOf(ev));
        newEvents.push(ev);
      }
    }
    const isAnother = log.events.length !== (before?.events.length ?? 0) + newEvents.length;
    if (newEvents.length === 0 && !isAnother && this.isReadAlike(log, before)) return undefined;
    const state = readCurrentState(this.projectRoot, log);
    return { newEvents, state, log, before, isAnother: isAnother || newEvents.length === 0 };
  }

  /** The same entries under the same names: only a file was cut short, or is whole again. */
  private isReadAlike(log: EventLogRead, before: EventLogRead | undefined): boolean {
    return JSON.stringify(log.events) === JSON.stringify(before?.events ?? []);
  }

  poll(): PalimtexEvent[] {
    const taken = this.takeNew();
    if (!taken) return [];
    this.listener(taken.newEvents, taken.state, taken);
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
