import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  AsyncProjectFileReader,
  type EventLogRead,
  type PalimtexEvent,
  type ProjectedState,
  type RevisionDiskCheckOptions,
  type StateOf,
  checkRevisionsAgainstDisk,
  createInitialState,
  errorMessage,
  eventsChangeProposedPdf,
  historyPresence,
  historyReader,
  readCurrentState,
  stateAsFilesAre,
  toPosix,
} from '@palimtex/core';
import { EventLogTailer, type TakenEvents } from './event-watcher.js';
import { unsavedTextsOf } from './review-prompts.js';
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
  /** The history the state is made of. */
  log?: EventLogRead;
  /**
   * The events it covers, but those that only a look found and another computer wrote: they are
   * shown, and nothing is started for them (none for a full update with nothing new).
   */
  events: PalimtexEvent[];
  /**
   * Of a look at the paper's files (`look`, KF D130), and nothing else: it is shown, and nothing
   * is started for it, removed or written, nor a PDF opened. `history`: what others did, first;
   * `texts`: the paper's files changed, after it.
   */
  look?: 'history' | 'texts';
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
  /** Those a look found that other computers wrote. */
  found: PalimtexEvent[];
  look?: 'history' | 'texts';
  /** The event log tailer heard of new events by itself. */
  heard: boolean;
  state?: ProjectedState;
  log?: EventLogRead;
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
  /**
   * Files a look found changed whose suggestions and comments were checked against them, and that
   * is not in the history yet: a look writes nothing. Recorded once the person writes something.
   */
  private readonly unrecorded = new Map<string, Set<string>>();
  private reloads = 0;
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
      if (existing.isWatching() || existing.hasHistory()) return false;
      if (historyPresence(projectRoot) === 'none') return false;
      existing.dispose();
      this.tailers.delete(projectRoot);
    }
    const tailer = new EventLogTailer(projectRoot, (events, _state, taken) => {
      const job = this.job(projectRoot);
      job.events.push(...events);
      job.heard = true;
      this.take(job, taken);
      this.schedule(projectRoot);
    });
    tailer.start();
    this.tailers.set(projectRoot, tailer);
    return true;
  }

  /** The projects whose event log is watched. */
  watched(): string[] {
    return [...this.tailers.keys()];
  }

  /**
   * Look whether the history has anything new, as if its files had been reported changed, and
   * update the views with it (KF D130). Resolves once they have it, with what there was, however
   * it was found; undefined when nothing is new.
   */
  async look(projectRoot: string): Promise<TakenEvents | undefined> {
    const isNew = this.watch(projectRoot);
    const taken = isNew ? undefined : await this.tailers.get(projectRoot)!.look();
    if (!isNew && !taken) return undefined;
    const job = this.job(projectRoot);
    if (isNew) job.full = true;
    if (taken) {
      // A program on this computer wrote it: what is done for it is done, whoever noticed first.
      const isFromHere = ({ actor }: PalimtexEvent) =>
        actor.fromComputer !== undefined && actor.fromComputer === taken.state.here?.key;
      job.events.push(...taken.newEvents.filter(isFromHere));
      job.found.push(...taken.newEvents.filter((event) => !isFromHere(event)));
      this.take(job, taken);
    }
    await this.asLook(projectRoot, 'history');
    return taken;
  }

  /**
   * After the history, the rest of what a look found: `relPaths`, files of the paper that changed,
   * and what else depends on the history or on them (PDF View's versions).
   */
  async showRest(projectRoot: string, relPaths: readonly string[]): Promise<void> {
    this.notRecorded(projectRoot, relPaths);
    if (relPaths.length > 0) this.job(projectRoot).resyncDocs = true;
    await this.asLook(projectRoot, 'texts');
  }

  /**
   * While the desktop app's open files take what another program wrote, because a look asked: what
   * is found of the suggestions in them is shown, and not recorded (`notRecorded`).
   */
  async whileReloading<T>(reload: () => Promise<T>): Promise<T> {
    this.reloads += 1;
    try {
      return await reload();
    } finally {
      this.reloads -= 1;
    }
  }

  get isReloading(): boolean {
    return this.reloads > 0;
  }

  /** Files that a look found changed, or changes just now: see `unrecorded`. */
  notRecorded(projectRoot: string, relPaths: readonly string[]): void {
    if (relPaths.length === 0) return;
    const files = this.unrecorded.get(projectRoot) ?? new Set();
    this.unrecorded.set(projectRoot, files);
    for (const relPath of relPaths) files.add(relPath);
  }

  private asLook(projectRoot: string, look: 'history' | 'texts'): Promise<void> {
    const job = this.job(projectRoot);
    job.look = look;
    return new Promise((resolve) => {
      job.waiters.push(resolve);
      this.schedule(projectRoot);
    });
  }

  /**
   * The history of a project now, as the views show it: with what is not recorded yet of files
   * that a look found changed. Fails when it cannot be read.
   */
  async historyNow(projectRoot: string): Promise<{ state: ProjectedState; log: EventLogRead }> {
    const log = historyReader(projectRoot).now();
    return { state: await this.shownState(projectRoot, log), log };
  }

  /** The history as the views last had it. */
  lastHistory(projectRoot: string): EventLogRead | undefined {
    return this.tailers.get(projectRoot)?.lastRead;
  }

  private async shownState(projectRoot: string, log: StateOf): Promise<ProjectedState> {
    if (!this.unrecorded.has(projectRoot)) return readCurrentState(projectRoot, log);
    return projectFiles(projectRoot).runText(
      (readText) => stateAsFilesAre(projectRoot, log, this.checkOf(projectRoot, readText)).state,
    );
  }

  private checkOf(
    projectRoot: string,
    readText: (absFile: string) => string,
  ): RevisionDiskCheckOptions {
    return {
      relPaths: [...(this.unrecorded.get(projectRoot) ?? [])],
      readText,
      isUtf8: projectFiles(projectRoot).isUtf8,
      unsavedTexts: unsavedTextsOf(projectRoot),
      actor: { kind: 'system', name: 'vscode-extension' },
    };
  }

  /** The person wrote in the paper: what looks found of its files is recorded with that. */
  private async recordCheck(projectRoot: string): Promise<void> {
    if (!this.unrecorded.has(projectRoot)) return;
    try {
      await projectFiles(projectRoot).runText((readText) =>
        checkRevisionsAgainstDisk(projectRoot, this.checkOf(projectRoot, readText)),
      );
      this.unrecorded.delete(projectRoot);
    } catch (error) {
      this.options.log(
        `PalimTeX could not check the suggestions of ${projectRoot} against its files: ${errorMessage(error)}`,
      );
    }
  }

  private take(job: PendingUpdate, { state, log, isAnother }: TakenEvents): void {
    job.state = state;
    job.log = log;
    job.full ||= isAnother;
  }

  private job(projectRoot: string): PendingUpdate {
    let job = this.pending.get(projectRoot);
    if (!job) {
      job = {
        ...{ events: [], found: [], heard: false, full: false },
        ...{ resyncDocs: false, requested: false, waiters: [] },
      };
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
    // A look asked, and nobody else: the files were just looked at.
    const look = job.requested || job.heard || job.events.length > 0 ? undefined : job.look;
    if (!look) {
      if (this.watch(projectRoot)) job.full = true;
      if (job.requested) await this.recordCheck(projectRoot);
      const taken = timeStep('reading the event log', () =>
        this.tailers.get(projectRoot)?.takeNew(),
      );
      if (taken) {
        job.events.push(...taken.newEvents);
        this.take(job, taken);
      }
    }
    const events = [...job.events, ...job.found];
    const { full } = job;
    if (events.length === 0 && !full && !job.resyncDocs && look !== 'texts') return;
    let state = job.state;
    const isUnrecorded = this.unrecorded.has(projectRoot);
    if (!state || isUnrecorded) {
      try {
        const log = (job.log ??= historyReader(projectRoot).now());
        state = await this.shownState(projectRoot, log);
      } catch {
        state ??= createInitialState();
      }
    }
    const files = projectFiles(projectRoot);
    if (!look) await files.revalidate();
    await this.options.apply({
      projectRoot,
      state,
      ...(job.log ? { log: job.log } : {}),
      events: look ? [] : job.events,
      ...(look ? { look } : {}),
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
