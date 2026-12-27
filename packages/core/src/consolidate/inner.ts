import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  LockError,
  type PalimtexEvent,
  type ProjectedState,
  asWritten,
  historyDir,
  knowsEventType,
  projectState,
  readEvents,
} from '../events/index.js';
import { damagedPlaces, lostLines } from '../events/damaged-lines.js';
import { historyFiles } from '../events/history-files.js';
import { computersOf, withNamesAlone } from '../events/names.js';
import { SCHEMA_VERSION } from '../index.js';
import { isStoredUnderItsNumber } from '../pdf/builds.js';
import { type PaperNote, readPaperInstructions, readPaperNotes } from '../project/agent-notes.js';
import { type PalimtexConfig, readProjectConfig } from '../project/index.js';
import { isBackupLikeDir, listProjectRoots } from '../project/roots.js';
import { hasSessionCopy } from '../sessions/index.js';
import { listDailyTextVersions } from '../snapshots/daily.js';
import { errorMessage, listed, localDateKey, plural } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { toPosix } from '../util/paths.js';
import { isCloudPlaceholderError } from '../verify/shadow-tree.js';
import { describeCopy } from './describe.js';
import {
  buildFiles,
  damagedVersions,
  filesIn,
  openingFails,
  unopenedFile,
  unopenedHere,
} from './stored.js';

/** Why an inner folder is not merged, in plain words. */
export class NotMerged extends Error {}

/** One that has its place there: a paper that is somewhere else's, or a copy. */
export class StaysThere extends NotMerged {}

/** A copy of the project, or of another PalimTeX folder in it: merging would double every comment. */
export interface CopyOf {
  /** The folder it is a copy of, project-relative; `.` for the project itself. */
  of: string;
  /** Entries that are only in the copy: somebody went on in it. */
  added: number;
}

export class IsCopy extends StaysThere {
  constructor(
    folder: string,
    readonly copy: CopyOf,
  ) {
    super(`it ${describeCopy(folder, copy)}`);
  }
}

/** What went wrong, as the reason in a sentence that goes on after it. */
export const asReason = (error: unknown): string =>
  error instanceof LockError
    ? 'PalimTeX is writing in one of the two folders right now; try again in a moment'
    : errorMessage(error)
        .replace(/\s*Nothing was changed\.*$/, '')
        .replace(/\.$/, '');

/** What an inner folder holds, for people. */
export interface InnerFolderCounts {
  comments: number;
  suggestions: number;
  /** Suggestions accepted, rejected, replaced or closed. */
  decisions: number;
  rounds: number;
  requests: number;
  checkpoints: number;
  textVersions: number;
  pdfs: number;
  /** Agents' working copies in use. */
  sessions: number;
  notes: number;
}

export const NO_COUNTS: InnerFolderCounts = {
  comments: 0,
  suggestions: 0,
  decisions: 0,
  rounds: 0,
  requests: 0,
  checkpoints: 0,
  textVersions: 0,
  pdfs: 0,
  sessions: 0,
  notes: 0,
};

/** An inner folder as it stands, read whole. */
export interface Inner {
  folder: string;
  root: string;
  events: PalimtexEvent[];
  state: ProjectedState;
  config: PalimtexConfig | undefined;
  agentNotes: PaperNote[];
  instructions: string;
  notes: string[];
}

/** A folder's names, none when there is no such folder; fails when it cannot be read. */
export function readDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** A history read whole, or why it cannot be. */
export function readHistory(outerRoot: string, root: string, whose: string): PalimtexEvent[] {
  let read: ReturnType<typeof readEvents>;
  try {
    // Looked at before: a folder that cannot be opened must not pass for an empty history.
    historyFiles(root).forEach((file) => fs.closeSync(fs.openSync(file, 'r')));
    // What is written from it is the same on whichever computer it is merged.
    read = readEvents(root, { isForAll: true });
  } catch (error) {
    throw new NotMerged(`the history of ${whose} cannot be read (${errorMessage(error)})`);
  }
  if (read.truncatedTail) {
    throw new NotMerged(
      `the history of ${whose} ends in the middle of an entry; it may still be arriving, or was cut off`,
    );
  }
  const lost = lostLines(read.files);
  const damaged = damagedPlaces(lost, historyDir(path.relative(outerRoot, root)));
  if (damaged) {
    throw new NotMerged(
      `the history of ${whose} cannot be read whole, and an entry would be lost: ${damaged} is damaged. Put a whole copy of the file in its place first, from a backup, from Git, or from a co-author’s computer`,
    );
  }
  return read.events;
}

/** Lines of the files that reading leaves out: an entry that is not as it was, beside one that is. */
function entriesNotShown(root: string, shown: number): number {
  const lines = historyFiles(root).flatMap((file) =>
    fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim()),
  );
  return Math.max(0, new Set(lines).size - shown);
}

/** Why the PDFs, notes and history of a folder of its own must stay there. */
function ownRepository(outerRoot: string, innerRoot: string): boolean {
  for (let dir = innerRoot; dir !== outerRoot; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
  }
  return false;
}

export function readInner(outerRoot: string, innerRoot: string): Inner {
  const folder = toPosix(path.relative(outerRoot, innerRoot));
  const store = path.join(innerRoot, 'palimtex');
  const its = `${folder}/palimtex/`;
  if (fs.lstatSync(store).isSymbolicLink()) {
    throw new StaysThere(`${its} is a link to a folder somewhere else`);
  }
  if (ownRepository(outerRoot, innerRoot)) {
    throw new StaysThere(
      `${folder}/ is in a git repository of its own, and its comments belong to that one`,
    );
  }
  const notHere = filesIn(store).find((file) => /^\..+\.icloud$/.test(path.basename(file)));
  if (notHere) {
    throw new NotMerged(`${its}${toPosix(notHere)} is not downloaded to this computer`);
  }

  const read = readHistory(outerRoot, innerRoot, its);
  const events = read.map(withNamesAlone(computersOf(read)));
  const unknown = events.find(
    (event) => event.schemaVersion > SCHEMA_VERSION || !knowsEventType(event.type),
  );
  if (unknown) {
    throw new NotMerged(
      `${its} has entries this version of PalimTeX does not know (${unknown.type}); update PalimTeX first`,
    );
  }
  let config: PalimtexConfig | undefined;
  try {
    config = readProjectConfig(innerRoot);
  } catch (error) {
    throw new NotMerged(
      `the settings in ${its}config.json cannot be read (${errorMessage(error)})`,
    );
  }
  let agentNotes: PaperNote[];
  let instructions: string;
  try {
    agentNotes = readPaperNotes(innerRoot);
    instructions = readPaperInstructions(innerRoot);
  } catch (error) {
    throw new NotMerged(`the notes for agents in ${its} cannot be read (${errorMessage(error)})`);
  }

  const state = projectState(events);
  const odd = [...state.pdfBuilds.values()].find(
    (build) =>
      !/^palimtex\/build\/archive\/[^/]+\/[^/]+\/manifest\.json$/.test(
        build.artifacts.manifestRelPath,
      ) || !isStoredUnderItsNumber(build),
  );
  if (odd) {
    throw new NotMerged(`the PDF ${odd.buildId} is kept in a place PalimTeX does not know`);
  }

  const notes: string[] = [];
  const hidden = entriesNotShown(innerRoot, events.length);
  if (hidden > 0) {
    notes.push(
      `${hidden === 1 ? 'An entry' : `${hidden} entries`} of its history had the number of another one and could not be seen before either; the folder put aside still has ${hidden === 1 ? 'it' : 'them'}.`,
    );
  }
  if (fs.existsSync(path.join(store, 'state', 'tx-journal.json'))) {
    notes.push(
      `An accept in ${folder}/ was cut off before it finished. Check that the text says what you accepted; the files from before it are in the folder put aside, under state/tx-backups/.`,
    );
  }
  for (const session of state.sessions.values()) {
    if (session.status !== 'active' || hasSessionCopy(innerRoot, session)) continue;
    notes.push(
      `The agent session “${session.name}” is open, but its working copy is not on this computer. Its record comes over; it cannot be gone on with here, only discarded.`,
    );
  }
  return { folder, root: innerRoot, events, state, config, agentNotes, instructions, notes };
}

/** The entries that say something of a paper: not the one that sets it up, nor whose a file is. */
const ofPaper = (events: readonly PalimtexEvent[]) =>
  events.filter(({ type }) => type !== 'project.initialized' && !type.startsWith('writer.'));

/** What a history shares with another one it is a copy of: how many entries it has besides. */
function copied(events: readonly PalimtexEvent[], others: ReadonlySet<string>): number | undefined {
  const mine = ofPaper(events);
  const added = mine.filter((event) => !others.has(event.hash)).length;
  return added < mine.length ? added : undefined;
}

/** Refuses a copy of the project kept inside it, and one of a folder that was merged into it. */
export function refuseCopy(outerEvents: readonly PalimtexEvent[], inner: Inner): void {
  const own = new Set<string>();
  const merged = new Map<string, Set<string>>();
  for (const { origin, hash } of outerEvents) {
    if (!origin) own.add(hash);
    // The same folder again: its merge was interrupted, or it went on.
    else if (origin.folder !== inner.folder) {
      merged.set(origin.folder, (merged.get(origin.folder) ?? new Set()).add(origin.hash));
    }
  }
  for (const [of, hashes] of [['.', own] as const, ...merged]) {
    const added = copied(inner.events, hashes);
    if (added !== undefined) throw new IsCopy(inner.folder, { of, added });
  }
}

/** A name that says so of a copy: `a backup`, `paper (copy)`, beside those builds leave out. */
const isCalledCopy = (folder: string): boolean =>
  isBackupLikeDir(folder) || /(^|[^a-z])(backups?|bak|copy|copies)([^a-z]|$)/i.test(folder);

/** The project's documents, as far as it has any by now. */
function documentsOf(outerRoot: string): string[] {
  try {
    return listProjectRoots(outerRoot).map((root) => root.path);
  } catch {
    return [];
  }
}

/**
 * Which inner folders are copies of another one, by folder: the one with the most entries is the
 * paper, the others are its copies (one that cannot be read is told why when its turn comes). Of
 * several with as many, one that is not called a copy or a backup, then one that a document of the
 * project is in, then the first by its path.
 */
export function copiesAmong(outerRoot: string, innerRoots: readonly string[]): Map<string, CopyOf> {
  const copies = new Map<string, CopyOf>();
  if (innerRoots.length < 2) return copies;
  const documents = documentsOf(outerRoot);
  const papers = innerRoots
    .map((root) => {
      let events: PalimtexEvent[] = [];
      let unread = 0;
      try {
        const log = readEvents(root, { isForAll: true });
        events = asWritten(log);
        // Damaged, it has no fewer than its copy: that one is not merged in its place.
        unread = lostLines(log.files).reduce((sum, { damaged = [] }) => sum + damaged.length, 0);
      } catch {
        // Said when it is read to be merged.
      }
      const folder = toPosix(path.relative(outerRoot, root));
      return {
        ...{ folder, events, count: ofPaper(events).length + unread },
        isCalledCopy: isCalledCopy(folder),
        hasDocument: documents.some((document) => document.startsWith(`${folder}/`)),
      };
    })
    .sort(
      (a, b) =>
        b.count - a.count ||
        Number(a.isCalledCopy) - Number(b.isCalledCopy) ||
        Number(b.hasDocument) - Number(a.hasDocument) ||
        (a.folder < b.folder ? -1 : 1),
    );
  const found: Array<{ folder: string; hashes: Set<string> }> = [];
  for (const { folder, events } of papers) {
    const hashes = new Set(ofPaper(events).map((event) => event.hash));
    const paper = found.find((other) => copied(events, other.hashes) !== undefined);
    if (paper) copies.set(folder, { of: paper.folder, added: copied(events, paper.hashes)! });
    else found.push({ folder, hashes });
  }
  return copies;
}

/**
 * Looks at every file the merge needs. One that is there and cannot be opened now stops it: it
 * would be left out unnoticed. What is damaged comes over as it is, and is said (returned, a line
 * each).
 */
export function checkFiles(outerRoot: string, inner: Inner): string[] {
  const its = `${inner.folder}/palimtex/`;
  const unopened = unopenedFile(path.join(inner.root, 'palimtex'));
  if (unopened) throw new NotMerged(`${its}${unopened.file} ${cannotOpen(unopened.error)}`);
  const kept = [...inner.state.pdfBuilds.values()].filter(
    (build) => build.artifactLifecycle === 'retained',
  );
  const damagedPdfs = kept.filter((build) => {
    const pdf = buildFiles(inner.root, build)?.pdf;
    const error = pdf && openingFails(pdf);
    if (error) {
      const file = toPosix(path.relative(outerRoot, pdf));
      throw new NotMerged(`${file} ${cannotOpen(error)}`);
    }
    return !pdf || sha256(fs.readFileSync(pdf)) !== build.pdfSha256;
  });
  const here = unopenedHere(inner.root, outerRoot);
  if (here) {
    const file = toPosix(path.relative(outerRoot, here));
    throw new NotMerged(`${file} of this project ${cannotOpen(openingFails(here))}`);
  }

  const notes: string[] = [];
  const damaged = damagedVersions(inner.root, outerRoot);
  if (damaged.size > 0) {
    const names = [...damaged].map(([snapshotId, files]) => {
      const name = versionName(inner, snapshotId);
      return files.length > 0 ? `${name} (${listed(files)})` : name;
    });
    notes.push(
      `Damaged before, and still so: ${listed(names)}. ${damaged.size === 1 ? 'It cannot' : 'They cannot'} be opened whole; what is left of ${damaged.size === 1 ? 'it' : 'them'} comes over, and the folder put aside keeps the damaged files.`,
    );
  }
  if (damagedPdfs.length > 0) {
    notes.push(
      `${plural(damagedPdfs.length, 'PDF')} ${damagedPdfs.length === 1 ? 'was' : 'were'} gone or damaged before, and ${damagedPdfs.length === 1 ? 'is' : 'are'} listed here as before: ${listed(damagedPdfs.map((build) => `the one of ${localDateKey(new Date(build.publishedAt))}`))}.`,
    );
  }
  return notes;
}

function cannotOpen(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (isCloudPlaceholderError(error)) return 'is not downloaded to this computer';
  // Folders are looked through: only a link to one is opened as a file.
  if (code === 'EISDIR') return 'is a link to a folder somewhere else';
  if (code === 'EACCES' || code === 'EPERM') return 'cannot be opened: there is no permission to';
  return `cannot be opened now (${errorMessage(error)})`;
}

/** What a stored version is known by. */
function versionName(inner: Inner, snapshotId: string): string {
  const day = listDailyTextVersions(inner.root).find((item) => item.snapshotId === snapshotId);
  if (day) return `the text version of ${day.date}`;
  const checkpoint = [...inner.state.checkpoints.values()].find((item) =>
    item.documents.some((document) => document.snapshotId === snapshotId),
  );
  if (checkpoint) return `the checkpoint “${checkpoint.name}”`;
  const build = [...inner.state.pdfBuilds.values()].find(
    (item) => item.sourceSnapshotId === snapshotId,
  );
  if (build) return `the text of the PDF of ${localDateKey(new Date(build.publishedAt))}`;
  return 'a stored version that nothing names';
}

/** Its entries without the one that set it up, which says nothing about the project around it. */
export const reviewEvents = (inner: Inner) => ofPaper(inner.events);

export function countInner(inner: Inner, days: number): InnerFolderCounts {
  const { state } = inner;
  const count = <T>(items: Map<string, T>, wanted: (item: T) => boolean) =>
    [...items.values()].filter(wanted).length;
  return {
    comments: count(state.comments, (comment) => comment.status !== 'deleted'),
    suggestions: state.revisions.size,
    decisions: count(state.revisions, (revision) => revision.decision !== undefined),
    rounds: state.rounds.size,
    requests: state.agentRequests.size,
    checkpoints: count(state.checkpoints, (checkpoint) => !checkpoint.deletedAt),
    textVersions: days,
    pdfs: count(state.pdfBuilds, (build) => build.artifactLifecycle === 'retained'),
    sessions: count(state.sessions, (session) => session.status === 'active'),
    notes: inner.agentNotes.length + (inner.instructions ? 1 : 0),
  };
}

export const openSessions = (inner: Inner) =>
  [...inner.state.sessions.values()].filter((session) => session.status === 'active');
