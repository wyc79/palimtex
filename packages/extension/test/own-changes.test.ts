/**
 * KF-D195: which changes of an open file are the person's own doing in this window: Document View
 * is told of the others by their number (`changesByOthers`).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { ChangesByOthers, asOwnDoing } from '../src/own-changes.js';

describe('KF-D195 whose doing a change of an open file is', () => {
  let dir: string;
  let file: string;
  let changes: ChangesByOthers;
  /** What the editor holds, and whether that is not saved yet. */
  let shown: { text: string; isDirty: boolean };
  const START = 'One cup.\n\nTwo pots.\n';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-own-'));
    file = path.join(dir, 'kettle.tex');
    fs.writeFileSync(file, START);
    shown = { text: START, isDirty: false };
    const document = {
      uri: { fsPath: file },
      get isDirty() {
        return shown.isDirty;
      },
      getText: () => shown.text,
    };
    changes = new ChangesByOthers(document as unknown as vscode.TextDocument);
  });
  afterEach(() => {
    changes.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (words: string, now: string) =>
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(words, now));
  /** The editor reads the file, which has changed. */
  const reads = () => {
    shown = { text: fs.readFileSync(file, 'utf8'), isDirty: false };
    changes.heard();
    return changes.count;
  };
  const types = (text: string, isDirty = true) => {
    shown = { text, isDirty };
    changes.heard();
    return changes.count;
  };
  const accept = (words: string, now: string) => asOwnDoing(dir, () => write(words, now));

  it('an accept here is the person’s, also several read at once; the same words from outside are not', () => {
    accept('One', 'A');
    expect(reads()).toBe(0);
    accept('cup', 'mug');
    accept('Two', 'Three');
    expect(reads()).toBe(0);
    write('Three', 'Four');
    expect(reads()).toBe(1);
    // Undone in the file by a co-author, and made again: theirs both times.
    write('A mug', 'One cup');
    expect(reads()).toBe(2);
    write('One cup', 'A mug');
    expect(reads()).toBe(3);
  });

  it('with a change from outside in the same text, it is one from outside', () => {
    write('pots', 'pans');
    accept('One', 'A');
    expect(reads()).toBe(1);
    accept('A', 'One');
    write('pans', 'pots');
    expect(reads()).toBe(2);
    // And the next one is the person's again.
    accept('One', 'A');
    expect(reads()).toBe(2);
  });

  it('what is typed in this window is the person’s, also typed back to what was saved', () => {
    expect(types('One cup or more.')).toBe(0);
    expect(types(START, false)).toBe(0);
    types('One cup or more.');
    fs.writeFileSync(file, shown.text);
    expect(types(shown.text, false)).toBe(0);
    // The text from before that save is somebody else's by now.
    fs.writeFileSync(file, START);
    expect(reads()).toBe(1);
  });

  it('also typed back to what was saved while more was being typed, as saving by itself does', () => {
    types('One cup or more.');
    fs.writeFileSync(file, shown.text);
    shown = { text: 'One cup or more. Or less.', isDirty: true };
    changes.wasSaved();
    expect(types('One cup or more.', false)).toBe(0);
  });

  it('unsaved words given up for what another program wrote: that is from outside', () => {
    types('One cup or more.');
    write('Two', 'Three');
    expect(reads()).toBe(1);
  });

  it('an accept whose comment fails after it, or that ends later, counts; one that failed does not', async () => {
    expect(() =>
      asOwnDoing(dir, () => {
        write('One', 'A');
        throw new Error('The comment was not written.');
      }),
    ).toThrow('not written');
    expect(reads()).toBe(0);
    await asOwnDoing(dir, async () => {
      await Promise.resolve();
      write('cup', 'mug');
    });
    expect(reads()).toBe(0);
    expect(() =>
      asOwnDoing(dir, () => {
        throw new Error('Nothing was accepted.');
      }),
    ).toThrow('Nothing');
    write('Two', 'Three');
    expect(reads()).toBe(1);
  });

  it('whatever its line ends and byte-order mark, which an editor may even out', () => {
    fs.writeFileSync(file, '\uFEFFOne cup.\r\n\r\nTwo pots.\n');
    accept('One', 'A');
    shown = { text: 'A cup.\r\n\r\nTwo pots.\r\n', isDirty: false };
    changes.heard();
    expect(changes.count).toBe(0);
  });

  it('files of another paper, and views that are closed, are left alone', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-other-'));
    asOwnDoing(other, () => write('One', 'A'));
    fs.rmSync(other, { recursive: true, force: true });
    expect(reads()).toBe(1);
  });
});
