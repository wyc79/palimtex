import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type PalimtexEvent,
  type ProjectedState,
  knowsEventType,
  projectState,
  readEvents,
} from '../events/index.js';
import { SCHEMA_VERSION } from '../index.js';
import { type PaperNote, readPaperInstructions, readPaperNotes } from '../project/agent-notes.js';
import { type PalimtexConfig, readProjectConfig } from '../project/index.js';
import { errorMessage } from '../util/format.js';
import { toPosix } from '../util/paths.js';
import { filesIn } from './stored.js';

/** Why an inner folder is not merged, in plain words. */
export class NotMerged extends Error {}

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

const historyFiles = (root: string): string[] => {
  const dir = path.join(root, 'palimtex', 'history');
  return ['events.jsonl', ...readDir(path.join(dir, 'users')).map((name) => `users/${name}`)]
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => path.join(dir, ...name.split('/')))
    .filter((file) => fs.existsSync(file));
};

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
export function readHistory(root: string, whose: string): PalimtexEvent[] {
  let read: ReturnType<typeof readEvents>;
  try {
    // Looked at before: a folder that cannot be opened must not pass for an empty history.
    historyFiles(root).forEach((file) => fs.closeSync(fs.openSync(file, 'r')));
    read = readEvents(root);
  } catch (error) {
    throw new NotMerged(`the history of ${whose} cannot be read (${errorMessage(error)})`);
  }
  if (read.truncatedTail) {
    throw new NotMerged(
      `the history of ${whose} ends in the middle of an entry; it may still be arriving, or was cut off`,
    );
  }
  return read.events;
}

/** Entries in the files that reading leaves out (two with one number), which were not shown. */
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
    throw new NotMerged(`${its} is a link to a folder somewhere else`);
  }
  if (ownRepository(outerRoot, innerRoot)) {
    throw new NotMerged(
      `${folder}/ is in a git repository of its own, and its comments belong to that one`,
    );
  }
  const notHere = filesIn(store).find((file) => /^\..+\.icloud$/.test(path.basename(file)));
  if (notHere) {
    throw new NotMerged(`${its}${toPosix(notHere)} is not downloaded to this computer`);
  }

  const events = readHistory(innerRoot, its);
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
    ({ artifacts, buildId }) =>
      !new RegExp(`^palimtex/build/archive/[^/]+/${buildId}/manifest\\.json$`).test(
        artifacts.manifestRelPath,
      ),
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
  return { folder, root: innerRoot, events, state, config, agentNotes, instructions, notes };
}

/** Its entries without the one that set it up, which says nothing about the project around it. */
export const reviewEvents = (inner: Inner) =>
  inner.events.filter((event) => event.type !== 'project.initialized');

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
