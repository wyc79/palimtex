import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type EventDraft,
  type ProjectedState,
  isProcessAlive,
  projectState,
  readEvents,
  resolveHistoryMode,
  withEventLock,
} from '../events/index.js';
import { memoryFiles } from '../events/memory.js';
import { readPdfBuildPointer, writePointer } from '../pdf/archive.js';
import { newestStreamBuild } from '../pdf/builds.js';
import { noteForCleanup, seenRules } from '../pdf/cleanup-checks.js';
import { CleanupRunningError, isCleanupRunning } from '../pdf/cleanup-parts.js';
import {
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
  noteOffByMerge,
  readProjectConfig,
} from '../project/index.js';
import { MERGED_FOLDERS_DIR } from '../project/layout.js';
import { scanRootCandidates } from '../project/roots.js';
import type { SessionRecord } from '../revisions/types.js';
import {
  carrySession,
  discardSessionCopy,
  hasSessionCopy,
  sessionCarried,
  tempStagingDir,
} from '../sessions/index.js';
import { countDayFiles, listDailyTextVersions } from '../snapshots/daily.js';
import { SNAPSHOTS_LOCK } from '../snapshots/index.js';
import {
  renameWithWindowsRetrySync,
  writeFileAtomicSync,
  writerOfTemporary,
} from '../util/atomic-file.js';
import { canonicalJson } from '../util/canonical-json.js';
import { errorMessage, localDateKey, plural } from '../util/format.js';
import { fromProjectRel, toPosix } from '../util/paths.js';
import {
  MERGER,
  type NumberChange,
  asHistory,
  changedNumbers,
  checkHistory,
  draftMerge,
  earlierMerges,
  mergedHistoryFile,
  slugOf,
  transactMerge,
} from './history.js';
import {
  type CopyOf,
  type Inner,
  type InnerFolderCounts,
  IsCopy,
  NO_COUNTS,
  NotMerged,
  StaysThere,
  asReason,
  checkFiles,
  copiesAmong,
  countInner,
  openSessions,
  readDir,
  readHistory,
  readInner,
  refuseCopy,
} from './inner.js';
import { type RemapContext, remapRecord } from './remap.js';
import { mergeSettings } from './settings.js';
import {
  FileCarrier,
  buildCarried,
  carryAttachments,
  carryDayCopies,
  carryDays,
  carryLatestOutput,
  carryNotesBackups,
  carryPictures,
  carryVersions,
  daysFromOuter,
  placeBuild,
  prepareBuild,
  versionsNotCarried,
} from './stored.js';

export type { CopyOf, InnerFolderCounts, NumberChange };

/**
 * Merging a PalimTeX folder further down in a project into the project's own. Nothing is lost by it:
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
  /**
   * It has its place there (a repository of its own, a copy in which nothing was added): never
   * offered, and nothing is said of it unasked.
   */
  staysThere?: true;
  /** It is a copy, of what, and how many entries were added in it. */
  copy?: CopyOf;
}

export interface MergedInnerFolder extends Omit<
  InnerFolderPlan,
  'refused' | 'staysThere' | 'copy'
> {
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
  /** Folders another PalimTeX merged at the same moment. */
  mergedMeanwhile: string[];
}

export interface ConsolidateOptions {
  /** Who asked for it. */
  actor?: EventActor;
  /** Told after each step and each file put in place (tests stop a merge there). */
  onStep?: (step: string) => void;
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

/**
 * Run `fn` with nothing else writing to either folder; undefined when the inner one is gone by
 * then, merged by another PalimTeX that held the outer project's locks.
 */
function withBothLocked<T>(outerRoot: string, innerRoot: string, fn: () => T): T | undefined {
  type Inside = () => T | undefined;
  const locked =
    (root: string, lockName: string, inside: Inside): Inside =>
    () =>
      withEventLock(root, inside, { lockName, timeoutMs: 10_000 });
  // A cleanup gives its locks back in between: it would go on in a folder that is not there.
  const unlessCleaned: Inside = () => {
    if (isCleanupRunning(innerRoot)) throw new CleanupRunningError(innerRoot);
    return fn();
  };
  const inner = locked(
    innerRoot,
    'build-publish.lock',
    locked(innerRoot, 'events.lock', locked(innerRoot, SNAPSHOTS_LOCK, unlessCleaned)),
  );
  const state = path.join(innerRoot, 'palimtex', 'state');
  const ifThere: Inside = () => {
    if (!isPalimtexRootDir(innerRoot)) return undefined;
    const hadState = fs.existsSync(state);
    try {
      return inner();
    } finally {
      // Made for the locks only.
      if (!hadState && fs.existsSync(state) && readDir(state).length === 0) fs.rmdirSync(state);
    }
  };
  return locked(outerRoot, 'build-publish.lock', locked(outerRoot, SNAPSHOTS_LOCK, ifThere))();
}

export interface PlanInnerFoldersOptions {
  /**
   * False: go by the records only, without opening every stored file (at each start, where a
   * synced folder would be downloaded for it). The merge itself always looks.
   */
  openFiles?: boolean;
}

/** What merging the inner PalimTeX folders of a project would do; changes nothing. */
export function planInnerFolders(
  rootDir: string,
  options: PlanInnerFoldersOptions = {},
): InnerFolderPlan[] {
  const outerRoot = path.resolve(rootDir);
  const innerRoots = findNestedPalimtexDirs(outerRoot);
  const copies = copiesAmong(outerRoot, innerRoots);
  return innerRoots.map((innerRoot) =>
    planOne(outerRoot, innerRoot, copies, options.openFiles !== false),
  );
}

type Copies = ReadonlyMap<string, CopyOf>;

function planOne(
  outerRoot: string,
  innerRoot: string,
  copies: Copies,
  openFiles: boolean,
): InnerFolderPlan {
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
    const { inner, outerEvents, earlier } = readBoth(outerRoot, innerRoot, copies);
    const damaged = openFiles ? checkFiles(outerRoot, inner) : [];
    const { ctx, drafts } = draftMerge(outerRoot, outerEvents, projectState(outerEvents), inner, {
      earlier,
      setAside: plan.setAside,
      projectId: '',
      stagedNames: new Map(),
    });
    const days = readDays(ctx);
    checkHistory(ctx, inner, asHistory(outerEvents, drafts));
    const config = readOuterConfig(outerRoot);
    const historyMode = resolveHistoryMode(outerRoot);
    return {
      ...plan,
      counts: countInner(inner, days.length),
      numbers: changedNumbers(ctx.numbers.numbers),
      settings: config
        ? mergeSettings({ ...config, historyMode }, inner.config, folder, outerRoot).changes
        : [],
      notes: [...inner.notes, ...damaged],
    };
  } catch (error) {
    const copy = error instanceof IsCopy ? error.copy : undefined;
    return {
      ...plan,
      refused: asReason(error),
      ...(error instanceof StaysThere && !copy?.added ? { staysThere: true } : {}),
      ...(copy ? { copy } : {}),
    };
  }
}

/** Both folders' records, or why they cannot be merged as they stand. */
function readBoth(outerRoot: string, innerRoot: string, copies: Copies) {
  const inner = readInner(outerRoot, innerRoot);
  const outerEvents = readHistory(outerRoot, 'this project');
  refuseCopy(outerEvents, inner);
  const copy = copies.get(inner.folder);
  if (copy) throw new IsCopy(inner.folder, copy);
  try {
    readPaperNotes(outerRoot); // They take in the inner folder's.
  } catch (error) {
    throw new NotMerged(`the notes for agents of this project cannot be read (${asReason(error)})`);
  }
  return { inner, outerEvents, earlier: earlierMerges(outerEvents, inner) };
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

function mergeOne(
  outerRoot: string,
  innerRoot: string,
  copies: Copies,
  options: ConsolidateOptions,
): { merged: MergedInnerFolder; importedEvents: number } {
  const step = (name: string) => options.onStep?.(name);
  // Read under the locks: an agent or another window may have written since it was planned.
  const { inner, earlier } = readBoth(outerRoot, innerRoot, copies);
  const damaged = checkFiles(outerRoot, inner);
  const setAside =
    earlier.setAside && !isTaken(outerRoot, earlier.setAside)
      ? earlier.setAside
      : placeAside(outerRoot, inner.folder);
  const slug = slugOf(inner.folder);
  const waiting = path.join(outerRoot, 'palimtex', 'state', `merging-${slug}`);
  const carrier = new FileCarrier(innerRoot, outerRoot, waiting, step);
  const configFile = path.join(outerRoot, 'palimtex', 'config.json');
  const configBefore = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : undefined;
  const historyFile = mergedHistoryFile(outerRoot, inner);
  const sessions: SessionRecord[] = [];

  let settings: string[] = [];
  let takeBackNote = () => {};
  /** The numbers and places given, once they are worked out. */
  const drafted: { ctx?: RemapContext } = {};
  let importedEvents = 0;
  let stopped: unknown;
  try {
    // What an interrupted merge left.
    carrier.empty();
    removeUnfinishedFiles(outerRoot);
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
      writeFileAtomicSync(configFile, `${JSON.stringify(merged.config, null, 2)}\n`);
    }
    if (merged.turnedOffUnasked) takeBackNote = noteOffByMerge(outerRoot);
    step('settings');
    const draftInput = {
      earlier,
      setAside,
      projectId: outerConfig.projectId!,
      stagedNames: carryPictures(carrier, slug),
    };
    carryAttachments(carrier);
    step('pictures');
    carryVersions(carrier);
    step('versions');
    for (const build of inner.state.pdfBuilds.values()) prepareBuild(carrier, build);
    step('PDFs copied');

    // Worked out on the history as it is under its lock, where numbers are given.
    transactMerge(outerRoot, inner, options.actor ?? MERGER, (state, events) => {
      const before = projectState(events);
      const draft = draftMerge(outerRoot, events, state, inner, draftInput);
      const { ctx } = draft;
      drafted.ctx = ctx;
      importedEvents = draft.fresh.length;
      carryDays(carrier, readDays(ctx));
      carryDayCopies(carrier, ctx, MERGER);
      step('days');
      if (importedEvents === 0 && earlier.setAside) return { drafts: [], check: () => undefined };
      // Before the entries that name them; a copy no entry names is replaced by the next session.
      for (const session of openSessions(inner)) {
        const to = remapRecord(ctx, session, MERGER);
        if (state.sessions.has(to.sessionId)) continue;
        discardSessionCopy(outerRoot, to);
        sessions.push(to);
        carrySession({ root: innerRoot, session }, { root: outerRoot, session: to }, inner.folder);
        step(`session ${to.sessionId}`);
      }
      const theirRound = inner.state.activeRoundId;
      const activeRoundId =
        before.activeRoundId ?? (theirRound && ctx.numbers.of(theirRound, MERGER));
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
          // From here on everyone has a history file of their own; what the one had until now was
          // all written before this (`events/order.ts`).
          ...(events.every((event) => !event.streamId)
            ? { ownEntries: events.at(-1)?.seq ?? 0 }
            : {}),
        },
      };
      return {
        drafts: [...draft.drafts, record],
        check: (history) => checkHistory(ctx, inner, history, { state: before, activeRoundId }),
      };
    });
  } catch (error) {
    // Once its history file is there it is merged, whatever failed right after that.
    if (!drafted.ctx || !fs.existsSync(historyFile.path)) {
      for (const session of sessions) discardSessionCopy(outerRoot, session);
      carrier.takeBack();
      if (configBefore === undefined) fs.rmSync(configFile, { force: true });
      else if (fs.readFileSync(configFile, 'utf8') !== configBefore) {
        writeFileAtomicSync(configFile, configBefore);
      }
      takeBackNote();
      throw error;
    }
    stopped = error;
  }
  const ctx = drafted.ctx!;
  carrier.keep();
  // As set here: found lower later, they are an older copy, and the folder's versions still stay.
  const rules = readProjectConfig(outerRoot)?.retention;
  if (rules && !rules.madeAnew) {
    noteForCleanup(outerRoot, (memory) => {
      memory.rules = seenRules(rules);
    });
  }

  const merged: MergedInnerFolder = {
    folder: inner.folder,
    counts: countInner(inner, countDayFiles(innerRoot)),
    numbers: changedNumbers(ctx.numbers.numbers),
    settings,
    setAside,
    notes: [...inner.notes, ...damaged],
  };
  try {
    if (stopped) throw stopped;
    step('history');
    finishMerge(outerRoot, inner, ctx, carrier, merged, step);
  } catch (error) {
    merged.unfinished = asReason(error);
  }
  return { merged, importedEvents };
}

/** Files and session copies that a killed merge was writing: they never got their name. */
function removeUnfinishedFiles(outerRoot: string): void {
  const store = path.join(outerRoot, 'palimtex');
  const pointers = path.join(store, 'build', 'current');
  const written = [
    ...[store, path.join(store, 'history', 'users'), path.join(store, 'agent')],
    ...[path.join(store, 'snapshots', 'blobs'), path.join(store, 'staging', 'sessions')],
    ...readDir(pointers).map((document) => path.join(pointers, document)),
    path.dirname(tempStagingDir(outerRoot, 'any')),
  ];
  for (const dir of written.filter(
    (each) => fs.existsSync(each) && fs.statSync(each).isDirectory(),
  )) {
    for (const name of readDir(dir)) {
      const pid = writerOfTemporary(name);
      if (pid !== undefined && !isProcessAlive(pid)) {
        fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      }
    }
  }
}

/** Everything after the history: files under their new numbers, reading back, putting aside. */
function finishMerge(
  outerRoot: string,
  inner: Inner,
  ctx: RemapContext,
  carrier: FileCarrier,
  merged: MergedInnerFolder,
  step: (name: string) => void,
): void {
  const builds = [...inner.state.pdfBuilds.values()];
  for (const build of builds) placeBuild(carrier, ctx, build, MERGER);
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
    carrySession({ root: inner.root, session }, to, inner.folder);
    if (hasSessionCopy(outerRoot, to.session)) {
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

  carrier.empty();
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
    mergedMeanwhile: [],
  };
  const settingUp = !isPalimtexRootDir(outerRoot);
  if (settingUp) {
    result.refused = planInnerFolders(outerRoot).flatMap(({ folder, refused, copy }) =>
      refused && copy?.added !== 0 ? [{ folder, reason: refused }] : [],
    );
    if (result.refused.length > 0) return result;
  }
  const copies = copiesAmong(outerRoot, innerRoots);
  const hadFolder = fs.existsSync(path.join(outerRoot, 'palimtex'));
  const hadNotes = memoryFiles(outerRoot);
  initProjectFor(outerRoot, innerRoots, settingUp || innerRoots.length === 0);

  for (const innerRoot of innerRoots) {
    const folder = toPosix(path.relative(outerRoot, innerRoot));
    try {
      options.onStep?.('found');
      const done = withBothLocked(outerRoot, innerRoot, () =>
        mergeOne(outerRoot, innerRoot, copies, options),
      );
      if (!done) {
        result.mergedMeanwhile.push(folder);
        continue;
      }
      result.consolidatedDirs.push(folder);
      result.importedEvents += done.importedEvents;
      result.merged.push(done.merged);
    } catch (error) {
      result.refused.push({ folder, reason: asReason(error) });
    }
  }
  // Set up for nothing, this project would only hide what the inner folders hold.
  if (settingUp && innerRoots.length > 0 && !hasHistory(outerRoot)) {
    undoSetUp(outerRoot, hadFolder, hadNotes);
  }
  return result;
}

/** Whether anything is recorded, by this merge or by another at the same moment. */
const hasHistory = (root: string): boolean => {
  const dir = path.join(root, 'palimtex', 'history');
  return [...readDir(dir), ...readDir(path.join(dir, 'users'))].some((name) =>
    /\.jsonl(\.tmp-.*)?$/.test(name),
  );
};

/**
 * Take back what setting the outer project up made; a `palimtex/` that was there is no store.
 * `hadNotes`: a cleanup's notes that were there before.
 */
function undoSetUp(outerRoot: string, hadFolder: boolean, hadNotes: readonly string[]): void {
  const store = path.join(outerRoot, 'palimtex');
  if (!hadFolder) {
    fs.rmSync(store, { recursive: true, force: true });
    return;
  }
  fs.rmSync(path.join(store, 'config.json'), { force: true });
  for (const file of memoryFiles(outerRoot).filter((each) => !hadNotes.includes(each))) {
    fs.rmSync(file, { force: true });
  }
  for (const dir of ['history/users', 'history', 'state']) {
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
