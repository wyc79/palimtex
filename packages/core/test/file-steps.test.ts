import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileLook } from '../src/util/file-steps.js';

const LIMIT = 1000;
/** Loaded anew for each test: which looks are unanswered is kept over all runs. */
let steps: typeof import('../src/util/file-steps.js');

/** Looks whose answers the test gives, and the files asked for so far, in order. */
function files() {
  const asked: string[] = [];
  const answers = new Map<string, () => void>();
  const look = (file: string): FileLook<string> => ({
    file,
    now: () => file,
    later: () => {
      asked.push(file);
      return new Promise((resolve) => answers.set(file, () => resolve(file)));
    },
  });
  const run = (names: string[], signal?: AbortSignal) => {
    const outcome = { value: undefined as string[] | undefined, error: undefined as unknown };
    const done = steps
      .runFileStepsAsync(steps.allLooks(names.map(look)), {
        stallMs: LIMIT,
        onStall: (file) => new Error(`${file} did not answer`),
        signal,
      })
      .then(
        (value) => void (outcome.value = value),
        (error: unknown) => void (outcome.error = error),
      );
    return { outcome, done };
  };
  const answer = async (...names: string[]) => {
    for (const name of names) answers.get(name)!();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { asked, run, answer };
}

const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
  vi.resetModules();
  steps = await import('../src/util/file-steps.js');
  vi.useFakeTimers();
});
afterEach(() => void vi.useRealTimers());

describe('file steps run without blocking (KF-D124)', () => {
  it('gives a look its whole limit from when it is asked, however long it waited behind others', async () => {
    const { asked, run, answer } = files();
    const stop = new AbortController();
    const first = run(['a', 'b', 'c'], stop.signal);
    await after(LIMIT * 0.7);
    // Its count started over: the three on their way are still waited for.
    stop.abort(new Error('superseded'));
    const second = run(['d']);
    await after(LIMIT * 0.2);
    expect(asked).toEqual(['a', 'b', 'c']);
    await answer('a');
    expect(asked).toEqual(['a', 'b', 'c', 'd']);
    await after(LIMIT * 0.9);
    expect(second.outcome).toEqual({ value: undefined, error: undefined });
    await answer('d', 'b', 'c');
    expect(second.outcome.value).toEqual(['d']);
    expect(first.outcome.error).toEqual(new Error('superseded'));
  });

  it('ends a run that waits behind looks nobody answers, naming the oldest; one started after that waits as long for one to come back', async () => {
    const { asked, run, answer } = files();
    const stop = new AbortController();
    const first = run(['a', 'b', 'c'], stop.signal);
    stop.abort(new Error('superseded'));
    await first.done;
    const second = run(['d']);
    await after(LIMIT - 1);
    expect(second.outcome.error).toBeUndefined();
    await after(1);
    expect(second.outcome.error).toEqual(new Error('a did not answer'));
    const third = run(['e']);
    await after(LIMIT - 1);
    expect(third.outcome.error).toBeUndefined();
    await after(1);
    expect(third.outcome.error).toEqual(new Error('a did not answer'));
    expect(asked).toEqual(['a', 'b', 'c']);
    // One comes back in time: what waited is asked, and has its own whole limit from then.
    const fourth = run(['f', 'g']);
    await after(LIMIT * 0.9);
    await answer('b');
    expect(asked).toEqual(['a', 'b', 'c', 'f']);
    await after(LIMIT * 0.9);
    expect(fourth.outcome.error).toBeUndefined();
    await answer('f');
    await after(LIMIT * 0.9);
    await answer('g');
    expect(fourth.outcome.value).toEqual(['f', 'g']);
    await answer('a', 'c');
  });

  it('never asks for what a stopped run was still waiting to ask', async () => {
    const { asked, run, answer } = files();
    const first = run(['a', 'b', 'c']);
    const stop = new AbortController();
    const second = run(['d', 'e'], stop.signal);
    await after(0);
    stop.abort(new Error('superseded'));
    await second.done;
    await answer('a', 'b', 'c');
    expect(first.outcome.value).toEqual(['a', 'b', 'c']);
    expect(asked).toEqual(['a', 'b', 'c']);
    // Nor does it take the place of a run that goes on.
    const third = run(['f', 'g', 'h']);
    await answer('f', 'g', 'h');
    expect(third.outcome.value).toEqual(['f', 'g', 'h']);
  });

  it('asks for nothing more once one of its looks has gone unanswered', async () => {
    const { asked, run, answer } = files();
    const { outcome } = run(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    await after(LIMIT / 2);
    await answer('b', 'c');
    expect(asked).toEqual(['a', 'b', 'c', 'd', 'e']);
    await after(LIMIT / 2);
    expect(outcome.error).toEqual(new Error('a did not answer'));
    await answer('d', 'e');
    expect(asked).toEqual(['a', 'b', 'c', 'd', 'e']);
    await answer('a');
  });
});
