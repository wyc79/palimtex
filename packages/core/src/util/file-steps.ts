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
  now: () => T;
  later: () => Promise<T>;
}

type Answer = { value: unknown } | { error: unknown };

/**
 * Looks running together without blocking. Node reads files on four threads; one stays free for
 * the caller's other reads while a synced folder holds these up.
 */
const LOOKS_AT_ONCE = 3;

export const readTextLook = (file: string): FileLook<string> => ({
  now: () => fs.readFileSync(file, 'utf8'),
  later: () => fs.promises.readFile(file, 'utf8'),
});

export const statLook = (file: string): FileLook<fs.Stats> => ({
  now: () => fs.statSync(file),
  later: () => fs.promises.stat(file),
});

/** The same, `undefined` for a file that is not there (any other failure still fails). */
export const statIfThereLook = (file: string): FileLook<fs.Stats | undefined> => ({
  now: () => fs.statSync(file, { throwIfNoEntry: false }),
  later: () =>
    fs.promises.stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }),
});

export const lstatLook = (file: string): FileLook<fs.Stats> => ({
  now: () => fs.lstatSync(file),
  later: () => fs.promises.lstat(file),
});

export const readDirLook = (dir: string): FileLook<fs.Dirent[]> => ({
  now: () => fs.readdirSync(dir, { withFileTypes: true }),
  later: () => fs.promises.readdir(dir, { withFileTypes: true }),
});

export const realpathLook = (file: string): FileLook<string> => ({
  now: () => fs.realpathSync(file),
  later: () => fs.promises.realpath(file),
});

export const existsLook = (file: string): FileLook<boolean> => ({
  now: () => fs.existsSync(file),
  later: () =>
    fs.promises.access(file).then(
      () => true,
      () => false,
    ),
});

/** What each look found, `undefined` where it failed. */
export function* tryLooks<T>(looks: FileLook<T>[]): FileSteps<Array<T | undefined>> {
  const answers = yield looks;
  return answers.map((answer) => ('value' in answer ? (answer.value as T) : undefined));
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

/** Run the steps without blocking the calling thread; `signal` stops them (it throws its reason). */
export async function runFileStepsAsync<T>(steps: FileSteps<T>, signal?: AbortSignal): Promise<T> {
  let next = steps.next();
  while (!next.done) {
    const looks = next.value;
    const answers: Answer[] = [];
    let taken = 0;
    const worker = async () => {
      while (taken < looks.length && !signal?.aborted) {
        const index = taken++;
        try {
          answers[index] = { value: await looks[index]!.later() };
        } catch (error) {
          answers[index] = { error };
        }
      }
    };
    await Promise.all(Array.from({ length: LOOKS_AT_ONCE }, worker));
    signal?.throwIfAborted();
    next = steps.next(answers);
  }
  return next.value;
}
