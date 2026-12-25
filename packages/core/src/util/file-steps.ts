import * as fs from 'node:fs';

/**
 * File reading written once and run two ways, as a render's steps are (`RenderSteps` in
 * `../verify/`): a generator yields the files it looks at next and is given what they hold, so the
 * synchronous path (the CLI, cleanup under its lock) and the one that never blocks the caller's
 * thread (VS Code's extension host) run the same code.
 */
export type FileSteps<T> = Generator<FileLook<unknown>[], T, Answer[]>;

/** One look at a file or folder, at once or without blocking the thread. */
export interface FileLook<T> {
  file: string;
  now: () => T;
  later: () => Promise<T>;
}

/** What a look found, or why it failed. */
export type Answer<T = unknown> = { value: T } | { error: unknown };

/**
 * Looks the file system has not answered yet, of every run that does not block. A look cannot be
 * called back: one that was given up, or whose run was stopped, counts here until it returns. Node
 * reads files on four threads by default, so at most three wait and the caller's other reads go on.
 */
const unanswered = new Set<{ file: string; pastLimit: boolean }>();
const LOOKS_AT_ONCE = 3;
/** Looks waiting for one of those to return, oldest first. */
const queue: Array<{ start: () => void; giveUp: (file: string) => void }> = [];

/** Every look on its way is past its limit, so nothing can start: the oldest one's file. */
function stuckOn(): string | undefined {
  const looks = [...unanswered];
  return looks.length === LOOKS_AT_ONCE && looks.every((look) => look.pastLimit)
    ? looks[0]!.file
    : undefined;
}

export const readTextLook = (file: string): FileLook<string> => ({
  file,
  now: () => fs.readFileSync(file, 'utf8'),
  later: () => fs.promises.readFile(file, 'utf8'),
});

export const statLook = (file: string): FileLook<fs.Stats> => ({
  file,
  now: () => fs.statSync(file),
  later: () => fs.promises.stat(file),
});

/** The same, `undefined` for a file that is not there (any other failure still fails). */
export const statIfThereLook = (file: string): FileLook<fs.Stats | undefined> => ({
  file,
  now: () => fs.statSync(file, { throwIfNoEntry: false }),
  later: () =>
    fs.promises.stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }),
});

export const lstatLook = (file: string): FileLook<fs.Stats> => ({
  file,
  now: () => fs.lstatSync(file),
  later: () => fs.promises.lstat(file),
});

export const readDirLook = (dir: string): FileLook<fs.Dirent[]> => ({
  file: dir,
  now: () => fs.readdirSync(dir, { withFileTypes: true }),
  later: () => fs.promises.readdir(dir, { withFileTypes: true }),
});

/**
 * The same, nothing for a folder that is not there. Any other failure still fails, as does a link
 * to a folder that is not there.
 */
export const readDirIfThereLook = (dir: string): FileLook<fs.Dirent[]> => {
  const { now, later } = readDirLook(dir);
  return {
    file: dir,
    now: () => {
      try {
        return now();
      } catch (error) {
        if (isNotThere(error) && !fs.lstatSync(dir, { throwIfNoEntry: false })) return [];
        throw error;
      }
    },
    later: () =>
      later().catch(async (error: unknown) => {
        const link = isNotThere(error) && (await fs.promises.lstat(dir).catch(() => undefined));
        if (isNotThere(error) && !link) return [];
        throw error;
      }),
  };
};

export const realpathLook = (file: string): FileLook<string> => ({
  file,
  now: () => fs.realpathSync(file),
  later: () => fs.promises.realpath(file),
});

/** Whether a look failed because there is no such file; after any other failure there may be. */
export const isNotThere = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

/** A file that says something and could not be read; without `error`, what it holds is damaged. */
export interface UnreadFile {
  file: string;
  error?: unknown;
}

/** What each look found or why it failed, for a caller that must not take one for the other. */
export function* answerLooks<T>(looks: FileLook<T>[]): FileSteps<Answer<T>[]> {
  return (yield looks) as Answer<T>[];
}

/** What each look found, `undefined` where it failed. */
export function* tryLooks<T>(looks: FileLook<T>[]): FileSteps<Array<T | undefined>> {
  const answers = yield* answerLooks(looks);
  return answers.map((answer) => ('value' in answer ? answer.value : undefined));
}

/** What each look found; throws the first failure. */
export function* allLooks<T>(looks: FileLook<T>[]): FileSteps<T[]> {
  const answers = yield looks;
  return answers.map((answer) => {
    if ('error' in answer) throw answer.error;
    return answer.value as T;
  });
}

/** {@link allLooks} for one. */
export function* oneLook<T>(look: FileLook<T>): FileSteps<T> {
  return (yield* allLooks([look]))[0]!;
}

/** Run the steps on the calling thread. */
export function runFileSteps<T>(steps: FileSteps<T>): T {
  let next = steps.next();
  while (!next.done) {
    next = steps.next(
      next.value.map((look) => {
        try {
          return { value: look.now() };
        } catch (error) {
          return { error };
        }
      }),
    );
  }
  return next.value;
}

export interface FileStepsAsyncOptions {
  /** A look not answered this long after it was asked ends the run. */
  stallMs: number;
  /** What it ends with; `file` is the one that did not answer. */
  onStall: (file: string) => Error;
  /** Stops the run (it throws the signal's reason). */
  signal?: AbortSignal;
}

/** One look's answer; it is asked once at most two others are unanswered. */
function answerLater(look: FileLook<unknown>, options: FileStepsAsyncOptions): Promise<Answer> {
  const { signal, stallMs, onStall } = options;
  return new Promise((resolve, reject) => {
    let wait: ReturnType<typeof setTimeout> | undefined;
    /** Settles this look for its run; it may still be on its way. */
    const end = (settle: () => void) => {
      clearTimeout(wait);
      signal?.removeEventListener('abort', stopped);
      const at = queue.indexOf(waiting);
      if (at >= 0) queue.splice(at, 1);
      settle();
    };
    const giveUp = (file: string) => end(() => reject(onStall(file)));
    const stopped = () => end(() => reject(signal!.reason as Error));
    const ask = async () => look.later();
    const start = () => {
      const asked = { file: look.file, pastLimit: false };
      unanswered.add(asked);
      const limit = setTimeout(() => {
        asked.pastLimit = true;
        giveUp(look.file);
        // Then nothing can start for those waiting behind it either.
        const stuck = stuckOn();
        if (stuck !== undefined) for (const waiting of queue.splice(0)) waiting.giveUp(stuck);
      }, stallMs);
      const answered = (answer: Answer) => {
        clearTimeout(limit);
        unanswered.delete(asked);
        queue.shift()?.start();
        end(() => resolve(answer));
      };
      ask().then(
        (value) => answered({ value }),
        (error: unknown) => answered({ error }),
      );
    };
    const waiting = { start, giveUp };
    signal?.addEventListener('abort', stopped, { once: true });
    if (unanswered.size < LOOKS_AT_ONCE) {
      start();
    } else {
      queue.push(waiting);
      // Nothing moves already: one of them may come back yet, within the same limit.
      if (stuckOn() !== undefined) {
        wait = setTimeout(() => {
          const stuck = stuckOn();
          if (stuck !== undefined) giveUp(stuck);
        }, stallMs);
      }
    }
  });
}

/** Run the steps without blocking the calling thread. */
export async function runFileStepsAsync<T>(
  steps: FileSteps<T>,
  options: FileStepsAsyncOptions,
): Promise<T> {
  options.signal?.throwIfAborted();
  let next = steps.next();
  while (!next.done) {
    const looks = next.value;
    const answers: Answer[] = [];
    let taken = 0;
    const worker = async () => {
      while (taken < looks.length) {
        const index = taken++;
        try {
          answers[index] = await answerLater(looks[index]!, options);
        } catch (error) {
          taken = looks.length;
          throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: LOOKS_AT_ONCE }, worker));
    options.signal?.throwIfAborted();
    next = steps.next(answers);
  }
  return next.value;
}
