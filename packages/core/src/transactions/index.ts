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
  checkRevisionsAgainstDisk,
  fitRevisionOps,
  getDependencyGroup,
  readCurrentState,
} from '../revisions/index.js';
import { type SourceOp, applyOps, transformOp, validateOp } from '../source/ops.js';
import { sha256 } from '../util/hash.js';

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
  modifiedFiles: string[];
  copiedAssets: string[];
}

export interface RecoveryResult {
  recovered: boolean;
  action?: 'rolled_back' | 'finalized_cleanup';
  txId?: string;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function resolveInsideRoot(root: string, relPath: string): string {
  const absRoot = path.resolve(root);
  const absTarget = path.resolve(absRoot, relPath);
  const rel = path.relative(absRoot, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new TransactionError('PATH_OUTSIDE_ROOT', `Path escapes project root: ${relPath}`);
  }
  const realRoot = fs.realpathSync(absRoot);
  let existing = absTarget;
  while (!fs.existsSync(existing) && existing !== path.dirname(existing)) {
    existing = path.dirname(existing);
  }
  const realExisting = fs.realpathSync(existing);
  const realRel = path.relative(realRoot, realExisting);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new TransactionError('PATH_OUTSIDE_ROOT', `Path escapes project root: ${relPath}`);
  }
  return absTarget;
}

function resolveInsideStagingAssets(root: string, stagedRelPath: string): string {
  const stagingRoot = path.resolve(root, 'palimtex', 'staging', 'assets');
  const absTarget = path.resolve(root, stagedRelPath);
  const rel = path.relative(stagingRoot, absTarget);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new TransactionError(
      'INVALID_STAGED_PATH',
      `Staged asset path must reside in palimtex/staging/assets/: ${stagedRelPath}`,
    );
  }
  return absTarget;
}

function journalPath(root: string): string {
  return path.join(root, 'palimtex', 'state', 'tx-journal.json');
}

function writeAtomicSync(targetAbs: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  const tmpPath = `${targetAbs}.tmp-${process.pid}-${randomUUID().slice(0, 6)}`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    if (typeof data === 'string') {
      fs.writeSync(fd, data, undefined, 'utf8');
    } else {
      fs.writeSync(fd, data, 0, data.length);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetAbs);
}

function writeJournal(root: string, journal: TxJournal): void {
  writeAtomicSync(journalPath(root), `${JSON.stringify(journal, null, 2)}\n`);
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
  writeAtomicSync(stagedAbs, data);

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
interface PatchStep {
  ops: SourceOp[];
  textAfter: string;
}

function computePatchedSources(
  root: string,
  revisions: Revision[],
): {
  patchedByFile: Map<string, string>;
  existedBeforeByFile: Map<string, boolean>;
  stepsByFile: Map<string, PatchStep[]>;
} {
  const diskByFile = new Map<string, string>();
  const existedBeforeByFile = new Map<string, boolean>();
  const allOpsByFile = new Map<string, SourceOp[]>();

  for (const rev of revisions) {
    for (const op of rev.sourceOps) {
      const rel = toPosix(op.relPath);
      if (!diskByFile.has(rel)) {
        const abs = resolveInsideRoot(root, rel);
        const exists = fs.existsSync(abs);
        existedBeforeByFile.set(rel, exists);
        diskByFile.set(rel, exists ? fs.readFileSync(abs, 'utf8') : '');
      }
      const list = allOpsByFile.get(rel) ?? [];
      list.push(op);
      allOpsByFile.set(rel, list);
    }
  }

  const patchedByFile = new Map<string, string>();
  const stepsByFile = new Map<string, PatchStep[]>();

  for (const [rel, allOps] of allOpsByFile.entries()) {
    const baseText = diskByFile.get(rel)!;
    // First try applying all ops simultaneously against the disk snapshot (independent revisions).
    const allValidOnBase = allOps.every((op) => validateOp(baseText, op).ok);
    if (allValidOnBase) {
      try {
        const patched = applyOps(baseText, allOps);
        patchedByFile.set(rel, patched);
        stepsByFile.set(rel, [{ ops: allOps, textAfter: patched }]);
        continue;
      } catch {
        // Fall through to sequential revision-order application.
      }
    }

    // Sequential topological order (supports dependent revisions targeting the same file).
    let current = baseText;
    const steps: PatchStep[] = [];
    for (const rev of revisions) {
      const revOps = rev.sourceOps.filter((op) => toPosix(op.relPath) === rel);
      if (revOps.length === 0) continue;
      try {
        current = applyOps(current, revOps);
        steps.push({ ops: revOps, textAfter: current });
      } catch (err) {
        throw new TransactionError(
          'OP_VALIDATION_FAILED',
          `Failed applying ops for ${rel} in ${rev.revisionId}: ${(err as Error).message}`,
        );
      }
    }
    patchedByFile.set(rel, current);
    stepsByFile.set(rel, steps);
  }

  return { patchedByFile, existedBeforeByFile, stepsByFile };
}

/**
 * After an accept, carry every other active revision on the changed files to its place in the
 * new text, so suggestions can be accepted one at a time. One whose text (or insertion point)
 * the accepted change touched, or whose passage the accept already added, becomes conflicting.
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
    return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : undefined;
  };
  const acceptedOn = (rel: string) =>
    accepted
      .filter((r) => r.sourceOps.some((op) => toPosix(op.relPath) === rel))
      .map((r) => r.revisionId)
      .join(', ');
  const isActive = (id: string) => {
    const status = state.revisions.get(id)?.status;
    return status === 'pending' || status === 'draft' || status === 'conflicting';
  };
  const drafts: EventDraft[] = [];
  for (const rev of state.revisions.values()) {
    if (acceptedIds.has(rev.revisionId)) continue;
    if (rev.status !== 'pending' && rev.status !== 'draft') continue;
    if (!rev.sourceOps.some((op) => stepsByFile.has(toPosix(op.relPath)))) continue;
    // Written against the text after another active revision; checked once that is accepted.
    if (rev.dependsOnRevisionIds.some((id) => !acceptedIds.has(id) && isActive(id))) continue;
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
      if ('reason' in fit) {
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
    if (rev.status === 'pending' || rev.status === 'draft' || rev.status === 'conflicting') {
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

/**
 * Accept pending revision(s) and their atomic dependency closure using a WAL journal.
 * Strictly requires `actor.kind === 'human'`.
 */
export function acceptRevisions(
  root: string,
  actor: EventActor,
  revisionIds: string[],
  opts: AcceptRevisionsOptions = {},
): AcceptRevisionsResult {
  if (actor.kind !== 'human') {
    throw new ReviewError(
      'HUMAN_APPROVAL_REQUIRED',
      'Only a human actor can accept revisions and mutate canonical files.',
    );
  }
  if (revisionIds.length === 0) {
    throw new TransactionError('EMPTY_ACCEPT_LIST', 'At least one revisionId is required.');
  }
  if (fs.existsSync(journalPath(root))) {
    throw new TransactionError(
      'INCOMPLETE_TRANSACTION',
      'An incomplete tx-journal.json exists; run recoverIncompleteTransaction() first.',
    );
  }

  const expand = (): Revision[] => {
    const state = readCurrentState(root);
    const expandedMap = new Map<string, Revision>();
    for (const id of revisionIds) {
      for (const rev of getDependencyGroup(state, id)) {
        if (!expandedMap.has(rev.revisionId)) expandedMap.set(rev.revisionId, rev);
      }
    }
    return [...expandedMap.values()];
  };
  // Check the suggestions against the files as they are now: one whose text moved follows it;
  // one whose text, or the text around an insertion, changed is marked conflicting instead of
  // being applied to the wrong place.
  checkRevisionsAgainstDisk(root, {
    relPaths: [...new Set(expand().flatMap((r) => r.sourceOps.map((op) => toPosix(op.relPath))))],
  });
  const expandedRevisions = expand();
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
        `Revision ${rev.revisionId} is ${rev.status}, expected pending.`,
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
      `Blocked by unsaved editor buffer(s): ${bufferCheck.dirtyPaths.join(', ')}`,
    );
  }

  const { patchedByFile, existedBeforeByFile, stepsByFile } = computePatchedSources(
    root,
    expandedRevisions,
  );

  const assetOpsToCopy: Array<{
    kind: 'import_new' | 'replace_asset';
    stagedRelPath: string;
    targetRelPath: string;
    stagedAbs: string;
    targetAbs: string;
    existedBefore: boolean;
  }> = [];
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
    writeAtomicSync(item.targetAbs, bytes);
  }
  journal.state = 'assets_copied';
  writeJournal(root, journal);
  if (opts.failAfterStep === 'assets_copied') {
    throw new SimulatedCrashError('assets_copied');
  }

  // Step 3: apply patched .tex / .bib files
  const modifiedFiles: string[] = [];
  for (const [relPath, nextText] of patchedByFile.entries()) {
    writeAtomicSync(resolveInsideRoot(root, relPath), nextText);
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
    ).map((draft) => ({ ...draft, at }));
    return [...accepted, ...carried];
  });

  journal.state = 'committed';
  writeJournal(root, journal);

  // Step 5: cleanup staged copies, backups, and journal
  cleanupCommittedStagedAssets(root, txId, assetTargets);

  return {
    txId,
    acceptedRevisionIds: expandedIds,
    modifiedFiles,
    copiedAssets: assetTargets.map((a) => a.targetRelPath),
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
        writeAtomicSync(targetAbs, fs.readFileSync(backupAbs));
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
        writeAtomicSync(targetAbs, fs.readFileSync(backupAbs));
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
