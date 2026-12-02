import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  AsyncProjectFileReader,
  type PalimtexEvent,
  type ProjectedState,
  createInitialState,
  errorMessage,
  eventsChangeProposedPdf,
  readCurrentState,
  toPosix,
} from '@palimtex/core';
import { EventLogTailer } from './event-watcher.js';
import { timeStep } from './slow-steps.js';

/**
 * How long a project file may send no data before the views go on without it (it reads as
 * empty until it is tried again, a minute later or once it changes). A file in a synced folder
 * that is not on this computer can stall a read for minutes (KF D8).
 */
export const VIEW_FILE_STALL_MS = 2000;

/** What a batch of new events changed: each view recomputes only what depends on it. */
export interface ProjectChanges {
  comments: boolean;
  /** Suggestions (core's `eventsChangeProposedPdf`). */
  revisions: boolean;
  /** PDF builds, pins and their files. */
  builds: boolean;
  checkpoints: boolean;
  /** Rounds, batches, sessions, setup. */
  other: boolean;
}

const EVERYTHING: ProjectChanges = {
  comments: true,
  revisions: true,
  builds: true,
  checkpoints: true,
  other: true,
};

export function describeChanges(events: readonly { type: string }[]): ProjectChanges {
  const kind = (prefix: string) => events.some((event) => event.type.startsWith(prefix));
  return {
    comments: kind('comment.'),
    revisions: eventsChangeProposedPdf(events),
    builds: kind('pdf.'),
    checkpoints: kind('checkpoint.'),
    other: events.some((event) => !/^(comment|revision|pdf|checkpoint)\./.test(event.type)),
  };
}

/** One update of every view of a project, for one or more changes. */
export interface ProjectUpdate {
  projectRoot: string;
  state: ProjectedState;
  /** The events it covers (none for a full update with nothing new). */
  events: PalimtexEvent[];
  /** Everything recomputed: a project newly watched, or its setup changed. */
  full: boolean;
  changes: ProjectChanges;
  /** Open Document Views load their text again (accepted suggestions changed the files). */
  resyncDocs: boolean;
  /**
   * A host action asked for it (the person acted in this project); false when only the event
   * log tailer saw events others appended (an agent, a build): those do not switch the sidebar.
   */
  requested: boolean;
  /** The project's files, read without blocking and kept between updates (checked first). */
  files: AsyncProjectFileReader;
}

const readers = new Map<string, AsyncProjectFileReader>();
const reported = new Map<string, Set<string>>();

/**
 * The project's files as VS Code's views read them: without blocking the host, kept until they
 * change, and read as empty while they do not download (named once in the PalimTeX log).
 */
export function projectFiles(projectRoot: string): AsyncProjectFileReader {
  const root = path.resolve(projectRoot);
  let reader = readers.get(root);
  if (!reader) {
    reader = new AsyncProjectFileReader(root, VIEW_FILE_STALL_MS, { unavailable: 'empty' });
    readers.set(root, reader);
  }
  return reader;
}

/** Name each file that stopped downloading once (until it downloads again). */
export function reportUnavailableFiles(projectRoot: string, log: (line: string) => void): void {
  const root = path.resolve(projectRoot);
  const now = new Set(projectFiles(root).unavailable());
  const before = reported.get(root) ?? new Set<string>();
  for (const file of now) {
    if (before.has(file)) continue;
    let realRoot = root;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      // The root as given.
    }
    log(
      `delayed: ${toPosix(path.relative(realRoot, file))} did not download within ${VIEW_FILE_STALL_MS / 1000} s; PalimTeX's views go on without it and read it again later.`,
    );
  }
  reported.set(root, now);
}

interface PendingUpdate {
  events: PalimtexEvent[];
  state?: ProjectedState;
  full: boolean;
  resyncDocs: boolean;
  requested: boolean;
  waiters: Array<() => void>;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ProjectUpdatesOptions {
  /** Update every view of the project once. */
  apply: (update: ProjectUpdate) => Promise<void>;
  log: (line: string) => void;
  /** Requests closer together than this are one update (ms). */
  delayMs?: number;
}

/**
 * One update per change (KF D8). A host action asks for an update after it records its events,
 * and the event log tailer asks for one when something else appended events (the CLI, an agent);
 * both read the new events from the tailer, so the same events are never handled twice, and
 * requests close together (several suggestion changes in one message) are one update. One update
 * runs at a time per project; requests meanwhile are merged into the next.
 */
export class ProjectUpdates {
  private readonly tailers = new Map<string, EventLogTailer>();
  private readonly pending = new Map<string, PendingUpdate>();
  private readonly running = new Set<string>();

  constructor(private readonly options: ProjectUpdatesOptions) {}

  /**
   * Ask for an update of `projectRoot`'s views: what new events changed (`full`: everything;
   * `resyncDocs`: Document Views load their text again). Resolves once it has run.
   */
  request(projectRoot: string, opts: { full?: boolean; resyncDocs?: boolean } = {}): Promise<void> {
    const job = this.job(projectRoot);
    job.full ||= opts.full === true;
    job.resyncDocs ||= opts.resyncDocs === true;
    job.requested = true;
    return new Promise((resolve) => {
      job.waiters.push(resolve);
      this.schedule(projectRoot);
    });
  }

  /** Start watching a project's event log (its first view); true when newly started. */
  watch(projectRoot: string): boolean {
    const existing = this.tailers.get(projectRoot);
    if (existing) {
      const logStarted = fs.existsSync(
        path.join(projectRoot, 'palimtex', 'history', 'events.jsonl'),
      );
      if (existing.isWatching() || !logStarted) return false;
      existing.dispose();
      this.tailers.delete(projectRoot);
    }
    const tailer = new EventLogTailer(projectRoot, (events, state) => {
      const job = this.job(projectRoot);
      job.events.push(...events);
      job.state = state;
      this.schedule(projectRoot);
    });
    tailer.start();
    this.tailers.set(projectRoot, tailer);
    return true;
  }

  private job(projectRoot: string): PendingUpdate {
    let job = this.pending.get(projectRoot);
    if (!job) {
      job = { events: [], full: false, resyncDocs: false, requested: false, waiters: [] };
      this.pending.set(projectRoot, job);
    }
    return job;
  }

  private schedule(projectRoot: string): void {
    const job = this.pending.get(projectRoot);
    if (!job || job.timer || this.running.has(projectRoot)) return;
    job.timer = setTimeout(() => {
      job.timer = undefined;
      void this.flush(projectRoot);
    }, this.options.delayMs ?? 15);
  }

  private async flush(projectRoot: string): Promise<void> {
    const job = this.pending.get(projectRoot);
    if (!job || this.running.has(projectRoot)) return;
    this.pending.delete(projectRoot);
    this.running.add(projectRoot);
    try {
      await this.run(projectRoot, job);
    } catch (error) {
      this.options.log(`PalimTeX could not update its views: ${errorMessage(error)}`);
    } finally {
      this.running.delete(projectRoot);
      for (const resolve of job.waiters) resolve();
      if (this.pending.has(projectRoot)) this.schedule(projectRoot);
    }
  }

  private async run(projectRoot: string, job: PendingUpdate): Promise<void> {
    const started = this.watch(projectRoot);
    const taken = timeStep('reading the event log', () => this.tailers.get(projectRoot)?.takeNew());
    const events = [...job.events, ...(taken?.newEvents ?? [])];
    const full = job.full || started;
    if (events.length === 0 && !full && !job.resyncDocs) return;
    let state = taken?.state ?? job.state;
    if (!state) {
      try {
        state = timeStep('reading the event log', () => readCurrentState(projectRoot));
      } catch {
        state = createInitialState();
      }
    }
    const files = projectFiles(projectRoot);
    await files.revalidate();
    await this.options.apply({
      projectRoot,
      state,
      events,
      full,
      changes: full ? EVERYTHING : describeChanges(events),
      resyncDocs: job.resyncDocs,
      requested: job.requested,
      files,
    });
    reportUnavailableFiles(projectRoot, this.options.log);
  }

  dispose(): void {
    for (const tailer of this.tailers.values()) tailer.dispose();
    this.tailers.clear();
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
      for (const resolve of job.waiters) resolve();
    }
    this.pending.clear();
  }
}
