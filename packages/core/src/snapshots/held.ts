import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { lostLines, nameOfLine } from '../events/damaged-lines.js';
import type { EventActor, HistoryFile } from '../events/index.js';
import { renameWithWindowsRetrySync, writeFileAtomicSync } from '../util/atomic-file.js';
import {
  type FileSteps,
  type UnreadFile,
  answerLooks,
  lstatLook,
  readDirIfThereLook,
  readDirLook,
  readTextLook,
  runFileSteps,
  tryLooks,
} from '../util/file-steps.js';
import { fromProjectRel, isContained, resolveInsideRoot, toPosix } from '../util/paths.js';
import { computerName } from '../util/this-computer.js';

/**
 * The holding folder, `palimtex/held/`: what a cleanup removes is set aside here, and deleted for
 * good about a month later (`../pdf/give-back.ts` decides what comes back, and when a thing goes).
 * Git does not carry it; a synced folder does.
 *
 * Each time things are set aside they go into a folder of their own, a bundle, at the path they
 * had in the project, by renaming: `held/<UTC day>-<random>/palimtex/snapshots/SRC-…`. So a thing
 * is found by where it lies, also when the bundle's list (`list.json`) is lost.
 */
export const HELD_DIR = 'palimtex/held';

/** `version`: a version's folder; `day`: a day's record; `file`: a stored file. */
export type HeldWhat = 'pdf' | 'version' | 'day' | 'file';

/**
 * Why it went: past what the rules keep, nothing names it any more, removed by name, or after a
 * person said to go by what is here.
 */
export type HeldWhy = 'rules' | 'unused' | 'asked' | 'as_it_is';

export interface HeldThing {
  what: HeldWhat;
  /** The folder or file, where it was: project-relative. */
  path: string;
  /** Its size on disk. */
  bytes: number;
  why: HeldWhy;
}

/** What a bundle's list says; written once, before anything is moved. */
export interface HeldList {
  schemaVersion: number;
  at: string;
  by: { kind: EventActor['kind']; name: string };
  /** On which computer that was (`computerName`; before, only its first eight signs). */
  computer?: string;
  things: HeldThing[];
}

/** One thing that lies in a bundle. */
export interface HeldCopy {
  what: HeldWhat;
  path: string;
  /** Where it lies now (absolute). */
  file: string;
  bundle: HeldBundle;
  /** What the list says of it, when there is one. */
  listed?: HeldThing;
}

export interface HeldBundle {
  name: string;
  dir: string;
  /** When its things were set aside: as its list says, else the day in its name. */
  at: string;
  /** Undefined when it is not there (yet), or damaged. */
  list?: HeldList;
}

export interface Held {
  /** The latest first. */
  bundles: HeldBundle[];
  /** What lies in the bundles, by its place in the project; of several copies the latest first. */
  copies: Map<string, HeldCopy[]>;
  /** What of the holding folder could not be looked at. */
  unread: UnreadFile[];
}

const SCHEMA = 1;
const BUNDLE = /^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/;
const LIST = 'list.json';
const SAID = 'said';

const PLACES: ReadonlyArray<[HeldWhat, RegExp]> = [
  ['version', /^palimtex\/snapshots\/SRC-[a-f0-9]{64}$/],
  ['day', /^palimtex\/snapshots\/daily\/[^/]+\/[^/]+\.json$/],
  ['file', /^palimtex\/snapshots\/blobs\/[a-f0-9]{64}(\.gz)?$/],
  ['pdf', /^palimtex\/build\/archive\/\d{4}-\d{2}-\d{2}\/BLD-(?:[a-z0-9]+-)?\d+$/i],
  // Where versions before 2026-12-08 kept a build's PDF, apart from its other files.
  ['pdf', /(^|\/)archive\/[^/]+\/[^/]+\.pdf$/i],
];

/** Whether a path leads down into the folder it is in, and nowhere else. */
const leadsDown = (relPath: string): boolean =>
  !path.isAbsolute(relPath) &&
  toPosix(relPath)
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..');

/**
 * What a thing is, by its place in the project; undefined for a folder on the way to one, and for
 * a path that is not a place in it.
 */
export const heldWhat = (relPath: string): HeldWhat | undefined =>
  leadsDown(relPath) ? PLACES.find(([, place]) => place.test(relPath))?.[0] : undefined;

export const heldDir = (root: string): string => fromProjectRel(path.resolve(root), HELD_DIR);

export const versionPath = (snapshotId: string): string => `palimtex/snapshots/${snapshotId}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/**
 * A bundle's list, when it is one PalimTeX can have written: a folder that came from somebody else
 * can hold any other, and by it things are moved and deleted. Each thing has a place that is known.
 */
function parseList(text: string): HeldList | undefined {
  try {
    const list = JSON.parse(text) as HeldList;
    const isList =
      list.schemaVersion === SCHEMA &&
      Number.isFinite(Date.parse(list.at)) &&
      isRecord(list.by) &&
      Array.isArray(list.things) &&
      list.things.every(
        (thing) => isRecord(thing) && typeof thing.path === 'string' && heldWhat(thing.path),
      );
    return isList ? list : undefined;
  } catch {
    return undefined;
  }
}

export const NOTHING_HELD: Held = { bundles: [], copies: new Map(), unread: [] };

/** Everything the holding folder has, as file steps. Nothing is opened but the lists. */
export function* heldSteps(root: string): FileSteps<Held> {
  const dir = heldDir(root);
  const [top] = yield* answerLooks([readDirIfThereLook(dir)]);
  if ('error' in top!) return { ...NOTHING_HELD, unread: [{ file: dir, error: top.error }] };
  const names = top!.value
    .filter((entry) => entry.isDirectory() && BUNDLE.test(entry.name))
    .map((entry) => entry.name);
  if (names.length === 0) return NOTHING_HELD;

  const unread: UnreadFile[] = [];
  const lists = yield* answerLooks(names.map((name) => readTextLook(path.join(dir, name, LIST))));
  const bundles = names
    .map((name, index): HeldBundle => {
      const answer = lists[index]!;
      const list = 'value' in answer ? parseList(answer.value) : undefined;
      const at = list?.at ?? `${name.slice(0, 10)}T00:00:00.000Z`;
      return { name, dir: path.join(dir, name), at, ...(list ? { list } : {}) };
    })
    .sort((a, b) => b.at.localeCompare(a.at) || b.name.localeCompare(a.name));

  const listedIn = new Map(
    bundles.map(({ name, list }) => [
      name,
      new Map(list?.things.map((thing) => [thing.path, thing]) ?? []),
    ]),
  );
  const copies = new Map<string, HeldCopy[]>();
  /** Folders to look in, by their place in the project: what a list names lies in these. */
  let next = bundles.flatMap((bundle) => {
    const folders = bundle.list?.things.map((thing) => path.posix.dirname(thing.path)) ?? [''];
    return [...new Set(folders)].map((folder) => ({ bundle, folder }));
  });
  while (next.length > 0) {
    const looked = next;
    next = [];
    const answers = yield* answerLooks(
      looked.map(({ bundle, folder }) => readDirIfThereLook(fromProjectRel(bundle.dir, folder))),
    );
    for (const [index, { bundle, folder }] of looked.entries()) {
      const answer = answers[index]!;
      if ('error' in answer) {
        unread.push({ file: fromProjectRel(bundle.dir, folder), error: answer.error });
        continue;
      }
      // A link is no thing of ours, and leads to none.
      for (const entry of answer.value.filter((item) => !item.isSymbolicLink())) {
        const relPath = folder ? `${folder}/${entry.name}` : entry.name;
        const what = heldWhat(relPath);
        if (what) {
          const listed = listedIn.get(bundle.name)!.get(relPath);
          const file = path.join(fromProjectRel(bundle.dir, folder), entry.name);
          const copy = { what, path: relPath, file, bundle, ...(listed ? { listed } : {}) };
          copies.set(relPath, [...(copies.get(relPath) ?? []), copy]);
        } else if (entry.isDirectory() && !bundle.list) next.push({ bundle, folder: relPath });
      }
    }
  }
  // Without a list a bundle is looked through folder by folder, so its copies were found last.
  const order = new Map(bundles.map((bundle, index) => [bundle, index]));
  for (const found of copies.values()) {
    found.sort((a, b) => order.get(a.bundle)! - order.get(b.bundle)!);
  }
  return { bundles, copies, unread };
}

export const readHeld = (root: string): Held => runFileSteps(heldSteps(root));

/** The names of the bundles, also of those of which only the list is left: one look. */
export function bundleNames(root: string): string[] {
  try {
    return fs.readdirSync(heldDir(root)).filter((name) => BUNDLE.test(name));
  } catch {
    return [];
  }
}

/** The bundles whose list names a thing that is not (yet) among their files, and not elsewhere. */
export const isOnItsWay = ({ bundles, copies }: Held, relPath: string): boolean =>
  !copies.has(relPath) &&
  bundles.some(({ list }) => list?.things.some((thing) => thing.path === relPath));

/** The size on disk of a file, or of everything in a folder; 0 for one that is not there. */
export const sizeOnDisk = (file: string): number => runFileSteps(sizesOnDisk([file]))[0]!;

const inHeld = (root: string, ...names: string[]) => path.join(heldDir(root), ...names);

/** The holding folder, which git does not carry. Fails when it leads out of the project. */
function makeHeldDir(root: string): void {
  const dir = heldDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const palimtex = fs.realpathSync(path.dirname(dir));
  if (!isContained(palimtex, fs.realpathSync(dir))) {
    throw new Error(`Managed storage root escapes the project: ${dir}`);
  }
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
}

const newName = (at: string) => `${at.slice(0, 10)}-${randomUUID().slice(0, 8)}`;

/**
 * Make a bundle for `things`: its list is on disk before the first of them is moved
 * ({@link setAside}). Throws when it cannot be written; then nothing is set aside.
 */
export function newBundle(
  root: string,
  things: readonly HeldThing[],
  by: EventActor,
  at: string,
): HeldBundle {
  makeHeldDir(root);
  const name = newName(at);
  const dir = inHeld(root, name);
  const computer = computerName();
  const list: HeldList = {
    schemaVersion: SCHEMA,
    at,
    by: { kind: by.kind, name: by.name },
    ...(computer ? { computer } : {}),
    things: [...things],
  };
  try {
    writeFileAtomicSync(path.join(dir, LIST), `${JSON.stringify(list)}\n`);
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return { name, dir, at, list };
}

/** Move a thing out of the project into the bundle, whole. Throws when it cannot be moved. */
export function setAside(root: string, bundle: HeldBundle, relPath: string): void {
  const target = fromProjectRel(bundle.dir, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  renameWithWindowsRetrySync(fromProjectRel(path.resolve(root), relPath), target);
}

/** Put a thing back that was just set aside: another part of it could not be. */
export const takeBack = (root: string, bundle: HeldBundle, relPath: string): void =>
  renameWithWindowsRetrySync(
    fromProjectRel(bundle.dir, relPath),
    fromProjectRel(path.resolve(root), relPath),
  );

/**
 * Whether a bundle, or a file in one, lies in the holding folder itself, and not where a link leads.
 */
function liesInHeld(root: string, bundle: HeldBundle, file = bundle.dir): boolean {
  try {
    const dir = fs.realpathSync(bundle.dir);
    const palimtex = fs.realpathSync(path.dirname(heldDir(root)));
    const folder = file === bundle.dir ? dir : fs.realpathSync(path.dirname(file));
    return (
      isContained(fs.realpathSync(root), palimtex) &&
      isContained(palimtex, dir) &&
      isContained(dir, folder)
    );
  } catch {
    return false;
  }
}

/** The place of a thing. Fails where a link leads out of palimtex/, or an older PDF's project. */
function placeOf(root: string, relPath: string): string {
  const [, inPalimtex] = /^palimtex\/(.*)$/.exec(relPath) ?? [];
  return inPalimtex === undefined
    ? resolveInsideRoot(root, relPath, () => new Error(LEADS_OUT))
    : resolveInsideRoot(path.join(root, 'palimtex'), inPalimtex, () => new Error(LEADS_OUT));
}

const LEADS_OUT = 'a link leads out of the folder it belongs in';

/**
 * Move a held thing back to its place. What is there already stays: of a folder that is there only
 * what it lacks comes back. `over`: the file there is an older copy. False when nothing was moved.
 * Fails where a link leads elsewhere, on either side.
 */
export function putInPlace(root: string, copy: HeldCopy, { over = false } = {}): boolean {
  if (!liesInHeld(root, copy.bundle, copy.file)) throw new Error(LEADS_OUT);
  const target = placeOf(root, copy.path);
  const there = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!there || (over && there.isFile())) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    renameWithWindowsRetrySync(copy.file, target);
    return true;
  }
  if (!there.isDirectory() || !fs.statSync(copy.file).isDirectory()) return false;
  const lacking = fs.readdirSync(copy.file).filter((name) => {
    return !fs.lstatSync(path.join(target, name), { throwIfNoEntry: false });
  });
  for (const name of lacking) {
    renameWithWindowsRetrySync(path.join(copy.file, name), path.join(target, name));
  }
  if (fs.readdirSync(copy.file).length === 0) fs.rmdirSync(copy.file);
  return lacking.length > 0;
}

/** The sizes on disk of files and of everything in folders, without blocking the caller's thread. */
export function* sizesOnDisk(files: readonly string[]): FileSteps<number[]> {
  const sizes = files.map(() => 0);
  let next = files.map((file, of) => ({ file, of }));
  while (next.length > 0) {
    const looked = next;
    next = [];
    const stats = yield* tryLooks(looked.map(({ file }) => lstatLook(file)));
    const folders = looked.filter((_item, index) => stats[index]?.isDirectory());
    for (const [index, { of }] of looked.entries()) {
      if (stats[index]?.isFile()) sizes[of]! += stats[index].size;
    }
    const entries = yield* tryLooks(folders.map(({ file }) => readDirLook(file)));
    for (const [index, { file, of }] of folders.entries()) {
      next.push(...(entries[index] ?? []).map(({ name }) => ({ file: path.join(file, name), of })));
    }
  }
  return sizes;
}

/**
 * Delete things for good: PDFs and versions first, then the stored files they had. The list of a
 * bundle goes last, with whatever else is in its folder, once none of its things is left; so a
 * deletion that was stopped is gone on with by the next look; it stops after each of them. Nothing
 * is deleted where a link in the holding folder leads; the link goes with its bundle.
 */
export function* deleteForGood(
  root: string,
  copies: readonly HeldCopy[],
  bundles: readonly HeldBundle[],
): Generator<undefined, void> {
  const last: HeldWhat[] = ['day', 'file'];
  const inOrder = [...copies].sort((a, b) => last.indexOf(a.what) - last.indexOf(b.what));
  for (const { bundle, file } of inOrder) {
    if (liesInHeld(root, bundle, file)) fs.rmSync(file, { recursive: true, force: true });
    yield;
  }
  for (const bundle of bundles.filter((item) => liesInHeld(root, item))) {
    for (const name of fs.readdirSync(bundle.dir).filter((item) => item !== LIST)) {
      fs.rmSync(path.join(bundle.dir, name), { recursive: true, force: true });
    }
    fs.rmSync(bundle.dir, { recursive: true, force: true });
    yield;
  }
}

/** What a person said about the holding folder, or about a gap in the paper's records. */
export type Said = { schemaVersion: number; at: string; by: { kind: string; name: string } } & (
  | { said: 'empty'; bundles: string[]; pdfs: number; versions: number; bytes: number }
  | { said: 'as_it_is'; gaps: string[] }
);

type NewSaid<T = Said> = T extends Said ? Omit<T, 'schemaVersion' | 'at' | 'by'> : never;

/** Write down what a person said, with their name and the time: a file for each time. */
export function noteSaid(root: string, by: EventActor, what: NewSaid): void {
  makeHeldDir(root);
  const at = new Date().toISOString();
  const said = { schemaVersion: SCHEMA, at, by: { kind: by.kind, name: by.name }, ...what };
  writeFileAtomicSync(inHeld(root, SAID, `${newName(at)}.json`), `${JSON.stringify(said)}\n`);
}

/** All that was said, as far as it can be read: what cannot is as if it had not been said. */
export function* saidSteps(root: string): FileSteps<Said[]> {
  const dir = inHeld(path.resolve(root), SAID);
  const [names] = yield* answerLooks([readDirIfThereLook(dir)]);
  if ('error' in names!) return [];
  const files = names!.value.filter(({ name }) => name.endsWith('.json'));
  const texts = yield* answerLooks(files.map(({ name }) => readTextLook(path.join(dir, name))));
  return texts.flatMap((answer) => {
    if ('error' in answer) return [];
    try {
      const said = JSON.parse(answer.value) as Said;
      return said.schemaVersion === SCHEMA ? [said] : [];
    } catch {
      return [];
    }
  });
}

/**
 * Whether what a line of the history held is missing, and no person has said to go by what is here:
 * then nothing is removed only because the rest of the history has no use for it. `files`: of the
 * history as it was read.
 */
export function hasOpenHole(root: string, files: readonly HistoryFile[]): boolean {
  const lost = lostLines(files).flatMap(({ name, damaged = [] }) =>
    damaged.map((line) => nameOfLine(name, line)),
  );
  if (lost.length === 0) return false;
  const settled = new Set(
    runFileSteps(saidSteps(root)).flatMap((it) => (it.said === 'as_it_is' ? it.gaps : [])),
  );
  return lost.some((line) => !settled.has(line));
}
