import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type PalimtexEvent,
  type ProjectedState,
  projectState,
  readEvents,
  withEventLock,
} from '../events/index.js';
import { rememberForCleanup } from '../events/memory.js';
import { assertNameIsFree } from '../events/naming.js';
import type { LeftoverBuildFolder } from '../project/scratch.js';
import { blobDigest, findBlob, isWholeBlob } from '../snapshots/blobs.js';
import { CheckpointError, findCheckpoint } from '../snapshots/checkpoints.js';
import { DAY_FILE, parseDayRecord, seenDay } from '../snapshots/daily.js';
import {
  type Held,
  type HeldBundle,
  type HeldCopy,
  NOTHING_HELD,
  deleteForGood,
  bundleNames,
  heldSteps,
  isOnItsWay,
  putInPlace,
  readHeld,
  sizeOnDisk,
  sizesOnDisk,
  versionPath,
} from '../snapshots/held.js';
import { getSourceSnapshot, parseSnapshotManifest } from '../snapshots/index.js';
import { readKeptText } from '../snapshots/kept-texts.js';
import { tidyStoredHere } from '../snapshots/stored-here.js';
import {
  type ResolvedTextVersion,
  TextVersionError,
  resolveTextVersion,
} from '../snapshots/versions.js';
import { whyNotWritten, writeFileAtomicSync } from '../util/atomic-file.js';
import {
  type FileSteps,
  isNotThere,
  lstatLook,
  readTextLook,
  runFileSteps,
  tryLooks,
} from '../util/file-steps.js';
import { fromProjectRel, isContained, rootStorageKey, toPosix } from '../util/paths.js';
import { fileAboutFolder } from '../util/this-computer.js';
import {
  type CurrentPdfs,
  type PdfArchiveCleanupPlan,
  type PdfBuildProtectionReason,
  type ViewerLeases,
  artifactByteSteps,
  buildPlanSteps,
  isPdfOf,
  pointToRestored,
  validateArchive,
  versionsOf,
  viewerLeaseSteps,
  whyNotRestored,
  whyNotThere,
} from './archive.js';
import type { PdfBuildRecord } from './builds.js';
import {
  type CleanupLaterOptions,
  type CleanupSteps,
  atOnce,
  laterOptions,
  oneCleanup,
  oneCleanupLater,
  part,
  runLater,
  runNow,
} from './cleanup-parts.js';
import {
  type CleanupBasis,
  type CleanupNotChecked,
  cleanupBasis,
  notChecked as notCheckedItem,
} from './cleanup-checks.js';
import {
  type AsIfThere,
  type HeldDay,
  type NamedVersions,
  type UnusedVersions,
  type VersionsInUse,
  digestsOf,
  unusedVersions,
  versionsInUse,
} from './unused-versions.js';

/**
 * What comes back from the holding folder (`../snapshots/held.ts`). Before each cleanup, and when
 * something is missing on opening, it is worked out what would be kept as if everything held were
 * in its place still, by the very rules a cleanup goes by, and all of that is put back. So a
 * cleanup that went by wrong records is undone once they are right.
 *
 * A reason brings a thing back: a rule that keeps it, something that names it, another known copy
 * of the history. A doubt does not (`not_checked`, rules that are in doubt, a version that waits
 * for its record): it only keeps things from being deleted for good. What a person removed by name
 * comes back when it is asked for.
 */

const folderOf = ({ artifacts }: PdfBuildRecord) => path.posix.dirname(artifacts.manifestRelPath);

/** Where a build's files are: its folder, and in older projects its PDF apart from that. */
export const partsOf = (build: PdfBuildRecord): string[] => {
  const { pdfRelPath } = build.artifacts;
  const folder = folderOf(build);
  return pdfRelPath && path.posix.dirname(pdfRelPath) !== folder ? [pdfRelPath, folder] : [folder];
};

/** Whether a PDF that is not in its place is held, or on its way there. */
export const isPdfHeld = (held: Held, build: PdfBuildRecord): boolean =>
  partsOf(build).some((part) => held.copies.has(part) || isOnItsWay(held, part));

/** Something asked for: it comes back whether anything keeps it or not. */
export interface Wanted {
  buildIds?: readonly string[];
  snapshotIds?: readonly string[];
  /** `rootTex`: project-relative. */
  days?: ReadonlyArray<{ rootTex: string; date: string }>;
}

/** A PDF that comes back: from the parts of it that are held, if it is not in its place already. */
interface PdfBack {
  buildId: string;
  /** Undefined for one that only another copy of the history knows. */
  build?: PdfBuildRecord;
  folder: string;
  /** The history says that its files are gone: it is told that they are not. */
  needsEntry: boolean;
}

/** What is to come back and cannot, or could not be put back. */
export interface NotBack {
  what: HeldCopy['what'];
  path: string;
  /** In plain words. */
  why: string;
}

/** The PDFs with what is held of them, and what a cleanup would do then. */
export interface PdfLook {
  /** As the project is once they are back. */
  basis: CleanupBasis;
  plan: PdfArchiveCleanupPlan;
  named: NamedVersions;
  back: PdfBack[];
  cannot: NotBack[];
  /**
   * What each PDF would be kept for if it were in its place, and those that might be, for something
   * that could not be checked.
   */
  reasons: Map<string, PdfBuildProtectionReason[]>;
  doubted: Set<string>;
  /** Those of which something is held or listed, and all of which is in its place. */
  whole: Set<string>;
}

/** The same with the versions, days and stored files. */
export interface HeldLook extends PdfLook {
  use: VersionsInUse;
  unused: UnusedVersions;
  days: HeldDay[];
  asIf: AsIfThere;
}

const isRuleOfAge = ({ kind }: PdfBuildProtectionReason) =>
  kind === 'recent_retention' || kind === 'daily_canonical_retention';
const isRemoved = ({ artifactLifecycle }: PdfBuildRecord) => artifactLifecycle === 'removed';
const isInDoubt = ({ held }: CleanupBasis, about: 'history' | 'rules') =>
  held.some(({ what }) => what === about);

/** The state with some PDFs counted as kept, and some as removed. */
function stateWith(
  state: ProjectedState,
  { kept, removed }: { kept: ReadonlySet<string>; removed: ReadonlySet<string> },
): ProjectedState {
  if (kept.size + removed.size === 0) return state;
  const pdfBuilds = new Map(state.pdfBuilds);
  for (const [buildId, build] of pdfBuilds) {
    const artifactLifecycle = kept.has(buildId)
      ? 'retained'
      : removed.has(buildId)
        ? 'removed'
        : build.artifactLifecycle;
    if (artifactLifecycle !== build.artifactLifecycle) {
      pdfBuilds.set(buildId, { ...build, artifactLifecycle });
    }
  }
  return { ...state, pdfBuilds };
}

/** Whether a PDF went by its name: only a person brings it back. */
function wentByName(build: PdfBuildRecord, held: Held, basis: CleanupBasis): boolean {
  const listed = held.copies.get(folderOf(build))?.[0]?.listed;
  return listed ? listed.why === 'asked' : wasToldByName(build, basis);
}

/** The same, as the history tells it. */
function wasToldByName(build: PdfBuildRecord, { log }: CleanupBasis): boolean {
  const removal = log.events
    .filter((event) => event.type === 'pdf.build_artifacts_removed')
    .filter((event) => event.payload.buildId === build.buildId)
    .at(-1);
  return removal?.payload.forced === true;
}

/** The PDFs a bundle has a part of, or lists, and of each the parts that are not in their place. */
function* pdfsSeen(
  root: string,
  builds: readonly PdfBuildRecord[],
  held: Held,
  inArchive: ReadonlySet<string> | undefined,
): FileSteps<Array<{ build: PdfBuildRecord; lacks: string[] }>> {
  if (held.bundles.length === 0) return [];
  const listed = new Set(
    held.bundles.flatMap(({ list }) => list?.things.map((thing) => thing.path) ?? []),
  );
  const seen = builds.filter((build) =>
    partsOf(build).some((part) => held.copies.has(part) || listed.has(part)),
  );
  // Nothing is asked for in a folder that is known not to be there.
  const isGone = (file: string) => {
    const folder = path.dirname(fromProjectRel(root, file));
    return inArchive !== undefined && isInArchive(file) && !inArchive.has(folder);
  };
  const files = seen.flatMap(filesOf);
  const asked = files.filter((file) => !isGone(file));
  const there = yield* tryLooks(asked.map((file) => lstatLook(fromProjectRel(root, file))));
  const missing = new Set([...files.filter(isGone), ...asked.filter((_file, i) => !there[i])]);
  return seen.map((build) => ({ build, lacks: partsLacking(build, (file) => missing.has(file)) }));
}

const isInArchive = (file: string) => file.startsWith('palimtex/build/archive/');

const filesOf = ({ artifacts }: PdfBuildRecord): string[] =>
  [artifacts.manifestRelPath, artifacts.pdfRelPath, artifacts.synctexRelPath].filter(
    (file): file is string => Boolean(file),
  );

/** The parts of a build with a file missing in its place. */
const partsLacking = (build: PdfBuildRecord, isMissing: (file: string) => boolean): string[] =>
  partsOf(build).filter((part) =>
    filesOf(build).some(
      (file) => (file === part || file.startsWith(`${part}/`)) && isMissing(file),
    ),
  );

/**
 * Look at the PDFs as if those held were in their place: which come back, and which a cleanup
 * removes once they have. With nothing held this is what a cleanup does, and no more.
 */
export function* lookAtPdfs(
  root: string,
  now: string,
  basis: CleanupBasis,
  leases: ViewerLeases,
  leftovers: LeftoverBuildFolder[],
  bytes: ReadonlyMap<string, number>,
  held: Held,
  wanted: Wanted = {},
): FileSteps<PdfLook> {
  const { state, mainState } = basis;
  const builds = [...state.pdfBuilds.values()];
  const seen = yield* pdfsSeen(root, builds, held, basis.inArchive);
  const canBeWhole = seen.filter(({ lacks }) => lacks.every((part) => held.copies.has(part)));
  const sizes = new Map(bytes);
  for (const { build, lacks } of canBeWhole.filter((item) => item.lacks.length > 0)) {
    const listed = lacks.map((part) => held.copies.get(part)![0]!.listed?.bytes ?? 0);
    sizes.set(
      build.buildId,
      listed.reduce((sum, size) => sum + size, bytes.get(build.buildId)!),
    );
  }
  /** Held although the history calls them kept, and they do not come back. */
  const stayAway = new Set<string>();
  const basisWith = (kept: ReadonlySet<string>): CleanupBasis => ({
    ...basis,
    state: stateWith(state, { kept, removed: stayAway }),
    ...(mainState ? { mainState: stateWith(mainState, { kept, removed: stayAway }) } : {}),
  });
  const current: CurrentPdfs = new Map();
  const planWith = (kept: ReadonlySet<string>) =>
    buildPlanSteps(root, now, { ...basisWith(kept), current }, leases, leftovers, sizes);

  const isWanted = ({ buildId }: PdfBuildRecord) => wanted.buildIds?.includes(buildId) ?? false;
  const mayReturn = canBeWhole.filter(
    ({ build }) => isWanted(build) || !wentByName(build, held, basis),
  );
  const gone = mayReturn.filter(({ build }) => isRemoved(build)).map(({ build }) => build);
  const all = new Set(gone.map(({ buildId }) => buildId));
  let { plan, versions: named } = yield* planWith(all);
  const isDoubt = ({ kind }: PdfBuildProtectionReason) => kind === 'not_checked';
  const doubted = new Set(
    plan.builds.filter((item) => item.reasons.some(isDoubt)).map(({ buildId }) => buildId),
  );
  const areRulesInDoubt = isInDoubt(basis, 'rules');
  const reasons = new Map(
    plan.builds.map((item) => [
      item.buildId,
      item.reasons.filter((why) => !isDoubt(why) && !(areRulesInDoubt && isRuleOfAge(why))),
    ]),
  );
  const isKept = (build: PdfBuildRecord) =>
    isWanted(build) || reasons.get(build.buildId)!.length > 0;

  // Without its text a PDF cannot be called kept.
  const texts = [...new Set(gone.flatMap(versionsOf))].filter(
    (id) => !held.copies.has(versionPath(id)),
  );
  const lists = yield* tryLooks(
    texts.map((id) => lstatLook(fromProjectRel(root, `${versionPath(id)}/manifest.json`))),
  );
  const isNowhere = new Set(texts.filter((_id, index) => !lists[index]));
  const cannot: NotBack[] = [];
  const returned = new Set<string>();
  for (const build of gone.filter(isKept)) {
    if (!versionsOf(build).some((id) => isNowhere.has(id))) returned.add(build.buildId);
    else cannot.push({ what: 'pdf', path: folderOf(build), why: 'its text is not stored' });
  }
  // The history calls these kept. In doubt itself, that alone is no reason.
  const missing = canBeWhole.filter(({ build, lacks }) => !isRemoved(build) && lacks.length > 0);
  for (const item of missing) {
    const comes = mayReturn.includes(item) && (isKept(item.build) || !isInDoubt(basis, 'history'));
    if (!comes) stayAway.add(item.build.buildId);
  }
  if (returned.size < all.size || stayAway.size > 0) {
    ({ plan, versions: named } = yield* planWith(returned));
  }

  const back: PdfBack[] = [...gone, ...missing.map(({ build }) => build)]
    .filter(({ buildId }) => (returned.has(buildId) || !all.has(buildId)) && !stayAway.has(buildId))
    .map((build) => ({
      buildId: build.buildId,
      build,
      folder: folderOf(build),
      needsEntry: isRemoved(build),
    }));
  // One that only another copy of the history knows, and keeps.
  const known = new Set(builds.flatMap(partsOf));
  for (const [folder, [copy]] of held.copies) {
    if (copy!.what !== 'pdf' || known.has(folder)) continue;
    // As that copy names it: here another PDF can have the number.
    const buildId = path.posix.basename(folder);
    if (copy!.listed?.why === 'asked') continue;
    if (!basis.others.has(buildId) && !basis.aside.has(buildId)) continue;
    const [there] = yield* tryLooks([lstatLook(fromProjectRel(root, `${folder}/manifest.json`))]);
    if (!there) back.push({ buildId, folder, needsEntry: false });
  }

  // The history says that these went, and their files are still in place: a removal that was
  // stopped half way, or a co-author's. They go now, unless something keeps them.
  const isInPlace = (build: PdfBuildRecord) =>
    bytes.get(build.buildId)! > 0 ||
    basis.inArchive?.has(fromProjectRel(root, folderOf(build))) === true;
  const lying = builds.filter(
    (build) => isRemoved(build) && !returned.has(build.buildId) && isInPlace(build),
  );
  if (lying.length > 0) {
    const kept = yield* planWith(new Set([...returned, ...lying.map(({ buildId }) => buildId)]));
    const goes = new Set(
      lying
        .filter((build) => {
          const why = kept.plan.builds.find((item) => item.buildId === build.buildId)!.reasons;
          // By name it went whatever else kept it, but for these.
          const holds = ['checkpoint', 'other_history', 'not_checked'];
          return wasToldByName(build, basis)
            ? !why.some(({ kind }) => holds.includes(kind))
            : why.length === 0;
        })
        .map(({ buildId }) => buildId),
    );
    plan = withAlsoGoing(plan, goes);
  }
  // Where two had one folder, what is there can be the other one.
  const isOnlyOne = (build: PdfBuildRecord) =>
    builds.filter((other) => folderOf(other) === folderOf(build)).length === 1;
  const whole = new Set(
    seen
      .filter(({ build, lacks }) => lacks.length === 0 && isOnlyOne(build))
      .map(({ build }) => build.buildId),
  );
  return { basis: basisWith(returned), plan, named, back, cannot, reasons, doubted, whole };
}

/** The plan with these PDFs among those that go. */
function withAlsoGoing(
  plan: PdfArchiveCleanupPlan,
  goes: ReadonlySet<string>,
): PdfArchiveCleanupPlan {
  if (goes.size === 0) return plan;
  const builds = plan.builds.map((item) =>
    goes.has(item.buildId) ? { ...item, eligible: true } : item,
  );
  const eligibleBuilds = builds.filter((item) => item.eligible);
  const eligibleBytes = eligibleBuilds.reduce((sum, item) => sum + item.bytes, 0);
  return { ...plan, builds, eligibleBuilds, eligibleBytes };
}

/** The versions that are held, by their ID. */
export const versionsHeld = ({ copies }: Held): Map<string, HeldCopy[]> =>
  new Map(
    [...copies]
      .filter(([, [copy]]) => copy!.what === 'version')
      .map(([relPath, found]) => [path.posix.basename(relPath), found]),
  );

export const daysHeld = (held: Held): readonly HeldDay[] => runFileSteps(asIfThereSteps(held)).days;

/** The held versions, days and stored files, as the rules for versions look at them. */
function* asIfThereSteps(held: Held): FileSteps<AsIfThere> {
  const versions = versionsHeld(held);
  const files = new Map<string, HeldCopy[]>();
  const records: Array<{ record: string; date: string; copy: HeldCopy }> = [];
  for (const [relPath, copies] of held.copies) {
    const name = path.posix.basename(relPath);
    const { what } = copies[0]!;
    if (what === 'file') files.set(blobDigest(name), copies);
    const date = DAY_FILE.exec(name)?.[1];
    if (what === 'day' && date) {
      const record = `${path.posix.basename(path.posix.dirname(relPath))}/${name}`;
      records.push(...copies.map((copy) => ({ record, date, copy })));
    }
  }
  const texts = yield* tryLooks(records.map(({ copy }) => readTextLook(copy.file)));
  const days = new Map<string, HeldDay>();
  for (const [index, { record, date, copy }] of records.entries()) {
    const version = parseDayRecord(texts[index] ?? '', date);
    const known = days.get(record);
    if (version && (!known || known.version.savedAt < version.savedAt)) {
      days.set(record, { record, version, copy });
    }
  }
  return { versions, files, days: [...days.values()] };
}

/** Look at the whole paper as if everything held were in its place ({@link lookAtPdfs}). */
export function* lookWithHeld(
  root: string,
  now: string,
  basis: CleanupBasis,
  leases: ViewerLeases,
  leftovers: LeftoverBuildFolder[],
  bytes: ReadonlyMap<string, number>,
  held: Held,
  wanted: Wanted = {},
): FileSteps<HeldLook> {
  const pdfs = yield* lookAtPdfs(root, now, basis, leases, leftovers, bytes, held, wanted);
  const asIf = yield* asIfThereSteps(held);
  const wantedDays = asIf.days.filter(({ version }) =>
    wanted.days?.some((day) => day.rootTex === version.rootTex && day.date === version.date),
  );
  for (const snapshotId of [
    ...(wanted.snapshotIds ?? []),
    ...wantedDays.map(({ version }) => version.snapshotId),
  ]) {
    pdfs.named.needed.add(snapshotId);
  }
  const { named, plan } = pdfs;
  const also = held.bundles.length > 0 ? asIf : undefined;
  const use = yield* versionsInUse(root, pdfs.basis, named, plan.notChecked ?? [], now, also);
  const unused = yield* unusedVersions(
    root,
    pdfs.basis,
    use,
    now,
    also && {
      held: also,
      // eslint-disable-next-line require-yield -- they are known here
      *gone() {
        return also.versions;
      },
    },
  );
  return { ...pdfs, use, unused, asIf, days: [...new Set([...use.daysBack, ...wantedDays])] };
}

/** What came back, and what could not. */
export interface BroughtBack {
  cameBack?: {
    buildIds: string[];
    snapshotIds: string[];
    dailyVersions: Array<{ rootTex: string; date: string }>;
    /** How many text versions that is, for people: without the text that belongs to a PDF. */
    versions: number;
    /** Stored files. */
    files: number;
  };
  notBack?: NotBack[];
  /** Asked for, and listed as set aside by another computer whose files have not arrived. */
  isOnItsWay?: true;
}

interface LookOptions {
  now: string;
  startedAt?: string;
  verified?: Set<string>;
}

const PUBLISH = { lockName: 'build-publish.lock', timeoutMs: 10_000 } as const;

/** Put back what is needed after all, and what is asked for (`wanted`): at once. */
export function bringBack(
  root: string,
  actor: EventActor,
  options: LookOptions & { wanted?: Wanted },
): BroughtBack {
  if (bundleNames(root).length === 0) return {};
  assertNameIsFree(root, actor);
  return withEventLock(root, () => runNow(bringBackSteps(root, actor, options)).back, PUBLISH);
}

/**
 * {@link bringBack} as a part of a cleanup, which asked for the person's name first; also how the
 * paper looked, unless that changed it. In this order: stored files, versions, days, PDFs, then the
 * entry that the PDFs are there again; so whatever is in place has what it needs, and one that is
 * stopped is gone on with by the next. Nothing in place is written over but a day's record by a
 * later one, also when an earlier one is asked for: then its text comes back, and the day keeps its
 * record.
 */
export function* bringBackSteps(
  root: string,
  actor: EventActor,
  options: LookOptions & { wanted?: Wanted },
): CleanupSteps<{ back: BroughtBack; look?: HeldLook }> {
  const { wanted } = options;
  if (bundleNames(root).length === 0) return { back: {} };
  let looked: HeldLook | undefined;
  const cameBack = {
    buildIds: [] as string[],
    snapshotIds: [] as string[],
    dailyVersions: [] as Array<{ rootTex: string; date: string }>,
    versions: 0,
    files: 0,
  };
  let notBack: NotBack[] = [];
  let isAway = false;
  /** The texts of the days and of the PDFs that came back, and the PDFs the history is told of. */
  const ofDays: string[] = [];
  const ofPdfs = new Set<string>();
  const told: string[] = [];

  /** Moves the latest copy that is whole back. */
  const put = (
    copies: readonly HeldCopy[],
    isWhole: (copy: HeldCopy) => boolean,
    move = (copy: HeldCopy) => putInPlace(root, copy),
  ): boolean => {
    const copy = copies.find(isWhole);
    const { what, path: relPath } = copies[0]!;
    if (!copy) {
      const why = copies.some(isArriving) ? 'not all of it has arrived' : 'damaged';
      notBack.push({ what, path: relPath, why });
    } else {
      try {
        return move(copy);
      } catch (error) {
        notBack.push({ what, path: relPath, why: whyNotWritten(error) });
      }
    }
    return false;
  };

  yield* part(root, actor, {
    name: 'what comes back',
    look: function* () {
      const held = yield* heldSteps(root);
      return { held, look: yield* lookNowSteps(root, options, held, wanted) };
    },
    act: function* ({ held, look }, history) {
      looked = look;
      notBack = [...look.cannot];
      const versions: string[] = [];
      const days: HeldDay[] = [];
      try {
        for (const digest of look.unused.comesBack.files) {
          const isBack = put(look.asIf.files.get(digest)!, ({ file }) => isWholeBlob(file));
          if (isBack) cameBack.files += 1;
          yield;
        }
        for (const snapshotId of look.unused.comesBack.versions) {
          const isWhole = ({ file }: HeldCopy) => isWholeVersion(file, snapshotId);
          if (put(look.asIf.versions.get(snapshotId)!, isWhole)) versions.push(snapshotId);
          yield;
        }
        for (const day of look.days) {
          const move = () => putInPlace(root, day.copy, { over: true });
          // Where the day has a record as late as this one, only the text comes back.
          if (isLaterThanThere(root, day) && put([day.copy], () => true, move)) days.push(day);
          yield;
        }
      } finally {
        rememberBack(root, versions, days);
        cameBack.snapshotIds.push(...versions);
        for (const { version } of days) {
          cameBack.dailyVersions.push({ rootTex: version.rootTex, date: version.date });
          ofDays.push(version.snapshotId);
        }
      }

      for (const { buildId, build, folder, needsEntry } of look.back) {
        const isMissing = (file: string) => !fs.existsSync(fromProjectRel(root, file));
        const lacks = build ? partsLacking(build, isMissing) : [folder];
        const pdfPath = build?.artifacts.pdfRelPath;
        const isBack =
          lacks.length === 0 ||
          put(
            held.copies.get(lacks[0]!)!,
            ({ bundle }) => {
              const lies = liesAt(root, held, lacks, bundle.name);
              const stored = validateArchive(root, fromProjectRel(root, folder), pdfPath, lies);
              return stored !== null && (!build || isPdfOf(stored, build));
            },
            ({ bundle }) => {
              for (const item of lacks) putInPlace(root, copyIn(held, item, bundle.name));
              return true;
            },
          );
        if (isBack) {
          // With nothing lacking any more, another PDF of its number may have come to its place.
          const isToCheck = needsEntry || lacks.length === 0;
          const why = build && isToCheck ? whyNotRestored(root, build) : undefined;
          if (why) notBack.push({ what: 'pdf', path: folder, why });
          else {
            cameBack.buildIds.push(buildId);
            for (const snapshotId of build ? versionsOf(build) : []) ofPdfs.add(snapshotId);
            if (needsEntry) {
              told.push(buildId);
              history.tell({
                type: 'pdf.build_artifacts_restored',
                payload: { buildId },
                at: afterItsLast(history.events, buildId, options.now),
              });
            }
          }
        }
        yield;
      }
      isAway = isStillAway(root, look.basis.state, held, wanted);
    },
  });
  if (told.length > 0) yield* atOnce(root, () => pointToRestored(root, told));

  cameBack.versions = new Set([
    ...cameBack.snapshotIds.filter((snapshotId) => !ofPdfs.has(snapshotId)),
    ...ofDays,
  ]).size;
  const isAny = Object.values(cameBack).some((items) =>
    typeof items === 'number' ? items > 0 : items.length > 0,
  );
  const isSame = !isAny && notBack.length === 0 && !wanted;
  return {
    back: {
      ...(isAny ? { cameBack } : {}),
      ...(notBack.length > 0 ? { notBack } : {}),
      ...(isAway ? { isOnItsWay: true } : {}),
    },
    ...(isSame && looked ? { look: looked } : {}),
  };
}

/**
 * The time for an entry about a PDF's files: now, or right after the last such entry when that is
 * later, by the clock of another computer. The later one of the two says whether they are there.
 */
export function afterItsLast(
  events: readonly PalimtexEvent[],
  buildId: string,
  now: string,
): string {
  const times = events
    .filter(
      ({ type, payload }) => type.startsWith('pdf.build_artifacts_') && payload.buildId === buildId,
    )
    .map(({ at }) => Date.parse(at));
  const last = times.reduce((a, b) => Math.max(a, b), -Infinity);
  return last >= Date.parse(now) ? new Date(last + 1).toISOString() : now;
}

/** Whether a day's record is later than the one in its place; one that cannot be read may be late. */
function isLaterThanThere(root: string, { version, copy }: HeldDay): boolean {
  try {
    const text = fs.readFileSync(fromProjectRel(root, copy.path), 'utf8');
    const there = parseDayRecord(text, version.date);
    return there !== null && there.savedAt < version.savedAt;
  } catch (error) {
    return isNotThere(error);
  }
}

function isWholeVersion(folder: string, snapshotId: string): boolean {
  try {
    const text = fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8');
    return parseSnapshotManifest(text, snapshotId) !== null;
  } catch {
    return false;
  }
}

/** The copy of a part in this bundle, else the latest. */
const copyIn = (held: Held, part: string, bundle: string): HeldCopy => {
  const copies = held.copies.get(part)!;
  return copies.find((copy) => copy.bundle.name === bundle) ?? copies[0]!;
};

/** Where the files of a PDF lie while these parts of it are held, whole or not. */
const liesAt =
  (root: string, held: Held, parts: readonly string[], bundle: string) =>
  (relPath: string): string => {
    const part = parts.find((item) => relPath === item || relPath.startsWith(`${item}/`));
    const place = fromProjectRel(root, relPath);
    if (part === undefined || fs.existsSync(place)) return place;
    return fromProjectRel(copyIn(held, part, bundle).file, relPath.slice(part.length + 1));
  };

/** What is back is no longer on its way out: gone after this, it is missed. */
function rememberBack(root: string, snapshotIds: readonly string[], days: readonly HeldDay[]) {
  if (snapshotIds.length + days.length === 0) return;
  rememberForCleanup(root, (memory) => {
    for (const snapshotId of snapshotIds) delete memory.leaving?.[snapshotId];
    for (const { record, version } of days) {
      const document = path.posix.dirname(record);
      const name = path.posix.basename(record, '.json');
      delete memory.removedDays?.[document]?.[name];
      (memory.days[document] ??= {})[name] = seenDay(version);
    }
  });
}

/** Whether less of a thing is here than its bundle's list says: the rest is still arriving. */
const isArriving = ({ file, listed }: HeldCopy) =>
  listed !== undefined && sizeOnDisk(file) < listed.bytes;

/** Whether a thing is in its place: of a folder, which can be there without its files, its list. */
const isThere = (root: string, relPath: string): boolean =>
  fs.existsSync(
    fromProjectRel(root, path.posix.extname(relPath) ? relPath : `${relPath}/manifest.json`),
  );

/** Whether something asked for is not here yet, with every stored file of a version. */
function isStillAway(
  root: string,
  state: ProjectedState,
  held: Held,
  wanted: Wanted | undefined,
): boolean {
  if (!wanted) return false;
  const builds = (wanted.buildIds ?? []).flatMap((buildId) => state.pdfBuilds.get(buildId) ?? []);
  const files = [...(wanted.snapshotIds ?? []), ...builds.map((build) => build.sourceSnapshotId)]
    .flatMap((snapshotId) => digestsOf(getSourceSnapshot(root, snapshotId) ?? undefined))
    .filter((digest) => !findBlob(root, digest))
    .flatMap((digest) => [digest, `${digest}.gz`])
    .map((name) => `palimtex/snapshots/blobs/${name}`);
  return [...wantedPaths(state, wanted), ...files].some((relPath) => {
    // Of what came back the copy is gone from its bundle.
    const left = (held.copies.get(relPath) ?? []).filter(({ file }) => fs.existsSync(file));
    if (left.length > 0) return left.every(isArriving);
    return isOnItsWay(held, relPath) && !isThere(root, relPath);
  });
}

/** Where what is asked for would be. */
function wantedPaths(state: ProjectedState, wanted: Wanted = {}): string[] {
  const builds = (wanted.buildIds ?? []).flatMap((buildId) => state.pdfBuilds.get(buildId) ?? []);
  return [
    ...builds.flatMap(partsOf),
    ...[...(wanted.snapshotIds ?? []), ...builds.flatMap(versionsOf)].map(versionPath),
    ...(wanted.days ?? []).map(
      ({ rootTex, date }) => `palimtex/snapshots/daily/${rootStorageKey(rootTex)}/${date}.json`,
    ),
  ];
}

/** Said of what was set aside on another computer and has not arrived here. */
export const ON_ITS_WAY =
  'This version is still on its way from another computer. Try again when the folder has finished syncing.';

/** A version with its list of files or one of its files not in its place. */
function isVersionMissing(root: string, snapshotId: string): boolean {
  const manifest = getSourceSnapshot(root, snapshotId);
  if (!manifest) return true;
  // Versions of schema 1 hold their files themselves.
  return (
    manifest.schemaVersion > 1 && digestsOf(manifest).some((digest) => !findBlob(root, digest))
  );
}

/**
 * Something is about to be opened: what of it is missing, and held, is put back, whether a rule
 * keeps it or not (the next cleanup sets it aside again when nothing does). Gives why it is still
 * missing, in a sentence, when the holding folder can tell; nothing is looked at when all is there.
 */
export function openHeld(root: string, actor: EventActor, asked: Wanted): string | undefined {
  const absRoot = path.resolve(root);
  const pdfBuilds = asked.buildIds?.length
    ? projectState(readEvents(absRoot).events).pdfBuilds
    : undefined;
  const isPdfMissing = (buildId: string) => {
    const build = pdfBuilds?.get(buildId);
    return build !== undefined && whyNotThere(absRoot, build) !== undefined;
  };
  const wanted: Wanted = {
    buildIds: asked.buildIds?.filter(isPdfMissing),
    snapshotIds: asked.snapshotIds?.filter((id) => isVersionMissing(absRoot, id)),
    days: asked.days,
  };
  if (!Object.values(wanted).some((items: unknown[] | undefined) => items?.length)) {
    return undefined;
  }
  const { isOnItsWay: isAway, notBack = [] } = bringBack(absRoot, actor, {
    now: new Date().toISOString(),
    wanted,
  });
  if (isAway) return ON_ITS_WAY;
  const paths = wantedPaths(projectState(readEvents(absRoot).events), wanted);
  const failed = notBack.find((item) => paths.includes(item.path) || item.what === 'file');
  return failed && `A cleanup removed this version, and it could not be put back: ${failed.why}.`;
}

/** {@link resolveTextVersion}, also for a day or version that a cleanup set aside. */
export function findTextVersion(
  root: string,
  actor: EventActor,
  rootTex: string,
  version: string,
): ResolvedTextVersion {
  try {
    return resolveTextVersion(root, rootTex, version);
  } catch (error) {
    if (!(error instanceof TextVersionError) || error.code !== 'VERSION_NOT_FOUND') throw error;
    const document = toPosix(path.normalize(rootTex)).replace(/^\.\//, '');
    const value = version.trim();
    const open = (wanted: Wanted) => {
      const why = openHeld(root, actor, wanted);
      if (why) throw new TextVersionError('VERSION_NOT_HERE', why);
    };
    const snapshotIds = /^SRC-/.test(value) ? heldVersionsNamed(root, value) : [];
    const isDay = /^\d{4}-\d{2}-\d{2}$/.test(value);
    open({ snapshotIds, days: isDay ? [{ rootTex: document, date: value }] : [] });
    const found = resolveTextVersion(root, rootTex, snapshotIds[0] ?? version);
    // The day's record is back; its text may not be.
    open({ snapshotIds: [found.snapshotId] });
    return found;
  }
}

/** {@link readKeptText}, also for one whose text a cleanup set aside. */
export function findKeptText(
  root: string,
  actor: EventActor,
  idOrName: string,
): ReturnType<typeof readKeptText> {
  try {
    return readKeptText(root, idOrName);
  } catch (error) {
    if (!(error instanceof CheckpointError) || error.code !== 'KEPT_TEXT_NOT_HERE') throw error;
    const state = projectState(readEvents(path.resolve(root)).events);
    const { documents } = findCheckpoint(state, idOrName)!;
    const why = openHeld(root, actor, {
      snapshotIds: documents.map(({ snapshotId }) => snapshotId),
    });
    if (why) throw new CheckpointError('KEPT_TEXT_NOT_HERE', why);
    return readKeptText(root, idOrName);
  }
}

/** The held or listed versions whose ID starts so, when it is only one. */
function heldVersionsNamed(root: string, start: string): string[] {
  const { copies, bundles } = readHeld(path.resolve(root));
  const paths = [
    ...copies.keys(),
    ...bundles.flatMap(({ list }) => list?.things.map((thing) => thing.path) ?? []),
  ];
  const found = [...new Set(paths.filter((item) => item.startsWith(versionPath(start))))];
  return found.length === 1 ? found.map((item) => path.posix.basename(item)) : [];
}

/** How many PDFs and text versions, and their size on disk with all that belongs to them. */
export interface HeldTally {
  pdfs: number;
  /** A PDF's own text is no version apart, nor is a day whose text is counted already. */
  versions: number;
  bytes: number;
}

/** How long things are held, by each computer's own count. */
const HELD_FOR_MS = 30 * 24 * 3_600_000;
/** A look counts the time since the last one, a week at most: this computer's clock may be wrong. */
const COUNTED_AT_MOST_MS = 7 * 24 * 3_600_000;
const LOOK_EVERY_MS = 3_600_000;

/**
 * This computer's count, in its user's folder and never in the project: how long each bundle has
 * been seen here. Without one (a new computer, a moved project, a sandbox) it begins anew, which
 * only keeps things longer.
 */
interface HeldCount {
  schemaVersion: number;
  lastLook: string;
  /** By the bundle's name, in ms. */
  waited: Record<string, number>;
}

const countPath = (root: string) => fileAboutFolder(root, 'held', '.json');

function* countSteps(root: string): FileSteps<HeldCount | undefined> {
  const [text] = yield* tryLooks([readTextLook(countPath(root))]);
  try {
    const count = JSON.parse(text ?? '') as HeldCount;
    const isCount = count.schemaVersion === 1 && Number.isFinite(Date.parse(count.lastLook));
    return isCount && typeof count.waited === 'object' ? count : undefined;
  } catch {
    return undefined;
  }
}

/** The count with the time since the last look added. A last look later than now is not trusted. */
function countedTo(
  now: string,
  bundles: readonly string[],
  count: HeldCount | undefined,
): HeldCount {
  const since = Date.parse(now) - Date.parse(count?.lastLook ?? now);
  const passed = Math.min(Math.max(since, 0), COUNTED_AT_MOST_MS);
  const waited = bundles.map((name) => {
    const before = count?.waited[name];
    return [name, before === undefined ? 0 : before + passed] as const;
  });
  return { schemaVersion: 1, lastLook: now, waited: Object.fromEntries(waited) };
}

/** Count this look at the holding folder, once an hour. Never throws. */
export function countLook(root: string, now: string, bundles = bundleNames(root)): HeldCount {
  const before = runFileSteps(countSteps(root));
  const count = countedTo(now, bundles, before);
  const since = Date.parse(now) - Date.parse(before?.lastLook ?? now);
  const known = Object.keys(before?.waited ?? {});
  const isSame = [...bundles].sort().join() === known.sort().join();
  if (isSame && since >= 0 && since < LOOK_EVERY_MS) return count;
  try {
    if (bundles.length > 0) writeFileAtomicSync(countPath(root), `${JSON.stringify(count)}\n`);
    else fs.rmSync(countPath(root), { force: true });
  } catch {
    // Counted the next time.
  }
  return count;
}

const dueIn = (held: Held, { waited }: HeldCount): HeldBundle[] =>
  held.bundles.filter(({ name }) => waited[name]! >= HELD_FOR_MS);

/**
 * Of these bundles those that could be listed whole: one with a folder that could not seems to
 * have less than it has, or nothing, and nothing of it is deleted. `heldBack`: what could not be
 * listed, when something in these bundles stays for it ({@link goesForGood}).
 */
function listedWhole(
  root: string,
  held: Held,
  asked: readonly HeldBundle[],
): { bundles: HeldBundle[]; heldBack: CleanupNotChecked[] } {
  if (held.unread.length === 0) return { bundles: [...asked], heldBack: [] };
  const bundles = asked.filter(
    ({ dir }) => !held.unread.some(({ file }) => isContained(dir, file)),
  );
  const mayBeNeeded = [...held.copies.values()].some((copies) =>
    copies.some((copy) => isNeededByOthers(copy) && asked.includes(copy.bundle)),
  );
  const isAny = bundles.length < asked.length || mayBeNeeded;
  const heldBack = held.unread.map((unread) => notCheckedItem(root, 'held', unread));
  return { bundles, heldBack: isAny ? heldBack : [] };
}

/** A PDF needs its text to come back, and a version its stored files. */
const isNeededByOthers = ({ what }: HeldCopy) => what === 'version' || what === 'file';

/**
 * What of these bundles goes for good. Not what is to come back and has not, nor, unless a person
 * asked for all (`evenInDoubt`), what a cleanup would not take now because something could not be
 * checked. A stored file stays as long as a version that is still held lists it. While a folder of
 * what is held cannot be listed, no version or stored file goes: what is in it may need them.
 */
function* goesForGood(
  look: HeldLook,
  held: Held,
  bundles: readonly HeldBundle[],
  evenInDoubt = false,
): FileSteps<HeldCopy[]> {
  const { basis, use, unused } = look;
  const copies = [...held.copies.values()].flat();
  const chosen = copies.filter(({ bundle }) => bundles.includes(bundle));
  // Two PDFs that had one number can have had one folder.
  const buildsAt = new Map<string, PdfBuildRecord[]>();
  for (const build of basis.state.pdfBuilds.values()) {
    for (const part of partsOf(build)) buildsAt.set(part, [...(buildsAt.get(part) ?? []), build]);
  }
  const comes = new Set([
    ...look.back.map(({ folder }) => folder),
    ...look.cannot.map((item) => item.path),
    ...look.days.map(({ copy }) => copy.path),
    ...unused.away.map(versionPath),
  ]);
  const filesBack = new Set(unused.comesBack.files);
  const doubtsPdfs = !evenInDoubt && basis.held.length > 0;
  const doubtsVersions =
    !evenInDoubt && (use.notChecked.length > 0 || basis.memory?.versions === undefined);
  const isKept = (build: PdfBuildRecord): boolean => {
    if (comes.has(folderOf(build))) return true;
    if (look.whole.has(build.buildId)) return false;
    const why = look.reasons.get(build.buildId) ?? [];
    // One that went by its name comes back only when asked for, but is not lost for that.
    if (wentByName(build, held, basis)) {
      return why.some(({ kind }) => kind === 'checkpoint' || kind === 'other_history');
    }
    return why.length > 0 || (!evenInDoubt && look.doubted.has(build.buildId));
  };
  const isPdfKept = (relPath: string) =>
    comes.has(relPath) || (buildsAt.get(relPath) ?? []).some(isKept);
  const isListed = held.unread.length === 0;
  const goes = chosen.filter((copy) => {
    const { what, path: relPath } = copy;
    if (!isListed && isNeededByOthers(copy)) return false;
    if (what === 'pdf') return !doubtsPdfs && !isPdfKept(relPath);
    return what !== 'file' && !doubtsVersions && !comes.has(relPath);
  });
  const files = chosen.filter(({ what }) => what === 'file');
  if (files.length === 0 || doubtsVersions || !isListed) return goes;
  if (unused.isListUnread && !evenInDoubt) return goes;

  const going = new Set(goes);
  const left = copies.filter((copy) => copy.what === 'version' && !going.has(copy));
  const lists = yield* tryLooks(
    left.map(({ file }) => readTextLook(path.join(file, 'manifest.json'))),
  );
  const listed = new Set([...use.asked.values()].flatMap(({ manifest }) => digestsOf(manifest)));
  for (const [index, { path: relPath }] of left.entries()) {
    const manifest = parseSnapshotManifest(lists[index] ?? '', path.posix.basename(relPath));
    // It may list any of them.
    if (!manifest && !evenInDoubt) return goes;
    for (const digest of digestsOf(manifest ?? undefined)) listed.add(digest);
  }
  const isNeeded = (digest: string) => filesBack.has(digest) || listed.has(digest);
  return [
    ...goes,
    ...files.filter((copy) => !isNeeded(blobDigest(path.posix.basename(copy.path)))),
  ];
}

/** The bundles that have nothing left once these are gone. */
const emptiedBy = (
  held: Held,
  bundles: readonly HeldBundle[],
  goes: readonly HeldCopy[],
): HeldBundle[] => {
  const going = new Set(goes);
  const stays = [...held.copies.values()].flat().filter((copy) => !going.has(copy));
  return bundles.filter((bundle) => !stays.some((copy) => copy.bundle === bundle));
};

/** How many PDFs and text versions these are, and what they take on disk. */
function* tally(
  look: HeldLook,
  copies: readonly HeldCopy[],
  emptied: readonly HeldBundle[],
): FileSteps<HeldTally> {
  const of = (what: HeldCopy['what']) =>
    new Set(copies.filter((copy) => copy.what === what).map((copy) => copy.path));
  const builds = [...look.basis.state.pdfBuilds.values()];
  // By their folders: two can have one number.
  const pdfs = [...of('pdf')].filter((folder) => !folder.endsWith('.pdf'));
  const texts = new Set(
    builds.filter((build) => pdfs.includes(folderOf(build))).flatMap(versionsOf),
  );
  const versions = [...of('version')].filter((folder) => !texts.has(path.posix.basename(folder)));
  const alone = copies.filter(({ bundle }) => !emptied.includes(bundle)).map(({ file }) => file);
  const sizes = yield* sizesOnDisk([...alone, ...emptied.map(({ dir }) => dir)]);
  return {
    pdfs: pdfs.length,
    versions: versions.length,
    bytes: sizes.reduce((sum, size) => sum + size, 0),
  };
}

/** What went for good, or would now, of what is a month old. */
export interface ForGood {
  deletedForGood?: HeldTally;
  /** What of it stays, as it could not be looked at. */
  heldBack: CleanupNotChecked[];
}

/** What a cleanup deletes for good now, for its plan. */
export function* forGoodSteps(
  root: string,
  now: string,
  look: HeldLook,
  held: Held,
): FileSteps<ForGood> {
  if (held.bundles.length === 0) return { heldBack: [] };
  const names = held.bundles.map(({ name }) => name);
  const due = dueIn(held, countedTo(now, names, yield* countSteps(root)));
  if (due.length === 0) return { heldBack: [] };
  const { bundles, heldBack } = listedWhole(root, held, due);
  const goes = yield* goesForGood(look, held, bundles);
  if (goes.length === 0) return { heldBack };
  return { deletedForGood: yield* tally(look, goes, emptiedBy(held, bundles, goes)), heldBack };
}

/** About how many days a bundle's things are still held, by this computer's count. */
export function daysLeft(root: string, held: Held): (bundle: HeldBundle) => number {
  const names = held.bundles.map(({ name }) => name);
  const { waited } = countedTo(new Date().toISOString(), names, runFileSteps(countSteps(root)));
  const DAY_MS = 24 * 3_600_000;
  return ({ name }) => Math.max(0, Math.ceil((HELD_FOR_MS - waited[name]!) / DAY_MS));
}

/** All that is held: what Settings says. */
export function* heldTally(look: HeldLook, held: Held): FileSteps<HeldTally | undefined> {
  if (held.copies.size === 0) return undefined;
  return yield* tally(look, [...held.copies.values()].flat(), held.bundles);
}

/**
 * The last step of a look at the holding folder, after {@link bringBackSteps}: count the time, and
 * delete for good what has waited a month.
 */
export function* deleteDueSteps(
  root: string,
  actor: EventActor,
  options: LookOptions,
): CleanupSteps<ForGood> {
  const { waited } = yield* atOnce(root, () => countLook(root, options.now));
  const chosen = Object.keys(waited).filter((name) => waited[name]! >= HELD_FOR_MS);
  if (chosen.length === 0) return { heldBack: [] };
  const deleted = yield* deleteHeldSteps(root, actor, options, { chosen });
  const { tally: deletedForGood, copies, heldBack } = deleted;
  // Of a bundle all of which came back only the list is left: nothing to tell.
  return { ...(copies > 0 ? { deletedForGood } : {}), heldBack };
}

/**
 * Delete all that is held and not needed, also what something in doubt may name: a person asked
 * for it. `isPlan`: only say what would go. Gives the bundles it was in.
 */
export function deleteAll(
  root: string,
  actor: EventActor,
  now: string,
  { isPlan = false }: { isPlan?: boolean } = {},
): DeletedHeld {
  const all = { evenInDoubt: true };
  if (isPlan) return runFileSteps(whatGoesSteps(root, { now }, all)).deleted;
  return withEventLock(root, () => runNow(deleteHeldSteps(root, actor, { now }, all)), PUBLISH);
}

interface DeletedHeld {
  tally: HeldTally;
  /** How many things went. */
  copies: number;
  bundles: string[];
  notChecked?: CleanupNotChecked[];
  /** What stays, as it could not be looked at. */
  heldBack: CleanupNotChecked[];
}

/** Of what is deleted: these bundles, or all of them without `chosen`. */
interface WhichHeld {
  chosen?: readonly string[];
  evenInDoubt?: boolean;
}

function* whatGoesSteps(
  root: string,
  options: LookOptions,
  { chosen, evenInDoubt = false }: WhichHeld,
): FileSteps<{ goes: HeldCopy[]; emptied: HeldBundle[]; deleted: DeletedHeld }> {
  const held = yield* heldSteps(root);
  if (held.bundles.length === 0) {
    // Not even the holding folder itself could be listed.
    const heldBack = held.unread.map((unread) => notCheckedItem(root, 'held', unread));
    const tallied = { pdfs: 0, versions: 0, bytes: 0 };
    return { goes: [], emptied: [], deleted: { tally: tallied, copies: 0, bundles: [], heldBack } };
  }
  const asked = held.bundles.filter(({ name }) => !chosen || chosen.includes(name));
  const { bundles, heldBack } = listedWhole(root, held, asked);
  const look = yield* lookNowSteps(root, options, held);
  const goes = yield* goesForGood(look, held, bundles, evenInDoubt);
  const emptied = emptiedBy(held, bundles, goes);
  const { notChecked } = look.unused;
  const deleted: DeletedHeld = {
    tally: yield* tally(look, goes, emptied),
    copies: goes.length,
    bundles: [...new Set([...goes.map(({ bundle }) => bundle), ...emptied])].map(
      ({ name }) => name,
    ),
    ...(notChecked.length > 0 ? { notChecked } : {}),
    heldBack,
  };
  return { goes, emptied, deleted };
}

/** Delete these bundles for good, or what of them may go. */
function* deleteHeldSteps(
  root: string,
  actor: EventActor,
  options: LookOptions,
  which: WhichHeld,
): CleanupSteps<DeletedHeld> {
  let deleted: DeletedHeld | undefined;
  yield* part(root, actor, {
    name: 'what is deleted for good',
    isSilent: true,
    look: () => whatGoesSteps(root, options, which),
    act: function* ({ goes, emptied, deleted: now }) {
      // Looked at again after some went: the first look has them all.
      deleted ??= now;
      if (now.bundles.length === 0) return;
      yield* deleteForGood(root, goes, emptied);
      const left = readHeld(root);
      tidyStoredHere(root, (snapshotId) => isStoredOrHeld(root, left, snapshotId));
      countLook(root, options.now);
    },
  });
  return deleted!;
}

export const isStoredOrHeld = (root: string, held: Held, snapshotId: string): boolean =>
  held.copies.has(versionPath(snapshotId)) ||
  fs.existsSync(fromProjectRel(root, versionPath(snapshotId)));

/** The paper as it is now, looked at with what is held. */
export function* lookNowSteps(
  root: string,
  { now, ...options }: { now: string } & Parameters<typeof cleanupBasis>[2],
  held: Held = NOTHING_HELD,
  wanted?: Wanted,
): FileSteps<HeldLook> {
  const basis = yield* cleanupBasis(root, Date.parse(now), options);
  const sizes = yield* artifactByteSteps(root, [...basis.state.pdfBuilds.values()]);
  const leases = yield* viewerLeaseSteps(root);
  return yield* lookWithHeld(root, now, basis, leases, [], sizes, held, wanted);
}

/**
 * The look after a render in a project that cleans up only when asked: nothing new is removed, but
 * what is needed comes back, and what was removed a month ago is deleted for good.
 */
export function tendHeld(root: string, actor: EventActor): BroughtBack & ForGood {
  const absRoot = path.resolve(root);
  if (bundleNames(absRoot).length === 0) return { heldBack: [] };
  return oneCleanup(absRoot, () => runNow(tendHeldSteps(absRoot, actor)));
}

/** {@link tendHeld} without holding up the caller. */
export async function tendHeldAsync(
  root: string,
  actor: EventActor,
  options: CleanupLaterOptions = {},
): Promise<BroughtBack & ForGood> {
  const absRoot = path.resolve(root);
  if (bundleNames(absRoot).length === 0) return { heldBack: [] };
  return oneCleanupLater(absRoot, () =>
    runLater(tendHeldSteps(absRoot, actor), laterOptions(absRoot, options)),
  );
}

function* tendHeldSteps(root: string, actor: EventActor): CleanupSteps<BroughtBack & ForGood> {
  assertNameIsFree(root, actor);
  const options = { now: new Date().toISOString(), startedAt: new Date().toISOString() };
  const { back } = yield* bringBackSteps(root, actor, options);
  return { ...back, ...(yield* deleteDueSteps(root, actor, options)) };
}
