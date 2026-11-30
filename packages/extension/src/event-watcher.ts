import * as fs from 'node:fs';
import * as path from 'node:path';
import { type PalimtexEvent, type ProjectedState, projectState, readEvents } from '@palimtex/core';

export type EventTailListener = (newEvents: PalimtexEvent[], state: ProjectedState) => void;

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
  private readonly seenEventIds = new Set<string>();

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
    this.seenEventIds.clear();
    for (const ev of events) {
      this.seenEventIds.add(ev.eventId || ev.hash);
    }
    const state = projectState(events);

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

  poll(): PalimtexEvent[] {
    this.attachWatchers();
    const { events } = readEvents(this.projectRoot);
    const newEvents: PalimtexEvent[] = [];
    for (const ev of events) {
      const key = ev.eventId || ev.hash;
      if (!this.seenEventIds.has(key)) {
        this.seenEventIds.add(key);
        newEvents.push(ev);
      }
    }
    if (newEvents.length === 0) {
      return [];
    }
    const state = projectState(events);
    this.listener(newEvents, state);
    return newEvents;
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
