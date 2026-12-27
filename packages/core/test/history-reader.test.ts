import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DriveNotAnsweringError,
  HistoryReader,
  MACHINE_DIR_ENV,
  createComment,
  initProject,
  readEvents,
  replyComment,
} from '@palimtex/core';
import { atComputer, person, writeAs01 } from './support/history.js';
import { counted, watchFileCalls, type FileCalls } from './support/file-calls.js';

/** KF-D130: a history read on from where it was read to (events/reader.ts). */

const dirs: string[] = [];
const ownMachine = process.env[MACHINE_DIR_ENV];
let watched: FileCalls | undefined;
afterEach(() => {
  process.env[MACHINE_DIR_ENV] = ownMachine;
  watched?.restore();
  watched = undefined;
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-reader-')));
  dirs.push(dir);
  return dir;
}

const historyOf = (root: string) => path.join(root, 'palimtex', 'history');
const anchor = { relPath: 'main.tex', from: 60, to: 65 };

/** A paper on a shared drive that Ann and Ben write in; this is Ann's computer. */
function sharedPaper(comments = 3): { root: string; ann: () => string; ben: () => string } {
  const root = tempDir();
  const machines = [tempDir(), tempDir()];
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nBoats leave at noon. Nets dry at dusk.\n\\end{document}\n',
  );
  initProject(root, { rootTex: 'main.tex' });
  let said = 0;
  const at = (name: string, machine: string) => () =>
    atComputer(machine, () => {
      said += 1;
      const { commentId } = createComment(root, person(name), { body: `Point ${said}é`, anchor });
      if (said % 2 === 0) replyComment(root, person(name), commentId, `More on ${said}`);
      return commentId;
    });
  const [ann, ben] = [at('Ann', machines[0]!), at('Ben', machines[1]!)];
  for (let n = 0; n < comments; n += 1) {
    ann();
    ben();
  }
  process.env[MACHINE_DIR_ENV] = machines[0];
  return { root, ann, ben };
}

/** What reading gives, or how it fails. */
const outcome = async (read: () => unknown): Promise<unknown> => {
  try {
    return { is: await read() };
  } catch (error) {
    return { fails: (error as Error).message };
  }
};

describe('a history read on from where it was read to', () => {
  it('KF-D130 v1: a look that finds nothing asks for two lists and each file’s date, no more', async () => {
    const { root } = sharedPaper();
    const reader = new HistoryReader(root);
    const before = await reader.later();
    const names = fs.readdirSync(path.join(historyOf(root), 'users'));
    expect(names).toHaveLength(2);
    watched = watchFileCalls(root);
    expect(await reader.later()).toBe(before);
    expect(counted(watched.taken())).toEqual({ readdir: 2, stat: names.length });
    expect(watched.calls.filter((call) => call.isBlocking)).toEqual([]);
  });

  it('KF-D130 v2: of a file that grew only its new end is read, whatever its length', async () => {
    const { root, ben } = sharedPaper(40);
    const reader = new HistoryReader(root);
    const before = await reader.later();
    ben();
    const sizes: number[] = [];
    watched = watchFileCalls(root);
    const opened = fs.promises.open;
    fs.promises.open = async (...args) => {
      const handle = await opened(...args);
      const read = handle.read.bind(handle) as (...given: unknown[]) => Promise<unknown>;
      handle.read = (async (...given: unknown[]) => {
        sizes.push(given[2] as number);
        return read(...given);
      }) as typeof handle.read;
      return handle;
    };
    const after = await reader.later();
    fs.promises.open = opened;
    watched.restore();
    expect(after.events.length).toBe(before.events.length + 1);
    // The two lists and two dates; then one file opened, asked for its date, read and closed.
    expect(counted(watched.calls)).toEqual({ readdir: 2, stat: 3, open: 1, read: 1, close: 1 });
    expect(sizes[0]).toBeLessThan(4_000);
    expect(after).toEqual(readEvents(root));
  });

  it('gives the same as reading everything, whatever happens to the files', async () => {
    const { root } = sharedPaper(6);
    writeAs01(
      root,
      person('Cy'),
      () => [1, 2, 3, 4].map((n) => ({ type: 'noted', payload: { n } })),
      'single',
    );
    const dir = historyOf(root);
    const names = [
      'events.jsonl',
      ...fs.readdirSync(path.join(dir, 'users')).map((n) => `users/${n}`),
    ];
    const whole = new Map(names.map((name) => [name, fs.readFileSync(path.join(dir, name))]));
    const at = (name: string) => path.join(dir, ...name.split('/'));
    const linesOf = (bytes: Buffer, count: number) => {
      let end = 0;
      for (let n = 0; n < count && end < bytes.length; n += 1) end = bytes.indexOf(10, end) + 1;
      return bytes.subarray(0, end);
    };
    /** As a program that writes into the file, or one that puts another in its place. */
    const put = (name: string, bytes: Buffer, isReplaced: boolean) => {
      if (fs.existsSync(at(name))) fs.chmodSync(at(name), 0o644);
      if (!isReplaced) return fs.writeFileSync(at(name), bytes);
      fs.writeFileSync(`${at(name)}.part`, bytes);
      fs.renameSync(`${at(name)}.part`, at(name));
    };
    const step = fc.record({
      file: fc.nat(names.length - 1),
      what: fc.constantFrom(
        ...(['lines', 'cut', 'copy', 'gone', 'letter', 'line', 'touch', 'empty'] as const),
        ...(['other', 'locked'] as const),
      ),
      size: fc.nat(1_000),
      isReplaced: fc.boolean(),
      isNow: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), async (steps) => {
        fs.rmSync(dir, { recursive: true });
        fs.mkdirSync(path.join(dir, 'users'), { recursive: true });
        for (const [name, bytes] of whole) put(name, linesOf(bytes, 2), false);
        const reader = new HistoryReader(root);
        await outcome(() => reader.later());
        for (const { file, what, size, isReplaced, isNow } of steps) {
          const name = names[file]!;
          const bytes = whole.get(name)!;
          const lines = linesOf(bytes, size % 14);
          if (what === 'lines') put(name, lines, isReplaced);
          else if (what === 'cut') put(name, bytes.subarray(0, size % bytes.length), isReplaced);
          else if (what === 'copy') put(name.replace('.jsonl', ' (copy).jsonl'), lines, isReplaced);
          else if (what === 'other') {
            // Another history altogether, longer than what was there or not.
            put(name, whole.get(names[(file + 1) % names.length]!)!, isReplaced);
          } else if (what === 'gone') fs.rmSync(at(name), { force: true });
          else if (what === 'empty') put(name, Buffer.alloc(0), isReplaced);
          else if (what === 'locked') {
            if (fs.existsSync(at(name))) fs.chmodSync(at(name), size % 3 === 0 ? 0o644 : 0);
          } else if (fs.existsSync(at(name))) {
            fs.chmodSync(at(name), 0o644);
            const there = fs.readFileSync(at(name));
            // Another letter, or a line that is no entry, with the length as it was.
            const from = there.length > 0 ? size % there.length : 0;
            if (what === 'letter' && there[from] !== 10) there[from] = 0x7a;
            if (what === 'line') there.fill(0x7a, 0, Math.max(0, there.indexOf(10)));
            put(name, there, isReplaced);
          }
          const [mine, afresh] = [
            await outcome(() => (isNow ? reader.now() : reader.later())),
            await outcome(() => readEvents(root)),
          ];
          expect(mine).toEqual(afresh);
        }
      }),
      { numRuns: 150 },
    );
  });

  it('two looks at once: the later one’s answer is not replaced by the earlier one’s', async () => {
    const { root, ann } = sharedPaper();
    const reader = new HistoryReader(root);
    reader.now();
    watched = watchFileCalls(root);
    const earlier = reader.later();
    // The person writes and their view reads on, while the first is still asking.
    watched.restore();
    ann();
    const now = reader.now();
    expect((await earlier).events).toHaveLength(now.events.length);
    expect(reader.now().events).toHaveLength(readEvents(root).events.length);
  });

  it('a drive that numbers its files anew at each look: read once more, then no more', async () => {
    const { root } = sharedPaper();
    const reader = new HistoryReader(root);
    const { stat } = fs.promises;
    let number = 1;
    const renumbered = async (...args: Parameters<typeof stat>) => {
      const found = (await stat(...args)) as fs.Stats;
      return Object.assign(found, { ino: (number += 1) });
    };
    const before = await reader.later();
    fs.promises.stat = renumbered as typeof stat;
    try {
      expect(await reader.later()).toBe(before);
      watched = watchFileCalls(root);
      expect(await reader.later()).toBe(before);
      expect(counted(watched.taken())).toEqual({ readdir: 2, stat: 2 });
    } finally {
      watched?.restore();
      fs.promises.stat = stat;
    }
  });

  it('a drive that does not answer: it says so after a while, and reads on once it does', async () => {
    const { root, ben } = sharedPaper();
    const reader = new HistoryReader(root);
    const before = await reader.later();
    const { readdir } = fs.promises;
    const answers: Array<() => void> = [];
    fs.promises.readdir = (async (...args: Parameters<typeof readdir>) => {
      await new Promise<void>((resolve) => answers.push(resolve));
      return readdir(...args);
    }) as typeof readdir;
    try {
      await expect(reader.later(20)).rejects.toThrow(DriveNotAnsweringError);
    } finally {
      fs.promises.readdir = readdir;
      for (const answer of answers) answer();
    }
    ben();
    expect((await reader.later()).events.length).toBeGreaterThan(before.events.length);
  });
});
