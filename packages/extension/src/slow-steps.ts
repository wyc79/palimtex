import { palimtexOutputChannel } from './render-progress.js';

/** A host step that holds the extension host thread longer than this is named in the log. */
export const SLOW_STEP_MS = 1000;

/** Write `slow: <step> 3.4 s` to the PalimTeX output when `ms` is over {@link SLOW_STEP_MS}. */
export function noteStepTime(step: string, ms: number): void {
  if (ms <= SLOW_STEP_MS) return;
  palimtexOutputChannel().appendLine(`slow: ${step} ${(ms / 1000).toFixed(1)} s`);
}

/** Run a synchronous host step and name it in the log when it blocked for over a second. */
export function timeStep<T>(step: string, fn: () => T): T {
  const started = performance.now();
  try {
    return fn();
  } finally {
    noteStepTime(step, performance.now() - started);
  }
}

/**
 * Run a webview message handler: the part before its first `await` runs on the host thread
 * at once, so that part is what is timed (later parts time their own steps).
 */
export async function timeHandler(step: string, handle: () => Promise<void>): Promise<void> {
  const started = performance.now();
  const done = handle();
  noteStepTime(step, performance.now() - started);
  await done;
}
