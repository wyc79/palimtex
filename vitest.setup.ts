import { afterAll, afterEach, beforeEach } from 'vitest';

/**
 * Keeps every test worker answering vitest's own calls (loaded before each test file).
 *
 * A worker sends each test's progress to the main vitest process, and a call whose reply it has
 * not read within 60 s fails the run with `Timeout calling "onTaskUpdate"`, even when every test
 * passed. The worker reads replies only when its event loop turns, and vitest goes from one test
 * to the next without turning it, so synchronous tests in a row (CLI runs with `spawnSync`,
 * `renderPdf`, `verifyProject` with a shadow build) add up: 44 CLI tests held one worker 58–61 s.
 *
 * - The event loop turns before and after every test, so a stall never runs on into the next one.
 * - A test that alone holds the event loop longer than `MAX_STALL_MS` fails and says so: await its
 *   slow steps (`renderPdfAsync`, `runLatexCompile`, `spawn`) instead of running them synchronously.
 */
const MAX_STALL_MS = 30_000;
const TICK_MS = 100;

// Real timers, taken before any test can install fake ones.
const now = performance.now.bind(performance);
const realSetImmediate = globalThis.setImmediate;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;

let lastTick = now();
let longestStall = 0;
const ticker = realSetInterval(() => {
  const tick = now();
  longestStall = Math.max(longestStall, tick - lastTick);
  lastTick = tick;
}, TICK_MS);
ticker.unref();

/** The second turn starts a new loop iteration, whose poll phase reads the replies waiting. */
async function turnEventLoop(): Promise<void> {
  for (let turn = 0; turn < 2; turn++) {
    await new Promise<void>((resolve) => realSetImmediate(resolve));
  }
}

beforeEach(async () => {
  await turnEventLoop();
  lastTick = now();
  longestStall = 0;
});

afterEach(async () => {
  const stall = Math.max(longestStall, now() - lastTick);
  await turnEventLoop();
  if (stall > MAX_STALL_MS) {
    throw new Error(
      `This test held its worker's event loop for ${(stall / 1000).toFixed(1)} s at a stretch ` +
        `(limit ${MAX_STALL_MS / 1000} s; vitest fails the run when a worker cannot answer for 60 s). ` +
        'Await its slow steps (renderPdfAsync, runLatexCompile, spawn) instead of running them synchronously.',
    );
  }
});

afterAll(() => realClearInterval(ticker));
