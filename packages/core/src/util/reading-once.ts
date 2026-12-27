/**
 * Small files that are asked for again and again while one thing is worked out, such as the paper's
 * settings for a list of comments: read once for all of it. On a network drive each reading is
 * several questions, and the program waits for every one (KF D130).
 */

let held: Map<string, unknown> | undefined;

/**
 * Work out something from the files, each of those read once ({@link once}). `work` only reads and
 * is done when it returns: what is written meanwhile would not be seen.
 */
export function readingOnce<T>(work: () => T): T {
  if (held) return work();
  held = new Map();
  try {
    return work();
  } finally {
    held = undefined;
  }
}

/** `read()`, or what it gave before within the same {@link readingOnce}. A failure is not kept. */
export function once<T>(what: string, read: () => T): T {
  if (!held) return read();
  if (!held.has(what)) held.set(what, read());
  return held.get(what) as T;
}
