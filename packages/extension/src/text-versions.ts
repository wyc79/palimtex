import {
  DEFAULT_COPY_STALL_MS,
  type DailyTextVersionResult,
  errorMessage,
  recordDailyTextVersionsAsync,
} from '@palimtex/core';

export interface DailyTextVersionSchedulerOptions {
  /** Wait after the first save before taking versions (default 10 s). */
  delayMs?: number;
  /** At least this long between two runs for one project (default 60 s). */
  minSpacingMs?: number;
  /**
   * Give up on a file that sends no data for this long, as builds do (default 30 s): that
   * document gets no version this run.
   */
  stallMs?: number;
  /** Where to say what was taken (the PalimTeX output channel). */
  log?: (line: string) => void;
}

/**
 * Takes each document's daily text version after files are saved (core keeps one per document per
 * day, and only when its text or figures changed). Saves are batched: the first one schedules a
 * run, later ones join it, and runs for a project are at least a minute apart, so a synced folder
 * sees at most one new version per minute. Files are read without blocking the extension host; a
 * file that does not download (a cloud-only file) skips that document's version for the run.
 * Pending runs happen at once when the extension stops.
 */
export class DailyTextVersionScheduler {
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly lastRun = new Map<string, number>();
  private readonly delayMs: number;
  private readonly minSpacingMs: number;

  constructor(private readonly options: DailyTextVersionSchedulerOptions = {}) {
    this.delayMs = options.delayMs ?? 10_000;
    this.minSpacingMs = options.minSpacingMs ?? 60_000;
  }

  /** A file of `projectRoot` (a set-up project) was saved. */
  saved(projectRoot: string): void {
    if (this.pending.has(projectRoot)) return;
    const last = this.lastRun.get(projectRoot);
    const spacing = last === undefined ? 0 : last + this.minSpacingMs - Date.now();
    this.pending.set(
      projectRoot,
      setTimeout(() => void this.run(projectRoot), Math.max(this.delayMs, spacing)),
    );
  }

  /** Take every pending project's versions now; resolves when every run has finished. */
  async flush(): Promise<void> {
    for (const projectRoot of [...this.pending.keys()]) void this.run(projectRoot);
    await Promise.all(this.running.values());
  }

  dispose(): void {
    void this.flush();
  }

  private run(projectRoot: string): Promise<void> {
    clearTimeout(this.pending.get(projectRoot));
    this.pending.delete(projectRoot);
    this.lastRun.set(projectRoot, Date.now());
    // One run at a time per project: a new one starts after the one in progress.
    const previous = this.running.get(projectRoot) ?? Promise.resolve();
    const next = previous.then(() => this.take(projectRoot));
    this.running.set(projectRoot, next);
    void next.then(() => {
      if (this.running.get(projectRoot) === next) this.running.delete(projectRoot);
    });
    return next;
  }

  private async take(projectRoot: string): Promise<void> {
    let results: DailyTextVersionResult[];
    try {
      results = await recordDailyTextVersionsAsync(projectRoot, {
        stallMs: this.options.stallMs ?? DEFAULT_COPY_STALL_MS,
      });
    } catch (error) {
      this.options.log?.(`Text versions not taken: ${errorMessage(error)}`);
      return;
    }
    const skipped = new Map<string, { documents: string[]; why: string }>();
    for (const result of results) {
      if (result.outcome === 'created' || result.outcome === 'replaced') {
        this.options.log?.(
          `Saved the ${result.date} text version of ${result.rootTex} (${result.snapshotId?.slice(0, 16)}).`,
        );
      } else if (result.outcome === 'skipped' && result.file) {
        const entry = skipped.get(result.file) ?? { documents: [], why: result.error ?? '' };
        entry.documents.push(result.rootTex);
        skipped.set(result.file, entry);
      } else if (result.outcome === 'failed') {
        this.options.log?.(`Text version of ${result.rootTex} not taken: ${result.error}`);
      }
    }
    // One line per file that did not download, naming the documents it held back.
    for (const { documents, why } of skipped.values()) {
      this.options.log?.(
        `No text version of ${documents.join(', ')} this time: ${why}. It is taken on a later save once the file is on this computer.`,
      );
    }
  }
}
