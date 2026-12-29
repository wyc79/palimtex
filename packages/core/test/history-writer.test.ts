import { execFileSync } from 'node:child_process';
import nodeFs, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MACHINE_DIR_ENV,
  initProject,
  nextId,
  projectState,
  readEvents,
  transact,
  verifyChain,
} from '@palimtex/core';
import { idNamePartOf, idNumberOf } from '../src/events/ids.js';
import type { IdKind, PalimtexEvent } from '../src/events/index.js';
import { historyWriter, noteTold, ownHistoryFiles, wasTold } from '../src/events/writer.js';
import { MINUTE, START, asMadeBy01, ownFile, person, readAs01 } from './support/history.js';

const tempDirs: string[] = [];
const machineDir = process.env[MACHINE_DIR_ENV];
/** From here on it is this computer. */
const on = (computer: string) => {
  process.env[MACHINE_DIR_ENV] = path.join(tempDirs[0]!, computer);
};
beforeEach(() => {
  tempDir();
  on('one computer');
});
afterEach(() => {
  vi.useRealTimers();
  process.env[MACHINE_DIR_ENV] = machineDir;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-writer-')));
  tempDirs.push(dir);
  return dir;
}

function paper(): string {
  const root = tempDir();
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n');
  initProject(root);
  return root;
}

const ann = person('Ann');
const users = (root: string) => path.join(root, 'palimtex', 'history', 'users');
const state = (root: string) => path.join(root, 'palimtex', 'state');
const files = (root: string): string[] =>
  fs.existsSync(users(root)) ? fs.readdirSync(users(root)).sort() : [];

/** `run`, in a program that is stopped at `point` of a write: nothing after that is done. */
function stoppedAt(point: 'before the entry' | 'after it', run: () => void): void {
  const { openSync, renameSync } = nodeFs;
  let isWritten = false;
  nodeFs.openSync = ((file: fs.PathLike, flags: fs.OpenMode, ...rest: []) => {
    if (flags !== 'a') return openSync(file, flags, ...rest);
    if (point === 'before the entry') throw new Error('stopped');
    isWritten = true;
    return openSync(file, flags, ...rest);
  }) as typeof openSync;
  nodeFs.renameSync = (from, to) => {
    if (isWritten) throw new Error('stopped');
    renameSync(from, to);
  };
  syncBuiltinESMExports();
  try {
    run();
  } catch {
    // The program has ended.
  } finally {
    Object.assign(nodeFs, { openSync, renameSync });
    syncBuiltinESMExports();
  }
}

/** Writes one comment as this computer, by its clock; `stopped`: the program ends right there. */
function comment(
  root: string,
  { clock = 0, stopped }: { clock?: number; stopped?: 'before the entry' | 'after it' } = {},
): string {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START + clock * MINUTE);
  let commentId = '';
  const write = () =>
    void transact(root, ann, (state) => {
      commentId = nextId(state, 'comment');
      const record = { commentId, body: commentId, author: ann, status: 'open' };
      return [{ type: 'comment.created', payload: { comment: record } }];
    });
  if (!stopped) write();
  else stoppedAt(stopped, write);
  return stopped === 'before the entry' ? '' : commentId;
}

/** Git without this person's own settings. */
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
};

const codeOf = (id: string) => idNamePartOf(id)!;
const shown = (root: string) => [...projectState(readEvents(root).events).comments.keys()];
const numbersOf = (root: string) => shown(root).map(idNumberOf);

describe('the history file of this computer', () => {
  it('is one file, gone on with; its code is a name nobody has in this paper', () => {
    const root = paper();
    const ids = [comment(root), comment(root, { clock: 1 }), comment(root, { clock: 2 })];
    expect(ids.map(idNumberOf)).toEqual([1, 2, 3]);
    expect(new Set(ids.map(codeOf)).size).toBe(1);
    expect(files(root)).toEqual([`w-${codeOf(ids[0]!)}.jsonl`]);
    expect(codeOf(ids[0]!)).toMatch(/^(?=.*[a-z])[a-z0-9]{4}$/);
    expect(ownHistoryFiles(root)).toEqual([`users/w-${codeOf(ids[0]!)}.jsonl`]);
  });

  it('two computers in one synced folder: a file each, and each goes on with its own', () => {
    const root = paper();
    const first = comment(root);
    on('another computer');
    const other = [comment(root), comment(root)];
    on('one computer');
    const second = comment(root);
    expect(codeOf(second)).toBe(codeOf(first));
    expect(codeOf(other[0]!)).toBe(codeOf(other[1]!));
    expect(files(root)).toHaveLength(2);
    // Each counts for itself.
    expect([first, second, ...other].map(idNumberOf)).toEqual([1, 2, 1, 2]);
  });

  it('with real git: another file after a switch, the earlier one back on its branch, no conflict', () => {
    const root = paper();
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Ann', '-c', 'user.email=ann@example.org', '-C', root, ...args],
        { encoding: 'utf8', env: gitEnv },
      );
    const commit = () => {
      git('add', '-A');
      git('commit', '-qm', 'more');
    };
    git('init', '-qb', 'main');
    const base = comment(root);
    commit();
    git('switch', '-qc', 'draft');
    const onDraft = [comment(root), comment(root)];
    commit();
    git('switch', '-q', 'main');
    const onMain = [comment(root), comment(root)];
    commit();
    git('switch', '-q', 'draft');
    const back = comment(root);
    commit();
    git('switch', '-q', 'main');
    onMain.push(comment(root));
    commit();
    // The file is where it was at the fork on `main`: that one was left further on.
    expect(new Set([base, ...onDraft, back].map(codeOf)).size).toBe(1);
    expect(new Set(onMain.map(codeOf)).size).toBe(1);
    expect(codeOf(onMain[0]!)).not.toBe(codeOf(base));

    const all = [base, ...onDraft, ...onMain, back];
    // No number twice for this computer, over all its files.
    expect(new Set(all.map(idNumberOf)).size).toBe(all.length);
    git('merge', '-q', '--no-edit', 'draft');
    expect(git('status', '--porcelain')).toBe('');
    expect(shown(root).sort()).toEqual([...all].sort());
    git('switch', '-qc', 'squashed', 'main~1');
    git('merge', '-q', '--squash', 'draft');
    commit();
    expect(shown(root).sort()).toEqual([...all].sort());
    comment(root);
    expect(new Set(numbersOf(root)).size).toBe(all.length + 1);
  });

  it('in a copy of the folder, or once it was moved: another file, counting on', () => {
    const root = paper();
    const first = comment(root);
    const copy = path.join(tempDir(), 'copy');
    fs.cpSync(root, copy, { recursive: true });
    const inCopy = comment(copy);
    const here = comment(root);
    expect(codeOf(inCopy)).not.toBe(codeOf(first));
    expect(codeOf(here)).toBe(codeOf(first));
    const moved = path.join(tempDir(), 'moved');
    fs.renameSync(root, moved);
    const after = comment(moved);
    expect(codeOf(after)).not.toBe(codeOf(first));
    expect([first, here, after].map(idNumberOf)).toEqual([1, 2, 3]);
    expect(codeOf(comment(moved))).toBe(codeOf(after));
  });

  it('with an older copy of the whole palimtex folder put back: another file, counting on', () => {
    const root = paper();
    const first = comment(root);
    const older = path.join(tempDir(), 'palimtex');
    fs.cpSync(path.join(root, 'palimtex'), older, { recursive: true });
    const later = [comment(root), comment(root)];
    fs.rmSync(path.join(root, 'palimtex'), { recursive: true });
    fs.cpSync(older, path.join(root, 'palimtex'), { recursive: true });
    const after = comment(root);
    expect(codeOf(after)).not.toBe(codeOf(first));
    expect(idNumberOf(after)).toBe(4);
    expect(codeOf(later[0]!)).toBe(codeOf(first));
  });

  it('one copy of the note is enough; without any it is another file', () => {
    const root = paper();
    const first = comment(root);
    const own = path.join(process.env[MACHINE_DIR_ENV]!, 'writers');
    const damage = [
      () => fs.rmSync(own, { recursive: true }),
      () => fs.rmSync(state(root), { recursive: true }),
      () => fs.readdirSync(own).forEach((name) => fs.writeFileSync(path.join(own, name), '{"sch')),
    ];
    for (const [index, spoil] of damage.entries()) {
      spoil();
      const next = comment(root);
      expect([codeOf(next), idNumberOf(next)]).toEqual([codeOf(first), index + 2]);
    }
    fs.rmSync(own, { recursive: true });
    fs.rmSync(state(root), { recursive: true });
    const alone = comment(root);
    expect(codeOf(alone)).not.toBe(codeOf(first));
    // Its files say whose they are: a number of hers is still one thing.
    expect(numbersOf(root)).toEqual([1, 2, 3, 4, 5]);
  });

  it('in a second clone, and in a git worktree: another file, counting on over all of its own', () => {
    const root = paper();
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, env: gitEnv, encoding: 'utf8' });
    comment(root);
    comment(root);
    // A co-author's, who counts for themselves.
    const desk = process.env[MACHINE_DIR_ENV];
    process.env[MACHINE_DIR_ENV] = tempDir();
    for (let n = 0; n < 5; n += 1) comment(root);
    process.env[MACHINE_DIR_ENV] = desk;
    git('init', '-qb', 'main');
    git('config', 'user.email', 'ann@example.org');
    git('config', 'user.name', 'Ann');
    git('add', '-A');
    git('commit', '-qm', 'Two of hers');
    const clone = path.join(tempDir(), 'clone');
    git('clone', '-q', root, clone);
    const worktree = path.join(tempDir(), 'worktree');
    git('worktree', 'add', '-q', worktree);
    for (const other of [clone, worktree]) {
      expect([comment(other), comment(other)].map(idNumberOf)).toEqual([3, 4]);
      const numbers = [...projectState(readEvents(other).events).comments.keys()];
      expect(new Set(numbers).size).toBe(9);
    }
    expect(files(clone)).toHaveLength(3);
  });

  it('nothing in the paper says where its folder is on this computer', () => {
    const root = paper();
    const first = comment(root);
    const names = [os.homedir(), root, path.dirname(root)];
    const all = (dir: string): string[] =>
      fs
        .readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .map((name) => path.join(dir, name))
        .filter((file) => fs.statSync(file).isFile());
    const notes = all(state(root)).filter((file) => path.basename(file).startsWith('writer.'));
    expect(notes).toHaveLength(1);
    for (const file of all(path.join(root, 'palimtex'))) {
      const text = `${file.slice(root.length)} ${fs.readFileSync(file, 'utf8')}`;
      expect(names.filter((name) => text.includes(name))).toEqual([]);
    }
    // A note from before that was so is gone on with, and does not keep the path.
    const own = path.join(process.env[MACHINE_DIR_ENV]!, 'writers');
    for (const file of [...notes, ...all(own)]) {
      const note = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(file, JSON.stringify({ ...note, folder: root }));
    }
    expect(codeOf(comment(root))).toBe(codeOf(first));
    for (const file of [...notes, ...all(own)])
      expect(fs.readFileSync(file, 'utf8')).not.toContain(root);
  });

  it('stopped at any point of a write: no number twice, and what was written is its own', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(undefined, 'before the entry' as const, 'after it' as const), {
          minLength: 2,
          maxLength: 8,
        }),
        (steps) => {
          const root = paper();
          const ids = steps.flatMap((stopped) => comment(root, { stopped }) || []);
          ids.push(comment(root));
          expect(ids.map(idNumberOf)).toEqual(ids.map((_id, index) => index + 1));
          expect(files(root)).toHaveLength(1);
          expect(shown(root).sort()).toEqual([...ids].sort());
        },
      ),
      { numRuns: 25 },
    );
  });

  it('a clock that was ahead: up to ten minutes the same file, else another, counting on', () => {
    const root = paper();
    const first = comment(root);
    comment(root, { clock: 9 });
    expect(codeOf(comment(root))).toBe(codeOf(first));
    comment(root, { clock: 365 * 24 * 60 });
    const after = comment(root, { clock: 1 });
    expect(codeOf(after)).not.toBe(codeOf(first));
    expect(idNumberOf(after)).toBe(5);
    expect(codeOf(comment(root, { clock: 2 }))).toBe(codeOf(after));
  });

  it('a program that cannot reach this computer’s folder goes on with the file it started', () => {
    const root = paper();
    const outside = comment(root);
    // A file stands where the folder would be.
    process.env[MACHINE_DIR_ENV] = path.join(root, 'main.tex', 'no folder');
    const inside = [comment(root), comment(root), comment(root)];
    expect(new Set(inside.map(codeOf)).size).toBe(1);
    expect(codeOf(inside[0]!)).not.toBe(codeOf(outside));
    // In a synced folder another computer without one has a note of its own: it knows the folder,
    // which can be at the same place there, by another number.
    const [note] = fs.readdirSync(state(root)).filter((name) => name.startsWith('writer.here-'));
    const elsewhere = path.join(tempDir(), 'there');
    fs.cpSync(root, elsewhere, { recursive: true });
    const there = path.join(state(elsewhere), note!);
    fs.writeFileSync(there, fs.readFileSync(there, 'utf8').replaceAll(root, elsewhere));
    expect(codeOf(comment(elsewhere))).not.toBe(codeOf(inside[0]!));
    expect(fs.readdirSync(state(elsewhere)).filter((name) => name.includes('here-'))).toHaveLength(
      2,
    );
    on('one computer');
    expect(codeOf(comment(root))).toBe(codeOf(outside));
  });

  it('a program that may read that folder and not write in it writes the same file', () => {
    const root = paper();
    const first = comment(root);
    const own = path.join(process.env[MACHINE_DIR_ENV]!, 'writers');
    fs.chmodSync(own, 0o500);
    let inside: string[];
    try {
      inside = [comment(root), comment(root)];
    } finally {
      fs.chmodSync(own, 0o700);
    }
    const after = comment(root);
    expect([first, ...inside, after].map(idNumberOf)).toEqual([1, 2, 3, 4]);
    expect(files(root)).toHaveLength(1);
  });

  it('no code looks like the start of a hash, which numbers given twice by 0.1 are read with', () => {
    const root = paper();
    for (let n = 0; n < 2000; n += 1) {
      expect(historyWriter(root, [], []).code).toMatch(/[^0-9a-f]/);
    }
  });

  it('a new paper in the place of an earlier one starts from the beginning', () => {
    const root = paper();
    comment(root);
    comment(root);
    fs.rmSync(path.join(root, 'palimtex'), { recursive: true });
    initProject(root);
    expect(idNumberOf(comment(root))).toBe(1);
  });

  it('remembers what the person was told', () => {
    const root = paper();
    comment(root);
    expect(wasTold(root, 'brought back')).toBeUndefined();
    noteTold(root, 'brought back', '8');
    comment(root);
    fs.rmSync(state(root), { recursive: true });
    expect(wasTold(root, 'brought back')).toBe('8');
  });

  it('a file begins with whose it is, and each entry says what its writer had read', () => {
    const root = paper();
    comment(root);
    on('another computer');
    comment(root);
    on('one computer');
    comment(root);
    comment(root);
    const { files: read, events } = readEvents(root);
    const [mine, theirs] = [events[1]!, events[3]!].map(({ streamId }) =>
      read.find(({ name }) => name === `users/${streamId}.jsonl`)!,
    );
    expect(mine!.entries.map(({ type, step }) => [type, step])).toEqual([
      ['writer.started', 1],
      ['comment.created', 2],
      ['comment.created', 5],
      ['comment.created', 6],
    ]);
    expect(theirs!.entries.map(({ step }) => step)).toEqual([3, 4]);
    const mark = (entries: PalimtexEvent[], count: number) =>
      `${count}:${entries[count - 1]!.hash.slice(0, 12)}`;
    expect(theirs!.entries[0]!.seen).toEqual({ [mine!.name]: mark(mine!.entries, 2) });
    // Only what it had not said before.
    expect(mine!.entries.map(({ seen }) => seen)).toEqual([
      undefined,
      undefined,
      { [theirs!.name]: mark(theirs!.entries, 2) },
      undefined,
    ]);
    const [a, b] = [mine!, theirs!].map(({ entries }) => entries[0]!.payload.computer);
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(b).not.toBe(a);
    expect(verifyChain(readEvents(root))).toEqual({ ok: true });
  });

  it('comments and suggestions are counted together, after the numbers of an older paper', () => {
    const root = paper();
    const ids = (kinds: IdKind[]) => {
      let given: string[] = [];
      transact(root, ann, (state) => {
        given = kinds.map((kind) => nextId(state, kind));
        return given.map((id, index) =>
          kinds[index] === 'comment'
            ? { type: 'comment.created', payload: { comment: { commentId: id } } }
            : { type: 'revision.proposed', payload: { revision: { revisionId: id } } },
        );
      });
      return given.map(idNumberOf);
    };
    expect(ids(['comment', 'revision', 'comment'])).toEqual([1, 2, 3]);
    asMadeBy01(root, 'per-user');
    const files01 = files(root).map((name) => path.join(users(root), name));
    const before = files01.map((file) => fs.readFileSync(file, 'utf8'));
    // 0.1 counted each by itself: C001, C002 and REV-001.
    expect(ids(['revision', 'comment'])).toEqual([3, 4]);
    // Nothing is added to an older file, and nothing in it is changed.
    expect(files01.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(before);
    // Nor is a readable copy kept beside this version's file, as 0.1 did for each of its own.
    expect(files(root).filter((name) => name.endsWith('.diff.md'))).toEqual(
      files01.map((file) => path.basename(file)).filter((name) => name.endsWith('.diff.md')),
    );
    // 0.1 reads all of it.
    expect(readAs01(root).map(({ hash }) => hash)).toHaveLength(6);
  });

  it('its own file cut short is made whole again; an older one is left as it is', () => {
    const root = paper();
    comment(root);
    asMadeBy01(root, 'single');
    const shared = path.join(root, 'palimtex', 'history', 'events.jsonl');
    fs.appendFileSync(shared, '{"half');
    const old = fs.readFileSync(shared, 'utf8');
    const first = comment(root);
    fs.appendFileSync(ownFile(root), '{"half');
    fs.utimesSync(ownFile(root), new Date(0), new Date(0));
    const second = comment(root);
    expect(codeOf(second)).toBe(codeOf(first));
    expect(fs.readFileSync(ownFile(root), 'utf8')).not.toContain('{"half');
    expect(fs.readFileSync(shared, 'utf8')).toBe(old);
    expect(shown(root)).toHaveLength(3);
  });

  it('several people, each on a computer with a wrong clock: all is there, in one order for all', () => {
    const step = fc.record({
      who: fc.constantFrom('one computer', 'another computer', 'a third'),
      clock: fc.integer({ min: -700, max: 700 }),
      what: fc.constantFrom('comment', 'reply', 'resolve', 'reopen'),
      which: fc.nat(50),
    });
    fc.assert(
      fc.property(fc.array(step, { minLength: 3, maxLength: 25 }), (steps) => {
        const root = paper();
        const status = new Map<string, string>();
        const replies = new Map<string, number>();
        for (const { who, clock, what, which } of steps) {
          on(who);
          const id = [...status.keys()][which % Math.max(1, status.size)];
          if (what === 'comment' || !id) {
            status.set(comment(root, { clock }), 'open');
            continue;
          }
          vi.setSystemTime(START + clock * MINUTE);
          if (what === 'reply') {
            const reply = { replyId: `REP-${which}`, body: what };
            transact(root, ann, () => [
              { type: 'comment.replied', payload: { commentId: id, reply } },
            ]);
            replies.set(id, (replies.get(id) ?? 0) + 1);
          } else if (what === 'resolve') {
            const payload = { commentId: id, status: 'resolved' };
            transact(root, ann, () => [{ type: 'comment.status_changed', payload }]);
            status.set(id, 'resolved');
          } else {
            transact(root, ann, () => [{ type: 'comment.reopened', payload: { commentId: id } }]);
            status.set(id, 'reopened');
          }
        }
        const log = readEvents(root);
        // Everybody had read all there was, so the last word is the last one written.
        const { comments } = projectState(log.events);
        expect(new Map([...comments].map(([id, each]) => [id, each.status]))).toEqual(status);
        for (const [id, count] of replies) expect(comments.get(id)!.replies).toHaveLength(count);
        expect(verifyChain(log)).toEqual({ ok: true });
        for (const { entries } of log.files) {
          const times = entries.map(({ at }) => at);
          expect([...times].sort()).toEqual(times);
        }
        fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
      }),
      { numRuns: 40, seed: 41 },
    );
  });
});
