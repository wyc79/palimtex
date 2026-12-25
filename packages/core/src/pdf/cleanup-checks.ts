import * as path from 'node:path';
import {
  type EventLogRead,
  type ProjectedState,
  isProcessAlive,
  projectState,
  readEvents,
  withEventLock,
} from '../events/index.js';
import {
  type CleanupMemory,
  type Remembered,
  cleanupMemoryPath,
  namesIn,
  recallCleanup,
  rememberForCleanup,
  splitHistories,
} from '../events/memory.js';
import { type HistoryCheck, checkHistory } from '../events/whole.js';
import { type PalimtexConfig, ensureProjectIdentity } from '../project/index.js';
import { whyUnread } from '../snapshots/daily.js';
import {
  type FileSteps,
  type UnreadFile,
  answerLooks,
  oneLook,
  readDirIfThereLook,
  readTextLook,
  tryLooks,
} from '../util/file-steps.js';
import { listed, plural } from '../util/format.js';
import { fromProjectRel, toPosix } from '../util/paths.js';

/**
 * A record that says what is in use and could not be read, is damaged, or is not all there. It may
 * name anything, so cleanup keeps everything it could name.
 */
export interface CleanupNotChecked {
  /**
   * `history`: the event log; `rules`: the settings for what to keep; `last_time`: what was kept
   * when last seen; `open_pdf`: a viewer's record of the PDF it shows; `current_pdf`: which PDF of
   * a document is the current one; `daily_version`: a day's text version; `stored_version`: the
   * list of files of a version; `stored_file`: a stored file itself.
   */
  what:
    | 'history'
    | 'rules'
    | 'last_time'
    | 'open_pdf'
    | 'current_pdf'
    | 'daily_version'
    | 'stored_version'
    | 'stored_file';
  /** The file or folder, project-relative (for the log: not shown to people). */
  path: string;
  /** Why, in plain words. */
  why: string;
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
  open_pdf: () => 'which PDFs are open',
  current_pdf: () => 'which PDF is the current one',
  daily_version: (count) => plural(count, 'daily text version'),
  stored_version: (count) => plural(count, 'stored version'),
  stored_file: (count) => plural(count, 'stored file'),
};

/**
 * What a cleanup could not check, and why, as a sentence for people; empty when it checked
 * everything. The files are in `path`, for the log.
 */
export function describeNotChecked(items: readonly CleanupNotChecked[] = []): string {
  const parts = (Object.keys(NOT_CHECKED_WORDS) as Array<CleanupNotChecked['what']>).flatMap(
    (what) => {
      const same = items.filter((item) => item.what === what);
      const why = [...new Set(same.map((item) => item.why))].join(', ');
      return same.length > 0 ? [`${NOT_CHECKED_WORDS[what](same.length)} (${why})`] : [];
    },
  );
  return parts.length > 0
    ? `Could not check ${listed(parts)}, so everything that may still be needed was kept.`
    : '';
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
    ? `${listed(parts)} ${verb} kept for another copy of the history, such as another git branch.`
    : '';
}

/** `notChecked` and its sentence, for a plan or a result; nothing when everything was checked. */
export const saidNotChecked = (
  items: readonly CleanupNotChecked[],
): { notChecked?: CleanupNotChecked[]; note?: string } =>
  items.length > 0 ? { notChecked: [...items], note: describeNotChecked(items) } : {};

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
  /** Because of these nothing can be judged: every PDF and every version is kept. */
  held: CleanupNotChecked[];
}

/** A build's folder in the archive: `BLD-000001`, or `BLD-<person>-000001`. */
const BUILD_FOLDER = /^BLD-(?:[a-z0-9]+-)?\d+$/i;

export function* cleanupBasis(
  root: string,
  nowMs: number,
  options: { log?: EventLogRead; state?: ProjectedState; verified?: Set<string> } = {},
): FileSteps<CleanupBasis> {
  const config = ensureProjectIdentity(root);
  const log = options.log ?? readEvents(root);
  const state = options.state ?? projectState(log.events);
  const check = checkHistory(root, log, options.verified);
  const held: CleanupNotChecked[] = check.problems.map((problem) => ({
    what: 'history',
    path: ['palimtex/history', problem.path].filter(Boolean).join('/'),
    why: problem.why,
  }));
  if (config.retention!.madeAnew) {
    held.push({
      what: 'rules',
      path: 'palimtex/config.json',
      why: 'they were lost, and the usual ones are set now',
    });
  }
  const recalled = yield* recallCleanup(root);
  const memory = 'memory' in recalled ? recalled.memory : undefined;
  held.push(...missedMemory(root, recalled, nowMs));
  const aside = namesIn(check.aside);
  const others = new Set(
    splitHistories(memory?.histories ?? [], log.files).others.flatMap(({ keeps }) => keeps),
  );
  const mainState = check.main && projectState(check.main);
  if (held.every((item) => item.what !== 'history')) {
    const states = [state, ...(mainState ? [mainState] : [])];
    held.push(...(yield* unnamedPdf(root, states, new Set([...aside, ...others]))));
  }
  return {
    config,
    log,
    state,
    check,
    aside,
    others,
    held,
    ...(mainState ? { mainState } : {}),
    ...(memory ? { memory } : {}),
  };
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
 * A PDF in the archive that no history names: a part of the history that is not here made it (an
 * older copy, another git branch), and may keep PDFs and versions this one shows as unused.
 */
function* unnamedPdf(
  root: string,
  states: readonly ProjectedState[],
  elsewhere: ReadonlySet<string>,
): FileSteps<CleanupNotChecked[]> {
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
  for (const [index, answer] of (yield* answerLooks(days.map(readDirIfThereLook))).entries()) {
    const day = days[index]!;
    if ('error' in answer) return [notChecked(root, 'history', { file: day, error: answer.error })];
    for (const { name } of answer.value) {
      const dir = path.join(day, name);
      if (!BUILD_FOLDER.test(name) || recorded.has(dir) || elsewhere.has(name)) continue;
      if (yield* isBeingPublished(root, states[0]!, name)) continue;
      return [{ what: 'history', path: relativeTo(root, dir), why: 'entries are missing' }];
    }
  }
  return [];
}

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
    const { pid } = JSON.parse(locked!) as { pid: number };
    const { buildId: published } = JSON.parse(publishing!) as { buildId: string };
    return published === buildId && pid !== process.pid && isProcessAlive(pid);
  } catch {
    return false;
  }
}

/**
 * Whether people have not been told yet what a cleanup after a render could not do (`about`), and
 * notes that they are now: a lasting state is said once, not after every render.
 */
export function isNews(root: string, about: string): boolean {
  let news = about !== '';
  const note = (memory: CleanupMemory) => {
    news = about !== '' && memory.said !== about;
    if (about) memory.said = about;
    else delete memory.said;
  };
  withEventLock(root, () => rememberForCleanup(root, note));
  return news;
}
