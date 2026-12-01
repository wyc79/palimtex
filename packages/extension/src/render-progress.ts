import * as vscode from 'vscode';
import type { RenderProgress } from '@palimtex/core';

let outputChannel: vscode.OutputChannel | undefined;

/** The PalimTeX output channel: render logs and the time each build step took. */
export function palimtexOutputChannel(): vscode.OutputChannel {
  outputChannel ??= vscode.window.createOutputChannel('PalimTeX');
  return outputChannel;
}

/** The current step, as the notification shows it. */
export function describeRenderStep(progress: RenderProgress): string {
  switch (progress.step) {
    case 'copying':
      return `Copying files (${progress.done} of ${progress.total})`;
    case 'comparing':
      return 'Comparing the Original and Proposed text';
    case 'compiling':
      if (progress.tool) return `Compiling: running ${progress.tool}`;
      return `Compiling (${progress.engine}${progress.pass ? `, pass ${progress.pass}` : ''})`;
    default:
      return 'Saving the PDF';
  }
}

/** Times a build's steps and writes one line per finished step (`  copying 133 files: 11.0 s`). */
export class RenderStepLog {
  private current: { step: RenderProgress['step']; startedAt: number } | undefined;
  private filesCopied = 0;
  private lastDone = 0;
  private passes = 0;
  private engine = '';

  constructor(
    private readonly channel: Pick<vscode.OutputChannel, 'appendLine'>,
    private readonly now: () => number = Date.now,
  ) {}

  record(progress: RenderProgress): void {
    if (this.current?.step !== progress.step) {
      this.finish();
      this.current = { step: progress.step, startedAt: this.now() };
    }
    if (progress.step === 'copying') {
      // Redline copies three trees; each starts again at 0.
      if (progress.done < this.lastDone) this.lastDone = 0;
      this.filesCopied += progress.done - this.lastDone;
      this.lastDone = progress.done;
    } else if (progress.step === 'compiling') {
      this.engine = progress.engine;
      this.passes = Math.max(this.passes, progress.pass ?? 0);
    }
  }

  /** Write the line for the step in progress (when the build ends). */
  finish(): void {
    if (!this.current) return;
    const seconds = ((this.now() - this.current.startedAt) / 1000).toFixed(1);
    this.channel.appendLine(`  ${this.summary(this.current.step)}: ${seconds} s`);
    this.current = undefined;
  }

  private summary(step: RenderProgress['step']): string {
    switch (step) {
      case 'copying':
        return `copying ${this.filesCopied} file${this.filesCopied === 1 ? '' : 's'}`;
      case 'comparing':
        return 'comparing with latexdiff';
      case 'compiling':
        return `compiling (${this.engine}${this.passes > 0 ? `, ${this.passes} pass${this.passes === 1 ? '' : 'es'}` : ''})`;
      default:
        return 'saving the PDF';
    }
  }
}

export interface RenderProgressControl {
  /** Aborted when the person presses Cancel. */
  signal: AbortSignal;
  /** Pass to the render: updates the notification and the step timings. */
  onProgress: (progress: RenderProgress) => void;
}

/**
 * Run a build behind one notification for Render PDF and PDF View alike: the current step with
 * the seconds elapsed, and a Cancel button that aborts it. Each step's time goes to the PalimTeX
 * output channel.
 */
export function withRenderProgress<T>(
  title: string,
  run: (control: RenderProgressControl) => Promise<T>,
): Thenable<T> {
  const channel = palimtexOutputChannel();
  channel.appendLine(`[Build ${new Date().toISOString()}] ${title}`);
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title, cancellable: true },
    async (progress, token) => {
      const controller = new AbortController();
      const log = new RenderStepLog(channel);
      const started = Date.now();
      let step = 'Starting';
      const show = () =>
        progress.report({
          message: `${step} · ${Math.floor((Date.now() - started) / 1000)} s`,
        });
      const ticker = setInterval(show, 1000);
      const cancelled = token.onCancellationRequested(() => controller.abort());
      try {
        show();
        return await run({
          signal: controller.signal,
          onProgress: (next) => {
            step = describeRenderStep(next);
            log.record(next);
            show();
          },
        });
      } finally {
        clearInterval(ticker);
        cancelled.dispose();
        log.finish();
        if (controller.signal.aborted) channel.appendLine('  cancelled');
      }
    },
  );
}
