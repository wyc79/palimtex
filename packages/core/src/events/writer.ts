import { randomInt } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { renameWithWindowsRetrySync, temporaryName } from '../util/atomic-file.js';
import { sha256 } from '../util/hash.js';
import {
  computerName,
  computerNumber,
  fileAboutFolder,
  realFolder,
} from '../util/this-computer.js';
import type { DecisionChoice } from './decision-choices.js';
import { type IdKind, idKindOf, idNamePartOf, idNumberOf } from './ids.js';
import type { HistoryFile, PalimtexEvent } from './index.js';
import { given } from './twice.js';

/**
 * Which history file this computer writes in a project's folder. A file has one writer, so git has
 * nothing to join in it by hand and a synced folder makes no second copies of it: a computer goes
 * on with a file only from where it left it itself, and in the folder where it left it. After a
 * branch switch, in a folder that was copied or moved, with an older copy put back, or where its
 * note is gone, it starts another file; back on the branch, it goes on with the earlier one.
 *
 * What it left is in a note, kept twice: in this computer's own folder, which no copy of the
 * project and no backup of it brings back, and in `palimtex/state/`, for a program that may not
 * write there. The note is written after the entry. Entries after the one it names are this
 * computer's too, from a program that was stopped in between.
 */

/** The last entry this computer wrote to a file. */
interface LeftFile {
  /** `k7qm`: the file is `users/w-k7qm.jsonl`. */
  code: string;
  /** How many entries it had then; none for a file that was about to be started. */
  entries: number;
  hash: string;
}

/** The highest number given of each kind of thing. */
export type NumbersGiven = Partial<Record<IdKind, number>>;

interface WriterNote {
  schemaVersion: number;
  /** The folder it is about (`folderMark`). */
  folder: string;
  /** The last used first. */
  files: LeftFile[];
  numbers: NumbersGiven;
  /** What the person was told once, and when. */
  told?: Record<string, string>;
  /** What the person here is called in this paper only, as another computer has their name. */
  name?: string;
  /** The last choice seen here of whether agents may decide (`decision-choices.ts`). */
  decisions?: SeenChoice;
}

export interface SeenChoice extends DecisionChoice {
  /** The paper it is of, by its settings: another one can be in this folder since. */
  projectId?: string;
}

export interface HistoryWriter {
  code: string;
  /** The code's file is not there yet. */
  isNew: boolean;
  /** This computer's earlier codes in this paper, the last used first. */
  earlier: string[];
  /** What it goes on counting from; a kind it gave no number of is not there. */
  numbers: NumbersGiven;
}

const SCHEMA = 1;
/** A clock further behind a file's last entry than this was wrong then, or is now. */
const MAY_BE_BEHIND_MS = 10 * 60_000;
/** Letters and digits that are not taken for one another, and make no words. */
const CODE_SIGNS = 'bcdfghjkmnpqrstvwxyz23456789';
const CODE_LENGTH = 4;

export const streamOfCode = (code: string): string => `w-${code}`;
const fileOfCode = (code: string): string => `users/${streamOfCode(code)}.jsonl`;

/** The code in a stream's name; undefined for a file of a version before 0.2. */
export const codeOfStream = (streamId: string | undefined): string | undefined =>
  /^w-([a-z0-9]+)$/.exec(streamId ?? '')?.[1];

/**
 * What stands for the computer in the name of the note where its number cannot be had, as in a
 * sandbox: how the system knows the two folders. Another computer in a synced folder, whose path
 * can be the same, knows them by other numbers, so the two have a note each.
 */
function folderName(root: string): string {
  const known = [root, path.join(root, 'palimtex')].map(
    (dir) => fs.statSync(dir, { bigint: true, throwIfNoEntry: false })?.ino ?? '',
  );
  return `here-${sha256(known.join(' ')).slice(0, 12)}`;
}

/** Where the note is kept, the computer's own folder first; not there for one without a number. */
function notePaths(root: string): string[] {
  const computer = computerName();
  const state = path.join(path.resolve(root), 'palimtex', 'state');
  return computer
    ? [fileAboutFolder(root, 'writers', '.json'), path.join(state, `writer.${computer}.json`)]
    : [path.join(state, `writer.${folderName(path.resolve(root))}.json`)];
}

/**
 * What stands for the paper's folder in a note: a synced folder shares `palimtex/state/`, and the
 * path itself names this computer's user, which its number keeps from being guessed. The same for
 * the same folder on the same computer only.
 */
const folderMark = (root: string): string =>
  sha256(`${computerNumber() ?? ''} ${realFolder(root)}`).slice(0, 24);

/** Whether a note is about this folder, not one that this is a copy of or was moved from. */
const isOfFolder =
  (root: string) =>
  ({ folder }: WriterNote): boolean =>
    // The path itself stood there before anything was released.
    folder === folderMark(root) || folder === realFolder(root);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isLeftFile = (value: unknown): value is LeftFile =>
  isRecord(value) &&
  codeOfStream(`w-${String(value.code)}`) === value.code &&
  typeof value.entries === 'number' &&
  typeof value.hash === 'string';

/** Every copy of the note that can be read. */
function readNotes(root: string): WriterNote[] {
  return notePaths(root).flatMap((file) => {
    try {
      const note = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      const isWhole =
        isRecord(note) &&
        note.schemaVersion === SCHEMA &&
        typeof note.folder === 'string' &&
        Array.isArray(note.files) &&
        note.files.every(isLeftFile) &&
        isRecord(note.numbers);
      return isWhole ? [note as unknown as WriterNote] : [];
    } catch {
      return [];
    }
  });
}

/** Written whole or not at all; not forced to disk: an older one only knows of fewer entries. */
function writeNote(file: string, note: WriterNote): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = temporaryName(file);
    fs.writeFileSync(temporary, `${JSON.stringify(note, null, 1)}\n`);
    renameWithWindowsRetrySync(temporary, file);
  } catch {
    // Not in a sandbox; the other copy is enough.
  }
}

/** The files this computer has written in this folder, by its notes: the last used first. */
function filesLeft(notes: readonly WriterNote[]): LeftFile[][] {
  const byCode = new Map<string, LeftFile[]>();
  for (const { files } of notes) {
    for (const file of files) byCode.set(file.code, [...(byCode.get(file.code) ?? []), file]);
  }
  return [...byCode.values()];
}

/** The codes of the files this computer has written here. */
export const ownCodes = (root: string): string[] =>
  filesLeft(readNotes(root)).map(([file]) => file!.code);

/** The names of this computer's files here, before the history is read: to be made whole first. */
export const ownHistoryFiles = (root: string): string[] => ownCodes(root).map(fileOfCode);

/** Whether a file holds what was left there. */
const isAsLeft = (left: readonly LeftFile[], entries: readonly PalimtexEvent[]): boolean =>
  left.every(({ entries: count, hash }) => count === 0 || entries[count - 1]?.hash === hash);

/** Whether a file can be gone on with: it holds what was left there, and time went on since. */
function goesOn(left: readonly LeftFile[], entries: readonly PalimtexEvent[], now: number) {
  const last = entries.at(-1);
  return isAsLeft(left, entries) && (!last || now >= Date.parse(last.at) - MAY_BE_BEHIND_MS);
}

/**
 * The file this computer writes to now, and what it counts on from. `files` and `events`: the
 * history as it was read. The caller holds the history's lock.
 */
export function historyWriter(
  root: string,
  files: readonly HistoryFile[],
  events: readonly PalimtexEvent[],
  now = Date.now(),
): HistoryWriter {
  // Without any entry it is a new paper, whatever was in this folder before.
  const notes = events.length > 0 ? readNotes(root) : [];
  const entriesOf = (code: string) =>
    files.find(({ name }) => name === fileOfCode(code))?.entries ?? [];

  const numbers: NumbersGiven = {};
  const count = (kind: IdKind, number: number) => {
    if (number > (numbers[kind] ?? 0)) numbers[kind] = number;
  };
  const left = filesLeft(notes);
  for (const note of notes) {
    for (const [kind, number] of Object.entries(note.numbers)) count(kind as IdKind, number);
  }
  // Also what a program wrote that was stopped before it noted it, and what no note here knows of:
  // files that say they are this computer's, as in a second clone of the paper.
  const own = new Set(left.map(([file]) => file!.code));
  const computer = computerName();
  for (const { entries } of files) {
    const [first] = entries;
    const code = codeOfStream(first?.streamId);
    if (code && computer && first?.payload.computer === computer) own.add(code);
  }
  for (const code of own) {
    for (const event of entriesOf(code)) {
      for (const id of given(event)) {
        const kind = idKindOf(id);
        if (kind && idNamePartOf(id) === code) count(kind, idNumberOf(id));
      }
    }
  }

  const here = filesLeft(notes.filter(isOfFolder(root)));
  const codes = left.map(([file]) => file!.code);
  const mine = here.find((file) => goesOn(file, entriesOf(file[0]!.code), now))?.[0]!.code;
  const code = mine ?? newCode(files, events, codes);
  return {
    code,
    isNew: entriesOf(code).length === 0,
    earlier: codes.filter((each) => each !== code),
    numbers,
  };
}

/** Of the signs a hash is written with alone, as the codes of numbers given twice are. */
const isLikeHash = (code: string): boolean => /^[0-9a-f]+$/.test(code);

/**
 * A code nobody could take for a name or another code in this paper: at random, or from a text
 * (`from`), the same for the same one.
 */
export function newCode(
  files: readonly HistoryFile[],
  events: readonly PalimtexEvent[],
  mine: ReadonlyArray<string | undefined> = [],
  from?: string,
): string {
  const used = new Set<string | undefined>(mine);
  for (const { entries } of files) used.add(codeOfStream(entries[0]?.streamId));
  for (const event of events) for (const id of given(event)) used.add(idNamePartOf(id));
  for (let attempt = 0; ; attempt += 1) {
    const drawn = from === undefined ? undefined : sha256(`${attempt} ${from}`);
    const signs = Array.from({ length: CODE_LENGTH }, (_sign, at) => {
      const number = drawn ? Number.parseInt(drawn.slice(at * 4, at * 4 + 4), 16) : undefined;
      return CODE_SIGNS[
        number === undefined ? randomInt(CODE_SIGNS.length) : number % CODE_SIGNS.length
      ];
    });
    const code = signs.join('');
    if (!isLikeHash(code) && !used.has(code)) return code;
  }
}

/**
 * Note what this computer has written: `entries`, the file's. Before a new file's first entry too
 * (without any), so that one written by a program that is stopped right after is known to be its
 * own. Never throws.
 */
export function noteWritten(
  root: string,
  { code, earlier }: Pick<HistoryWriter, 'code' | 'earlier'>,
  entries: readonly PalimtexEvent[],
  numbers: NumbersGiven,
): void {
  changeNote(root, (note) => {
    const known = new Map(note.files.map((file) => [file.code, file]));
    const files = [code, ...earlier].flatMap((each) => known.get(each) ?? []);
    note.files = [
      { code, entries: entries.length, hash: entries.at(-1)?.hash ?? '' },
      ...files.filter((file) => file.code !== code),
    ];
    for (const [kind, number] of Object.entries(numbers) as Array<[IdKind, number]>) {
      note.numbers[kind] = Math.max(number, note.numbers[kind] ?? 0);
    }
  });
}

/** What the person was told once in this paper, by what it is about. */
export const wasTold = (root: string, about: string): string | undefined =>
  readNotes(root)
    .map((note) => note.told?.[about])
    .find((told) => told !== undefined);

export function noteTold(root: string, about: string, what: string): void {
  changeNote(root, (note) => {
    note.told = { ...note.told, [about]: what };
  });
}

/** The name chosen for this paper only; undefined where the computer's own is used. */
export const nameOnlyHere = (root: string): string | undefined =>
  readNotes(root)
    .map((note) => note.name)
    .find((name) => typeof name === 'string');

export function noteNameOnlyHere(root: string, name: string | undefined): void {
  changeNote(root, (note) => {
    if (name === undefined) delete note.name;
    else note.name = name;
  });
}

/** What every readable copy knows goes into both. */
function changeNote(root: string, change: (note: WriterNote) => void): void {
  const notes = readNotes(root).filter(isOfFolder(root));
  const note: WriterNote = {
    ...{ schemaVersion: SCHEMA, folder: folderMark(root), files: [], numbers: {} },
  };
  // The later of two on a file is the one that is further on.
  for (const left of filesLeft(notes)) {
    note.files.push(left.reduce((a, b) => (b.entries > a.entries ? b : a)));
  }
  for (const { numbers, told, name, decisions } of notes) {
    for (const [kind, number] of Object.entries(numbers) as Array<[IdKind, number]>) {
      note.numbers[kind] = Math.max(number, note.numbers[kind] ?? 0);
    }
    if (told) note.told = { ...told, ...note.told };
    if (name) note.name ??= name;
    if (decisions) note.decisions ??= decisions;
  }
  change(note);
  for (const file of notePaths(root)) writeNote(file, note);
}

/**
 * This computer's files in this folder that are not as far on as it left them: an older copy came
 * back, or they are another git branch's.
 */
export function ownFilesNotAsLeft(root: string, files: readonly HistoryFile[]): string[] {
  return filesLeft(readNotes(root).filter(isOfFolder(root))).flatMap((left) => {
    const name = fileOfCode(left[0]!.code);
    const entries = files.find((file) => file.name === name)?.entries ?? [];
    return isAsLeft(left, entries) ? [] : [name];
  });
}

/** The last choice of whether agents may decide that was seen here, of the paper `projectId`. */
export const choiceSeen = (root: string, projectId?: string): SeenChoice | undefined =>
  readNotes(root)
    .map(({ decisions }) => decisions)
    .find((seen) => seen && (!projectId || !seen.projectId || seen.projectId === projectId));

export function noteChoiceSeen(root: string, seen: SeenChoice): void {
  changeNote(root, (note) => {
    note.decisions = seen;
  });
}
