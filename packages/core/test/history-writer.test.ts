import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MACHINE_DIR_ENV, initProject, projectState, readEvents } from '@palimtex/core';
import { formatId, idNamePartOf, idNumberOf } from '../src/events/ids.js';
import {
  historyWriter,
  noteTold,
  noteWritten,
  ownHistoryFiles,
  streamOfCode,
  wasTold,
} from '../src/events/writer.js';
import { MINUTE, START, entryAfter, person } from './support/history.js';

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

/** Writes one comment as this computer, by its clock; `stopped`: the program ends right there. */
function comment(
  root: string,
  { clock = 0, stopped }: { clock?: number; stopped?: 'before the entry' | 'after it' } = {},
): string {
  const now = START + clock * MINUTE;
  const log = readEvents(root);
  const writer = historyWriter(root, log.files, log.events, now);
  if (writer.isNew) noteWritten(root, writer, [], writer.numbers);
  if (stopped === 'before the entry') return '';
  const number = (writer.numbers.comment ?? 0) + 1;
  const commentId = formatId('comment', number, writer.code);
  const streamId = streamOfCode(writer.code);
  const before = log.files.find(({ name }) => name === `users/${streamId}.jsonl`)?.entries ?? [];
  const event = entryAfter(before.at(-1), streamId, {
    type: 'comment.created',
    at: new Date(now).toISOString(),
    payload: { comment: { commentId, body: commentId, author: ann, status: 'open' } },
  });
  fs.mkdirSync(users(root), { recursive: true });
  fs.appendFileSync(path.join(users(root), `${streamId}.jsonl`), `${JSON.stringify(event)}\n`);
  if (stopped !== 'after it') noteWritten(root, writer, [...before, event], { comment: number });
  return commentId;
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
    expect(shown(root)).toHaveLength(5);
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
});
