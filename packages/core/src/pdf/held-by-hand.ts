import * as path from 'node:path';
import {
  type EventActor,
  type ProjectedState,
  projectState,
  readEvents,
  readState,
} from '../events/index.js';
import { readAsAt } from '../events/names.js';
import { listProjectRoots } from '../project/roots.js';
import { ShownNames } from '../revisions/shown.js';
import { CheckpointError, createCheckpoint } from '../snapshots/checkpoints.js';
import {
  type Held,
  type HeldBundle,
  type HeldWhy,
  noteSaid,
  readHeld,
  versionPath,
} from '../snapshots/held.js';
import { type SourceSnapshotManifest, getSourceSnapshot } from '../snapshots/index.js';
import { runFileSteps } from '../util/file-steps.js';
import { listed, localDateKey } from '../util/format.js';
import { rootStorageKey, toPosix } from '../util/paths.js';
import { readManifestOf, setPdfBuildPinned, versionsOf, whyNotThere } from './archive.js';
import type { PdfBuildRecord, PdfBuildType } from './builds.js';
import type { CleanupNotChecked } from './cleanup-checks.js';
import { oneCleanup } from './cleanup-parts.js';
import {
  type BroughtBack,
  type HeldTally,
  type Wanted,
  bringBack,
  daysHeld,
  daysLeft,
  deleteAll,
  isPdfHeld,
  partsOf,
  versionsHeld,
} from './give-back.js';
import { requirePerson } from './held-error.js';
import { heldManifests } from './unused-versions.js';

/** What people and agents do with the holding folder themselves: list it, put back, empty it. */

/** One thing that a cleanup removed and that can be put back. */
export interface HeldItem {
  what: 'pdf' | 'text';
  /** `BLD-…`, `SRC-…`, or for a daily text version its day. */
  id: string;
  /** Project-relative; undefined when nothing tells of which document it is. */
  rootTex?: string;
  /** The day it is of, `YYYY-MM-DD`: published, or saved. */
  day: string;
  buildType?: PdfBuildType;
  snapshotId: string;
  /** A text kept of one file, not a version of the paper: what it was called, and that file. */
  keptText?: { name: string; file: string };
  why: HeldWhy;
  removedAt: string;
  /** What that person, or agent, is called now. */
  removedBy?: string;
  /** About how long it is still held, by this computer's count. */
  daysLeft: number;
  /** Another computer set it aside, and its files have not arrived here. */
  isOnItsWay?: true;
}

const documentOf = (build: PdfBuildRecord): string =>
  toPosix(build.projectRootTex ?? build.rootTex);

/** What is held, the latest removed first: PDFs, each with its text, and other text versions. */
export function listHeld(root: string): HeldItem[] {
  const absRoot = path.resolve(root);
  const held = readHeld(absRoot);
  if (held.bundles.length === 0) return [];
  const state = readState(absRoot);
  const names = new ShownNames(state);
  const left = daysLeft(absRoot, held);
  const from = (relPath: string) => {
    const [copy] = held.copies.get(relPath) ?? [];
    const lists = ({ list }: HeldBundle) => list?.things.find(({ path: at }) => at === relPath);
    const bundle = copy?.bundle ?? held.bundles.find(lists)!;
    const { by, computer } = bundle.list ?? {};
    // Somebody else can have written the list.
    const isNamed = typeof by?.name === 'string' && by.name !== '';
    return {
      why: lists(bundle)?.why ?? 'unused',
      removedAt: bundle.at,
      ...(isNamed ? { removedBy: names.who(readAsAt(state.computers, by, computer)) } : {}),
      daysLeft: left(bundle),
      ...(copy ? {} : { isOnItsWay: true as const }),
    };
  };

  const known = [...state.pdfBuilds.values()].filter(
    (build) => whyNotThere(absRoot, build) !== undefined && isPdfHeld(held, build),
  );
  // Those of another git branch, as their own files tell. Not one with the number of another PDF
  // here: that would be put back in its place.
  const stored = new Set([...state.pdfBuilds.values()].flatMap(partsOf));
  const unknown = [...held.copies].flatMap(([relPath, [copy]]) => {
    const isKnown = stored.has(relPath) || state.pdfBuilds.has(path.posix.basename(relPath));
    const build = copy!.what === 'pdf' && !isKnown ? readManifestOf(copy!.file) : undefined;
    return build ? [build] : [];
  });
  const pdfs = [...known, ...unknown].map((build): HeldItem => ({
    what: 'pdf',
    id: build.buildId,
    rootTex: documentOf(build),
    day: localDateKey(new Date(build.publishedAt)),
    buildType: build.buildType,
    snapshotId: build.sourceSnapshotId,
    ...from(partsOf(build).at(-1)!),
  }));

  const told = new Set([...known, ...unknown].flatMap(versionsOf));
  const isAway = (snapshotId: string) => !getSourceSnapshot(absRoot, snapshotId);
  const days = daysHeld(held)
    .filter(({ version }) => isAway(version.snapshotId))
    .map(({ version, copy }): HeldItem => {
      const { rootTex, date, snapshotId } = version;
      return { what: 'text', id: date, rootTex, day: date, snapshotId, ...from(copy.path) };
    });
  for (const { snapshotId } of days) told.add(snapshotId);

  const others = [...versionsHeld(held).keys()].filter((id) => !told.has(id) && isAway(id));
  const manifests = runFileSteps(heldManifests(versionsHeld(held), others));
  const keptTexts = new Map<string, { rootTex: string; name: string; file: string }>();
  for (const { name, keptFile: file, documents } of state.checkpoints.values()) {
    if (!file) continue;
    for (const { rootTex, snapshotId } of documents)
      keptTexts.set(snapshotId, { rootTex, name, file });
  }
  const texts = others.map((snapshotId): HeldItem => {
    const manifest = manifests.get(snapshotId);
    const kept = keptTexts.get(snapshotId);
    const rootTex = kept?.rootTex ?? (manifest && documentOfVersion(absRoot, state, manifest));
    return {
      what: 'text',
      id: snapshotId,
      ...(rootTex ? { rootTex } : {}),
      day: manifest?.day?.date ?? localDateKey(new Date(manifest?.createdAt ?? 0)),
      snapshotId,
      ...(kept ? { keptText: { name: kept.name, file: kept.file } } : {}),
      ...from(versionPath(snapshotId)),
    };
  });
  return [...pdfs, ...days, ...texts].sort(
    (a, b) => b.removedAt.localeCompare(a.removedAt) || b.day.localeCompare(a.day),
  );
}

/** The document a version is of: what named it tells, else the file's name, where that is one's. */
function documentOfVersion(
  root: string,
  state: ProjectedState,
  { snapshotId, rootTex, day }: SourceSnapshotManifest,
): string | undefined {
  const build = [...state.pdfBuilds.values()].find((item) => versionsOf(item).includes(snapshotId));
  if (build) return documentOf(build);
  let roots: string[] = [];
  try {
    roots = listProjectRoots(root).map((item) => toPosix(item.path));
  } catch {
    // None are set up any more.
  }
  const same = roots.filter((item) =>
    day ? rootStorageKey(item) === day.document : path.posix.basename(item) === rootTex,
  );
  return same.length === 1 ? same[0] : undefined;
}

export interface PutBackResult extends BroughtBack {
  /** The names given, as they were given. */
  putBack: string[];
  notHeld: string[];
  /** What keeps each from now on, or that nothing does. */
  note?: string;
}

const NOTHING_KEEPS_THEM =
  'Nothing was pinned or made a checkpoint: what the rules do not keep is removed again by the next cleanup.';

/**
 * Put things back by hand: PDFs and text versions by ID, a day's version by its day and document
 * (`rootTex`), or `all`. By the rules they would go again with the next cleanup, so a PDF is
 * pinned and a text version becomes a checkpoint; with `all` neither, and it says so.
 */
export function putBackHeld(
  root: string,
  actor: EventActor,
  asked: { ids: readonly string[]; rootTex?: string } | 'all',
): PutBackResult {
  const absRoot = path.resolve(root);
  // Begun by another program meanwhile, a cleanup would take away again what is not pinned yet.
  return oneCleanup(absRoot, () => putBack(absRoot, actor, asked));
}

function putBack(
  absRoot: string,
  actor: EventActor,
  asked: Parameters<typeof putBackHeld>[2],
): PutBackResult {
  const items = listHeld(absRoot);
  const now = new Date().toISOString();
  if (asked === 'all') {
    const back = bringBack(absRoot, actor, { now, wanted: wantedOf(items) });
    const isBack = isBackIn(back);
    return {
      ...back,
      putBack: items.filter(isBack).map(({ id }) => id),
      notHeld: [],
      note: NOTHING_KEEPS_THEM,
    };
  }

  const rootTex = asked.rootTex && toPosix(path.normalize(asked.rootTex)).replace(/^\.\//, '');
  const isAsked = (item: HeldItem, id: string) =>
    item.id === id || (item.what === 'text' && item.snapshotId === id);
  const chosen = asked.ids.map((id) => ({
    id,
    item: items.find((item) => {
      const isDay = /^\d{4}-\d{2}-\d{2}$/.test(id);
      return isAsked(item, id) && (!isDay || !rootTex || item.rootTex === rootTex);
    }),
  }));
  const found = chosen.flatMap(({ item }) => item ?? []);
  const back = found.length > 0 ? bringBack(absRoot, actor, { now, wanted: wantedOf(found) }) : {};
  const isBack = isBackIn(back);
  for (const item of new Set(found.filter(isBack))) {
    if (item.what === 'pdf') pin(absRoot, actor, item.id);
    else if (item.rootTex) keepAsCheckpoint(absRoot, actor, item, item.rootTex);
  }
  return {
    ...back,
    putBack: chosen.filter(({ item }) => item && isBack(item)).map(({ id }) => id),
    notHeld: chosen.filter(({ item }) => !item).map(({ id }) => id),
  };
}

const wantedOf = (items: readonly HeldItem[]): Wanted => ({
  buildIds: items.filter((item) => item.what === 'pdf').map(({ id }) => id),
  snapshotIds: items.map(({ snapshotId }) => snapshotId),
  days: items.flatMap(({ id, day, rootTex }) =>
    id === day && rootTex ? { rootTex, date: day } : [],
  ),
});

const isBackIn =
  ({ cameBack }: BroughtBack) =>
  ({ what, id, snapshotId }: HeldItem): boolean =>
    (what === 'pdf' ? cameBack?.buildIds : cameBack?.snapshotIds)?.includes(
      what === 'pdf' ? id : snapshotId,
    ) ?? false;

function pin(root: string, actor: EventActor, buildId: string): void {
  const build = projectState(readEvents(root).events).pdfBuilds.get(buildId);
  if (build && !build.pinned) setPdfBuildPinned(root, actor, buildId, true);
}

/** A text kept of one file is one again, under its own name. */
function keepAsCheckpoint(
  root: string,
  actor: EventActor,
  { day, snapshotId, keptText }: HeldItem,
  rootTex: string,
): void {
  for (let nth = 1; ; nth += 1) {
    const name = `${keptText?.name ?? `Text of ${day}, put back`}${nth > 1 ? ` (${nth})` : ''}`;
    try {
      createCheckpoint(root, actor, {
        name,
        documents: [{ rootTex, snapshotId }],
        ...(keptText ? { keptFile: keptText.file } : {}),
      });
      return;
    } catch (error) {
      const isTaken = error instanceof CheckpointError && error.code === 'CHECKPOINT_NAME_TAKEN';
      if (!isTaken || nth > 100) throw error;
    }
  }
}

/** What {@link emptyHeld} would delete, and did. */
export interface EmptiedHeld extends BroughtBack {
  deletedForGood: HeldTally;
  /** When the first and the last of it were removed. */
  from?: string;
  to?: string;
  /** What could not be checked, when anything: it may name some of it. */
  notChecked?: CleanupNotChecked[];
  /** What stays, as it could not be looked at, and that in a sentence. */
  heldBack?: CleanupNotChecked[];
  note?: string;
}

const saidHeldBack = (heldBack: CleanupNotChecked[]): Pick<EmptiedHeld, 'heldBack' | 'note'> => {
  if (heldBack.length === 0) return {};
  const note = `Some of what earlier cleanups removed could not be looked at (${listed([...new Set(heldBack.map(({ why }) => why))])}), and stays.`;
  return { heldBack, note };
};

/**
 * Delete all that is held now, to free the space: only a person may, and their name is written
 * down after it. What is needed comes back first, so nothing needed is deleted. `isPlan`: only
 * say what would go.
 */
export function emptyHeld(
  root: string,
  actor: EventActor,
  { isPlan = false }: { isPlan?: boolean } = {},
): EmptiedHeld {
  const absRoot = path.resolve(root);
  if (!isPlan) requirePerson(actor, 'delete for good what cleanups removed');
  const times = datesOf(readHeld(absRoot));
  const now = new Date().toISOString();
  if (isPlan) {
    const { notChecked, tally, heldBack } = deleteAll(absRoot, actor, now, { isPlan });
    return {
      deletedForGood: tally,
      ...times,
      ...(notChecked ? { notChecked } : {}),
      ...saidHeldBack(heldBack),
    };
  }
  return oneCleanup(absRoot, () => {
    const back = bringBack(absRoot, actor, { now });
    const { notChecked, tally, bundles, heldBack } = deleteAll(absRoot, actor, now);
    if (bundles.length > 0) {
      try {
        noteSaid(absRoot, actor, { said: 'empty', bundles, ...tally });
      } catch {
        // It is done, whether that can be written down or not.
      }
    }
    return {
      ...back,
      deletedForGood: tally,
      ...times,
      ...(notChecked ? { notChecked } : {}),
      ...saidHeldBack(heldBack),
    };
  });
}

function datesOf({ bundles }: Held): { from?: string; to?: string } {
  const times = bundles.map(({ at }) => at).sort();
  return times.length > 0 ? { from: times[0]!, to: times.at(-1)! } : {};
}
