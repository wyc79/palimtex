import * as fs from 'node:fs';
import * as path from 'node:path';
import { type PalimtexEvent, type ProjectedState, projectState, readEvents } from '@palimtex/core';

export type EventTailListener = (newEvents: PalimtexEvent[], state: ProjectedState) => void;

/**
 * Watches `palimtex/history/events.jsonl` and emits newly appended events from external CLI/agent runs.
 */
export class EventLogTailer {
  private readonly eventsPath: string;
  private watcher: fs.FSWatcher | null = null;
  private dirWatcher: fs.FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSeq = 0;

  constructor(
    private readonly projectRoot: string,
    private readonly listener: EventTailListener,
    private readonly debounceMs = 40,
  ) {
    this.eventsPath = path.join(projectRoot, 'palimtex', 'history', 'events.jsonl');
  }

  start(): ProjectedState {
    const { events } = readEvents(this.projectRoot);
    this.lastSeq = events.length > 0 ? events[events.length - 1]!.seq : 0;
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

    const schedulePoll = () => {
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        this.poll();
      }, this.debounceMs);
    };

    try {
      if (fs.existsSync(this.eventsPath)) {
        this.watcher = fs.watch(this.eventsPath, schedulePoll);
      } else {
        this.dirWatcher = fs.watch(historyDir, (_evt, filename) => {
          if (filename === 'events.jsonl') {
            if (!this.watcher && fs.existsSync(this.eventsPath)) {
              try {
                this.watcher = fs.watch(this.eventsPath, schedulePoll);
              } catch {
                // Ignore watcher failure on cloud/virtual filesystems.
              }
            }
            schedulePoll();
          }
        });
      }
    } catch {
      // Ignore watcher failure on cloud/virtual filesystems.
    }

    return state;
  }

  isWatching(): boolean {
    return this.watcher !== null || this.dirWatcher !== null;
  }

  poll(): PalimtexEvent[] {
    const { events } = readEvents(this.projectRoot);
    const newEvents = events.filter((ev) => ev.seq > this.lastSeq);
    if (newEvents.length === 0) {
      return [];
    }
    this.lastSeq = newEvents[newEvents.length - 1]!.seq;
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
  }
}
