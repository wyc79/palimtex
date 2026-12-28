import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_CODES, type ExitCode } from '../index.js';
import {
  type EventActor,
  type EventDraft,
  type MergedFrom,
  type ProjectedState,
  nextId,
  projectState,
  readEvents,
  transact,
  withEventLock,
} from '../events/index.js';
import { nameHere } from '../events/names.js';
import { assertNameIsFree } from '../events/naming.js';
import type { PdfBuildRecord } from '../pdf/builds.js';
import { changeKeepRules, keepRulesInForce } from '../pdf/cleanup-checks.js';
import {
  type CheckpointSettings,
  checkpointSettings,
  ensureProjectIdentity,
  hasProjectConfig,
  readProjectConfig,
  retentionSettings,
} from '../project/index.js';
import { listProjectRoots } from '../project/roots.js';
import { errorMessage, plural } from '../util/format.js';
import type { RenderPdfOptions, RenderPdfResult } from '../verify/index.js';
import { DEFAULT_COPY_STALL_MS, readFileWatched } from '../verify/shadow-tree.js';
import { sha256 } from '../util/hash.js';
import { fromProjectRel, isContained, toPosix } from '../util/paths.js';
import { localDateKey } from '../util/format.js';
import { findBlob, isWholeBlob, mendBlob } from './blobs.js';
import {
  AsyncProjectFileReader,
  type DailyTextVersion,
  listDailyTextVersions,
  rememberDays,
  stalledFileError,
} from './daily.js';
import { hasOpenHole } from './held.js';
import {
  type CaptureSourceSnapshotOptions,
  type ProjectFileReader,
  assertCanBeStored,
  captureSourceSnapshot,
  computeSourceSnapshotIdentity,
  getSourceSnapshot,
  isInVersionsOf,
  readSnapshotFile,
} from './index.js';

/**
 * Checkpoints: named, kept versions of every document's text, figures and Original PDF. They are
 * rare and explicit, so each change is an event (`checkpoint.created`, `.renamed`, `.kept`,
 * `.deleted`, `.pdf_recorded`) and IDs (`CKP-001`) come from `nextId` inside `transact`. A
 * checkpoint names snapshots and builds; it stores nothing of its own. Cleanup keeps what a live
 * checkpoint names (`../pdf/archive.ts`).
 */

export type CheckpointKind = 'manual' | 'automatic';

export interface CheckpointDocument {
  /** The root document, project-relative (POSIX). */
  rootTex: string;
  /** Its text and figures. */
  snapshotId: string;
  /** Its Original PDF; absent while that PDF is still to be built. */
  buildId?: string;
  /** Why its PDF could not be built (not tried again by itself; a rebuild of the version fills it). */
  pdfError?: string;
}

/** An automatic checkpoint's absence: the version as left, and how long the author was away. */
export interface CheckpointAbsence {
  /** When that version was saved (its daily pointer's `savedAt`): one checkpoint per absence. */
  leftAt: string;
  /** Its local day, `YYYY-MM-DD`. */
  leftOn: string;
  daysAway: number;
}

export interface CheckpointRecord {
  checkpointId: string;
  /** Made in an inner PalimTeX folder merged since, and its number there. */
  mergedFrom?: MergedFrom;
  name: string;
  note?: string;
  /** `automatic` ones are removed by the cap; renaming or keeping one makes it `manual`. */
  kind: CheckpointKind;
  /** Who made it (an actor name; `palimtex` for automatic ones). */
  author: string;
  createdAt: string;
  documents: CheckpointDocument[];
  /** It only keeps a text this file did not get (`keepFileText`); no PDF is built for it. */
  keptFile?: string;
  /** Saved from this past build (History's Save as checkpoint). */
  fromBuildId?: string;
  /** The build it pinned (it was not pinned before); unpinned again when it is deleted. */
  pinnedBuildId?: string;
  absence?: CheckpointAbsence;
  /** Set when deleted by a person, or `pruned` by the automatic cap (projection only). */
  deletedAt?: string;
  deletedReason?: 'deleted' | 'pruned';
}

/**
 * `ready`: its PDF is kept; `pending`: to be built; `failed`: could not be built; `missing`: gone;
 * `none`: none is built, as it only keeps a text.
 */
export type CheckpointPdfState = 'ready' | 'pending' | 'failed' | 'missing' | 'none';

/** A checkpoint with each document's PDF state (a pruned one keeps its `deletedAt`). */
export interface CheckpointSummary extends Omit<CheckpointRecord, 'documents'> {
  documents: Array<CheckpointDocument & { pdf: CheckpointPdfState; pdfRelPath?: string }>;
}

export class CheckpointError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(code: string, message: string, exitCode: ExitCode = EXIT_CODES.VALIDATION) {
    super(message);
    this.name = 'CheckpointError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

const SYSTEM_ACTOR: EventActor = { kind: 'system', name: 'palimtex-checkpoints' };
const CHECKPOINT_ID = /^CKP-(?:[a-z0-9]+-)?\d+$/i;
const MAX_NAME_LENGTH = 200;

const normalize = (rootTex: string) => toPosix(path.normalize(rootTex)).replace(/^\.\//, '');
/** A build's document, project-relative (older records name it relative to its folder only). */
const buildDocument = (build: PdfBuildRecord) =>
  normalize(
    build.projectRootTex ?? path.posix.join(build.compileRootRelPath ?? '.', build.rootTex),
  );
const isLive = (checkpoint: CheckpointRecord) => !checkpoint.deletedAt;

function liveCheckpoints(state: ProjectedState): CheckpointRecord[] {
  return [...state.checkpoints.values()].filter(isLive);
}

/**
 * A live checkpoint by its ID, or by its exact name. After a merged folder two can have one name:
 * the one with a version of `rootTex`, when given, comes first.
 */
export function findCheckpoint(
  state: ProjectedState,
  idOrName: string,
  rootTex?: string,
): CheckpointRecord | undefined {
  const value = idOrName.trim();
  const byId = state.checkpoints.get(value);
  if (byId) return isLive(byId) ? byId : undefined;
  const named = liveCheckpoints(state).filter((checkpoint) => checkpoint.name === value);
  return (
    named.find(({ documents }) => documents.some((doc) => doc.rootTex === rootTex)) ?? named[0]
  );
}

function requireCheckpoint(state: ProjectedState, idOrName: string): CheckpointRecord {
  const checkpoint = findCheckpoint(state, idOrName);
  if (!checkpoint) {
    throw new CheckpointError('CHECKPOINT_NOT_FOUND', `No checkpoint ${idOrName.trim()}.`);
  }
  return checkpoint;
}

/** Rename, Keep and delete are the person's decisions (agents may only add checkpoints). */
function requirePerson(actor: EventActor): void {
  if (actor.kind !== 'human') {
    throw new CheckpointError(
      'CHECKPOINT_HUMAN_ONLY',
      'Only a person may rename, keep or delete a checkpoint.',
    );
  }
}

/** A name people and `--from-version` can use: not empty, not taken, not read as a day or an ID. */
function checkName(state: ProjectedState, raw: string, except?: string): string {
  const name = raw.trim();
  if (!name) throw new CheckpointError('CHECKPOINT_NAME_REQUIRED', 'Give the checkpoint a name.');
  if (name.length > MAX_NAME_LENGTH) {
    throw new CheckpointError(
      'CHECKPOINT_NAME_INVALID',
      `A checkpoint name has at most ${MAX_NAME_LENGTH} characters.`,
    );
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(name) || CHECKPOINT_ID.test(name) || /^SRC-/i.test(name)) {
    throw new CheckpointError(
      'CHECKPOINT_NAME_INVALID',
      `"${name}" reads as a day or an ID; choose a name with words.`,
    );
  }
  const isTaken = liveCheckpoints(state).some(
    (checkpoint) => checkpoint.name === name && checkpoint.checkpointId !== except,
  );
  if (isTaken) {
    throw new CheckpointError(
      'CHECKPOINT_NAME_TAKEN',
      `Another checkpoint is already named “${name}”.`,
    );
  }
  return name;
}

/** Why `name` cannot name a new checkpoint (as `addCheckpoint` would refuse it), or undefined. */
export function checkpointNameProblem(root: string, name: string): string | undefined {
  try {
    checkName(projectState(readEvents(path.resolve(root)).events), name);
    return undefined;
  } catch (error) {
    if (error instanceof CheckpointError) return error.message;
    throw error;
  }
}

function pdfPathOf(root: string, build: PdfBuildRecord | undefined): string | undefined {
  if (!build?.artifacts.pdfRelPath || build.artifactLifecycle !== 'retained') return undefined;
  const absolute = fromProjectRel(root, build.artifacts.pdfRelPath);
  return isContained(root, absolute) && fs.existsSync(absolute) ? absolute : undefined;
}

/**
 * Whether a kept Original build is a PDF of exactly this version: rebuilt from it, or compiled
 * from files with the same content as the version's (the build's recorded source state).
 */
function buildMatchesVersion(
  root: string,
  build: PdfBuildRecord,
  rootTex: string,
  snapshotId: string,
): boolean {
  if (build.buildType !== 'canonical' || buildDocument(build) !== rootTex) return false;
  if (!pdfPathOf(root, build)) return false;
  if (build.rebuiltFrom?.snapshotId === snapshotId || build.sourceSnapshotId === snapshotId) {
    return true;
  }
  const inputs = build.sourceInputs;
  const folder = path.posix.dirname(rootTex);
  if (!inputs || inputs.length === 0 || normalize(build.compileRootRelPath ?? '.') !== folder) {
    return false;
  }
  const manifest = getSourceSnapshot(root, snapshotId);
  if (!manifest) return false;
  const stored = new Map(
    [...manifest.files, ...(manifest.binaryFiles ?? [])].map((file) => [file.relPath, file]),
  );
  return inputs.every((input) => {
    const file = stored.get(input.logicalPath);
    return file !== undefined && file.sha256 === input.sha256 && file.bytes === input.bytes;
  });
}

/** The newest kept Original build of this version, if one is kept. */
function matchingBuild(
  root: string,
  state: ProjectedState,
  rootTex: string,
  snapshotId: string,
): PdfBuildRecord | undefined {
  return [...state.pdfBuilds.values()]
    .filter((build) => buildMatchesVersion(root, build, rootTex, snapshotId))
    .sort(
      (a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.buildId.localeCompare(a.buildId),
    )[0];
}

function summarize(
  root: string,
  state: ProjectedState,
  checkpoint: CheckpointRecord,
): CheckpointSummary {
  return {
    ...checkpoint,
    documents: checkpoint.documents.map((document) => {
      const build = document.buildId ? state.pdfBuilds.get(document.buildId) : undefined;
      const pdf = pdfPathOf(root, build);
      const pdfState: CheckpointPdfState = document.buildId
        ? pdf
          ? 'ready'
          : 'missing'
        : checkpoint.keptFile
          ? 'none'
          : document.pdfError
            ? 'failed'
            : 'pending';
      return {
        ...document,
        pdf: pdfState,
        ...(pdf && build?.artifacts.pdfRelPath ? { pdfRelPath: build.artifacts.pdfRelPath } : {}),
      };
    }),
  };
}

const newestFirst = (a: CheckpointRecord, b: CheckpointRecord) =>
  b.createdAt.localeCompare(a.createdAt) || b.checkpointId.localeCompare(a.checkpointId);

/** Live checkpoints, newest first; only those holding a version of `rootTex` when given. */
export function listCheckpoints(
  root: string,
  options: { rootTex?: string } = {},
): CheckpointSummary[] {
  const absRoot = path.resolve(root);
  const state = projectState(readEvents(absRoot).events);
  const wanted = options.rootTex === undefined ? undefined : normalize(options.rootTex);
  return liveCheckpoints(state)
    .filter(
      (checkpoint) =>
        wanted === undefined || checkpoint.documents.some((doc) => doc.rootTex === wanted),
    )
    .sort(newestFirst)
    .map((checkpoint) => summarize(absRoot, state, checkpoint));
}

/** One live checkpoint by ID or exact name, or undefined. */
export function getCheckpoint(root: string, idOrName: string): CheckpointSummary | undefined {
  const absRoot = path.resolve(root);
  const state = projectState(readEvents(absRoot).events);
  const checkpoint = findCheckpoint(state, idOrName);
  return checkpoint ? summarize(absRoot, state, checkpoint) : undefined;
}

function readSummary(root: string, checkpointId: string): CheckpointSummary {
  const state = projectState(readEvents(root).events);
  return summarize(root, state, state.checkpoints.get(checkpointId)!);
}

/** The project's documents a checkpoint holds: its main and supplementary root files. */
export function checkpointDocuments(root: string): string[] {
  return listProjectRoots(path.resolve(root)).map((item) => normalize(item.path));
}

/**
 * Store one document's text and figures as they are now (as a daily text version does: paths
 * relative to the document's folder); returns the snapshot ID. Reads project files through
 * `readFile` when given (VS Code reads them without blocking).
 */
export function captureDocumentVersion(
  root: string,
  rootTex: string,
  options: { readFile?: ProjectFileReader } = {},
): string {
  const absRoot = path.resolve(root);
  const absTex = path.resolve(absRoot, normalize(rootTex));
  if (!isContained(absRoot, absTex) || !fs.existsSync(absTex)) {
    throw new CheckpointError('CHECKPOINT_DOCUMENT_MISSING', `Document not found: ${rootTex}`);
  }
  return captureSourceSnapshot(absRoot, {
    compileRoot: path.dirname(absTex),
    rootTex: path.basename(absTex),
    reuseHashes: true,
    ...(options.readFile ? { readFile: options.readFile } : {}),
  }).manifest.snapshotId;
}

function newDocuments(
  root: string,
  state: ProjectedState,
  documents: ReadonlyArray<{ rootTex: string; snapshotId: string }>,
): CheckpointDocument[] {
  if (documents.length === 0) {
    throw new CheckpointError('CHECKPOINT_NO_DOCUMENTS', 'A checkpoint needs a document.');
  }
  return documents.map(({ rootTex, snapshotId }) => {
    const rel = normalize(rootTex);
    if (!getSourceSnapshot(root, snapshotId)) {
      throw new CheckpointError(
        'CHECKPOINT_VERSION_MISSING',
        `The stored version ${snapshotId} of ${rel} is missing or damaged.`,
      );
    }
    const build = matchingBuild(root, state, rel, snapshotId);
    return { rootTex: rel, snapshotId, ...(build ? { buildId: build.buildId } : {}) };
  });
}

export interface NewCheckpointInput {
  name: string;
  note?: string;
  documents: ReadonlyArray<{ rootTex: string; snapshotId: string }>;
  /** The file whose text it only keeps: no PDF is built for it, but one kept already is used. */
  keptFile?: string;
  now?: Date;
  /** How long to wait while another process writes the paper's history (default 3 s). */
  lockTimeoutMs?: number | undefined;
}

/**
 * Save stored versions as a checkpoint. Each document's PDF is a kept Original build of exactly
 * that version when there is one; otherwise it is pending (see `pendingCheckpointPdfs`).
 */
export function createCheckpoint(
  root: string,
  actor: EventActor,
  input: NewCheckpointInput,
): CheckpointSummary {
  const absRoot = path.resolve(root);
  const at = (input.now ?? new Date()).toISOString();
  const note = input.note?.trim();
  let checkpointId = '';
  transact(
    absRoot,
    actor,
    (state) => {
      const name = checkName(state, input.name);
      const documents = newDocuments(absRoot, state, input.documents).map((document) =>
        // As earlier versions of PalimTeX know it, so that they build none either.
        input.keptFile && !document.buildId
          ? { ...document, pdfError: 'No PDF is made of a text that was only kept.' }
          : document,
      );
      checkpointId = nextId(state, 'checkpoint');
      const checkpoint: CheckpointRecord = {
        checkpointId,
        name,
        ...(note ? { note } : {}),
        kind: 'manual',
        author: actor.name,
        createdAt: at,
        documents,
        ...(input.keptFile ? { keptFile: input.keptFile } : {}),
      };
      return [{ type: 'checkpoint.created', at, payload: { checkpoint } }];
    },
    { timeoutMs: input.lockTimeoutMs },
  );
  return readSummary(absRoot, checkpointId);
}

/** A checkpoint of every document as it is now (the CLI: files read synchronously). */
export function addCheckpoint(
  root: string,
  actor: EventActor,
  input: { name: string; note?: string; now?: Date },
): CheckpointSummary {
  const absRoot = path.resolve(root);
  // Checked first, so a refused name, the person's or the checkpoint's, stores nothing.
  assertNameIsFree(absRoot, actor);
  checkName(projectState(readEvents(absRoot).events), input.name);
  const documents = checkpointDocuments(absRoot).map((rootTex) => ({
    rootTex,
    snapshotId: captureDocumentVersion(absRoot, rootTex),
  }));
  return createCheckpoint(absRoot, actor, { ...input, documents });
}

/** Where a document is compiled, and its file there. */
function compiledAt(root: string, rootTex: string): { compileRoot: string; rootTex: string } {
  const absTex = path.resolve(root, rootTex);
  return { compileRoot: path.dirname(absTex), rootTex: path.basename(absTex) };
}

/**
 * The documents a file is in (project-relative root files): the stored versions of each hold its
 * text. Told by their .tex files alone, read without blocking.
 */
export async function documentsOfFile(
  root: string,
  file: string,
  reader = new AsyncProjectFileReader(path.resolve(root)),
): Promise<string[]> {
  const absRoot = path.resolve(root);
  const found: string[] = [];
  for (const rootTex of checkpointDocuments(absRoot)) {
    try {
      const document = compiledAt(absRoot, rootTex);
      const isIn = await reader.run((readFile) =>
        isInVersionsOf(path.resolve(file), { ...document, readFile }),
      );
      if (isIn) found.push(rootTex);
    } catch {
      // One of its .tex files is not on this computer, say.
    }
  }
  return found;
}

/**
 * Keep a text of one file that is about to be written over or dropped, as a checkpoint: the desktop
 * app asks which of two texts a file gets, and the other one stays here. It is a version of every
 * document the file is in (`documentsOfFile`), with this text in its place. The figures are not in
 * question and can take long, so they are left out, and no PDF is built for it. Undefined: the file
 * is in no document, so there is no version the text could be found in. It fails once it takes
 * longer than `limitMs`, and stores nothing after that.
 */
export async function keepFileText(
  root: string,
  actor: EventActor,
  input: {
    file: string;
    data: Buffer;
    name: string;
    note?: string;
    now?: Date;
    limitMs?: number;
  },
): Promise<CheckpointSummary | undefined> {
  const absRoot = path.resolve(root);
  const file = path.resolve(input.file);
  if (!isContained(absRoot, file)) {
    throw new CheckpointError('CHECKPOINT_DOCUMENT_MISSING', `${file} is not in the project.`);
  }
  const { limitMs } = input;
  const until = limitMs && Date.now() + limitMs;
  const timeLeft = () => {
    if (!until) return undefined;
    if (Date.now() < until) return until - Date.now();
    throw new CheckpointError('CHECKPOINT_TOO_SLOW', 'It took too long to keep the text.');
  };
  const reader = new AsyncProjectFileReader(absRoot, limitMs);
  const stored = findBlob(absRoot, sha256(input.data));
  if (stored) {
    // One that does not download soon is stored again too: its content is here.
    const stallMs = (limitMs ?? DEFAULT_COPY_STALL_MS) / 4;
    const raw = await readFileWatched(stored, stallMs, () =>
      stalledFileError(absRoot, stored, stallMs),
    ).catch(() => Buffer.alloc(0));
    timeLeft();
    if (!isWholeBlob(stored, raw)) mendBlob(stored, input.data);
  }
  const documents: Array<{ rootTex: string; snapshotId: string }> = [];
  for (const rootTex of await documentsOfFile(absRoot, file, reader)) {
    const real = fs.realpathSync(file);
    const snapshotId = await reader.run(
      (readFile) =>
        captureSourceSnapshot(absRoot, {
          ...compiledAt(absRoot, rootTex),
          reuseHashes: true,
          readFile,
          withoutFigures: true,
          overlay: (realPath) => (realPath === real ? input.data : undefined),
          lockTimeoutMs: timeLeft(),
        }).manifest.snapshotId,
    );
    documents.push({ rootTex, snapshotId });
  }
  if (documents.length === 0) return undefined;
  return createUnderFreeName(input.name, (name) =>
    createCheckpoint(absRoot, actor, {
      name,
      ...(input.note ? { note: input.note } : {}),
      documents,
      keptFile: toPosix(path.relative(absRoot, file)),
      lockTimeoutMs: timeLeft(),
      ...(input.now ? { now: input.now } : {}),
    }),
  );
}

/** Two can be kept of one file in one minute: the second gets a number behind its name. */
function createUnderFreeName(
  wanted: string,
  create: (name: string) => CheckpointSummary,
): CheckpointSummary {
  for (let nth = 2; ; nth++) {
    try {
      return create(nth === 2 ? wanted : `${wanted} (${nth - 1})`);
    } catch (error) {
      const isTaken = error instanceof CheckpointError && error.code === 'CHECKPOINT_NAME_TAKEN';
      if (!isTaken || nth > 100) throw error;
    }
  }
}

/**
 * The versions that keep a whole file: of the documents that show it, of the main one when none
 * does, each with the file beside its texts, as `name`, and no other figure.
 */
function versionsWith(
  absRoot: string,
  file: string,
): Array<{ rootTex: string; name: string; options: CaptureSourceSnapshotOptions }> {
  const all = checkpointDocuments(absRoot);
  const readFile: ProjectFileReader = (absPath) => ({ data: fs.readFileSync(absPath) });
  const showing = all.filter((rootTex) => {
    try {
      return isInVersionsOf(file, { ...compiledAt(absRoot, rootTex), readFile, figures: true });
    } catch {
      return false; // One of its .tex files is not on this computer, say.
    }
  });
  return (showing.length > 0 ? showing : all.slice(0, 1)).map((rootTex) => {
    const inItsFolder = compiledAt(absRoot, rootTex);
    const isInItsFolder = isContained(
      fs.realpathSync(inItsFolder.compileRoot),
      fs.realpathSync(file),
    );
    const at = isInItsFolder ? inItsFolder : { compileRoot: absRoot, rootTex };
    return {
      rootTex,
      name: toPosix(path.relative(at.compileRoot, file)),
      options: { ...at, reuseHashes: true, withoutFigures: true, synctexInputPaths: [file] },
    };
  });
}

const inNoVersion = (file: string) =>
  new CheckpointError(
    'FILE_IN_NO_DOCUMENT',
    `No document of the paper could take ${path.basename(file)} into its versions`,
  );

/** Fail as {@link keepWholeFile} would, as far as that shows beforehand. Stores nothing. */
export function assertCanKeepWholeFile(root: string, file: string): void {
  const absRoot = path.resolve(root);
  const taking = versionsWith(absRoot, file).filter(({ name, options }) => {
    const version = computeSourceSnapshotIdentity(absRoot, options);
    assertCanBeStored(absRoot, version);
    return version.inventory.inputs.some(({ logicalPath }) => logicalPath === name);
  });
  if (taking.length === 0) throw inNoVersion(file);
}

/**
 * Keep a picture, or another file that is no text of the paper, as it is now, before another one
 * takes its place: a kept text (`keptFile`) in {@link versionsWith} it (KF D158). On the calling
 * thread, as the accept that asks for it is.
 */
export function keepWholeFile(
  root: string,
  actor: EventActor,
  input: { file: string; name: string; now?: Date },
): CheckpointSummary {
  const absRoot = path.resolve(root);
  const { file } = input;
  const data = fs.readFileSync(file);
  const stored = findBlob(absRoot, sha256(data));
  if (stored && !isWholeBlob(stored)) mendBlob(stored, data);
  const documents = versionsWith(absRoot, file).flatMap(({ rootTex, name, options }) => {
    const { snapshotId } = captureSourceSnapshot(absRoot, options).manifest;
    return readSnapshotFile(absRoot, snapshotId, name) ? [{ rootTex, snapshotId }] : [];
  });
  if (documents.length === 0) throw inNoVersion(file);
  return createUnderFreeName(input.name, (name) =>
    createCheckpoint(absRoot, actor, {
      name,
      documents,
      keptFile: toPosix(path.relative(absRoot, file)),
      ...(input.now ? { now: input.now } : {}),
    }),
  );
}

/**
 * Save a past build as a checkpoint (History's Save as checkpoint, `checkpoint add --from-build`):
 * its document's version is the build's snapshot and its PDF the build, which is pinned.
 */
export function checkpointFromBuild(
  root: string,
  actor: EventActor,
  input: { buildId: string; name: string; note?: string; now?: Date },
): CheckpointSummary {
  const absRoot = path.resolve(root);
  const at = (input.now ?? new Date()).toISOString();
  const note = input.note?.trim();
  let checkpointId = '';
  transact(absRoot, actor, (state) => {
    const name = checkName(state, input.name);
    const build = state.pdfBuilds.get(input.buildId);
    if (!build) {
      throw new CheckpointError('CHECKPOINT_BUILD_NOT_FOUND', `No build ${input.buildId}.`);
    }
    if (build.buildType !== 'canonical') {
      throw new CheckpointError(
        'CHECKPOINT_BUILD_NOT_ORIGINAL',
        `${build.buildId} is a ${build.buildType === 'proposed' ? 'Proposed' : 'Redline'} PDF; only an Original PDF can be saved as a checkpoint.`,
      );
    }
    if (!pdfPathOf(absRoot, build)) {
      throw new CheckpointError(
        'CHECKPOINT_BUILD_REMOVED',
        `The PDF of ${build.buildId} is no longer kept.`,
      );
    }
    if (!getSourceSnapshot(absRoot, build.sourceSnapshotId)) {
      throw new CheckpointError(
        'CHECKPOINT_VERSION_MISSING',
        `The stored text of ${build.buildId} is missing or damaged.`,
      );
    }
    checkpointId = nextId(state, 'checkpoint');
    const checkpoint: CheckpointRecord = {
      checkpointId,
      name,
      ...(note ? { note } : {}),
      kind: 'manual',
      author: actor.name,
      createdAt: at,
      documents: [
        {
          rootTex: buildDocument(build),
          snapshotId: build.sourceSnapshotId,
          buildId: build.buildId,
        },
      ],
      fromBuildId: build.buildId,
      ...(build.pinned ? {} : { pinnedBuildId: build.buildId }),
    };
    const drafts: EventDraft[] = [{ type: 'checkpoint.created', at, payload: { checkpoint } }];
    if (!build.pinned) {
      drafts.push({
        type: 'pdf.build_pin_changed',
        at,
        payload: { buildId: build.buildId, pinned: true },
      });
    }
    return drafts;
  });
  return readSummary(absRoot, checkpointId);
}

/** Rename a checkpoint (people only); an automatic one becomes the person's own (manual). */
export function renameCheckpoint(
  root: string,
  actor: EventActor,
  idOrName: string,
  name: string,
): CheckpointSummary {
  requirePerson(actor);
  const absRoot = path.resolve(root);
  let checkpointId = '';
  transact(absRoot, actor, (state) => {
    const checkpoint = requireCheckpoint(state, idOrName);
    checkpointId = checkpoint.checkpointId;
    const next = checkName(state, name, checkpointId);
    if (next === checkpoint.name && checkpoint.kind === 'manual') return [];
    return [
      {
        type: 'checkpoint.renamed',
        payload: { checkpointId, name: next, previousName: checkpoint.name },
      },
    ];
  });
  return readSummary(absRoot, checkpointId);
}

/** Keep an automatic checkpoint (people only): it becomes manual and is never removed by the cap. */
export function keepCheckpoint(
  root: string,
  actor: EventActor,
  idOrName: string,
): CheckpointSummary {
  requirePerson(actor);
  const absRoot = path.resolve(root);
  let checkpointId = '';
  transact(absRoot, actor, (state) => {
    const checkpoint = requireCheckpoint(state, idOrName);
    checkpointId = checkpoint.checkpointId;
    return checkpoint.kind === 'automatic'
      ? [{ type: 'checkpoint.kept', payload: { checkpointId } }]
      : [];
  });
  return readSummary(absRoot, checkpointId);
}

/**
 * Delete a checkpoint (people only). Its snapshots and PDFs stay while anything else uses them
 * and go with the next cleanup otherwise; a build it pinned is unpinned.
 */
export function deleteCheckpoint(
  root: string,
  actor: EventActor,
  idOrName: string,
): { checkpointId: string; name: string } {
  requirePerson(actor);
  const absRoot = path.resolve(root);
  let deleted = { checkpointId: '', name: '' };
  transact(absRoot, actor, (state) => {
    const checkpoint = requireCheckpoint(state, idOrName);
    deleted = { checkpointId: checkpoint.checkpointId, name: checkpoint.name };
    rememberDays(absRoot);
    return [
      {
        type: 'checkpoint.deleted',
        payload: { checkpointId: checkpoint.checkpointId, reason: 'deleted' },
      },
      ...unpinDrafts(state, [checkpoint]),
    ];
  });
  return deleted;
}

/** Unpin builds these checkpoints pinned, unless another live checkpoint pinned them too. */
function unpinDrafts(state: ProjectedState, going: readonly CheckpointRecord[]): EventDraft[] {
  const goingIds = new Set(going.map((checkpoint) => checkpoint.checkpointId));
  const stillPinned = new Set(
    liveCheckpoints(state)
      .filter((checkpoint) => !goingIds.has(checkpoint.checkpointId))
      .map((checkpoint) => checkpoint.pinnedBuildId),
  );
  return going
    .map((checkpoint) => checkpoint.pinnedBuildId)
    .filter((buildId): buildId is string => Boolean(buildId) && !stillPinned.has(buildId))
    .filter((buildId) => state.pdfBuilds.get(buildId)?.pinned === true)
    .map((buildId) => ({ type: 'pdf.build_pin_changed', payload: { buildId, pinned: false } }));
}

/** Record a checkpoint document's PDF once built, or why it could not be built. */
export function recordCheckpointPdf(
  root: string,
  actor: EventActor,
  input: { checkpointId: string; rootTex: string; buildId?: string; error?: string },
): void {
  const absRoot = path.resolve(root);
  const rootTex = normalize(input.rootTex);
  transact(absRoot, actor, (state) => {
    const checkpoint = state.checkpoints.get(input.checkpointId);
    const document = checkpoint?.documents.find((doc) => doc.rootTex === rootTex);
    if (!checkpoint || !isLive(checkpoint) || !document || document.buildId) return [];
    if (input.buildId) {
      const build = state.pdfBuilds.get(input.buildId);
      if (!build || build.buildType !== 'canonical' || buildDocument(build) !== rootTex) {
        throw new CheckpointError(
          'CHECKPOINT_BUILD_NOT_ORIGINAL',
          `${input.buildId} is not an Original PDF of ${rootTex}.`,
        );
      }
      return [
        {
          type: 'checkpoint.pdf_recorded',
          payload: { checkpointId: checkpoint.checkpointId, rootTex, buildId: input.buildId },
        },
      ];
    }
    return [
      {
        type: 'checkpoint.pdf_recorded',
        payload: {
          checkpointId: checkpoint.checkpointId,
          rootTex,
          error: input.error ?? 'The PDF could not be built.',
        },
      },
    ];
  });
}

/**
 * Give each checkpoint document still without a PDF (pending or failed) a kept Original build of
 * its exact version, e.g. a render of unchanged text or a rebuild of the version. Cheap: no TeX.
 */
export function attachCheckpointPdfs(
  root: string,
  actor: EventActor = SYSTEM_ACTOR,
): Array<{ checkpointId: string; rootTex: string; buildId: string }> {
  const absRoot = path.resolve(root);
  const attached: Array<{ checkpointId: string; rootTex: string; buildId: string }> = [];
  const state = projectState(readEvents(absRoot).events);
  const missing = liveCheckpoints(state).some((cp) => cp.documents.some((doc) => !doc.buildId));
  if (!missing) return attached;
  transact(absRoot, actor, (locked) => {
    for (const checkpoint of liveCheckpoints(locked).sort(newestFirst).reverse()) {
      for (const document of checkpoint.documents) {
        if (document.buildId) continue;
        const build = matchingBuild(absRoot, locked, document.rootTex, document.snapshotId);
        if (build) {
          attached.push({
            checkpointId: checkpoint.checkpointId,
            rootTex: document.rootTex,
            buildId: build.buildId,
          });
        }
      }
    }
    return attached.map((item) => ({ type: 'checkpoint.pdf_recorded', payload: { ...item } }));
  });
  return attached;
}

export interface PendingCheckpointPdf {
  checkpointId: string;
  name: string;
  rootTex: string;
  snapshotId: string;
}

/** Checkpoint documents whose PDF is still to be built, oldest checkpoint first. */
export function pendingCheckpointPdfs(root: string): PendingCheckpointPdf[] {
  const state = projectState(readEvents(path.resolve(root)).events);
  return liveCheckpoints(state)
    .sort(newestFirst)
    .reverse()
    .flatMap((checkpoint) =>
      checkpoint.documents
        .filter((document) => !document.buildId && !document.pdfError)
        .map((document) => ({
          checkpointId: checkpoint.checkpointId,
          name: checkpoint.name,
          rootTex: document.rootTex,
          snapshotId: document.snapshotId,
        })),
    );
}

export interface CheckpointPdfOutcome {
  checkpointId: string;
  name: string;
  rootTex: string;
  snapshotId: string;
  buildId?: string;
  error?: string;
  /** Stopped before it finished (Cancel): left pending. */
  cancelled?: boolean;
}

/**
 * Build the Original PDF of each checkpoint document still without one, from its stored version
 * (a rebuild: never the latest PDF), and record it; kept builds of exactly that text are attached
 * first. `render` compiles: `renderPdf` in the CLI, the build queue in VS Code. Only
 * `checkpointId`'s documents when given. A build that fails is recorded as failed (not tried again
 * by itself); a cancelled one stays pending and stops the rest.
 */
export async function buildCheckpointPdfs(
  root: string,
  render: (options: RenderPdfOptions) => RenderPdfResult | PromiseLike<RenderPdfResult>,
  options: { checkpointId?: string; actor?: EventActor } = {},
): Promise<CheckpointPdfOutcome[]> {
  const absRoot = path.resolve(root);
  const actor = options.actor ?? SYSTEM_ACTOR;
  const outcomes: CheckpointPdfOutcome[] = [];
  for (const job of pendingCheckpointPdfs(absRoot)) {
    if (options.checkpointId && job.checkpointId !== options.checkpointId) continue;
    // An earlier build in this run may be this version's PDF too (one version, two checkpoints).
    attachCheckpointPdfs(absRoot, actor);
    const now = projectState(readEvents(absRoot).events)
      .checkpoints.get(job.checkpointId)
      ?.documents.find((doc) => doc.rootTex === job.rootTex);
    if (now?.buildId) {
      outcomes.push({ ...job, buildId: now.buildId });
      continue;
    }
    let outcome: { buildId?: string; error?: string };
    try {
      const result = await render({
        mode: 'canonical',
        rootTex: job.rootTex,
        fromVersion: { snapshotId: job.snapshotId },
      });
      if (result.cancelled) {
        outcomes.push({ ...job, cancelled: true });
        break;
      }
      outcome =
        result.ok && result.buildId
          ? { buildId: result.buildId }
          : {
              error:
                result.warningsSummary?.split('\n')[0] ??
                `compilation failed (exit ${result.exitCode})`,
            };
    } catch (error) {
      outcome = { error: errorMessage(error) };
    }
    recordCheckpointPdf(absRoot, actor, {
      checkpointId: job.checkpointId,
      rootTex: job.rootTex,
      ...outcome,
    });
    outcomes.push({ ...job, ...outcome });
  }
  return outcomes;
}

/** Calendar days from local day `from` to local day `to` (`YYYY-MM-DD`). */
function daysBetween(from: string, to: string): number {
  const toDate = (day: string) => {
    const [year, month, date] = day.split('-').map(Number);
    return Date.UTC(year!, month! - 1, date!);
  };
  return Math.round((toDate(to) - toDate(from)) / 86_400_000);
}

export interface AutomaticCheckpointResult {
  checkpoint: CheckpointSummary;
  /** Automatic checkpoints removed because the new one exceeded the number to keep. */
  pruned: CheckpointSummary[];
}

/**
 * The automatic return checkpoint, run on the first PalimTeX touch of a set-up project (VS Code
 * activation or a view, any CLI command) before anything else changes. When the newest stored
 * text version (daily versions) is at least `checkpoints.automaticAfterDays` days old, each
 * document's newest version (the text as the author left it) is saved as an automatic checkpoint,
 * once per absence, unless a checkpoint already holds those versions. Automatic checkpoints past
 * `checkpoints.automaticKept` are removed, oldest first. Reads only PalimTeX's own storage and
 * writes nothing unless it takes one; never runs in a folder that is not set up.
 */
export function takeAutomaticCheckpoint(
  root: string,
  options: { now?: Date } = {},
): AutomaticCheckpointResult | null {
  const absRoot = path.resolve(root);
  if (!hasProjectConfig(absRoot)) return null;
  // Read only: nothing is written unless a checkpoint is taken.
  const config = readProjectConfig(absRoot)!;
  const settings = checkpointSettings(config);
  if (settings.automaticAfterDays <= 0) return null;
  const now = options.now ?? new Date();
  const documents = new Set(
    (config.roots?.length ? config.roots.map((item) => item.path) : [config.rootTex]).map(
      normalize,
    ),
  );
  const newest = new Map<string, DailyTextVersion>();
  for (const version of listDailyTextVersions(absRoot)) {
    if (!documents.has(version.rootTex) || newest.has(version.rootTex)) continue;
    if (getSourceSnapshot(absRoot, version.snapshotId)) newest.set(version.rootTex, version);
  }
  const left = [...newest.values()].sort((a, b) => b.savedAt.localeCompare(a.savedAt))[0];
  if (!left) return null;
  const daysAway = daysBetween(left.date, localDateKey(now));
  if (daysAway < settings.automaticAfterDays) return null;

  const at = now.toISOString();
  // Older settings that keep fewer push none out.
  const retention = retentionSettings(absRoot, config);
  const { automaticKept } = keepRulesInForce(absRoot, { ...config, retention });
  let checkpointId = '';
  let pruned: string[] = [];
  transact(absRoot, SYSTEM_ACTOR, (state) => {
    const all = [...state.checkpoints.values()];
    if (all.some((checkpoint) => checkpoint.absence?.leftAt === left.savedAt)) return [];
    const versions = [...newest.values()].sort((a, b) => a.rootTex.localeCompare(b.rootTex));
    const held = versions.every((version) =>
      liveCheckpoints(state).some((checkpoint) =>
        checkpoint.documents.some(
          (doc) => doc.rootTex === version.rootTex && doc.snapshotId === version.snapshotId,
        ),
      ),
    );
    if (held) return [];
    checkpointId = nextId(state, 'checkpoint');
    const checkpoint: CheckpointRecord = {
      checkpointId,
      name: `Automatic: as left on ${left.date} (back after ${plural(daysAway, 'day')})`,
      kind: 'automatic',
      author: 'palimtex',
      createdAt: at,
      documents: newDocuments(absRoot, state, versions),
      absence: { leftAt: left.savedAt, leftOn: left.date, daysAway },
    };
    // One that came with an inner folder does not count: merging it must not push any out.
    const automatic = [
      checkpoint,
      ...liveCheckpoints(state).filter((item) => item.kind === 'automatic' && !item.mergedFrom),
    ].sort(newestFirst);
    // One can have been kept by the person on a line of the history that cannot be read.
    const going = hasOpenHole(absRoot, readEvents(absRoot).files)
      ? []
      : automatic.slice(Math.max(1, automaticKept));
    pruned = going.map((item) => item.checkpointId);
    if (going.length > 0) rememberDays(absRoot);
    return [
      { type: 'checkpoint.created', at, payload: { checkpoint } },
      ...going.map((item) => ({
        type: 'checkpoint.deleted',
        at,
        payload: { checkpointId: item.checkpointId, reason: 'pruned' },
      })),
      ...unpinDrafts(state, going),
    ];
  });
  if (!checkpointId) return null;
  const state = projectState(readEvents(absRoot).events);
  return {
    checkpoint: summarize(absRoot, state, state.checkpoints.get(checkpointId)!),
    pruned: pruned.map((id) => summarize(absRoot, state, state.checkpoints.get(id)!)),
  };
}

/**
 * Whether any document's files differ now from the checkpoint's version of it (e.g. edited
 * outside PalimTeX meanwhile). Reads through `readFile` when given (VS Code: without blocking).
 */
export function textChangedSince(
  root: string,
  documents: ReadonlyArray<{ rootTex: string; snapshotId: string }>,
  options: { readFile?: ProjectFileReader } = {},
): boolean {
  const absRoot = path.resolve(root);
  return documents.some(({ rootTex, snapshotId }) => {
    const absTex = path.resolve(absRoot, rootTex);
    if (!fs.existsSync(absTex)) return true;
    return (
      computeSourceSnapshotIdentity(absRoot, {
        compileRoot: path.dirname(absTex),
        rootTex: path.basename(absTex),
        reuseHashes: true,
        ...(options.readFile ? { readFile: options.readFile } : {}),
      }).snapshotId !== snapshotId
    );
  });
}

/** The short notice shown when an automatic checkpoint was taken (VS Code and the CLI). */
export function describeAutomaticCheckpoint(
  checkpoint: Pick<CheckpointRecord, 'name' | 'absence'>,
  textChanged?: boolean,
): string {
  const leftOn = checkpoint.absence?.leftOn ?? '';
  return (
    `PalimTeX saved your text as you left it on ${leftOn} as the checkpoint “${checkpoint.name}”.` +
    (textChanged ? ' The text has changed since then (edited outside PalimTeX).' : '')
  );
}

/** Save the project's automatic checkpoint settings (`checkpoints` in palimtex/config.json). */
export function updateCheckpointSettings(
  root: string,
  settings: Partial<CheckpointSettings>,
  { by }: { by?: EventActor } = {},
): CheckpointSettings {
  const absRoot = path.resolve(root);
  const person: EventActor = by ?? { kind: 'human', name: nameHere(absRoot) };
  // How many stay is a rule for what to keep, whose changes the history has too (KF D151).
  const settles = settings.automaticKept === undefined ? [] : (['automaticKept'] as const);
  return withEventLock(
    absRoot,
    () => {
      const config = ensureProjectIdentity(absRoot);
      const next: CheckpointSettings = { ...config.checkpoints!, ...settings };
      if (!Number.isInteger(next.automaticAfterDays) || next.automaticAfterDays < 0) {
        throw new CheckpointError(
          'INVALID_CHECKPOINT_SETTINGS',
          'automaticAfterDays must be a whole number, 0 or more',
        );
      }
      if (!Number.isInteger(next.automaticKept) || next.automaticKept < 1) {
        throw new CheckpointError(
          'INVALID_CHECKPOINT_SETTINGS',
          'automaticKept must be a whole number, 1 or more',
        );
      }
      changeKeepRules(
        absRoot,
        person,
        { from: config, to: { ...config, checkpoints: next } },
        settles,
      );
      return next;
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}

/** The snapshots and builds live checkpoints hold (cleanup keeps them). */
export function checkpointHoldings(state: ProjectedState): {
  snapshotIds: Set<string>;
  builds: Map<string, string[]>;
} {
  const snapshotIds = new Set<string>();
  const builds = new Map<string, string[]>();
  for (const checkpoint of liveCheckpoints(state)) {
    for (const document of checkpoint.documents) {
      snapshotIds.add(document.snapshotId);
      if (document.buildId) {
        builds.set(document.buildId, [
          ...(builds.get(document.buildId) ?? []),
          checkpoint.checkpointId,
        ]);
      }
    }
  }
  return { snapshotIds, builds };
}
