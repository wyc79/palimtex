import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  AsyncProjectFileReader,
  type AutomaticCheckpointResult,
  type CheckpointSummary,
  DEFAULT_COPY_STALL_MS,
  type EventActor,
  ProjectFileUnavailableError,
  type RenderPdfOptions,
  type RenderPdfResult,
  attachCheckpointPdfs,
  buildCheckpointPdfs,
  captureDocumentVersion,
  checkpointDocuments,
  checkpointFromBuild,
  checkpointNameProblem,
  createCheckpoint,
  describeAutomaticCheckpoint,
  errorMessage,
  hasProjectConfig,
  pendingCheckpointPdfs,
  readCurrentState,
  takeAutomaticCheckpoint,
  textChangedSince,
} from '@palimtex/core';
import { resolveCompileConfig } from './compile-manager.js';
import { hasRenderFolder } from './render-folder.js';
import { palimtexOutputChannel, withRenderProgress } from './render-progress.js';

export interface CheckpointServiceOptions {
  /** Compile a stored version apart from PDF View's build queue (never the latest PDF). */
  runApart: (projectRoot: string, options: RenderPdfOptions) => Promise<RenderPdfResult>;
  /** Checkpoints or their PDFs changed: PDF View's History and the Settings page show it. */
  onChanged?: (projectRoot: string) => void;
  /** The clock for the automatic checkpoint (default: now). */
  now?: () => Date;
  /** Give up on a project file that sends no data this long, as builds do (default 30 s). */
  stallMs?: number;
}

const TITLE = 'PalimTeX: Add Checkpoint';

/** "a, b and c" */
function listed(items: readonly string[]): string {
  return items.length <= 1
    ? (items[0] ?? '')
    : `${items.slice(0, -1).join(', ')} and ${items.at(-1)!}`;
}

/** `YYYY-MM-DD HH:MM` in local time. */
function localStamp(iso: string): string {
  const at = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * Checkpoints in VS Code. `touch` runs on the first PalimTeX use of a set-up project in a session
 * (activation, a view, a save): before anything else changes it takes the automatic return
 * checkpoint (core), shows its notice, then builds checkpoint PDFs still to be built in the
 * background, one at a time behind the render progress notification. Project files are read only
 * without blocking (`AsyncProjectFileReader`). Also PalimTeX: Add Checkpoint… and History's Save
 * as checkpoint.
 */
export class CheckpointService {
  private readonly touched = new Set<string>();
  private readonly work = new Set<Promise<unknown>>();
  private readonly building = new Map<string, Promise<void>>();
  private readonly buildAgain = new Set<string>();

  constructor(private readonly options: CheckpointServiceOptions) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private log(line: string): void {
    palimtexOutputChannel().appendLine(line);
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.work.add(promise);
    void promise.finally(() => this.work.delete(promise));
    return promise;
  }

  /** Resolves when the notices and background builds started so far have finished. */
  async settled(): Promise<void> {
    while (this.work.size > 0) await Promise.allSettled([...this.work]);
  }

  /** The first PalimTeX use of `projectRoot` this session (once; set-up projects only, Q7). */
  touch(projectRoot: string): void {
    const root = path.resolve(projectRoot);
    if (this.touched.has(root) || !hasProjectConfig(root)) return;
    this.touched.add(root);
    let taken: AutomaticCheckpointResult | null = null;
    try {
      // Synchronous, before this call returns: nothing else changes the project first.
      taken = takeAutomaticCheckpoint(root, { now: this.now() });
    } catch (error) {
      this.log(`Automatic checkpoint not taken: ${errorMessage(error)}`);
    }
    void this.track(this.afterTouch(root, taken));
  }

  private async afterTouch(root: string, taken: AutomaticCheckpointResult | null): Promise<void> {
    if (taken) {
      this.options.onChanged?.(root);
      let changed: boolean | undefined;
      try {
        const reader = new AsyncProjectFileReader(root, this.options.stallMs);
        changed = await reader.run((readFile) =>
          textChangedSince(root, taken.checkpoint.documents, { readFile }),
        );
      } catch (error) {
        this.log(`Could not compare the checkpoint with the current text: ${errorMessage(error)}`);
      }
      const notice = describeAutomaticCheckpoint(taken.checkpoint, changed);
      this.log(notice);
      for (const pruned of taken.pruned) {
        this.log(
          `Removed the oldest automatic checkpoint, “${pruned.name}” (${pruned.checkpointId}).`,
        );
      }
      void vscode.window.showInformationMessage(notice);
    }
    await this.buildPendingPdfs(root);
  }

  /**
   * Build the checkpoint PDFs of `projectRoot` still to be built, in the background (one run per
   * project at a time; a request during a run starts another after it).
   */
  buildPendingPdfs(projectRoot: string): Promise<void> {
    const root = path.resolve(projectRoot);
    const running = this.building.get(root);
    if (running) {
      this.buildAgain.add(root);
      return running;
    }
    const next = (async () => {
      do {
        this.buildAgain.delete(root);
        await this.build(root);
      } while (this.buildAgain.has(root));
    })().finally(() => this.building.delete(root));
    this.building.set(root, next);
    return this.track(next);
  }

  private async build(root: string): Promise<void> {
    try {
      if (attachCheckpointPdfs(root).length > 0) this.options.onChanged?.(root);
      const pending = pendingCheckpointPdfs(root);
      if (pending.length === 0) return;
      if (!hasRenderFolder(root)) {
        this.log('Checkpoint PDFs are built after the render folder is set up (next render).');
        return;
      }
      const cfg = resolveCompileConfig(vscode.workspace);
      if (!cfg.allowed) {
        this.log(`Checkpoint PDFs not built: ${cfg.reason ?? 'the workspace is not trusted'}`);
        return;
      }
      const nameOf = new Map(pending.map((job) => [`${job.rootTex}\0${job.snapshotId}`, job.name]));
      const outcomes = await buildCheckpointPdfs(root, (options) =>
        withRenderProgress(
          `PalimTeX: Building the PDF of checkpoint “${
            nameOf.get(`${options.rootTex}\0${options.fromVersion?.snapshotId}`) ?? ''
          }”...`,
          ({ signal, onProgress }) =>
            this.options.runApart(root, {
              ...options,
              allowShellEscape: cfg.allowShellEscape,
              ...(cfg.customCommand ? { customCommand: cfg.customCommand } : {}),
              ...(cfg.engine ? { engine: cfg.engine } : {}),
              signal,
              onProgress,
            }),
        ),
      );
      for (const outcome of outcomes) {
        if (outcome.buildId) {
          this.log(`Built the PDF of ${outcome.rootTex} for the checkpoint “${outcome.name}”.`);
        } else if (outcome.error) {
          void vscode.window.showWarningMessage(
            `PalimTeX could not build the PDF of ${outcome.rootTex} for the checkpoint “${outcome.name}”: ${outcome.error} Rebuild it from PDF View’s History.`,
          );
        }
      }
      if (outcomes.length > 0) this.options.onChanged?.(root);
    } catch (error) {
      this.log(`Checkpoint PDFs not built: ${errorMessage(error)}`);
    }
  }

  /** PalimTeX: Add Checkpoint… : a name and an optional note, then every document as it is now. */
  async addFromPalette(
    projectRoot: string,
    actor: EventActor,
  ): Promise<CheckpointSummary | undefined> {
    const root = path.resolve(projectRoot);
    const name = await vscode.window.showInputBox({
      title: TITLE,
      prompt: "A name for this checkpoint: it keeps every document's text, figures and PDF.",
      placeHolder: 'e.g. Sent to co-authors',
      validateInput: (value) => checkpointNameProblem(root, value),
    });
    if (name === undefined) return undefined;
    const note = await vscode.window.showInputBox({
      title: TITLE,
      prompt: 'A note (optional).',
    });
    if (note === undefined) return undefined;
    let checkpoint: CheckpointSummary;
    try {
      // Every project file is read without blocking; one that does not download stops the save.
      const reader = new AsyncProjectFileReader(
        root,
        this.options.stallMs ?? DEFAULT_COPY_STALL_MS,
      );
      const documents: Array<{ rootTex: string; snapshotId: string }> = [];
      for (const rootTex of checkpointDocuments(root)) {
        const snapshotId = await reader.run((readFile) =>
          captureDocumentVersion(root, rootTex, { readFile }),
        );
        documents.push({ rootTex, snapshotId });
      }
      checkpoint = createCheckpoint(root, actor, { name, note, documents });
    } catch (error) {
      const why =
        error instanceof ProjectFileUnavailableError
          ? `${errorMessage(error)}. Make the folder available offline and try again.`
          : errorMessage(error);
      void vscode.window.showErrorMessage(`PalimTeX could not save the checkpoint: ${why}`);
      return undefined;
    }
    this.options.onChanged?.(root);
    const building = checkpoint.documents.some((doc) => doc.pdf !== 'ready');
    void vscode.window.showInformationMessage(
      `PalimTeX saved the checkpoint “${checkpoint.name}” (${checkpoint.checkpointId}): the text and figures of ${listed(checkpoint.documents.map((doc) => doc.rootTex))}.` +
        (building ? ' Their PDFs are being built.' : ''),
    );
    if (building) void this.buildPendingPdfs(root);
    return checkpoint;
  }

  /** History's Save as checkpoint: an Original build's text and PDF, under a name (pins it). */
  async saveBuild(
    projectRoot: string,
    actor: EventActor,
    buildId: string,
  ): Promise<CheckpointSummary | undefined> {
    const root = path.resolve(projectRoot);
    const build = readCurrentState(root).pdfBuilds.get(buildId);
    const name = await vscode.window.showInputBox({
      title: 'PalimTeX: Save as Checkpoint',
      prompt: `A name for the checkpoint of ${buildId}: its text, figures and PDF are kept.`,
      value: build ? `As built ${localStamp(build.publishedAt)}` : '',
      validateInput: (value) => checkpointNameProblem(root, value),
    });
    if (name === undefined) return undefined;
    try {
      const checkpoint = checkpointFromBuild(root, actor, { buildId, name });
      this.options.onChanged?.(root);
      void vscode.window.showInformationMessage(
        `PalimTeX saved ${buildId} as the checkpoint “${checkpoint.name}”` +
          (checkpoint.pinnedBuildId ? ' and pinned it.' : '.'),
      );
      return checkpoint;
    } catch (error) {
      void vscode.window.showErrorMessage(
        `PalimTeX could not save ${buildId} as a checkpoint: ${errorMessage(error)}`,
      );
      return undefined;
    }
  }
}
