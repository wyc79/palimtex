/**
 * A text file saved on a real disk: whole for every other program at any moment, with all but its
 * text as it was, and as it was when the save fails.
 */
import { execFileSync, spawn } from 'node:child_process';
import fsModule, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { SAVE_DRAFT_PREFIX } from '@palimtex/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearOldDrafts,
  isWrittenLate,
  readTextFile,
  writeTextFile,
  type Landed,
} from '../src/host/vscode/text-file.js';

const TEXT = 'Invented words of a paper.\n'.repeat(8000);
const NEXT = `More of them. ${TEXT}`;

let dir: string;
let file: string;
let said: string[];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-text-file-'));
  file = path.join(dir, 'main.tex');
  fs.writeFileSync(file, TEXT);
  said = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void said.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.chmodSync(dir, 0o755);
  fs.rmSync(dir, { recursive: true, force: true });
});

const onDisk = () => fs.readFileSync(file, 'utf8');
const write = async (text: string, target = file) =>
  writeTextFile(target, Buffer.from(text), await readTextFile(target));
const save = async (text = NEXT, target = file) => (await write(text, target)).file;
/** Time goes by between two calls, as much as a busy computer lets go by. */
const passes = (ms: number) => {
  for (const until = performance.now() + ms; performance.now() < until;);
};
/** The file and nothing beside it. */
const isAlone = () => expect(fs.readdirSync(dir)).toEqual(['main.tex']);

describe('a file being saved', () => {
  it('is whole for another program that reads it all the time', async () => {
    const reader = `
      const fs = require('fs');
      const [file, stop] = process.argv.slice(1);
      let reads = 0, shortest = Infinity;
      console.log('reading');
      while (!fs.existsSync(stop)) { shortest = Math.min(shortest, fs.readFileSync(file).length); reads++; }
      console.log(JSON.stringify({ reads, shortest }));`;
    const stop = path.join(dir, 'stop');
    const other = spawn(process.execPath, ['-e', reader, file, stop]);
    let told = '';
    other.stdout.on('data', (data: Buffer) => (told += String(data)));
    await vi.waitFor(() => expect(told).toContain('reading'), 10_000);
    for (let i = 0; i < 40; i++) expect(await save(i % 2 ? TEXT : NEXT)).toBeDefined();
    fs.writeFileSync(stop, '');
    await new Promise((resolve) => other.on('close', resolve));
    const { reads, shortest } = JSON.parse(told.split('\n')[1]!) as Record<string, number>;
    expect(reads).toBeGreaterThan(100);
    expect(shortest).toBe(TEXT.length);
  });

  it('keeps its permissions and group, and on a Mac its tags', async () => {
    const group = process.getgroups?.().find((id) => id !== fs.statSync(file).gid);
    if (group !== undefined) fs.chownSync(file, -1, group);
    fs.chmodSync(file, 0o640);
    const mac = process.platform === 'darwin';
    const TAG = 'com.apple.metadata:_kMDItemUserTags';
    if (mac) execFileSync('xattr', ['-w', TAG, 'Green', file]);
    const { mode, gid } = fs.statSync(file);
    await save();
    expect(onDisk()).toBe(NEXT);
    expect(fs.statSync(file)).toMatchObject({ mode, gid });
    if (mac) expect(String(execFileSync('xattr', ['-p', TAG, file])).trim()).toBe('Green');
    isAlone();
    expect(said).toEqual([]);
  });

  it('is the real file behind a symbolic link, which stays one', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const link = path.join(elsewhere, 'link.tex');
    fs.symlinkSync(path.join('..', 'main.tex'), link);
    await save(NEXT, link);
    expect(fs.readlinkSync(link)).toBe(path.join('..', 'main.tex'));
    expect(onDisk()).toBe(NEXT);
    expect(fs.readdirSync(elsewhere)).toEqual(['link.tex']);
    expect(fs.readdirSync(dir)).toEqual(['elsewhere', 'main.tex']);
  });

  it('is written where it is, never emptied, in a folder that takes no new file; the log says so', async () => {
    fs.chmodSync(dir, 0o555);
    const { ino } = fs.statSync(file);
    const seen = await save();
    fs.chmodSync(dir, 0o755);
    expect(seen?.raw).toBe(NEXT);
    expect(onDisk()).toBe(NEXT);
    expect(fs.statSync(file).ino).toBe(ino);
    expect(said).toEqual([expect.stringMatching(/main\.tex is written in place.*EACCES/)]);
    // A shorter text leaves nothing of the longer one, and a write that fails puts the old back.
    fs.chmodSync(dir, 0o555);
    await save('Short.\n');
    expect(onDisk()).toBe('Short.\n');
    const { open } = fs.promises;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, 'truncate').mockRejectedValueOnce(new Error('The drive is full'));
      return handle;
    });
    await expect(save('X')).rejects.toThrow('The drive is full');
    expect(onDisk()).toBe('Short.\n');
    isAlone();
  });

  it('keeps a second name of the file on the same text', async () => {
    const second = path.join(dir, 'second.tex');
    fs.linkSync(file, second);
    await save();
    expect([onDisk(), fs.readFileSync(second, 'utf8')]).toEqual([NEXT, NEXT]);
  });

  it('stays as it was when the drive is full, or the file is locked, with nothing left beside it', async () => {
    vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (target, data) => {
      fs.writeFileSync(target as string, String(data).slice(0, 1000));
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });
    await expect(save()).rejects.toThrow('ENOSPC');
    expect(onDisk()).toBe(TEXT);
    isAlone();
    fs.chmodSync(file, 0o444);
    await expect(save()).rejects.toThrow('EACCES');
    isAlone();
    fs.chmodSync(file, 0o644);
    if (process.platform === 'darwin') {
      // Locked in the Finder.
      execFileSync('chflags', ['uchg', file]);
      try {
        await expect(save()).rejects.toThrow('EPERM');
        isAlone();
      } finally {
        execFileSync('chflags', ['nouchg', file]);
      }
    }
    expect(onDisk()).toBe(TEXT);
  });

  it('is not written when another program changed it since it was read, up to the last moment', async () => {
    const seen = await readTextFile(file);
    const { writeFile } = fs.promises;
    // While the new text is on its way.
    vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (...args) => {
      await writeFile(...args);
      fs.writeFileSync(file, 'Theirs.\n');
    });
    expect(await writeTextFile(file, Buffer.from(NEXT), seen)).toEqual({});
    expect(onDisk()).toBe('Theirs.\n');
    // Changed before, gone, and made anew where none was.
    expect(await writeTextFile(file, Buffer.from(NEXT), seen)).toEqual({});
    expect(await writeTextFile(file, Buffer.from(NEXT), undefined)).toEqual({});
    expect(onDisk()).toBe('Theirs.\n');
    isAlone();
    fs.rmSync(file);
    expect((await writeTextFile(file, Buffer.from(NEXT), undefined)).file?.raw).toBe(NEXT);
    expect(onDisk()).toBe(NEXT);
    isAlone();
  });

  it('changed by another program in the very moment it is replaced, has that text again', async () => {
    const seen = await readTextFile(file);
    const other = path.join(dir, 'theirs.new');
    const renameSync = fsModule.renameSync;
    /** What the other program does between the app's last look and the move. */
    const meanwhile = (act: () => void) => {
      vi.spyOn(fsModule, 'renameSync').mockImplementationOnce((from, to) => {
        act();
        renameSync(from, to);
      });
      syncBuiltinESMExports();
    };
    try {
      // Written into the file as it is, in two steps, with the app waiting for the second.
      let theirs: number | undefined;
      meanwhile(() => (theirs = fs.openSync(file, 'w')));
      const pause = async () => {
        if (theirs === undefined) return;
        fs.writeSync(theirs, 'Theirs, whole.\n');
        fs.closeSync(theirs);
        theirs = undefined;
      };
      expect(await writeTextFile(file, Buffer.from(NEXT), seen, pause)).toEqual({});
      expect(onDisk()).toBe('Theirs, whole.\n');
      isAlone();
      // A new file put in its place: that cannot be had back, but it is known, also when the
      // computer is busy and the app's own move comes much later.
      for (const ms of [1, 30]) {
        fs.writeFileSync(other, 'Theirs, lost.\n');
        meanwhile(() => {
          renameSync(other, file);
          passes(ms);
        });
        const written = await writeTextFile(file, Buffer.from(NEXT), await readTextFile(file));
        expect(onDisk()).toBe(NEXT);
        if (process.platform === 'darwin') expect([ms, written.lost]).toEqual([ms, [undefined]]);
        isAlone();
      }
      // Put there before the app looks for the last time, it is not replaced at all.
      if (process.platform !== 'darwin') return;
      fs.writeFileSync(other, 'Theirs, in time.\n');
      const last = await readTextFile(file);
      const { openSync } = fsModule;
      vi.spyOn(fsModule, 'openSync').mockImplementationOnce((...args) => {
        const handle = openSync(...args);
        renameSync(other, file);
        return handle;
      });
      syncBuiltinESMExports();
      expect(await writeTextFile(file, Buffer.from(NEXT), last)).toEqual({});
      expect(onDisk()).toBe('Theirs, in time.\n');
      isAlone();
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
  });

  it('is said to have been over another file only by the times the drive leaves on both', async () => {
    if (process.platform !== 'darwin') return;
    const { statSync, fstatSync } = fsModule;
    const AT = 1_000_000_000n;
    for (const { apart, lost, hasTimes = true } of [
      // One move leaves two times this far apart, the last as measured on a busy computer.
      { apart: 0n },
      { apart: 42n },
      { apart: 34_125n },
      // Two moves, right after each other and with the app held up between them.
      { apart: 71_709n, lost: [undefined] },
      { apart: 23_745_609n, lost: [undefined] },
      { apart: 5_000_000_123n, lost: [undefined] },
      // A drive that leaves no time on a file that lost its name, and one that keeps whole seconds.
      { apart: 5_000_000_123n, hasTimes: false },
      { apart: 1_000_000_000n },
    ]) {
      const seen = await readTextFile(file);
      const isExact = (options: unknown) => (options as { bigint?: boolean })?.bigint === true;
      vi.spyOn(fsModule, 'statSync').mockImplementation(((target: string, options?: never) =>
        isExact(options) ? { ctimeNs: AT + apart } : statSync(target, options)) as never);
      vi.spyOn(fsModule, 'fstatSync').mockImplementation(((handle: number, options?: never) => {
        if (isExact(options)) return { ctimeNs: AT };
        const stat = fstatSync(handle, options) as fs.Stats;
        return hasTimes ? stat : Object.assign(stat, { ctimeMs: 1 });
      }) as never);
      syncBuiltinESMExports();
      try {
        const written = await writeTextFile(file, Buffer.from(`${apart}\n`), seen);
        expect([apart, hasTimes, written.lost]).toEqual([apart, hasTimes, lost]);
        expect(onDisk()).toBe(`${apart}\n`);
      } finally {
        vi.restoreAllMocks();
        syncBuiltinESMExports();
        vi.spyOn(console, 'log').mockReturnValue();
      }
    }
  });

  it('changed again as that text comes back: ours is not taken for the file’s, as it is in it no more, and each text in no file is known', async () => {
    const { writeFile } = fs.promises;
    const { renameSync } = fsModule;
    const [first, second, third] = ['Theirs, first.\n', 'Theirs, second.\n', 'Theirs, third.\n'];
    /** What comes as the second text is put back, what the file has then, and what is lost. */
    const ends = [
      { third: 'written', has: third, lost: [first, second] },
      { third: 'none, the drive is full', has: first, lost: [second] },
      { third: 'put in its place', has: second, lost: [first, undefined] },
    ];
    for (const end of process.platform === 'darwin' ? ends : ends.slice(0, 2)) {
      fs.writeFileSync(file, TEXT);
      const seen = await readTextFile(file);
      // Into the file as it is, as ours is put in its place, and as theirs is put back.
      const moves = vi.spyOn(fsModule, 'renameSync');
      for (const text of [first, second])
        moves.mockImplementationOnce((from, to) => {
          fs.writeFileSync(file, text!);
          renameSync(from, to);
        });
      if (end.third === 'put in its place')
        moves.mockImplementationOnce((from, to) => {
          fs.writeFileSync(path.join(dir, 'theirs.new'), third!);
          renameSync(path.join(dir, 'theirs.new'), file);
          passes(1);
          renameSync(from, to);
        });
      syncBuiltinESMExports();
      let drafts = 0;
      const writes = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
        const isLast = ++drafts === 3;
        if (isLast && end.third.startsWith('none')) throw new Error('The drive is full');
        await writeFile(...args);
        if (isLast && end.third === 'written') fs.writeFileSync(file, third!);
      });
      try {
        const written = await writeTextFile(file, Buffer.from(NEXT), seen);
        expect(onDisk()).toBe(end.has);
        expect([written.file?.raw, written.lost?.map((text) => text?.toString())]).toEqual([
          undefined,
          end.lost,
        ]);
        isAlone();
      } finally {
        moves.mockRestore();
        writes.mockRestore();
        syncBuiltinESMExports();
      }
    }
  });

  it('that another program goes on writing to after it was replaced is not waited for without end', async () => {
    const seen = await readTextFile(file);
    const { renameSync } = fsModule;
    let theirs: number | undefined;
    vi.spyOn(fsModule, 'renameSync').mockImplementationOnce((from, to) => {
      theirs = fs.openSync(file, 'a');
      fs.writeSync(theirs, 'a');
      renameSync(from, to);
    });
    syncBuiltinESMExports();
    let waits = 0;
    const pause = async () => {
      if (++waits > 1000) throw new Error('Waited for without end');
      fs.writeSync(theirs!, 'a');
    };
    try {
      const written = await writeTextFile(file, Buffer.from(NEXT), seen, pause);
      expect(waits).toBeLessThanOrEqual(50);
      // Ours stays, as nobody can say what is whole of theirs; what there is of it is known.
      expect([written.file?.raw, onDisk()]).toEqual([NEXT, NEXT]);
      expect(written.lost?.map(String)).toEqual([`${TEXT}${'a'.repeat(waits + 1)}`]);
      isAlone();
    } finally {
      fs.closeSync(theirs!);
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
  });

  it('in place, is cut only when it got shorter: a cut that comes late could end somebody else’s text', async () => {
    fs.chmodSync(dir, 0o555);
    const { open } = fs.promises;
    const cuts: number[] = [];
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const cut = handle.truncate.bind(handle);
      vi.spyOn(handle, 'truncate').mockImplementation(async (length) => {
        cuts.push(length!);
        await cut(length);
      });
      return handle;
    });
    for (const [text, cut] of [
      [`${TEXT}And more.\n`, []],
      [`${TEXT}And less.\n`, []],
      ['Short.\n', [7]],
    ] as const) {
      expect((await save(text))?.raw).toBe(text);
      expect([onDisk(), cuts.splice(0)]).toEqual([text, cut]);
    }
  });

  it('KF-D160: in place and shorter, is not cut where another program wrote in that moment', async () => {
    fs.chmodSync(dir, 0o555);
    const SHORT = 'Short.\n';
    /** What they write as soon as the shorter text is in the file, before anything is cut off. */
    const cases: [what: string, theirs: string][] = [
      ['original: a longer text', `Theirs. ${TEXT}And more.\n`],
      ['v1: a line at the end', `${TEXT}A line of theirs.\n`],
      ['v2: one shorter than the old one', `Theirs. ${'Their words.\n'.repeat(40)}`],
      ['v3: as long as the old one, with its end', `Other${TEXT.slice(5)}`],
      ['v4: the very text there was, put back', TEXT],
      ['v5: as long as ours', 'Their.\n'],
      ['v6: one that ends within ours', 'Thei'],
      ['v7: nothing, as before a text of theirs', ''],
    ];
    const { open } = fs.promises;
    for (const [what, theirs] of cases) {
      fs.writeFileSync(file, TEXT);
      const cuts: number[] = [];
      vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[1] !== 'r+') return handle;
        const put = handle.write.bind(handle) as (...all: unknown[]) => Promise<never>;
        vi.spyOn(handle, 'write').mockImplementationOnce((async (...all: unknown[]) => {
          const written = await put(...all);
          fs.writeFileSync(file, theirs);
          return written;
        }) as never);
        const cut = handle.truncate.bind(handle);
        vi.spyOn(handle, 'truncate').mockImplementation(async (length) => {
          cuts.push(length!);
          await cut(length);
        });
        return handle;
      });
      const written = await write(SHORT);
      vi.restoreAllMocks();
      vi.spyOn(console, 'log').mockReturnValue();
      // Not said to be saved, and all they wrote is there, for the person to be asked about.
      expect([what, written, onDisk(), cuts]).toEqual([what, {}, theirs, []]);
    }
  });

  it('in place, when a part is in the file and the drive then fails, has the old text again', async () => {
    fs.chmodSync(dir, 0o555);
    const { open } = fs.promises;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, 'write').mockImplementationOnce(async () => {
        // Nobody says how much of it has landed.
        fs.writeSync(handle.fd, NEXT, 0);
        fs.ftruncateSync(handle.fd, 30);
        throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
      });
      return handle;
    });
    await expect(save()).rejects.toThrow('EIO');
    expect(onDisk()).toBe(TEXT);
  });

  it('in place, on a drive that answers too late: what is in the file whole stays, a half goes, and nobody’s newer text is touched', async () => {
    const realTimeout = setTimeout;
    const { open } = fs.promises;
    const LATER = 'Theirs, written later.\n';
    const SHORT = 'Short.\n';
    const LONG = `${TEXT}And more.\n`;
    fs.chmodSync(dir, 0o555);
    interface Case {
      late: string;
      ours?: string;
      /** Written by another program meanwhile, into the file, as one in its place, or at the cut. */
      theirs?: string;
      replaced?: string;
      atTheCut?: string;
      /** The file is deleted meanwhile. */
      isGone?: boolean;
      /** The write fails once so much of it has landed. */
      failsAt?: number;
      has?: string;
      told?: Landed;
      cuts?: number;
    }
    const HALF = LONG.length >> 1;
    const cases: Case[] = [
      { late: 'opening', has: TEXT },
      { late: 'opening', theirs: LATER, has: LATER },
      // A half that has landed is taken back, but not from under somebody else’s text.
      { late: 'after half of it', has: TEXT, cuts: 1 },
      { late: 'after half of it', theirs: LATER, has: LATER },
      // All of it in the file, it is finished: taken back, it could be lost.
      { late: 'after all of it', has: SHORT, told: 'whole', cuts: 1 },
      { late: 'after all of it', ours: LONG, has: LONG, told: 'whole' },
      { late: 'after all of it', theirs: LATER, has: LATER },
      { late: 'after all of it', ours: LONG, theirs: LATER, has: LATER },
      // Already on its way as they write, it lands over theirs.
      { late: 'landing', theirs: LATER, has: `${SHORT}${LATER.slice(7)}`, told: 'mixed' },
      { late: 'landing', ours: LONG, theirs: LATER, has: LONG, told: 'whole' },
      { late: 'the cut', theirs: LATER, has: LATER.slice(0, 7), told: 'mixed', cuts: 1 },
      { late: 'after all of it', atTheCut: LATER, has: LATER.slice(0, 7), told: 'mixed', cuts: 1 },
      { late: 'the flush', theirs: LATER, has: LATER, cuts: 1 },
      // Only the last step hangs: the text is in the file.
      { late: 'the flush', ours: LONG, has: LONG, told: 'whole' },
      { late: 'the date', ours: LONG, has: LONG, told: 'whole' },
      { late: 'closing', ours: LONG, has: LONG, told: 'whole' },
      { late: 'closing', ours: LONG, theirs: LATER, has: LATER },
      // Another file has its name by now, or none: what lands in the old one is in no file.
      { late: 'opening', replaced: LATER, has: LATER },
      { late: 'landing', replaced: LATER, has: LATER, told: 'elsewhere', cuts: 1 },
      { late: 'landing', ours: LONG, replaced: LATER, has: LATER, told: 'elsewhere' },
      { late: 'after all of it', replaced: LATER, has: LATER, told: 'elsewhere', cuts: 1 },
      { late: 'closing', ours: LONG, replaced: LATER, has: LATER, told: 'elsewhere' },
      { late: 'landing', ours: LONG, replaced: LONG, has: LONG, told: 'whole' },
      { late: 'landing', ours: LONG, isGone: true, told: 'elsewhere' },
      // As a lost drive may well end: a part lands, and then an error.
      { late: 'landing', failsAt: 0, has: TEXT },
      { late: 'landing', failsAt: 3, has: TEXT, cuts: 1 },
      { late: 'landing', failsAt: 3, theirs: LATER, has: `Sho${LATER.slice(3)}`, told: 'mixed' },
      {
        late: 'landing',
        ours: LONG,
        failsAt: HALF,
        theirs: LATER,
        has: LONG.slice(0, HALF),
        told: 'mixed',
      },
      { late: 'landing', ours: LONG, failsAt: HALF, replaced: LATER, has: LATER },
    ];
    for (const one of cases) {
      const { late, ours = SHORT, has, told, cuts = 0 } = one;
      fs.chmodSync(dir, 0o755);
      fs.writeFileSync(file, TEXT);
      fs.chmodSync(dir, 0o555);
      const seen = await readTextFile(file);
      let answer = () => {};
      const answered = new Promise<void>((resolve) => (answer = resolve));
      let isHeld = false;
      const held = () => ((isHeld = true), answered);
      let cut = 0;
      vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (late === 'opening') await held();
        vi.spyOn(handle, 'write').mockImplementationOnce((async (all: Buffer) => {
          if (late === 'landing') await held();
          const part = one.failsAt ?? (late === 'after half of it' ? all.length >> 1 : all.length);
          fs.writeSync(handle.fd, all, 0, part, 0);
          if (one.failsAt !== undefined) throw new Error('EIO: i/o error, write');
          if (late.startsWith('after')) await held();
          return { bytesWritten: part, buffer: all };
        }) as never);
        vi.spyOn(handle, 'truncate').mockImplementation(async (length) => {
          cut++;
          if (late === 'the cut') await held();
          if (one.atTheCut) fs.writeFileSync(file, one.atTheCut);
          fs.ftruncateSync(handle.fd, length);
        });
        for (const [name, when] of [
          ['sync', 'the flush'],
          ['stat', 'the date'],
          ['close', 'closing'],
        ] as const) {
          const act = handle[name].bind(handle) as () => Promise<never>;
          vi.spyOn(handle, name).mockImplementationOnce(async () => {
            if (late === when) await held();
            return act();
          });
        }
        return handle;
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const over = vi.fn();
      const saving = writeTextFile(file, Buffer.from(ours), seen, undefined, over);
      const refused = expect(saving).rejects.toThrow('does not answer');
      while (!isHeld) await new Promise((next) => realTimeout(next, 1));
      expect(isWrittenLate(file)).toBeUndefined();
      vi.advanceTimersByTime(31_000);
      await refused;
      vi.useRealTimers();
      expect(over).not.toHaveBeenCalled();
      if (one.theirs) fs.writeFileSync(file, one.theirs);
      if (one.replaced || one.isGone) {
        fs.chmodSync(dir, 0o755);
        fs.rmSync(file);
        if (one.replaced) fs.writeFileSync(file, one.replaced);
        fs.chmodSync(dir, 0o555);
      }
      const isOver = isWrittenLate(file);
      answer();
      await isOver;
      const now = fs.existsSync(file) ? onDisk() : undefined;
      expect({ ...one, has: now, told: over.mock.calls, cuts: cut }).toEqual({
        ...one,
        has,
        told: [[told]],
        cuts,
      });
      expect(isWrittenLate(file)).toBeUndefined();
      if (late === 'opening' && !one.theirs && !one.replaced)
        expect(fs.statSync(file).mtimeMs).toBe(seen.mark.mtimeMs);
      vi.restoreAllMocks();
      vi.spyOn(console, 'log').mockReturnValue();
    }
  });

  it('that is not UTF-8 is not written at all, whoever asks', async () => {
    const latin1 = Buffer.from('caf\u00e9\n', 'latin1');
    fs.writeFileSync(file, latin1);
    await expect(save()).rejects.toThrow('main.tex is not saved as UTF-8.');
    expect(fs.readFileSync(file)).toEqual(latin1);
    isAlone();
  });

  it('is private from the start, and on a Mac keeps the day it was made', async () => {
    fs.chmodSync(file, 0o600);
    const modes: number[] = [];
    const { open } = fs.promises;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (target, ...more) => {
      const handle = await open(target, ...more);
      modes.push(fs.statSync(target).mode & 0o777);
      return handle;
    });
    const day = new Date('2020-02-02T02:02:02Z');
    fs.utimesSync(file, day, day); // dated before it was made, it was made then
    for (let i = 0; i < 3; i++) await save(`${i}\n`);
    expect(modes).toEqual([0o600, 0o600, 0o600]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    if (process.platform === 'darwin') expect(fs.statSync(file).birthtime).toEqual(day);
    expect(Date.now() - fs.statSync(file).mtimeMs).toBeLessThan(60_000);
  });

  it('is in a folder where nothing can be moved or removed: one draft at most, then none', async () => {
    if (process.platform !== 'darwin') return;
    execFileSync('chmod', ['+a', 'everyone deny delete_child,delete', dir]);
    execFileSync('chmod', ['+a', 'everyone deny delete', file]);
    try {
      for (const text of [NEXT, 'Short.\n', TEXT]) {
        expect((await save(text))?.raw).toBe(text);
        expect(onDisk()).toBe(text);
      }
      expect(fs.readdirSync(dir).length).toBeLessThanOrEqual(2);
    } finally {
      execFileSync('chmod', ['-R', '-N', dir]);
    }
  });

  it('is replaced whole again after one time that could not be, as when it was held open', async () => {
    const rename = vi.spyOn(fsModule, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('busy'), { code: 'EACCES' });
    });
    syncBuiltinESMExports();
    try {
      const { ino } = fs.statSync(file);
      expect((await save('Held.\n'))?.raw).toBe('Held.\n');
      expect([onDisk(), fs.statSync(file).ino]).toEqual(['Held.\n', ino]);
      isAlone();
      expect((await save())?.raw).toBe(NEXT);
      expect([onDisk(), fs.statSync(file).ino === ino]).toEqual([NEXT, false]);
      isAlone();
    } finally {
      rename.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('finds the drafts a crash left cleared, and none of a save that is still going', async () => {
    const [old, young] = ['1', '2'].map((name) =>
      path.join(dir, `${SAVE_DRAFT_PREFIX}${name}.tmp`),
    );
    for (const draft of [old!, young!]) fs.writeFileSync(draft, 'Half a te');
    const { lstat } = fs.promises;
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: string) => {
      const stat = await lstat(target);
      if (path.basename(target) === path.basename(old!)) stat.ctimeMs -= 3_600_000;
      return stat;
    }) as typeof lstat);
    await clearOldDrafts(file);
    expect(fs.readdirSync(dir).sort()).toEqual([path.basename(young!), 'main.tex']);
  });

  it('never answers, wherever a save is: it has a limit, and the next file is not held up', async () => {
    const never = () => new Promise<never>(() => {});
    const realTimeout = setTimeout;
    const { open, rm } = fs.promises;
    /** Seconds until a save gave up, with time passing as fast as it can. */
    const gaveUp = async (saving: Promise<unknown>) => {
      let over: unknown;
      void saving.then(
        () => (over = 'saved'),
        (error: Error) => (over = error.constructor),
      );
      for (let seconds = 0; ; seconds++) {
        await new Promise((next) => realTimeout(next, 5));
        if (over) return { over, seconds };
        vi.advanceTimersByTime(1000);
      }
    };
    const places: Record<string, () => void> = {
      'the write in place': () => {
        fs.chmodSync(dir, 0o555);
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
          const handle = await open(...args);
          vi.spyOn(handle, 'write').mockImplementation(never);
          return handle;
        });
      },
      'the removal of a draft': () => {
        vi.spyOn(fs.promises, 'writeFile').mockRejectedValue(new Error('The drive is full'));
        vi.spyOn(fs.promises, 'rm').mockImplementation(never);
      },
      'the copy of its permissions': () => {
        vi.spyOn(fs.promises, 'open').mockImplementation(never);
      },
    };
    for (const [place, make] of Object.entries(places)) {
      const target = path.join(dir, `${place}.tex`);
      fs.writeFileSync(target, TEXT);
      const seen = await readTextFile(target);
      make();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { over, seconds } = await gaveUp(writeTextFile(target, Buffer.from(NEXT), seen));
      vi.useRealTimers();
      expect([place, over === 'saved', seconds <= 40]).toEqual([place, false, true]);
      vi.spyOn(fs.promises, 'open').mockImplementation(open);
      vi.spyOn(fs.promises, 'rm').mockImplementation(rm);
      vi.restoreAllMocks();
      vi.spyOn(console, 'log').mockReturnValue();
      fs.chmodSync(dir, 0o755);
    }
    expect((await save())?.raw).toBe(NEXT);
  });
});
