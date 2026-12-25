import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type EventDraft,
  type ProjectedState,
  transact,
} from '../events/index.js';
import { EXIT_CODES, type ExitCode } from '../index.js';
import {
  type AssetOp,
  type Revision,
  ReviewError,
  assertMayDecide,
  carryCommentsThrough,
  checkRevisionsAgainstDisk,
  fitRevisionOps,
  isActiveRevision,
  isAlreadyApplied,
  isChangingRevision,
  isProposedRevision,
  readCurrentState,
  revisionsToAccept,
} from '../revisions/index.js';
import { assertLettersKept } from '../revisions/letters.js';
import { placeCommentsOnAcceptedText } from '../pdf/anchor-candidates.js';
import { type AppliedRevisionOps, applyRevisionOps } from '../pdf/proposed-changes.js';
import { type SourceOp, transformOp } from '../source/ops.js';
import { sha256 } from '../util/hash.js';
import { resolveInsideRoot as resolveInside, stagedAssetPath, toPosix } from '../util/paths.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import {
  NotUtf8Error,
  type PaperText,
  decodePaperText,
  encodePaperText,
  readPaperText,
} from '../util/paper-text.js';

const resolveInsideRoot = (root: string, relPath: string) =>
  resolveInside(root, relPath, (message) => new TransactionError('PATH_OUTSIDE_ROOT', message));

function resolveInsideStagingAssets(root: string, stagedRelPath: string): string {
  const abs = stagedAssetPath(root, stagedRelPath);
  if (!abs) {
    throw new TransactionError(
      'INVALID_STAGED_PATH',
      `Staged asset path must reside in palimtex/staging/assets/: ${stagedRelPath}`,
    );
  }
  return abs;
}

export class TransactionError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(code: string, message: string, exitCode: ExitCode = EXIT_CODES.VALIDATION) {
    super(message);
    this.name = 'TransactionError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export class SimulatedCrashError extends Error {
  readonly step: 'preparing' | 'assets_copied' | 'sources_applied';

  constructor(step: 'preparing' | 'assets_copied' | 'sources_applied') {
    super(`Simulated crash after WAL step: ${step}`);
    this.name = 'SimulatedCrashError';
    this.step = step;
  }
}

/** Why a suggestion decided already cannot be accepted, in the words a person is shown. */
const NOT_WAITING: Partial<Record<Revision['status'], string>> = {
  accepted: 'was already accepted',
  rejected: 'was already rejected',
  superseded: 'was replaced by a newer suggestion',
  closed_as_applied: 'was already closed, as its change is in the file',
  draft: 'is still being written',
};

export interface UnsavedBufferCheckResult {
  blocked: boolean;
  dirtyPaths: string[];
}

export interface TxSourceTarget {
  relPath: string;
  existedBefore: boolean;
  backupRelPath?: string;
}

export interface TxAssetTarget {
  kind: 'import_new' | 'replace_asset';
  stagedRelPath: string;
  targetRelPath: string;
  existedBefore: boolean;
  backupRelPath?: string;
}

export interface TxJournal {
  txId: string;
  state: 'preparing' | 'assets_copied' | 'sources_applied' | 'committed';
  revisionIds: string[];
  sourceTargets: TxSourceTarget[];
  assetTargets: TxAssetTarget[];
  startedAt: string;
}

export interface AcceptRevisionsOptions {
  failAfterStep?: 'preparing' | 'assets_copied' | 'sources_applied';
  reason?: string;
}

export interface AcceptRevisionsResult {
  txId: string;
  acceptedRevisionIds: string[];
  /** Asked for (or in the group) but already in the file: skipped, to be closed (KF D25). */
  alreadyAppliedRevisionIds: string[];
  modifiedFiles: string[];
  copiedAssets: string[];
  /**
   * Comments made on a Proposed PDF on words only these suggestions had, placed on them now that
   * they are in the file (KF D45); absent when none.
   */
  placedCommentIds?: string[];
  /** Such comments whose words are now in more than one place: the person chooses (KF D27). */
  ambiguousCommentIds?: string[];
}

export interface RecoveryResult {
  recovered: boolean;
  action?: 'rolled_back' | 'finalized_cleanup';
  txId?: string;
}

function journalPath(root: string): string {
  return path.join(root, 'palimtex', 'state', 'tx-journal.json');
}

function writeJournal(root: string, journal: TxJournal): void {
  writeFileAtomicSync(journalPath(root), `${JSON.stringify(journal, null, 2)}\n`);
}

/**
 * Copy a local asset file into `palimtex/staging/assets/` without modifying canonical files.
 */
export function stageAsset(
  root: string,
  sourceFilePath: string,
  targetRelPath: string,
  kind: 'import_new' | 'replace_asset' = 'import_new',
): AssetOp {
  const absSrc = path.resolve(sourceFilePath);
  if (!fs.existsSync(absSrc) || !fs.statSync(absSrc).isFile()) {
    throw new TransactionError(
      'SOURCE_ASSET_NOT_FOUND',
      `Source asset not found: ${sourceFilePath}`,
    );
  }

  const normalizedTarget = toPosix(path.posix.normalize(targetRelPath.replace(/\\/g, '/')));
  resolveInsideRoot(root, normalizedTarget);

  const data = fs.readFileSync(absSrc);
  const digest = sha256(data);
  const assetOpId = `AOP-${randomUUID().slice(0, 8)}`;
  const baseName = path.basename(normalizedTarget);
  const stagedRelPath = toPosix(
    path.posix.join('palimtex', 'staging', 'assets', `${assetOpId}-${baseName}`),
  );
  const stagedAbs = resolveInsideStagingAssets(root, stagedRelPath);
  writeFileAtomicSync(stagedAbs, data);

  return {
    assetOpId,
    kind,
    stagedRelPath,
    targetRelPath: normalizedTarget,
    sha256: digest,
    bytes: data.length,
  };
}

/**
 * Reference a pre-existing project image so rejection never deletes the canonical file.
 */
export function referenceExistingAsset(root: string, targetRelPath: string): AssetOp {
  const normalizedTarget = toPosix(path.posix.normalize(targetRelPath.replace(/\\/g, '/')));
  const absTarget = resolveInsideRoot(root, normalizedTarget);
  if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
    throw new TransactionError(
      'ASSET_NOT_FOUND',
      `Referenced canonical asset does not exist: ${normalizedTarget}`,
    );
  }
  const data = fs.readFileSync(absTarget);
  return {
    assetOpId: `AOP-${randomUUID().slice(0, 8)}`,
    kind: 'reference_existing',
    targetRelPath: normalizedTarget,
    sha256: sha256(data),
    bytes: data.length,
  };
}

/**
 * Check `palimtex/state/editor-buffers.json` for unsaved dirty VS Code buffers.
 */
export function checkUnsavedBuffers(root: string, relPaths: string[]): UnsavedBufferCheckResult {
  const buffersFile = path.join(root, 'palimtex', 'state', 'editor-buffers.json');
  if (!fs.existsSync(buffersFile)) {
    return { blocked: false, dirtyPaths: [] };
  }

  let parsed: { buffers?: Record<string, { isDirty?: boolean }> };
  try {
    parsed = JSON.parse(fs.readFileSync(buffersFile, 'utf8')) as {
      buffers?: Record<string, { isDirty?: boolean }>;
    };
  } catch {
    return { blocked: false, dirtyPaths: [] };
  }

  const normalizedSet = new Set(relPaths.map((p) => toPosix(p)));
  const dirtyPaths: string[] = [];
  for (const [p, info] of Object.entries(parsed.buffers ?? {})) {
    if (info?.isDirty === true && normalizedSet.has(toPosix(p))) {
      dirtyPaths.push(toPosix(p));
    }
  }

  return {
    blocked: dirtyPaths.length > 0,
    dirtyPaths: dirtyPaths.sort(),
  };
}

/** Ops applied to one file together, and the file's text after them. */
type PatchStep = AppliedRevisionOps['steps'][number];

function computePatchedSources(
  root: string,
  revisions: Revision[],
): {
  patchedByFile: Map<string, string>;
  /** The files that begin with a byte-order mark, which goes back before the new text. */
  markedFiles: Set<string>;
  existedBeforeByFile: Map<string, boolean>;
  stepsByFile: Map<string, PatchStep[]>;
} {
  const diskByFile = new Map<string, PaperText>();
  const existedBeforeByFile = new Map<string, boolean>();

  for (const rev of revisions) {
    for (const op of rev.sourceOps) {
      const rel = toPosix(op.relPath);
      if (!diskByFile.has(rel)) {
        const abs = resolveInsideRoot(root, rel);
        const exists = fs.existsSync(abs);
        existedBeforeByFile.set(rel, exists);
        diskByFile.set(rel, decodePaperText(exists ? fs.readFileSync(abs) : Buffer.alloc(0)));
      }
    }
  }

  // Read again after the check that refused such files: one may have been saved since.
  const unreadable = [...diskByFile].filter(([, { exact }]) => !exact).map(([rel]) => rel);
  if (unreadable.length > 0) throw new NotUtf8Error(unreadable);

  const patchedByFile = new Map<string, string>();
  const markedFiles = new Set<string>();
  const stepsByFile = new Map<string, PatchStep[]>();

  for (const [rel, { text: diskText, marked }] of diskByFile) {
    if (marked) markedFiles.add(rel);
    // Dependent revisions on one file apply in order, each on the text after the last.
    const patched = applyRevisionOps(
      diskText,
      revisions,
      (rev) => rev.sourceOps.filter((op) => toPosix(op.relPath) === rel),
      { onFailure: 'stop' },
    );
    const failure = patched.failures[0];
    if (failure) {
      throw new TransactionError(
        'OP_VALIDATION_FAILED',
        `Failed applying ops for ${rel} in ${failure.revision.revisionId}: ${failure.message}`,
      );
    }
    patchedByFile.set(rel, patched.text);
    stepsByFile.set(rel, patched.steps);
  }

  return { patchedByFile, markedFiles, existedBeforeByFile, stepsByFile };
}

/**
 * After an accept, carry every other active revision on the changed files to its place in the
 * new text, so suggestions can be accepted one at a time. One whose change the accept already
 * made (the same passage) becomes `already_applied`; one whose text (or insertion point) the
 * accepted change touched becomes conflicting.
 */
function carryOtherRevisions(
  root: string,
  state: ProjectedState,
  accepted: Revision[],
  stepsByFile: Map<string, PatchStep[]>,
  patchedByFile: Map<string, string>,
): EventDraft[] {
  const acceptedIds = new Set(accepted.map((r) => r.revisionId));
  const textOf = (relPath: string): string | undefined => {
    const rel = toPosix(relPath);
    if (patchedByFile.has(rel)) return patchedByFile.get(rel);
    const abs = resolveInsideRoot(root, rel);
    return fs.existsSync(abs) ? readPaperText(abs) : undefined;
  };
  const acceptedOn = (rel: string) =>
    accepted
      .filter((r) => r.sourceOps.some((op) => toPosix(op.relPath) === rel))
      .map((r) => r.revisionId)
      .join(', ');
  const drafts: EventDraft[] = [];
  for (const rev of state.revisions.values()) {
    if (acceptedIds.has(rev.revisionId)) continue;
    if (!isProposedRevision(rev)) continue;
    if (!rev.sourceOps.some((op) => stepsByFile.has(toPosix(op.relPath)))) continue;
    // Written against the text after another active revision; checked once that is accepted.
    if (
      rev.dependsOnRevisionIds.some(
        (id) => !acceptedIds.has(id) && isChangingRevision(state.revisions.get(id)),
      )
    ) {
      continue;
    }
    // The accepted change made this one too (the same passage, say): close it (KF D25).
    const before = fitRevisionOps(rev.sourceOps, textOf);
    if ('applied' in before) {
      drafts.push({
        type: 'revision.already_applied',
        payload: { revisionId: rev.revisionId, reason: before.applied },
      });
      continue;
    }
    let reason: string | undefined;
    const carried: SourceOp[] = [];
    for (const op of rev.sourceOps) {
      const rel = toPosix(op.relPath);
      let current: SourceOp | undefined = op;
      for (const step of stepsByFile.get(rel) ?? []) {
        current = current && transformOp(current, step.ops, step.textAfter);
      }
      if (!current) {
        reason = `A suggestion accepted just now (${acceptedOn(rel)}) changed the same text in ${rel}.`;
        break;
      }
      carried.push(current);
    }
    if (!reason) {
      const fit = fitRevisionOps(carried, textOf);
      if ('applied' in fit) {
        drafts.push({
          type: 'revision.already_applied',
          payload: { revisionId: rev.revisionId, reason: fit.applied },
        });
      } else if ('reason' in fit) {
        reason = fit.reason;
      } else {
        drafts.push({
          type: 'revision.rebased',
          payload: { revisionId: rev.revisionId, sourceOps: fit.ops },
        });
      }
    }
    if (reason) {
      drafts.push({ type: 'revision.conflicted', payload: { revisionId: rev.revisionId, reason } });
    }
  }
  return drafts;
}

function cleanupCommittedStagedAssets(
  root: string,
  txId: string,
  assetTargets: TxAssetTarget[],
): void {
  const state = readCurrentState(root);
  const stillNeededStaged = new Set<string>();
  for (const rev of state.revisions.values()) {
    if (isActiveRevision(rev)) {
      for (const aop of rev.assetOps) {
        if (aop.stagedRelPath) {
          stillNeededStaged.add(toPosix(aop.stagedRelPath));
        }
      }
    }
  }

  for (const target of assetTargets) {
    if (!stillNeededStaged.has(toPosix(target.stagedRelPath))) {
      try {
        const absStaged = resolveInsideStagingAssets(root, target.stagedRelPath);
        fs.rmSync(absStaged, { force: true });
      } catch {
        // Ignore cleanup failures for already-removed staged files.
      }
    }
  }

  const backupDir = path.join(root, 'palimtex', 'state', 'tx-backups', txId);
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.rmSync(journalPath(root), { force: true });
}

/** An acceptance worked out and found possible: what it takes, and what each file becomes. */
interface AcceptancePlan extends ReturnType<typeof computePatchedSources> {
  expandedRevisions: Revision[];
  alreadyApplied: Revision[];
  assetOpsToCopy: Array<{
    kind: 'import_new' | 'replace_asset';
    stagedRelPath: string;
    targetRelPath: string;
    stagedAbs: string;
    targetAbs: string;
    existedBefore: boolean;
  }>;
}

/**
 * Refuse, as {@link acceptRevisions} would, before any file is changed: for a decision made in
 * several steps, which is taken whole or not at all.
 */
export function assertAcceptable(root: string, actor: EventActor, revisionIds: string[]): void {
  planAcceptance(root, actor, revisionIds);
}

function planAcceptance(root: string, actor: EventActor, revisionIds: string[]): AcceptancePlan {
  assertMayDecide(root, actor, 'accept');
  if (revisionIds.length === 0) {
    throw new TransactionError('EMPTY_ACCEPT_LIST', 'At least one revisionId is required.');
  }
  if (fs.existsSync(journalPath(root))) {
    throw new TransactionError(
      'INCOMPLETE_TRANSACTION',
      'An earlier accept was cut off before it finished, so nothing can be accepted yet. Run “palimtex recover” in a terminal (it puts the files that accept was changing back as they were before it), then accept again.',
    );
  }

  const expand = () => revisionsToAccept(readCurrentState(root), revisionIds);
  // Before anything is recorded or written, and for all of them: never half a decision.
  assertLettersKept(root, expand().filter(isChangingRevision));
  // Check the suggestions against the files as they are now: one whose text moved follows it;
  // one whose text, or the text around an insertion, changed is marked conflicting instead of
  // being applied to the wrong place.
  checkRevisionsAgainstDisk(root, {
    relPaths: [...new Set(expand().flatMap((r) => r.sourceOps.map((op) => toPosix(op.relPath))))],
  });
  const asked = expand();
  const alreadyApplied = asked.filter(isAlreadyApplied);
  const expandedRevisions = asked.filter((rev) => !isAlreadyApplied(rev));
  if (expandedRevisions.length === 0) {
    throw new ReviewError(
      'REVISION_ALREADY_APPLIED',
      `${alreadyApplied.map((rev) => `${rev.revisionId} is already in the file (${rev.appliedReason ?? 'its change is there'})`).join('; ')}. Nothing was changed; close ${alreadyApplied.length === 1 ? 'it' : 'them'} instead.`,
    );
  }
  for (const rev of expandedRevisions) {
    if (rev.status === 'conflicting') {
      throw new TransactionError(
        'REVISION_CONFLICTING',
        `${rev.revisionId} is conflicting: ${rev.conflictReason ?? 'its text was changed after it was suggested.'} Nothing was changed; reject it, or suggest the change again.`,
      );
    }
    if (rev.status !== 'pending') {
      throw new TransactionError(
        'INVALID_REVISION_STATE',
        `${rev.revisionId} ${NOT_WAITING[rev.status] ?? `is ${rev.status}`}, so it cannot be accepted. Nothing was changed.`,
      );
    }
  }

  const touchedFiles = new Set<string>();
  for (const rev of expandedRevisions) {
    for (const op of rev.sourceOps) touchedFiles.add(toPosix(op.relPath));
    for (const aop of rev.assetOps) touchedFiles.add(toPosix(aop.targetRelPath));
  }

  const bufferCheck = checkUnsavedBuffers(root, [...touchedFiles]);
  if (bufferCheck.blocked) {
    throw new TransactionError(
      'BLOCKED_UNSAVED_BUFFER',
      `${bufferCheck.dirtyPaths.join(', ')} ${bufferCheck.dirtyPaths.length === 1 ? 'has' : 'have'} changes that are not saved yet. Nothing was changed; save, then accept again.`,
    );
  }

  const patched = computePatchedSources(root, expandedRevisions);

  const assetOpsToCopy: AcceptancePlan['assetOpsToCopy'] = [];
  const plannedTargetAssets = new Set<string>();

  for (const rev of expandedRevisions) {
    for (const aop of rev.assetOps) {
      const targetRel = toPosix(aop.targetRelPath);
      const targetAbs = resolveInsideRoot(root, targetRel);
      const existedBefore = fs.existsSync(targetAbs);

      if (aop.kind === 'reference_existing') {
        if (!existedBefore) {
          throw new TransactionError(
            'ASSET_NOT_FOUND',
            `Referenced existing asset missing: ${targetRel}`,
          );
        }
        continue;
      }

      if (!aop.stagedRelPath) {
        throw new TransactionError(
          'MISSING_STAGED_ASSET',
          `AssetOp ${aop.assetOpId} missing stagedRelPath.`,
        );
      }
      const stagedAbs = resolveInsideStagingAssets(root, aop.stagedRelPath);
      if (!fs.existsSync(stagedAbs)) {
        throw new TransactionError(
          'STAGED_ASSET_NOT_FOUND',
          `Staged asset missing: ${aop.stagedRelPath}`,
        );
      }
      const stagedBytes = fs.readFileSync(stagedAbs);
      if (sha256(stagedBytes) !== aop.sha256) {
        throw new TransactionError(
          'STAGED_ASSET_CORRUPT',
          `Staged asset checksum mismatch for ${aop.stagedRelPath}`,
        );
      }
      if (aop.kind === 'import_new' && (existedBefore || plannedTargetAssets.has(targetRel))) {
        throw new TransactionError(
          'ASSET_TARGET_EXISTS',
          `Cannot import_new over existing asset target: ${targetRel}`,
        );
      }
      plannedTargetAssets.add(targetRel);
      assetOpsToCopy.push({
        kind: aop.kind,
        stagedRelPath: toPosix(aop.stagedRelPath),
        targetRelPath: targetRel,
        stagedAbs,
        targetAbs,
        existedBefore,
      });
    }
  }

  return { ...patched, expandedRevisions, alreadyApplied, assetOpsToCopy };
}

/**
 * Accept pending revision(s) and their atomic dependency closure using a WAL journal. Decided by
 * a person, or an agent on a person's quoted instruction (`assertMayDecide`, KF D24). Ones whose
 * change is already in the file are skipped and named (`alreadyAppliedRevisionIds`, KF D25).
 */
export function acceptRevisions(
  root: string,
  actor: EventActor,
  revisionIds: string[],
  opts: AcceptRevisionsOptions = {},
): AcceptRevisionsResult {
  const plan = planAcceptance(root, actor, revisionIds);
  const { expandedRevisions, alreadyApplied, assetOpsToCopy } = plan;
  const { patchedByFile, markedFiles, existedBeforeByFile, stepsByFile } = plan;

  const txId = `TX-${randomUUID().slice(0, 8)}`;
  const backupRoot = path.join(root, 'palimtex', 'state', 'tx-backups', txId);
  fs.mkdirSync(backupRoot, { recursive: true });

  const sourceTargets: TxSourceTarget[] = [];
  for (const relPath of patchedByFile.keys()) {
    const existedBefore = existedBeforeByFile.get(relPath) ?? false;
    let backupRelPath: string | undefined;
    if (existedBefore) {
      const backupAbs = path.join(backupRoot, 'src', relPath);
      fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
      fs.copyFileSync(resolveInsideRoot(root, relPath), backupAbs);
      backupRelPath = toPosix(path.relative(root, backupAbs));
    }
    sourceTargets.push({ relPath, existedBefore, backupRelPath });
  }

  const assetTargets: TxAssetTarget[] = [];
  for (const item of assetOpsToCopy) {
    let backupRelPath: string | undefined;
    if (item.existedBefore) {
      const backupAbs = path.join(backupRoot, 'assets', item.targetRelPath);
      fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
      fs.copyFileSync(item.targetAbs, backupAbs);
      backupRelPath = toPosix(path.relative(root, backupAbs));
    }
    assetTargets.push({
      kind: item.kind,
      stagedRelPath: item.stagedRelPath,
      targetRelPath: item.targetRelPath,
      existedBefore: item.existedBefore,
      backupRelPath,
    });
  }

  const expandedIds = expandedRevisions.map((r) => r.revisionId);
  const journal: TxJournal = {
    txId,
    state: 'preparing',
    revisionIds: expandedIds,
    sourceTargets,
    assetTargets,
    startedAt: new Date().toISOString(),
  };

  // Step 1: preparing
  writeJournal(root, journal);
  if (opts.failAfterStep === 'preparing') {
    throw new SimulatedCrashError('preparing');
  }

  // Step 2: copy staged assets to canonical targets
  for (const item of assetOpsToCopy) {
    const bytes = fs.readFileSync(item.stagedAbs);
    writeFileAtomicSync(item.targetAbs, bytes);
  }
  journal.state = 'assets_copied';
  writeJournal(root, journal);
  if (opts.failAfterStep === 'assets_copied') {
    throw new SimulatedCrashError('assets_copied');
  }

  // Step 3: apply patched .tex / .bib files
  const modifiedFiles: string[] = [];
  const textBefore = new Map<string, string>();
  for (const [relPath, nextText] of patchedByFile.entries()) {
    const target = resolveInsideRoot(root, relPath);
    textBefore.set(relPath, fs.existsSync(target) ? readPaperText(target) : '');
    writeFileAtomicSync(target, encodePaperText(nextText, markedFiles.has(relPath)));
    modifiedFiles.push(relPath);
  }
  journal.state = 'sources_applied';
  writeJournal(root, journal);
  if (opts.failAfterStep === 'sources_applied') {
    throw new SimulatedCrashError('sources_applied');
  }

  // Step 4: commit revision.accepted events
  transact(root, actor, (liveState) => {
    const at = new Date().toISOString();
    const accepted = expandedIds.map((revId) => {
      const liveRev = liveState.revisions.get(revId);
      if (!liveRev || liveRev.status !== 'pending') {
        throw new TransactionError(
          'INVALID_REVISION_STATE',
          `Revision ${revId} changed status before commit.`,
        );
      }
      return {
        type: 'revision.accepted',
        at,
        payload: {
          revisionId: revId,
          txId,
          ...(opts.reason ? { reason: opts.reason } : {}),
        },
      };
    });
    const carried = carryOtherRevisions(
      root,
      liveState,
      expandedRevisions,
      stepsByFile,
      patchedByFile,
    );
    const comments = carryCommentsThrough(liveState, stepsByFile, textBefore);
    return [...accepted, ...[...carried, ...comments].map((draft) => ({ ...draft, at }))];
  });

  journal.state = 'committed';
  writeJournal(root, journal);

  // Step 5: cleanup staged copies, backups, and journal
  cleanupCommittedStagedAssets(root, txId, assetTargets);

  // Comments made on a Proposed PDF on the words just accepted go on them (KF D45). The
  // acceptance stands whatever happens here: a comment not placed stays as it was.
  let placed = { placedCommentIds: [] as string[], ambiguousCommentIds: [] as string[] };
  try {
    placed = placeCommentsOnAcceptedText(root, actor, textBefore);
  } catch {
    // Left as they were.
  }

  return {
    txId,
    acceptedRevisionIds: expandedIds,
    alreadyAppliedRevisionIds: alreadyApplied.map((rev) => rev.revisionId),
    modifiedFiles,
    copiedAssets: assetTargets.map((a) => a.targetRelPath),
    ...(placed.placedCommentIds.length > 0 ? { placedCommentIds: placed.placedCommentIds } : {}),
    ...(placed.ambiguousCommentIds.length > 0
      ? { ambiguousCommentIds: placed.ambiguousCommentIds }
      : {}),
  };
}

/** The suggestions of a batch that are still pending, in the batch's order. */
export function batchPendingRevisions(state: ProjectedState, batchId: string): Revision[] {
  const batch = state.batches.get(batchId);
  if (!batch) throw new ReviewError('BATCH_NOT_FOUND', `Batch not found: ${batchId}`);
  return batch.revisionIds
    .map((revisionId) => state.revisions.get(revisionId))
    .filter((revision): revision is Revision => revision?.status === 'pending');
}

/**
 * Accept every pending suggestion of a batch through `acceptRevisions` (which takes along what
 * they depend on). Refuses an unknown batch (`BATCH_NOT_FOUND`) and one with nothing pending
 * (`NO_PENDING_REVISIONS`, naming any already in the file, to close), so the CLI and the views
 * say the same thing. Ones already in the file are skipped and named (KF D25).
 */
export function acceptBatch(
  root: string,
  actor: EventActor,
  batchId: string,
  opts: AcceptRevisionsOptions = {},
): AcceptRevisionsResult {
  assertMayDecide(root, actor, 'accept');
  const state = readCurrentState(root);
  const pending = batchPendingRevisions(state, batchId);
  const applied = state.batches
    .get(batchId)!
    .revisionIds.filter((id) => isAlreadyApplied(state.revisions.get(id)));
  if (pending.length === 0) {
    throw new ReviewError(
      'NO_PENDING_REVISIONS',
      applied.length === 0
        ? `Batch ${batchId} has no pending revisions.`
        : `Batch ${batchId} has no pending revisions; ${applied.join(', ')} ${applied.length === 1 ? 'is' : 'are'} already in the file: close ${applied.length === 1 ? 'it' : 'them'}.`,
    );
  }
  const result = acceptRevisions(
    root,
    actor,
    pending.map((revision) => revision.revisionId),
    opts,
  );
  return {
    ...result,
    alreadyAppliedRevisionIds: [...new Set([...applied, ...result.alreadyAppliedRevisionIds])],
  };
}

/**
 * Detect and roll back (or finalize cleanup for) an incomplete `tx-journal.json` on startup.
 */
export function recoverIncompleteTransaction(root: string): RecoveryResult {
  const jPath = journalPath(root);
  if (!fs.existsSync(jPath)) {
    return { recovered: false };
  }

  const journal = JSON.parse(fs.readFileSync(jPath, 'utf8')) as TxJournal;

  if (journal.state === 'committed') {
    cleanupCommittedStagedAssets(root, journal.txId, journal.assetTargets);
    return {
      recovered: true,
      action: 'finalized_cleanup',
      txId: journal.txId,
    };
  }

  // Roll back any modified/created source files
  for (const src of journal.sourceTargets) {
    const targetAbs = resolveInsideRoot(root, src.relPath);
    if (src.existedBefore && src.backupRelPath) {
      const backupAbs = resolveInsideRoot(root, src.backupRelPath);
      if (fs.existsSync(backupAbs)) {
        writeFileAtomicSync(targetAbs, fs.readFileSync(backupAbs));
      }
    } else if (!src.existedBefore && fs.existsSync(targetAbs)) {
      fs.rmSync(targetAbs, { force: true });
    }
  }

  // Roll back any copied target assets (leaving staged assets and reference_existing intact)
  for (const asset of journal.assetTargets) {
    const targetAbs = resolveInsideRoot(root, asset.targetRelPath);
    if (asset.existedBefore && asset.backupRelPath) {
      const backupAbs = resolveInsideRoot(root, asset.backupRelPath);
      if (fs.existsSync(backupAbs)) {
        writeFileAtomicSync(targetAbs, fs.readFileSync(backupAbs));
      }
    } else if (!asset.existedBefore && fs.existsSync(targetAbs)) {
      fs.rmSync(targetAbs, { force: true });
    }
  }

  const backupDir = path.join(root, 'palimtex', 'state', 'tx-backups', journal.txId);
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.rmSync(jPath, { force: true });

  return {
    recovered: true,
    action: 'rolled_back',
    txId: journal.txId,
  };
}
