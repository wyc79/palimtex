/**
 * Comparing two texts line by line, for no longer than a person can wait: the time grows with the
 * square of the lines that changed (1,000 taken out or put in: about 0.1 s; 18,000: 10 s). Past the
 * limit all between the first and the last changed line is one change.
 */
import { type Change, createPatch, diffLines, formatPatch } from 'diff';

/** Lines taken out plus lines put in. */
const MOST_CHANGED_LINES = 1000;

/** The part of two texts between the lines both begin with and the lines both end with. */
export function changedMiddle(
  before: string,
  after: string,
): { from: number; before: string; after: string } {
  const shorter = Math.min(before.length, after.length);
  let same = 0;
  while (same < shorter && before[same] === after[same]) same += 1;
  const from = same === 0 ? 0 : before.lastIndexOf('\n', same - 1) + 1;
  let kept = 0;
  while (
    kept < shorter - from &&
    before[before.length - 1 - kept] === after[after.length - 1 - kept]
  ) {
    kept += 1;
  }
  // Whole lines only: what they share begins one in both, or its first line is left out.
  const beginsLine = (text: string) => /^$|\n$/.test(text.slice(0, text.length - kept).slice(-1));
  if (!beginsLine(before) || !beginsLine(after)) {
    const lineEnd = before.indexOf('\n', before.length - kept);
    kept = kept === 0 || lineEnd < 0 ? 0 : before.length - lineEnd - 1;
  }
  return {
    from,
    before: before.slice(from, before.length - kept),
    after: after.slice(from, after.length - kept),
  };
}

/** `diffLines`, or undefined when more lines changed than there is time to compare. */
export function diffLinesInTime(before: string, after: string): Change[] | undefined {
  return diffLines(before, after, { maxEditLength: MOST_CHANGED_LINES });
}

/** A unified diff of a file, `createPatch`'s own where there is time for it. */
export function linePatch(
  file: string,
  before: string,
  after: string,
  [oldHeader, newHeader]: readonly [string, string],
): string {
  const patch = createPatch(file, before, after, oldHeader, newHeader, {
    maxEditLength: MOST_CHANGED_LINES,
  });
  if (patch !== undefined) return patch;
  const middle = changedMiddle(before, after);
  const start = before.slice(0, middle.from).split('\n').length;
  const [removed, added] = [linesOf(middle.before), linesOf(middle.after)];
  const signed = (lines: readonly string[], sign: string) =>
    lines.flatMap((line) =>
      line.endsWith('\n')
        ? [`${sign}${line.slice(0, -1)}`]
        : [`${sign}${line}`, '\\ No newline at end of file'],
    );
  return formatPatch({
    oldFileName: file,
    newFileName: file,
    oldHeader,
    newHeader,
    hunks: [
      {
        oldStart: start,
        oldLines: removed.length,
        newStart: start,
        newLines: added.length,
        lines: [...signed(removed, '-'), ...signed(added, '+')],
      },
    ],
  });
}

const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
