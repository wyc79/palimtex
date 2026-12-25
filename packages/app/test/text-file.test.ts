/**
 * A text file saved on a real disk: whole for every other program at any moment, with all but its
 * text as it was, and as it was when the save fails.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTextFile, writeTextFile } from '../src/host/vscode/text-file.js';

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
const save = async (text = NEXT, target = file) =>
  writeTextFile(target, text, (await readTextFile(target))!);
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
    const seen = (await readTextFile(file))!;
    const { writeFile } = fs.promises;
    // While the new text is on its way.
    vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (...args) => {
      await writeFile(...args);
      fs.writeFileSync(file, 'Theirs.\n');
    });
    expect(await writeTextFile(file, NEXT, seen)).toBeUndefined();
    expect(onDisk()).toBe('Theirs.\n');
    // Changed before, gone, and made anew where none was.
    expect(await writeTextFile(file, NEXT, seen)).toBeUndefined();
    expect(await writeTextFile(file, NEXT, undefined)).toBeUndefined();
    expect(onDisk()).toBe('Theirs.\n');
    isAlone();
    fs.rmSync(file);
    expect((await writeTextFile(file, NEXT, undefined))?.raw).toBe(NEXT);
    expect(onDisk()).toBe(NEXT);
    isAlone();
  });
});
