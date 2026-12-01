import { type DailyTextVersionResult, errorMessage, recordDailyTextVersions } from '@palimtex/core';

export interface DailyTextVersionSchedulerOptions {
  /** Wait after the first save before taking versions (default 10 s). */
  delayMs?: number;
  /** At least this long between two runs for one project (default 60 s). */
  minSpacingMs?: number;
  /** Where to say what was taken (the PalimTeX output channel). */
  log?: (line: string) => void;
}

/**
 * Takes each document's daily text version after files are saved (core keeps one per document per
 * day, and only when its text or figures changed). Saves are batched: the first one schedules a
 * run, later ones join it, and runs for a project are at least a minute apart, so a synced folder
 * sees at most one new version per minute. Pending runs happen at once when the extension stops.
 */
export class DailyTextVersionScheduler {
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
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
      setTimeout(() => this.run(projectRoot), Math.max(this.delayMs, spacing)),
    );
  }

  /** Take every pending project's versions now. */
  flush(): void {
    for (const projectRoot of [...this.pending.keys()]) this.run(projectRoot);
  }

  dispose(): void {
    this.flush();
  }

  private run(projectRoot: string): DailyTextVersionResult[] {
    clearTimeout(this.pending.get(projectRoot));
    this.pending.delete(projectRoot);
    this.lastRun.set(projectRoot, Date.now());
    let results: DailyTextVersionResult[] = [];
    try {
      results = recordDailyTextVersions(projectRoot);
    } catch (error) {
      this.options.log?.(`Text versions not taken: ${errorMessage(error)}`);
      return [];
    }
    for (const result of results) {
      if (result.outcome === 'created' || result.outcome === 'replaced') {
        this.options.log?.(
          `Saved the ${result.date} text version of ${result.rootTex} (${result.snapshotId?.slice(0, 16)}).`,
        );
      } else if (result.outcome === 'failed') {
        this.options.log?.(`Text version of ${result.rootTex} not taken: ${result.error}`);
      }
    }
    return results;
  }
}
