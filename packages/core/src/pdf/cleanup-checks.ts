import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type EventLogRead,
  type PalimtexEvent,
  type ProjectedState,
  historyDir,
  projectState,
  readEvents,
  withEventLock,
} from '../events/index.js';
import {
  type LowerRule,
  type RuleName,
  keepRulesOf,
  lastKeepRules,
  lowerRules,
  noteKeepRules,
  recordKeepRules,
  rulesInForce,
} from '../events/keep-rules.js';
import {
  type CleanupMemory,
  type KeepRules,
  type Remembered,
  cleanupMemoryPath,
  namesIn,
  recallCleanup,
  rememberForCleanup,
  splitHistories,
} from '../events/memory.js';
import { nameOfLine } from '../events/damaged-lines.js';
import { putAsideSteps } from '../events/history-files.js';
import { NameError } from '../events/names.js';
import { type HistoryCheck, LINE_UNREAD, checkHistory, partsNotHere } from '../events/whole.js';
import { type PalimtexConfig, ProjectError, ensureProjectIdentity } from '../project/index.js';
import { historyNow } from '../revisions/shown-now.js';
import { whyUnread } from '../snapshots/daily.js';
import { saidSteps } from '../snapshots/held.js';
import { type StoredHere, storedHereSteps } from '../snapshots/stored-here.js';
import {
  type FileSteps,
  type UnreadFile,
  answerLooks,
  isNotThere,
  oneLook,
  readDirIfThereLook,
  readTextLook,
  runFileSteps,
  tryLooks,
} from '../util/file-steps.js';
import { whyNotWritten, writeFileAtomicSync } from '../util/atomic-file.js';
import { errorMessage, listed, localClock, plural } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { isHeldByAnother } from '../util/lock-file.js';
import { fromProjectRel, isContained, toPosix } from '../util/paths.js';

/**
 * A record that says what is in use and could not be read, is damaged, or is not all there. It may
 * name anything, so cleanup keeps everything it could name.
 */
export interface CleanupNotChecked {
  /**
   * `history`: the event log; `rules`: the settings for what to keep; `last_time`: what was kept
   * when last seen; `folder`: a whole folder of what is stored; `open_pdf`: a viewer's record of the PDF it shows; `current_pdf`: which PDF of
   * a document is the current one; `daily_version`: a day's text version; `stored_version`: the
   * list of files of a version; `stored_file`: a stored file itself; `held`: a folder of what
   * cleanups removed, which is not deleted for good then.
   */
  what:
    | 'history'
    | 'rules'
    | 'last_time'
    | 'folder'
    | 'open_pdf'
    | 'current_pdf'
    | 'daily_version'
    | 'stored_version'
    | 'stored_file'
    | 'held';
  /** The file or folder, project-relative (for the log: not shown to people). */
  path: string;
  /** Why, in plain words. */
  why: string;
  /** All a person has to know of it, in sentences, where that is more than why. */
  said?: string;
}

const relativeTo = (root: string, file: string) => toPosix(path.relative(root, file));

export const notChecked = (
  root: string,
  what: CleanupNotChecked['what'],
  unread: UnreadFile,
): CleanupNotChecked => ({ what, path: relativeTo(root, unread.file), why: whyUnread(unread) });

const NOT_CHECKED_WORDS: Record<CleanupNotChecked['what'], (count: number) => string> = {
  history: () => "the project's history",
  rules: () => 'the rules for what to keep',
  last_time: () => 'what was kept last time',
  folder: () => 'a folder of what is stored',
  open_pdf: () => 'which PDFs are open',
  current_pdf: () => 'which PDF is the current one',
  daily_version: (count) => plural(count, 'daily text version'),
  stored_version: (count) => plural(count, 'stored version'),
  stored_file: (count) => plural(count, 'stored file'),
  held: () => 'some of what earlier cleanups removed',
};

/**
 * What a cleanup could not check, and why, as a sentence for people; empty when it checked
 * everything. The files are in `path`, for the log.
 */
export function describeNotChecked(items: readonly CleanupNotChecked[] = []): string {
  const others = items.filter(({ said }) => said === undefined);
  return [
    ...items.flatMap(({ said }) => said ?? []),
    others.length > 0
      ? `Could not check ${nameNotChecked(others)}, so everything that may still be needed was kept.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** What could not be read, each with why, within a sentence: "the project's history (damaged)". */
export function nameNotChecked(items: readonly CleanupNotChecked[]): string {
  const parts = (Object.keys(NOT_CHECKED_WORDS) as Array<CleanupNotChecked['what']>).flatMap(
    (what) => {
      const same = items.filter((item) => item.what === what);
      const why = [...new Set(same.map((item) => item.why))].join(', ');
      return same.length > 0 ? [`${NOT_CHECKED_WORDS[what](same.length)} (${why})`] : [];
    },
  );
  return listed(parts);
}

/** What is kept only for another copy of the history, as a sentence; empty when nothing is. */
export function describeOtherHistory(
  kept: { pdfs: number; versions: number } = { pdfs: 0, versions: 0 },
): string {
  const parts = [
    kept.pdfs > 0 ? plural(kept.pdfs, 'PDF') : '',
    kept.versions > 0 ? plural(kept.versions, 'stored version') : '',
  ].filter(Boolean);
  const verb = kept.pdfs + kept.versions === 1 ? 'is' : 'are';
  return parts.length > 0
    ? `${listed(parts)} ${verb} kept for another copy of the history: another git branch, or the other side of a merge.`
    : '';
}

/** What was to go and could not be set aside, as a sentence; empty when there is nothing. */
function describeNotRemoved(items: ReadonlyArray<{ what: string; why: string }>): string {
  if (items.length === 0) return '';
  const count = (what: string) => items.filter((item) => item.what === what).length;
  const parts = [
    count('pdf') > 0 ? plural(count('pdf'), 'PDF') : '',
    count('version') + count('day') > 0
      ? plural(Math.max(count('version'), count('day')), 'text version')
      : '',
    count('file') > 0 ? plural(count('file'), 'stored file') : '',
  ].filter(Boolean);
  const why = [...new Set(items.map((item) => item.why))].join(', ');
  return `${listed(parts)} could not be removed (${why}), and ${items.length === 1 ? 'stays' : 'stay'} where ${items.length === 1 ? 'it is' : 'they are'}.`;
}

const FIRST_TIME =
  'Old text versions are cleaned up from the next time on: this first time PalimTeX only noted which there are.';

/** What a plan or a result says, in `notChecked` and in sentences; nothing when nothing is to say. */
export function saidNotChecked(
  items: readonly CleanupNotChecked[],
  isFirst = false,
  refused: ReadonlyArray<{ buildId: string; why: string }> = [],
  notRemoved: ReadonlyArray<{ what: string; why: string }> = [],
): { notChecked?: CleanupNotChecked[]; note?: string } {
  const note = [
    describeNotChecked(items),
    isFirst ? FIRST_TIME : '',
    ...refused.map(({ buildId, why }) => `${buildId} was not removed: ${why}.`),
    describeNotRemoved(notRemoved),
  ].filter(Boolean);
  return {
    ...(items.length > 0 ? { notChecked: [...items] } : {}),
    ...(note.length > 0 ? { note: note.join(' ') } : {}),
  };
}

/** A day after what was remembered is gone, what is there now is taken as all there is. */
const LOST_FOR_MS = 24 * 3_600_000;

/** Whether a memory that was found gone at `lostAt` is still missed. */
export const isMissed = (lostAt: string | undefined, nowMs: number): boolean =>
  lostAt !== undefined && nowMs - Date.parse(lostAt) < LOST_FOR_MS;

/** What a cleanup goes by, read anew for each plan. */
export interface CleanupBasis {
  config: PalimtexConfig;
  log: EventLogRead;
  state: ProjectedState;
  check: HistoryCheck;
  /** The main line's state, when the history has entries off it (`HistoryCheck.aside`). */
  mainState?: ProjectedState;
  memory?: CleanupMemory;
  /** Versions and PDFs named off the history's main line. */
  aside: Set<string>;
  /** Those another copy of the history keeps, as last seen here. */
  others: Set<string>;
  /** Another copy of the history was seen here with entries this one lacks. */
  isBehind: boolean;
  /** When this cleanup, or this look, began, by this computer's clock. */
  startedAt: string;
  /** The files of stored versions this computer wrote itself. */
  storedHere: StoredHere;
  /** When an entry last named each version for keeping it (a PDF's, a checkpoint's). */
  lastNamed: () => Map<string, string>;
  /**
   * What is missing or damaged of the history now, each part by a name of its own, when a person
   * can say to go on without it (`as-it-is.ts`). Undefined when some of it could not be opened, or
   * when there is no history at all; empty when nothing is missing.
   */
  gaps?: string[];
  /** The PDFs' folders in the archive (absolute); undefined when they were not looked at. */
  inArchive?: ReadonlySet<string>;
  /** Because of these nothing can be judged: every PDF and every version is kept. */
  held: CleanupNotChecked[];
}

/** A build's folder in the archive: `BLD-000001`, or `BLD-<person>-000001`. */
const BUILD_FOLDER = /^BLD-(?:[a-z0-9]+-)?\d+$/i;

export function* cleanupBasis(
  root: string,
  nowMs: number,
  options: {
    log?: EventLogRead;
    state?: ProjectedState;
    verified?: Set<string>;
    startedAt?: string;
    /** Gaps a person is just saying to go on without, besides those noted. */
    accepted?: ReadonlySet<string>;
  } = {},
): FileSteps<CleanupBasis> {
  const startedAt = options.startedAt ?? new Date().toISOString();
  const config = ensureProjectIdentity(root);
  const log = options.log ?? readEvents(root);
  const state = options.state ?? projectState(log.events);
  const isPerPerson = config.historyMode === 'per-user';
  const check = checkHistory(root, log, { isPerPerson, verified: options.verified });
  const said = yield* saidSteps(root);
  const accepted = new Set([
    ...(options.accepted ?? []),
    ...said.flatMap((item) => (item.said === 'as_it_is' ? item.gaps : [])),
  ]);
  /** Leaves out what a person said to go on without; `names`: undefined for what cannot be. */
  const gaps: Array<string[] | undefined> = [];
  const isAccepted = (names: string[] | undefined) => {
    // Nobody can have said to go on without what has no name.
    const left = names?.length ? names.filter((name) => !accepted.has(name)) : undefined;
    if (left?.length !== 0) gaps.push(left);
    return left?.length === 0;
  };
  const nameGaps = gapNamer(root, log, check);
  const held: CleanupNotChecked[] = check.problems
    .filter((problem) => !isAccepted(nameGaps(problem)))
    .map((problem) => ({
      what: 'history',
      path: ['palimtex/history', problem.path].filter(Boolean).join('/'),
      why: problem.why,
    }));
  // It was cut short, and the next write put the unfinished entry aside.
  const putAside = log.truncatedTail ? undefined : yield* putAsideSteps(root);
  if (putAside && !isAccepted(putAside.match(/unfinished-history\/[^\s,]+\.jsonl/g) ?? undefined)) {
    held.push({ what: 'history', path: 'palimtex/history', why: 'its end is missing' });
  }
  const recalled = yield* recallCleanup(root);
  const memory = 'memory' in recalled ? recalled.memory : undefined;
  if (config.retention!.madeAnew) held.push({ ...RULES, why: RULES_WHY.lost });
  else {
    const lower = lowerRules(
      keepRulesOf(config),
      lastKeepRules(root, log, { projectId: config.projectId, memory }),
    );
    const said = `${describeLowerRules(lower)} ${UNTIL_CHOSEN}`;
    if (lower.length > 0) held.push({ ...RULES, why: RULES_WHY.lower, said });
  }
  held.push(...missedMemory(root, recalled, nowMs));
  const aside = namesIn(check.aside);
  const otherCopies = splitHistories(memory?.histories ?? [], log.files).others;
  const others = new Set(otherCopies.flatMap(({ keeps }) => keeps));
  const mainState = check.main && projectState(check.main);
  let inArchive: Set<string> | undefined;
  if (held.every((item) => item.what !== 'history')) {
    const states = [state, ...(mainState ? [mainState] : [])];
    const known = new Set([...aside, ...others]);
    const { problems, unnamed, folders } = yield* unnamedPdfs(root, states, known, accepted);
    inArchive = folders;
    held.push(...problems);
    if (problems.length > 0) gaps.push(unnamed.length > 0 ? unnamed : undefined);
  }
  return {
    config,
    log,
    state,
    check,
    aside,
    others,
    isBehind: otherCopies.length > 0,
    startedAt,
    storedHere: yield* storedHereSteps(root),
    lastNamed: once(() =>
      lastNamedBy([...log.files.flatMap((file) => file.entries), ...check.aside]),
    ),
    ...(inArchive ? { inArchive } : {}),
    ...(log.events.length > 0 && gaps.every((names) => names !== undefined)
      ? { gaps: gaps.flat() }
      : {}),
    held,
    ...(mainState ? { mainState } : {}),
    ...(memory ? { memory } : {}),
  };
}

const RULES = { what: 'rules', path: 'palimtex/config.json' } as const;
const RULES_WHY = {
  lost: 'they were lost, and the usual ones are set now',
  lower: 'they keep less than the ones last set here',
};

/** What a rule keeps now, and what it kept before. */
const RULE_WORDS: Record<RuleName, (now: number, before: number) => string> = {
  recentBuilds: (now, before) => `the ${plural(now, 'newest PDF')} of each document, not ${before}`,
  dailyCanonicalDays: (now, before) =>
    `one Original PDF for each day (from before there were daily text versions) for ${plural(now, 'day')}, not ${before}`,
  dailyTextVersionDays: (now, before) =>
    now > 0
      ? `daily text versions for ${plural(now, 'day')}, not ${before}`
      : `no daily text versions, where they were kept for ${plural(before, 'day')}`,
  cleanup: () => 'old versions only until the next render, not until you ask for a cleanup',
  automaticKept: (now, before) =>
    `the ${plural(now, 'newest automatic checkpoint')}, not ${before}`,
};

function describeLowerRule({ rule, now, last }: LowerRule): string {
  const set = last.at && localClock(new Date(last.at));
  const who = last.by === undefined ? '' : ` by ${last.by}`;
  const when = set ? ` (last set${who} on ${set.date} at ${set.hours}:${set.minutes})` : '';
  return `${RULE_WORDS[rule](Number(now), Number(last.value))}${when}`;
}

/** What the settings keep now and what was last set, in sentences for people; empty when nothing. */
export function describeLowerRules(lower: readonly LowerRule[]): string {
  if (lower.length === 0) return '';
  const whence = lower.some(({ last }) => last.isUnsure)
    ? 'a co-author can have changed them outside PalimTeX, or the change is on a line of this paper’s history that cannot be read'
    : 'or a co-author changed them outside PalimTeX';
  return `This paper’s settings keep less than what was last set here: ${lower.map(describeLowerRule).join('; ')}. They can be an older copy, put back by a sync or a backup, ${whence}.`;
}

const UNTIL_CHOSEN =
  'Nothing is removed until you choose: set what you want to keep in PalimTeX’s Settings, or press Clean Up Now there to use the rules as they are.';

/** The rules by which the project's settings, as given, keep less than what was last set. */
function lowerNow(root: string, config: PalimtexConfig): LowerRule[] {
  const recalled = runFileSteps(recallCleanup(root));
  const memory = 'memory' in recalled ? recalled.memory : undefined;
  let log: EventLogRead | undefined;
  try {
    // Kept up with the files as they change; a cleanup itself reads them whole.
    log = historyNow(root);
  } catch {
    // By the notes alone.
  }
  const beside = { projectId: config.projectId, memory };
  return lowerRules(keepRulesOf(config), lastKeepRules(root, log, beside));
}

/** The rules by which a project's settings keep less than what was last set; none while lost. */
export function lowerKeepRules(root: string): LowerRule[] {
  const config = ensureProjectIdentity(root);
  return config.retention!.madeAnew ? [] : lowerNow(root, config);
}

/**
 * Whether the project's rules wait for a person's word, for the Settings page and Clean Up Now:
 * lost and made anew, or lower than what was last set or found here.
 */
export function rulesInDoubt(root: string): 'lost' | 'lower' | undefined {
  if (ensureProjectIdentity(root).retention!.madeAnew) return 'lost';
  return lowerKeepRules(root).length > 0 ? 'lower' : undefined;
}

/** The rules that hold in a project: where its settings keep less than what was last set, that. */
export const keepRulesInForce = (root: string, config: PalimtexConfig): KeepRules =>
  rulesInForce(keepRulesOf(config), lowerNow(root, config));

/** Whoever set the rules where that is not known: copied from the editor's settings, say. */
export const OF_NOBODY: EventActor = { kind: 'system', name: 'palimtex-settings' };

/**
 * Write settings with other rules for what to keep in them, the history first: kept from writing
 * the file, the paper keeps more or asks again. While the history cannot be written the rules are
 * set all the same; where they keep less, it asks again once. `settles`: the rules it is a word
 * about. Under the publication lock.
 */
export function changeKeepRules(
  root: string,
  actor: EventActor,
  { from, to }: { from: PalimtexConfig; to: PalimtexConfig },
  settles: readonly RuleName[],
): void {
  const recalled = runFileSteps(recallCleanup(root));
  const beside = {
    projectId: from.projectId,
    memory: 'memory' in recalled ? recalled.memory : undefined,
  };
  const rules = { now: keepRulesOf(from), next: keepRulesOf(to) };
  let isRecorded = true;
  try {
    try {
      recordKeepRules(root, actor, rules, settles, beside);
    } catch (error) {
      // Another computer has their name here: that they are not named is no reason to refuse this.
      if (!(error instanceof NameError)) throw error;
      recordKeepRules(root, OF_NOBODY, rules, settles, beside);
    }
  } catch (error) {
    // What only a person may say.
    if (error instanceof ProjectError) throw error;
    isRecorded = false;
  }
  writeFileAtomicSync(
    path.join(root, 'palimtex', 'config.json'),
    `${JSON.stringify(to, null, 2)}\n`,
  );
  if (isRecorded) noteRulesNow(root, to);
}

/** Note the rules as they are now, set here or by merging a folder; never throws. */
export function noteRulesNow(root: string, config: PalimtexConfig): void {
  if (config.retention!.madeAnew) return;
  try {
    noteKeepRules(root, readEvents(root), config, (change) => noteForCleanup(root, change));
  } catch {
    // Noted by the next cleanup.
  }
}

const once = <T>(make: () => T): (() => T) => {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
};

function lastNamedBy(entries: readonly PalimtexEvent[]): Map<string, string> {
  const last = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type !== 'pdf.build_published' && entry.type !== 'checkpoint.created') continue;
    for (const name of namesIn([entry])) {
      if (entry.at > (last.get(name) ?? '')) last.set(name, entry.at);
    }
  }
  return last;
}

function missedMemory(
  root: string,
  recalled: Remembered<CleanupMemory>,
  nowMs: number,
): CleanupNotChecked[] {
  const file = cleanupMemoryPath(root);
  if ('missing' in recalled && recalled.missing === 'unread') {
    return [notChecked(root, 'last_time', { file, error: recalled.error })];
  }
  const missed =
    'memory' in recalled ? isMissed(recalled.memory.lostAt, nowMs) : recalled.missing === 'lost';
  return missed
    ? [{ what: 'last_time', path: relativeTo(root, file), why: 'its record is gone' }]
    : [];
}

/**
 * Names for each part of the history that a problem says is missing or damaged, so that a person
 * who goes on without it does so without this part, and not without what goes missing later: the
 * entry that others follow, the entry or the line that is damaged, the PDF or checkpoint whose first
 * entry is gone, what others had read of a computer's file, and one that is cut short or away with what is
 * there of it now. Undefined when a file only could not be opened now, or all of them are gone.
 */
function gapNamer(root: string, { files }: EventLogRead, { missing, damaged }: HistoryCheck) {
  const read = (file: string) => fs.readFileSync(path.join(historyDir(root), ...file.split('/')));
  const withContent = (file: string, data: Buffer) => `${file} ${sha256(data)}`;
  const nameOfFile = (file: string): string => {
    try {
      // One that opens is damaged, or cut short.
      return withContent(file, read(file));
    } catch (error) {
      if (!isNotThere(error)) throw error;
      // A person's part is away: the readable copy beside it tells how far they had come.
      return withContent(file, read(file.replace(/\.jsonl$/, '.diff.md')));
    }
  };
  /** By what others had read of it and is not here, however far the file has gone on since. */
  const readBefore = (file: string) =>
    partsNotHere(files)
      .find((part) => part.file === file)
      ?.marks.map((mark) => `${file} ${mark}`);
  /** By its text, however far the file has gone on since. */
  const damagedLines = (name: string) =>
    files.find((file) => file.name === name)?.damaged?.map((line) => nameOfLine(name, line));
  return ({ path: file, why }: HistoryCheck['problems'][number]): string[] | undefined => {
    try {
      if (why === LINE_UNREAD) return damagedLines(file);
      if (/entries/.test(why)) return file ? readBefore(file) : missing;
      if (file) return [nameOfFile(file)];
      if (/damaged/.test(why)) return damaged;
      // Which file is cut short is not said. All of them gone: that has no name.
      return /its end/.test(why)
        ? files
            .map(({ name }) => ({ name, data: read(name) }))
            .filter(({ data }) => data.at(-1) !== 0x0a)
            .map(({ name, data }) => withContent(name, data))
        : undefined;
    } catch {
      return undefined;
    }
  };
}

/**
 * PDFs in the archive that no history names: a part of the history that is not here made them (an
 * older copy, another git branch), and may keep PDFs and versions this one shows as unused. One
 * problem is said for all. `folders`: the folder of each PDF there.
 */
function* unnamedPdfs(
  root: string,
  states: readonly ProjectedState[],
  elsewhere: ReadonlySet<string>,
  accepted: ReadonlySet<string>,
): FileSteps<{ problems: CleanupNotChecked[]; unnamed: string[]; folders?: Set<string> }> {
  const folders = new Set<string>();
  const archive = path.join(root, 'palimtex', 'build', 'archive');
  const recorded = new Set(
    states.flatMap((state) =>
      [...state.pdfBuilds.values()].map((build) =>
        path.dirname(fromProjectRel(root, build.artifacts.manifestRelPath)),
      ),
    ),
  );
  const days = (yield* oneLook(readDirIfThereLook(archive)))
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
    .map((entry) => path.join(archive, entry.name));
  const unnamed: string[] = [];
  for (const [index, answer] of (yield* answerLooks(days.map(readDirIfThereLook))).entries()) {
    const day = days[index]!;
    if ('error' in answer) {
      const problem = notChecked(root, 'history', { file: day, error: answer.error });
      return { problems: [problem], unnamed: [] };
    }
    for (const { name } of answer.value) {
      const dir = path.join(day, name);
      folders.add(dir);
      if (!BUILD_FOLDER.test(name) || recorded.has(dir) || elsewhere.has(name)) continue;
      if (accepted.has(nameOfFolder(dir))) continue;
      if (yield* isBeingPublished(root, states[0]!, name)) continue;
      unnamed.push(dir);
    }
  }
  const problems = unnamed.slice(0, 1).map((dir) => ({
    what: 'history' as const,
    path: relativeTo(root, dir),
    why: 'entries are missing',
  }));
  return { problems, unnamed: unnamed.map(nameOfFolder), folders };
}

/** A PDF's folder with its day: another PDF, of another day, can have had the same number. */
const nameOfFolder = (dir: string): string =>
  `${path.basename(path.dirname(dir))}/${path.basename(dir)}`;

/** Whether another process is publishing the build right now: its entry comes last. */
function* isBeingPublished(
  root: string,
  state: ProjectedState,
  buildId: string,
): FileSteps<boolean> {
  if (state.pdfBuildReservations.get(buildId)?.status !== 'reserved') return false;
  const lock = path.join(root, 'palimtex', 'state', 'build-publish.lock');
  const journal = path.join(root, 'palimtex', 'build', 'publication-journal.json');
  const [locked, publishing] = yield* tryLooks([readTextLook(lock), readTextLook(journal)]);
  try {
    const { buildId: published } = JSON.parse(publishing!) as { buildId: string };
    return published === buildId && isHeldByAnother(locked!);
  } catch {
    return false;
  }
}

type SaidAfterRender = {
  notChecked?: readonly CleanupNotChecked[];
  notRemoved?: ReadonlyArray<{ why: string }>;
  note?: string;
};

/** What a note is about, without numbers: the same kind of thing is not told again. */
const aboutOf = ({ notChecked: items, notRemoved, note }: SaidAfterRender): string =>
  items || notRemoved
    ? [
        ...new Set([
          ...(items ?? []).map(({ what, why }) => `${what}: ${why}`),
          ...(notRemoved ?? []).map(({ why }) => `not removed: ${why}`),
        ]),
      ]
        .sort()
        .join('; ')
    : (note ?? '');

/**
 * Whether a person is to be told what a cleanup after a render could not do: once, not after every
 * render, and not of a co-author's versions that are not on this computer (nothing can be done
 * about it here; Clean Up Now and the Settings page say it).
 */
export function isNews(root: string, said: SaidAfterRender): boolean {
  const isOfOthers = ({ what, why }: CleanupNotChecked) =>
    what === 'stored_version' && why === whyUnread({ file: '', error: { code: 'ENOENT' } });
  const isOnlyOfOthers = !said.notRemoved && (said.notChecked?.every(isOfOthers) ?? false);
  if (!said.note || isOnlyOfOthers) return false;
  const recalled = runFileSteps(recallCleanup(root));
  return !('memory' in recalled) || recalled.memory.said !== aboutOf(said);
}

/**
 * Note something apart from the entry it is about, under the event log's lock. Never throws, also
 * when another process holds the lock: a note that is missing only makes a cleanup keep more, or
 * say something again.
 */
export function noteForCleanup(root: string, change: (memory: CleanupMemory) => void): void {
  try {
    withEventLock(root, () => rememberForCleanup(root, change));
  } catch {
    // Not noted.
  }
}

/** A person was told. An agent's render from the command line tells nobody. */
export function rememberTold(root: string, said: SaidAfterRender): void {
  noteForCleanup(root, (memory) => {
    memory.said = aboutOf(said);
  });
}

/** Nothing more to say: the next time there is, it is news. */
export function forgetTold(root: string): void {
  const recalled = runFileSteps(recallCleanup(root));
  if (!('memory' in recalled) || recalled.memory.said === undefined) return;
  noteForCleanup(root, (memory) => {
    delete memory.said;
  });
}

/** Whether a cleanup has noted what the project keeps (or its notes are away just now). */
export function hasCleanupNotes(root: string): boolean {
  const recalled = runFileSteps(recallCleanup(root));
  if ('memory' in recalled) return Boolean(recalled.memory.versions ?? recalled.memory.lostAt);
  return recalled.missing === 'unread';
}

/** A cleanup that could not be done, in plain words; what the system said is for the log. */
export function describeStopped(
  root: string,
  error: unknown,
): { notChecked?: CleanupNotChecked[]; note?: string; problem: string } {
  const { path: file, lockFile } = error as NodeJS.ErrnoException & { lockFile?: string };
  const problem = `${errorMessage(error)}${lockFile ? ` (${lockFile})` : ''}`;
  if (/^(ENOSPC|EDQUOT|EROFS)$/.test((error as NodeJS.ErrnoException).code ?? '')) {
    return {
      note: `Old versions were not cleaned up this time: ${whyNotWritten(error)}.`,
      problem,
    };
  }
  if (error instanceof NameError) {
    return { note: `Old versions were not cleaned up this time. ${error.message}`, problem };
  }
  if (file) {
    const what = isContained(historyDir(root), file) ? 'history' : 'folder';
    return { ...saidNotChecked([notChecked(root, what, { file, error })]), problem };
  }
  return { note: 'Old versions were not cleaned up this time.', problem };
}
