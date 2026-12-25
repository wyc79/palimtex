import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type EventDraft,
  LockError,
  type PalimtexEvent,
  type ProjectedState,
  idKindOf,
  knowsEventType,
  projectState,
  readEvents,
  resolveHistoryMode,
  transact,
  withEventLock,
} from '../events/index.js';
import { SCHEMA_VERSION } from '../index.js';
import { readPdfBuildPointer, writePointer } from '../pdf/archive.js';
import { type PdfBuildRecord, newestStreamBuild } from '../pdf/builds.js';
import {
  type PaperNote,
  readPaperInstructions,
  readPaperNotes,
  takeInPaperInstructions,
  takeInPaperNotes,
} from '../project/agent-notes.js';
import {
  type PalimtexConfig,
  discoverRootTex,
  ensureProjectIdentity,
  findNestedPalimtexDirs,
  initProject,
  isPalimtexRootDir,
  readProjectConfig,
} from '../project/index.js';
import { MERGED_FOLDERS_DIR } from '../project/layout.js';
import { scanRootCandidates } from '../project/roots.js';
import { computeProposalFingerprint } from '../revisions/index.js';
import {
  carrySession,
  discardSessionCopy,
  sessionCarried,
  tempStagingDir,
} from '../sessions/index.js';
import { countDayFiles, listDailyTextVersions } from '../snapshots/daily.js';
import { SNAPSHOTS_LOCK } from '../snapshots/index.js';
import { renameWithWindowsRetrySync, writeFileAtomicSync } from '../util/atomic-file.js';
import { canonicalJson } from '../util/canonical-json.js';
import { errorMessage, localDateKey, plural } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { fromProjectRel, toPosix } from '../util/paths.js';
import { type RemapContext, Renumbering, idsNamedIn, remapEvents, remapRecord } from './remap.js';
import { mergeSettings } from './settings.js';
import {
  type FileCarrier,
  buildCarried,
  carryDays,
  carryLatestOutput,
  carryNotesBackups,
  carryPictures,
  carryVersions,
  daysFromOuter,
  filesIn,
  placeBuild,
  prepareBuild,
  versionsNotCarried,
} from './stored.js';

/**
 * Merging a PalimTeX folder further down in a project into the project's own (KF: none; found
 * 2026-12-25). Nothing is lost by it:
 *
 * - Its history joins as one new file (`history/users/merged-….jsonl`), its entries with who wrote
 *   them and when. Until that file is there nothing is merged; what was copied before is taken away
 *   again when something fails.
 * - A number the outer project uses already is replaced by a new one wherever it is named.
 * - Stored versions, PDFs, staged pictures and open sessions are copied and compared.
 * - Then everything is read back from the outer folder. Only when it is all there is the inner
 *   folder put aside in `palimtex/merged-folders/`, whole; it is never deleted.
 *
 * Stopped at any point, both folders can be used, and the next merge goes on from there.
 */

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

export interface NumberChange {
  was: string;
  now: string;
}

/** What merging one inner folder would do, or why it cannot be merged. */
export interface InnerFolderPlan {
  /** Its folder, project-relative (POSIX); the PalimTeX folder is `<folder>/palimtex/`. */
  folder: string;
  counts: InnerFolderCounts;
  /** Things that get a new number, as this project uses theirs. */
  numbers: NumberChange[];
  /** What changes in this project's settings, a line each. */
  settings: string[];
  /** Where the old folder is put, project-relative. */
  setAside: string;
  /** What the person should know, a line each. */
  notes: string[];
  /** Why it cannot be merged now; nothing else is meaningful then. */
  refused?: string;
}

export interface MergedInnerFolder extends Omit<InnerFolderPlan, 'refused'> {
  /**
   * Its records are in this project, but not everything could be finished (both folders are kept,
   * and merging again goes on): why.
   */
  unfinished?: string;
}

export interface ConsolidateResult {
  rootDir: string;
  /** The folders merged (project-relative). */
  consolidatedDirs: string[];
  importedEvents: number;
  merged: MergedInnerFolder[];
  refused: Array<{ folder: string; reason: string }>;
}

export interface ConsolidateOptions {
  /** Who asked for it. */
  actor?: EventActor;
  /** Told after each step and each file put in place (tests stop a merge there). */
  onStep?: (step: string) => void;
}

/** Why an inner folder is not merged, in plain words. */
class NotMerged extends Error {}

const MERGER: EventActor = { kind: 'system', name: 'palimtex-consolidate' };
const NO_COUNTS: InnerFolderCounts = {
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

const slugOf = (folder: string) => folder.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');

/** An inner folder as it stands, read whole. */
interface Inner {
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
function readDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** A history read whole, or why it cannot be. */
function readHistory(root: string, whose: string): PalimtexEvent[] {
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

function readInner(outerRoot: string, innerRoot: string): Inner {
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

function countInner(inner: Inner, days: number): InnerFolderCounts {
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

/** What earlier merges of this folder brought (one that was interrupted, or the folder went on). */
interface Earlier {
  numbers: Map<string, string>;
  groups: Map<string, string>;
  hashes: Set<string>;
  setAside?: string;
}

function earlierMerges(outer: readonly PalimtexEvent[], inner: Inner): Earlier {
  const mine = new Set(inner.events.map((event) => event.hash));
  const earlier: Earlier = { numbers: new Map(), groups: new Map(), hashes: new Set() };
  for (const record of outer) {
    if (record.type !== 'project.consolidated' || record.payload.folder !== inner.folder) continue;
    if (record.origin) continue;
    const hashes = outer
      .filter((event) => event.streamId === record.streamId && event.origin)
      .map((event) => event.origin!.hash);
    // Another project that was in the same folder once is none of this one's.
    const same = hashes.some((hash) => mine.has(hash)) || (mine.size === 0 && hashes.length === 0);
    if (!same) continue;
    hashes.forEach((hash) => earlier.hashes.add(hash));
    const { numbers, groups } = record.payload as Record<string, Record<string, string>>;
    for (const [was, now] of Object.entries(numbers ?? {})) earlier.numbers.set(was, now);
    for (const [was, now] of Object.entries(groups ?? {})) earlier.groups.set(was, now);
    earlier.setAside = String(record.payload.setAside);
  }
  return earlier;
}

/** Where the old folder is put: a place of its own, named after it and the day. */
function placeAside(outerRoot: string, folder: string): string {
  const name = `${MERGED_FOLDERS_DIR}/${slugOf(folder)}-${localDateKey(new Date())}`;
  let place = name;
  for (let n = 2; isTaken(outerRoot, place); n += 1) place = `${name}-${n}`;
  return place;
}

/** Whether an old folder is there already (not only what an interrupted merge said of one). */
const isTaken = (outerRoot: string, setAside: string) =>
  fs.existsSync(path.join(fromProjectRel(outerRoot, setAside), 'palimtex'));

/** The entries to add and the numbers they were given, worked out on the outer project's state. */
interface Draft {
  ctx: RemapContext;
  drafts: EventDraft[];
  fresh: PalimtexEvent[];
}

function draftMerge(
  outerRoot: string,
  outerEvents: readonly PalimtexEvent[],
  outerState: ProjectedState,
  inner: Inner,
  input: {
    earlier: Earlier;
    setAside: string;
    projectId: string;
    stagedNames: Map<string, string>;
  },
): Draft {
  const { earlier } = input;
  const fresh = inner.events.filter(
    // How the inner folder was set up says nothing about this project.
    (event) => event.type !== 'project.initialized' && !earlier.hashes.has(event.hash),
  );
  const taken = new Set<string>();
  for (const event of outerEvents) idsNamedIn(event.payload, taken);
  const archive = path.join(outerRoot, 'palimtex', 'build', 'archive');
  for (const day of readDir(archive).filter((name) => /^\d{4}-/.test(name))) {
    // A PDF that is there though no entry says so (another git branch's).
    for (const name of readDir(path.join(archive, day))) if (idKindOf(name)) taken.add(name);
  }
  const innerIds = new Set<string>();
  for (const event of inner.events) idsNamedIn(event.payload, innerIds);

  const ctx: RemapContext = {
    folder: inner.folder,
    innerRoot: inner.root,
    outerRoot,
    outerProjectId: input.projectId,
    setAside: input.setAside,
    numbers: new Renumbering(outerState, {
      folder: inner.folder,
      taken,
      inner: innerIds,
      known: earlier.numbers,
      knownGroups: earlier.groups,
      perPerson: true,
    }),
    stagedNames: input.stagedNames,
    manifestOf: (buildId) => inner.state.pdfBuilds.get(buildId)?.artifacts.manifestRelPath,
    sessionDir: (sessionId) => tempStagingDir(outerRoot, sessionId),
  };
  const drafts = remapEvents(ctx, fresh);

  // The Proposed PDF of the suggestions waiting there is still the one of those suggestions.
  const waiting = [...inner.state.revisions.values()];
  const was = computeProposalFingerprint(waiting);
  const now = computeProposalFingerprint(waiting.map((rev) => remapRecord(ctx, rev, MERGER)));
  if (was && now) {
    ctx.proposal = { was, now };
    for (const { payload } of drafts) {
      const build = payload.build as PdfBuildRecord | undefined;
      if (build?.proposalFingerprint === was) build.proposalFingerprint = now;
    }
  }
  return { ctx, drafts, fresh };
}

const byKindAndNumber = (a: NumberChange, b: NumberChange) =>
  a.was.localeCompare(b.was, 'en', { numeric: true });

/** The numbers people use that changed (places in the text have numbers nobody sees). */
function changedNumbers(numbers: Iterable<[string, string]>): NumberChange[] {
  return [...numbers]
    .filter(([was, now]) => was !== now && idKindOf(was) !== 'anchor')
    .map(([was, now]) => ({ was, now }))
    .sort(byKindAndNumber);
}

type Things = Pick<
  ProjectedState,
  | 'rounds'
  | 'comments'
  | 'batches'
  | 'revisions'
  | 'sessions'
  | 'pdfBuilds'
  | 'pdfBuildReservations'
  | 'checkpoints'
  | 'agentRequests'
>;
const THINGS: ReadonlyArray<[keyof Things, string]> = [
  ['rounds', 'round'],
  ['comments', 'comment'],
  ['batches', 'group of suggestions'],
  ['revisions', 'suggestion'],
  ['sessions', 'agent session'],
  ['pdfBuilds', 'PDF'],
  ['pdfBuildReservations', 'PDF'],
  ['checkpoints', 'checkpoint'],
  ['agentRequests', 'request to an agent'],
];

const asRecorded = (thing: object | undefined) => {
  const { mergedFrom: _, ...rest } = (thing ?? {}) as { mergedFrom?: unknown };
  return thing && canonicalJson(rest);
};

/**
 * Whether a history holds everything of the inner folder, each thing as it is there but for its
 * number and paths, and everything the outer project had, unchanged. Throws naming what is not.
 */
function checkHistory(
  ctx: RemapContext,
  inner: Inner,
  history: readonly PalimtexEvent[],
  before?: { state: ProjectedState; activeRoundId: string | undefined },
): void {
  const hashes = new Set(inner.events.map((event) => event.hash));
  const mine = history.filter(
    (event) => event.origin?.folder === inner.folder && hashes.has(event.origin.hash),
  );
  const wanted = inner.events.filter((event) => event.type !== 'project.initialized');
  const there = new Set(mine.map((event) => event.origin!.hash));
  if (wanted.some((event) => !there.has(event.hash))) {
    throw new NotMerged('not every entry of its history would be in this project');
  }
  const alone = projectState(mine);
  for (const [key, what] of THINGS) {
    for (const [id, thing] of inner.state[key] as Map<string, object>) {
      const carried = alone[key].get(ctx.numbers.of(id, MERGER));
      if (asRecorded(carried) !== asRecorded(remapRecord(ctx, thing, MERGER))) {
        throw new NotMerged(`the ${what} ${id} would not be the same afterwards`);
      }
    }
  }
  if (!before) return;
  const together = projectState([...history]);
  for (const [key, what] of THINGS) {
    for (const [id, thing] of before.state[key] as Map<string, object>) {
      const { mergedFrom } = thing as { mergedFrom?: { folder: string } };
      if (mergedFrom?.folder === inner.folder) continue;
      if (asRecorded(together[key].get(id)) !== asRecorded(thing)) {
        throw new NotMerged(`the ${what} ${id} of this project would not be the same afterwards`);
      }
    }
    const kept = new Set([...before.state[key].keys(), ...alone[key].keys()]);
    if (kept.size !== together[key].size) {
      throw new NotMerged(`not every ${what} would be in this project`);
    }
  }
  if (together.activeRoundId !== before.activeRoundId) {
    throw new NotMerged('the round in progress would be another one');
  }
}

/** Run `fn` with nothing else writing to either folder. */
function withBothLocked<T>(outerRoot: string, innerRoot: string, fn: () => T): T {
  const locked = (root: string, lockName: string, inside: () => T) => () =>
    withEventLock(root, inside, { lockName, timeoutMs: 10_000 });
  const inner = locked(innerRoot, 'build-publish.lock', () =>
    locked(innerRoot, 'events.lock', locked(innerRoot, SNAPSHOTS_LOCK, fn))(),
  );
  return locked(outerRoot, 'build-publish.lock', locked(outerRoot, SNAPSHOTS_LOCK, inner))();
}

/** What merging the inner PalimTeX folders of a project would do; changes nothing. */
export function planInnerFolders(rootDir: string): InnerFolderPlan[] {
  const outerRoot = path.resolve(rootDir);
  return findNestedPalimtexDirs(outerRoot).map((innerRoot) => planOne(outerRoot, innerRoot));
}

function planOne(outerRoot: string, innerRoot: string): InnerFolderPlan {
  const folder = toPosix(path.relative(outerRoot, innerRoot));
  const plan: InnerFolderPlan = {
    folder,
    counts: NO_COUNTS,
    numbers: [],
    settings: [],
    setAside: placeAside(outerRoot, folder),
    notes: [],
  };
  try {
    const inner = readInner(outerRoot, innerRoot);
    const outerEvents = readHistory(outerRoot, 'this project');
    const earlier = earlierMerges(outerEvents, inner);
    const state = projectState(outerEvents);
    const { ctx } = draftMerge(outerRoot, outerEvents, state, inner, {
      earlier,
      setAside: plan.setAside,
      projectId: '',
      stagedNames: new Map(),
    });
    const days = readDays(ctx);
    const config = readOuterConfig(outerRoot);
    const historyMode = resolveHistoryMode(outerRoot);
    return {
      ...plan,
      counts: countInner(inner, days.length),
      numbers: changedNumbers(ctx.numbers.numbers),
      settings: config
        ? mergeSettings({ ...config, historyMode }, inner.config, folder, outerRoot).changes
        : [],
      notes: inner.notes,
    };
  } catch (error) {
    return { ...plan, refused: errorMessage(error) };
  }
}

function readOuterConfig(outerRoot: string): PalimtexConfig | undefined {
  try {
    return readProjectConfig(outerRoot);
  } catch (error) {
    throw new NotMerged(`this project’s settings cannot be read (${errorMessage(error)})`);
  }
}

function readDays(ctx: RemapContext): ReturnType<typeof daysFromOuter> {
  const days = daysFromOuter(ctx, MERGER);
  const unread = countDayFiles(ctx.innerRoot) - days.length;
  if (unread > 0) {
    throw new NotMerged(
      `${unread === 1 ? 'the record of a day’s text version' : `the records of ${unread} days’ text versions`} in ${ctx.folder}/palimtex/ cannot be read`,
    );
  }
  return days;
}

/** The outer project's own text files a merge changes, to be put back when it does not happen. */
class Untouched {
  private readonly texts: Array<[string, string | undefined]>;
  constructor(files: string[]) {
    this.texts = files.map((file) => [
      file,
      fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined,
    ]);
  }
  putBack(): void {
    for (const [file, text] of this.texts) {
      if (text === undefined) fs.rmSync(file, { force: true });
      else if (fs.readFileSync(file, 'utf8') !== text) writeFileAtomicSync(file, text);
    }
  }
}

function mergeOne(
  outerRoot: string,
  innerRoot: string,
  options: ConsolidateOptions,
): { merged: MergedInnerFolder; importedEvents: number } {
  const step = (name: string) => options.onStep?.(name);
  // Read under the locks: an agent or another window may have written since it was planned.
  const inner = readInner(outerRoot, innerRoot);
  const outerEvents = readHistory(outerRoot, 'this project');
  const earlier = earlierMerges(outerEvents, inner);
  const setAside =
    earlier.setAside && !isTaken(outerRoot, earlier.setAside)
      ? earlier.setAside
      : placeAside(outerRoot, inner.folder);
  const slug = slugOf(inner.folder);
  const waiting = path.join(outerRoot, 'palimtex', 'state', `merging-${slug}`);
  const added: string[] = [];
  const carrier: FileCarrier = { innerRoot, outerRoot, placed: step, added };
  const untouched = new Untouched([path.join(outerRoot, 'palimtex', 'config.json')]);
  const builds = [...inner.state.pdfBuilds.values()];

  let settings: string[] = [];
  let ctx!: RemapContext;
  let importedEvents = 0;
  try {
    fs.rmSync(waiting, { recursive: true, force: true });
    // First what is kept: a cleanup after an interruption goes by the wider rules already.
    const outerConfig = ensureProjectIdentity(outerRoot);
    const merged = mergeSettings(
      { ...outerConfig, historyMode: resolveHistoryMode(outerRoot) },
      inner.config,
      inner.folder,
      outerRoot,
    );
    settings = merged.changes;
    if (canonicalJson(merged.config) !== canonicalJson(outerConfig)) {
      writeFileAtomicSync(
        path.join(outerRoot, 'palimtex', 'config.json'),
        `${JSON.stringify(merged.config, null, 2)}\n`,
      );
    }
    step('settings');
    const draftInput = {
      earlier,
      setAside,
      projectId: outerConfig.projectId!,
      stagedNames: carryPictures(carrier, slug),
    };
    step('pictures');
    carryVersions(carrier);
    step('versions');
    for (const build of builds) prepareBuild(carrier, build, waiting);
    step('PDFs copied');

    const activeRound = (state: ProjectedState, given: RemapContext) =>
      state.activeRoundId ??
      (inner.state.activeRoundId && given.numbers.of(inner.state.activeRoundId, MERGER));
    // Worked out on the history as it is under its lock, where numbers are given.
    transactMerge(outerRoot, inner, options.actor ?? MERGER, (state, events) => {
      const before = projectState(events);
      const draft = draftMerge(outerRoot, events, state, inner, draftInput);
      ctx = draft.ctx;
      importedEvents = draft.fresh.length;
      carryDays(carrier, readDays(ctx));
      step('days');
      if (importedEvents === 0 && earlier.setAside) return { drafts: [], check: () => undefined };
      // Before the entries that name them; a copy no entry names is replaced by the next session.
      for (const session of openSessions(inner)) {
        const to = remapRecord(ctx, session, MERGER);
        if (state.sessions.has(to.sessionId)) continue;
        discardSessionCopy(outerRoot, to);
        carrySession({ root: innerRoot, session }, { root: outerRoot, session: to }, inner.folder);
        step(`session ${to.sessionId}`);
      }
      const activeRoundId = activeRound(before, ctx);
      const record: EventDraft = {
        type: 'project.consolidated',
        payload: {
          folder: inner.folder,
          setAside,
          numbers: Object.fromEntries(ctx.numbers.numbers),
          ...(ctx.numbers.groups.size > 0
            ? { groups: Object.fromEntries(ctx.numbers.groups) }
            : {}),
          activeRoundId: activeRoundId ?? null,
          entries: importedEvents,
        },
      };
      return {
        drafts: [...draft.drafts, record],
        check: (history) => checkHistory(ctx, inner, history, { state: before, activeRoundId }),
      };
    });
  } catch (error) {
    for (const file of added.reverse()) fs.rmSync(file, { recursive: true, force: true });
    fs.rmSync(waiting, { recursive: true, force: true });
    untouched.putBack();
    throw error instanceof NotMerged ? error : new NotMerged(errorMessage(error));
  }

  const merged: MergedInnerFolder = {
    folder: inner.folder,
    counts: countInner(inner, countDayFiles(innerRoot)),
    numbers: changedNumbers(ctx.numbers.numbers),
    settings,
    setAside,
    notes: [...inner.notes],
  };
  try {
    step('history');
    finishMerge(outerRoot, inner, ctx, carrier, waiting, merged, step);
  } catch (error) {
    merged.unfinished = errorMessage(error);
  }
  return { merged, importedEvents };
}

/** Add the entries as one new history file, named after what it brings. */
function transactMerge(
  outerRoot: string,
  inner: Inner,
  actor: EventActor,
  work: (
    state: ProjectedState,
    events: PalimtexEvent[],
  ) => { drafts: EventDraft[]; check: (history: PalimtexEvent[]) => void },
): void {
  // The same folder merged on two computers gives one file, not two that say the same.
  const what = sha256(canonicalJson([inner.folder, inner.events.map((event) => event.hash)]));
  const id = `merged-${slugOf(inner.folder).toLowerCase().slice(0, 40)}-${what.slice(0, 8)}`;
  let check: (history: PalimtexEvent[]) => void = () => undefined;
  transact(
    outerRoot,
    actor,
    (state, events) => {
      const done = work(state, events);
      check = done.check;
      return done.drafts;
    },
    { ownFile: { id, check: (history) => check(history) } },
  );
}

/** Everything after the history: files under their new numbers, reading back, putting aside. */
function finishMerge(
  outerRoot: string,
  inner: Inner,
  ctx: RemapContext,
  carrier: FileCarrier,
  waiting: string,
  merged: MergedInnerFolder,
  step: (name: string) => void,
): void {
  const builds = [...inner.state.pdfBuilds.values()];
  for (const build of builds) placeBuild(carrier, ctx, build, waiting, MERGER);
  fs.rmSync(waiting, { recursive: true, force: true });
  step('PDFs');
  const state = projectState(readEvents(outerRoot).events);
  pointAtNewest(outerRoot, state, new Set(builds.map((b) => ctx.numbers.of(b.buildId, MERGER))));
  const documents = [
    inner.config?.rootTex,
    ...(inner.config?.roots ?? []).map((root) => root.path),
  ];
  carryLatestOutput(
    carrier,
    ctx,
    new Set(documents.filter((doc): doc is string => Boolean(doc))),
    MERGER,
  );
  step('current PDFs');

  for (const session of openSessions(inner)) {
    const to = { root: outerRoot, session: remapRecord(ctx, session, MERGER) };
    if (carrySession({ root: inner.root, session }, to, inner.folder)) {
      merged.notes.push(
        `The agent session “${session.name}” is open: its working copy is now the one of ${to.session.sessionId}. An agent still working in the old one has to go on in the new one.`,
      );
    }
  }

  takeInPaperNotes(outerRoot, inner.agentNotes, inner.folder);
  takeInPaperInstructions(outerRoot, inner.instructions, inner.folder);
  for (const name of carryNotesBackups(carrier)) {
    merged.notes.push(
      `Both folders kept a copy of ${name.slice(13)} from before notes were saved in it: this project’s stays, the other is in the folder put aside.`,
    );
  }
  step('notes');

  readBack(ctx, inner, carrier);
  step('read back');
  putAside(outerRoot, inner, merged.setAside);
  step('put aside');
}

/** Each document's current PDF is its newest, now that those of the inner folder are there. */
function pointAtNewest(root: string, state: ProjectedState, merged: ReadonlySet<string>): void {
  const kept = [...state.pdfBuilds.values()]
    .filter(
      ({ artifactLifecycle, artifacts }) =>
        artifactLifecycle === 'retained' &&
        artifacts.pdfRelPath &&
        fs.existsSync(fromProjectRel(root, artifacts.pdfRelPath)),
    )
    .sort(
      (a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
    );
  for (const stream of state.pdfBuildStreams.values()) {
    const builds = kept.filter((build) => build.streamKey === stream.streamKey);
    const newest = newestStreamBuild(builds);
    if (!newest || !builds.some((build) => merged.has(build.buildId))) continue;
    const now = readPdfBuildPointer(root, stream.rootTex, stream.buildType);
    if (now?.buildId !== newest.buildId) writePointer(root, newest);
  }
}

/** Everything of the inner folder looked for in the outer one, from disk. */
function readBack(ctx: RemapContext, inner: Inner, carrier: FileCarrier): void {
  const history = readHistory(ctx.outerRoot, 'this project');
  checkHistory(ctx, inner, history);
  const missing = versionsNotCarried(carrier).length;
  if (missing > 0) throw new NotMerged(`${plural(missing, 'stored version')} did not come over`);
  const listed = new Set(listDailyTextVersions(ctx.outerRoot).map(dayKey));
  const day = readDays(ctx).find((version) => !listed.has(dayKey(version)));
  if (day) throw new NotMerged(`the text version of ${day.date} did not come over`);
  for (const build of inner.state.pdfBuilds.values()) {
    if (!buildCarried(ctx, build, MERGER)) {
      throw new NotMerged(`the PDF ${build.buildId} did not come over`);
    }
  }
  for (const session of openSessions(inner)) {
    const to = { root: ctx.outerRoot, session: remapRecord(ctx, session, MERGER) };
    if (!sessionCarried({ root: inner.root, session }, to, inner.folder)) {
      throw new NotMerged(
        `the working copy of the agent session “${session.name}” did not come over`,
      );
    }
  }
}

const openSessions = (inner: Inner) =>
  [...inner.state.sessions.values()].filter((session) => session.status === 'active');

const dayKey = (version: { rootTex: string; date: string; snapshotId: string }) =>
  [version.rootTex, version.date, version.snapshotId].join('\0');

/** The inner `palimtex/` moved, whole, to a folder that says what it is. */
function putAside(outerRoot: string, inner: Inner, setAside: string): void {
  const place = fromProjectRel(outerRoot, setAside);
  fs.mkdirSync(place, { recursive: true });
  fs.writeFileSync(
    path.join(place, 'README.txt'),
    [
      `This is the PalimTeX folder of ${inner.folder}/ as it was before it was merged into the`,
      `palimtex/ folder of the project around it. Everything in it is in that folder now; PalimTeX`,
      'does not read this copy. It was not deleted, so that nothing can be lost by the merge.',
      '',
    ].join('\n'),
  );
  renameWithWindowsRetrySync(path.join(inner.root, 'palimtex'), path.join(place, 'palimtex'));
  // The locks of this merge went with it.
  const state = path.join(place, 'palimtex', 'state');
  for (const name of readDir(state).filter((file) => file.endsWith('.lock'))) {
    fs.rmSync(path.join(state, name), { force: true });
  }
}

/** The outer project's main document, when it is set up by the merge. */
function firstDocument(outerRoot: string, innerRoots: readonly string[]): string {
  try {
    return discoverRootTex(outerRoot).rootTex;
  } catch {
    for (const innerRoot of innerRoots) {
      try {
        return toPosix(
          path.join(path.relative(outerRoot, innerRoot), discoverRootTex(innerRoot).rootTex),
        );
      } catch {
        // The next one's.
      }
    }
    return (
      scanRootCandidates(outerRoot).find((c) => c.suggestedRole === 'main')?.path ?? 'main.tex'
    );
  }
}

/**
 * Merge every inner PalimTeX folder of a project into its own. One that cannot be merged without
 * losing something is left as it is, and `refused` says why. A project set up by this is only set
 * up when all of them can be: from then on their comments are looked for in it alone.
 */
export function consolidateNestedPalimtex(
  rootDir: string,
  options: ConsolidateOptions = {},
): ConsolidateResult {
  const outerRoot = path.resolve(rootDir);
  const innerRoots = findNestedPalimtexDirs(outerRoot);
  const result: ConsolidateResult = {
    rootDir: outerRoot,
    consolidatedDirs: [],
    importedEvents: 0,
    merged: [],
    refused: [],
  };
  const settingUp = !isPalimtexRootDir(outerRoot);
  if (settingUp) {
    result.refused = planInnerFolders(outerRoot).flatMap(({ folder, refused }) =>
      refused ? [{ folder, reason: refused }] : [],
    );
    if (result.refused.length > 0) return result;
  }
  const hadFolder = fs.existsSync(path.join(outerRoot, 'palimtex'));
  initProjectFor(outerRoot, innerRoots, settingUp || innerRoots.length === 0);

  for (const innerRoot of innerRoots) {
    const folder = toPosix(path.relative(outerRoot, innerRoot));
    try {
      const { merged, importedEvents } = withBothLocked(outerRoot, innerRoot, () =>
        mergeOne(outerRoot, innerRoot, options),
      );
      result.consolidatedDirs.push(folder);
      result.importedEvents += importedEvents;
      result.merged.push(merged);
    } catch (error) {
      const busy = error instanceof LockError;
      result.refused.push({
        folder,
        reason: busy
          ? 'PalimTeX is writing in one of the two folders right now; try again in a moment'
          : errorMessage(error),
      });
    }
  }
  // Set up for nothing, this project would only hide what the inner folders hold.
  if (settingUp && innerRoots.length > 0 && result.merged.length === 0) {
    undoSetUp(outerRoot, hadFolder);
  }
  return result;
}

/** Take back what setting the outer project up made; a `palimtex/` that was there is no store. */
function undoSetUp(outerRoot: string, hadFolder: boolean): void {
  const store = path.join(outerRoot, 'palimtex');
  if (!hadFolder) {
    fs.rmSync(store, { recursive: true, force: true });
    return;
  }
  fs.rmSync(path.join(store, 'config.json'), { force: true });
  for (const dir of ['history/users', 'history']) {
    const made = path.join(store, ...dir.split('/'));
    if (fs.existsSync(made) && readDir(made).length === 0) fs.rmdirSync(made);
  }
}

/** The outer project set up, when it is not; its history mode is part of each merge's settings. */
function initProjectFor(outerRoot: string, innerRoots: string[], perPerson: boolean): void {
  const hasConfig = fs.existsSync(path.join(outerRoot, 'palimtex', 'config.json'));
  if (hasConfig && !perPerson) return;
  initProject(outerRoot, {
    rootTex: hasConfig ? undefined : firstDocument(outerRoot, innerRoots),
    historyMode: 'per-user',
  });
}
