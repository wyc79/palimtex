import * as fs from 'node:fs';
import * as path from 'node:path';
import { diffLines } from 'diff';
import { type EventActor, type EventDraft, nextId, transact } from '../events/index.js';
import { EXIT_CODES, type ExitCode } from '../index.js';
import { discoverRootTex } from '../project/index.js';
import {
  type AssetOp,
  type Revision,
  type RevisionBatch,
  ReviewError,
  type SessionRecord,
  readCurrentState,
} from '../revisions/index.js';
import { type SourceOp, applyOps, makeOp } from '../source/ops.js';
import { stageAsset } from '../transactions/index.js';
import { sha256 } from '../util/hash.js';

export class SessionError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;

  constructor(code: string, message: string, exitCode: ExitCode = EXIT_CODES.VALIDATION) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface SessionFileEntry {
  sha256: string;
  bytes: number;
  binary: boolean;
}

export interface SessionBaseline {
  manifest: Record<string, SessionFileEntry>;
  textSnapshots: Record<string, string>;
}

export interface StartSessionOptions {
  name?: string;
  instruction?: string;
}

export interface StartSessionResult {
  session: SessionRecord;
  stagingDir: string;
  fileCount: number;
}

export interface SessionStatusDiff {
  sessionId: string;
  status: SessionRecord['status'];
  modifiedText: string[];
  addedText: string[];
  deletedText: string[];
  modifiedBinary: string[];
  addedBinary: string[];
  deletedBinary: string[];
}

export interface CaptureSessionOptions {
  incremental?: boolean;
  batchName?: string;
  instruction?: string;
  roundId?: string;
  /** Comments this capture answers; every captured revision links to them. */
  commentIds?: string[];
}

export interface CaptureSessionResult {
  sessionId: string;
  batch: RevisionBatch;
  revisions: Revision[];
  incremental: boolean;
}

const SKIP_TOP_LEVEL = new Set(['palimtex', '.git', 'node_modules', '.DS_Store']);
const SKIP_DIR_NAMES = new Set(['.git', 'node_modules']);
const SKIP_FILE_NAMES = new Set(['.DS_Store']);
const TEX_BUILD_EXTS = new Set([
  '.aux',
  '.log',
  '.fls',
  '.fdb_latexmk',
  '.synctex',
  '.out',
  '.bbl',
  '.blg',
  '.toc',
  '.lof',
  '.lot',
  '.nav',
  '.snm',
  '.vrb',
  '.bcf',
  '.xdv',
  '.dvi',
]);
const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.pdf',
  '.eps',
  '.tiff',
  '.bmp',
  '.ico',
  '.zip',
  '.gz',
]);

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function getRootPdfName(root: string): string | null {
  try {
    const { rootTex } = discoverRootTex(root);
    const stem = path.posix.basename(rootTex, path.posix.extname(rootTex));
    return `${stem}.pdf`;
  } catch {
    return null;
  }
}

function isIgnoredArtifact(relPosix: string, rootPdfName: string | null): boolean {
  const base = path.posix.basename(relPosix);
  if (SKIP_FILE_NAMES.has(base)) return true;
  if (relPosix === rootPdfName) return true;
  if (base.endsWith('.synctex.gz') || base.endsWith('.run.xml')) return true;
  const ext = path.posix.extname(base).toLowerCase();
  return TEX_BUILD_EXTS.has(ext);
}

function isBinaryContent(filePath: string, buf: Buffer): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXTS.has(ext)) return true;
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function copyFileCoW(src: string, dst: string, binary: boolean): void {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (binary) {
    try {
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
      return;
    } catch {
      // Fallback to standard copy on filesystems without FICLONE support.
    }
  }
  fs.copyFileSync(src, dst);
}

function baselineFilePath(root: string, sessionId: string): string {
  return path.join(root, 'palimtex', 'staging', 'sessions', `${sessionId}.baseline.json`);
}

function sessionDirPath(root: string, sessionId: string): string {
  return path.join(root, 'palimtex', 'staging', 'sessions', sessionId);
}

function collectFiles(baseDir: string, rootPdfName: string | null, isRootTree: boolean): string[] {
  const results: string[] = [];

  function walk(absDir: string, relPrefix: string): void {
    const entries = fs
      .readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (isRootTree && relPrefix === '' && SKIP_TOP_LEVEL.has(entry.name)) {
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        if (isIgnoredArtifact(rel, rootPdfName)) continue;
        results.push(rel);
      }
    }
  }

  if (fs.existsSync(baseDir)) {
    walk(baseDir, '');
  }
  return results;
}

function buildBaselineFromDir(baseDir: string, rootPdfName: string | null): SessionBaseline {
  const relFiles = collectFiles(baseDir, rootPdfName, false);
  const manifest: Record<string, SessionFileEntry> = {};
  const textSnapshots: Record<string, string> = {};

  for (const rel of relFiles) {
    const abs = path.join(baseDir, rel);
    const buf = fs.readFileSync(abs);
    const binary = isBinaryContent(abs, buf);
    manifest[rel] = {
      sha256: sha256(buf),
      bytes: buf.length,
      binary,
    };
    if (!binary) {
      textSnapshots[rel] = buf.toString('utf8');
    }
  }

  return { manifest, textSnapshots };
}

/**
 * Start an isolated agent editing session in `palimtex/staging/sessions/<sessionId>/`.
 * Copies top-level entries individually (skipping `palimtex/`, `.git/`, build caches)
 * and uses copy-on-write (`COPYFILE_FICLONE`) for binary assets.
 */
export function startSession(
  root: string,
  actor: EventActor,
  opts: StartSessionOptions = {},
): StartSessionResult {
  const absRoot = path.resolve(root);
  const rootPdfName = getRootPdfName(absRoot);
  const filesToCopy = collectFiles(absRoot, rootPdfName, true);

  let createdSession!: SessionRecord;
  let stagingDir!: string;
  let fileCount = 0;

  transact(root, actor, (state) => {
    const sessionId = nextId(state, 'session');
    stagingDir = sessionDirPath(absRoot, sessionId);
    fs.mkdirSync(stagingDir, { recursive: true });

    const manifest: Record<string, SessionFileEntry> = {};
    const textSnapshots: Record<string, string> = {};

    for (const rel of filesToCopy) {
      const srcAbs = path.join(absRoot, rel);
      const dstAbs = path.join(stagingDir, rel);
      const buf = fs.readFileSync(srcAbs);
      const binary = isBinaryContent(srcAbs, buf);
      copyFileCoW(srcAbs, dstAbs, binary);

      manifest[rel] = {
        sha256: sha256(buf),
        bytes: buf.length,
        binary,
      };
      if (!binary) {
        textSnapshots[rel] = buf.toString('utf8');
      }
      fileCount += 1;
    }

    const baseline: SessionBaseline = { manifest, textSnapshots };
    fs.writeFileSync(baselineFilePath(absRoot, sessionId), JSON.stringify(baseline), 'utf8');

    const at = new Date().toISOString();
    createdSession = {
      sessionId,
      name: opts.name ?? sessionId,
      instruction: opts.instruction,
      stagingRelDir: toPosix(path.relative(absRoot, stagingDir)),
      status: 'active',
      createdAt: at,
      updatedAt: at,
      capturedBatchIds: [],
    };

    return [
      {
        type: 'session.started',
        at,
        payload: { session: createdSession },
      },
    ];
  });

  return {
    session: createdSession,
    stagingDir,
    fileCount,
  };
}

/**
 * Inspect modified, added, and deleted text/binary files inside an active staging session.
 */
export function getSessionStatus(root: string, sessionId: string): SessionStatusDiff {
  const absRoot = path.resolve(root);
  const state = readCurrentState(absRoot);
  const session = state.sessions.get(sessionId);
  if (!session) {
    throw new SessionError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
  }
  if (session.status === 'discarded') {
    throw new SessionError('SESSION_DISCARDED', `Session ${sessionId} has been discarded.`);
  }

  const basePath = baselineFilePath(absRoot, sessionId);
  if (!fs.existsSync(basePath)) {
    throw new SessionError('SESSION_BASELINE_MISSING', `Baseline missing for session ${sessionId}`);
  }
  const baseline = JSON.parse(fs.readFileSync(basePath, 'utf8')) as SessionBaseline;
  const stagingDir = sessionDirPath(absRoot, sessionId);
  const rootPdfName = getRootPdfName(absRoot);
  const currentRelFiles = collectFiles(stagingDir, rootPdfName, false);
  const currentSet = new Set(currentRelFiles);

  const modifiedText: string[] = [];
  const addedText: string[] = [];
  const deletedText: string[] = [];
  const modifiedBinary: string[] = [];
  const addedBinary: string[] = [];
  const deletedBinary: string[] = [];

  for (const rel of currentRelFiles) {
    const abs = path.join(stagingDir, rel);
    const buf = fs.readFileSync(abs);
    const binary = isBinaryContent(abs, buf);
    const digest = sha256(buf);
    const prev = baseline.manifest[rel];

    if (!prev) {
      if (binary) addedBinary.push(rel);
      else addedText.push(rel);
    } else if (prev.sha256 !== digest) {
      if (binary || prev.binary) modifiedBinary.push(rel);
      else modifiedText.push(rel);
    }
  }

  for (const [rel, prev] of Object.entries(baseline.manifest)) {
    if (!currentSet.has(rel)) {
      if (prev.binary) deletedBinary.push(rel);
      else deletedText.push(rel);
    }
  }

  return {
    sessionId,
    status: session.status,
    modifiedText: modifiedText.sort(),
    addedText: addedText.sort(),
    deletedText: deletedText.sort(),
    modifiedBinary: modifiedBinary.sort(),
    addedBinary: addedBinary.sort(),
    deletedBinary: deletedBinary.sort(),
  };
}

function buildDiffSourceOps(oldText: string, newText: string, relPath: string): SourceOp[] {
  const chunks = diffLines(oldText, newText);
  const ops: SourceOp[] = [];
  let oldOffset = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    if (chunk.removed) {
      const next = chunks[i + 1];
      if (next?.added) {
        ops.push(
          makeOp(
            oldText,
            relPath,
            oldOffset,
            oldOffset + chunk.value.length,
            next.value,
            'replace',
          ),
        );
        oldOffset += chunk.value.length;
        i += 1;
      } else {
        ops.push(makeOp(oldText, relPath, oldOffset, oldOffset + chunk.value.length, '', 'delete'));
        oldOffset += chunk.value.length;
      }
    } else if (chunk.added) {
      ops.push(makeOp(oldText, relPath, oldOffset, oldOffset, chunk.value, 'insert'));
    } else {
      oldOffset += chunk.value.length;
    }
  }

  if (applyOps(oldText, ops) !== newText) {
    // Safety fallback: full-file replacement if line diff edge case occurred.
    return [makeOp(oldText, relPath, 0, oldText.length, newText, 'replace')];
  }
  return ops;
}

function revisionMentionsAsset(ops: SourceOp[], assetRelPath: string): boolean {
  const fileName = path.posix.basename(assetRelPath);
  const stem = path.posix.basename(assetRelPath, path.posix.extname(assetRelPath));
  return ops.some(
    (op) =>
      op.replacement.includes(assetRelPath) ||
      op.replacement.includes(fileName) ||
      (stem.length > 0 && op.replacement.includes(`{${stem}}`)),
  );
}

/**
 * Diff an isolated staging session against its baseline and emit a pending `RevisionBatch`
 * (`origin: 'agent_staging_workspace'`, `commentIds: []`) without mutating canonical files.
 */
export function captureSession(
  root: string,
  actor: EventActor,
  sessionId: string,
  opts: CaptureSessionOptions = {},
): CaptureSessionResult {
  const absRoot = path.resolve(root);
  const diff = getSessionStatus(absRoot, sessionId);
  if (diff.status !== 'active') {
    throw new SessionError(
      'SESSION_NOT_ACTIVE',
      `Session ${sessionId} is ${diff.status} and cannot be captured.`,
    );
  }

  const totalChanges =
    diff.modifiedText.length +
    diff.addedText.length +
    diff.deletedText.length +
    diff.modifiedBinary.length +
    diff.addedBinary.length +
    diff.deletedBinary.length;
  if (totalChanges === 0) {
    throw new SessionError('NO_SESSION_CHANGES', `No changes detected in session ${sessionId}.`);
  }

  const basePath = baselineFilePath(absRoot, sessionId);
  const baseline = JSON.parse(fs.readFileSync(basePath, 'utf8')) as SessionBaseline;
  const stagingDir = sessionDirPath(absRoot, sessionId);

  const opsByFile = new Map<string, SourceOp[]>();

  for (const rel of diff.modifiedText) {
    const oldText = baseline.textSnapshots[rel] ?? '';
    const newText = fs.readFileSync(path.join(stagingDir, rel), 'utf8');
    const ops = buildDiffSourceOps(oldText, newText, rel);
    if (ops.length > 0) {
      opsByFile.set(rel, ops);
    }
  }

  for (const rel of diff.addedText) {
    const newText = fs.readFileSync(path.join(stagingDir, rel), 'utf8');
    opsByFile.set(rel, [makeOp('', rel, 0, 0, newText, 'insert')]);
  }

  for (const rel of diff.deletedText) {
    const oldText = baseline.textSnapshots[rel] ?? '';
    opsByFile.set(rel, [makeOp(oldText, rel, 0, oldText.length, '', 'delete')]);
  }

  const stagedAssetOps: AssetOp[] = [];
  for (const rel of diff.addedBinary) {
    stagedAssetOps.push(stageAsset(absRoot, path.join(stagingDir, rel), rel, 'import_new'));
  }
  for (const rel of diff.modifiedBinary) {
    stagedAssetOps.push(stageAsset(absRoot, path.join(stagingDir, rel), rel, 'replace_asset'));
  }

  // Pair each staged asset with a matching .tex revision if referenced, else collect unattached assets.
  const assetsByFile = new Map<string, AssetOp[]>();
  const unattachedAssets: AssetOp[] = [];
  for (const aop of stagedAssetOps) {
    let matchedFile: string | undefined;
    for (const [rel, ops] of opsByFile.entries()) {
      if (rel.endsWith('.tex') && revisionMentionsAsset(ops, aop.targetRelPath)) {
        matchedFile = rel;
        break;
      }
    }
    if (matchedFile) {
      const list = assetsByFile.get(matchedFile) ?? [];
      list.push(aop);
      assetsByFile.set(matchedFile, list);
    } else {
      unattachedAssets.push(aop);
    }
  }

  let capturedResult!: CaptureSessionResult;

  transact(absRoot, actor, (state) => {
    const session = state.sessions.get(sessionId);
    if (!session) {
      throw new SessionError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    }
    if (session.status !== 'active') {
      throw new SessionError(
        'SESSION_NOT_ACTIVE',
        `Session ${sessionId} is ${session.status} and cannot be captured.`,
      );
    }

    const commentIds = [...new Set(opts.commentIds ?? [])];
    for (const commentId of commentIds) {
      if (!state.comments.has(commentId)) {
        throw new ReviewError('COMMENT_NOT_FOUND', `Referenced comment not found: ${commentId}`);
      }
    }

    // Link incremental captures on the same file to the latest prior pending revision from this session.
    const priorPendingByFile = new Map<string, string>();
    for (const prevBatchId of session.capturedBatchIds) {
      const prevBatch = state.batches.get(prevBatchId);
      if (!prevBatch) continue;
      for (const prevRevId of prevBatch.revisionIds) {
        const prevRev = state.revisions.get(prevRevId);
        if (!prevRev || prevRev.status !== 'pending') continue;
        for (const op of prevRev.sourceOps) {
          priorPendingByFile.set(op.relPath, prevRev.revisionId);
        }
      }
    }

    const batchId = nextId(state, 'batch');
    const at = new Date().toISOString();
    const roundId = opts.roundId ?? state.activeRoundId;

    const revisions: Revision[] = [];
    for (const [rel, ops] of [...opsByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const revisionId = nextId(state, 'revision');
      const attachedAssets = assetsByFile.get(rel) ?? [];
      const priorDep = priorPendingByFile.get(rel);
      revisions.push({
        revisionId,
        batchId,
        roundId,
        commentIds: [...commentIds],
        dependsOnRevisionIds: priorDep ? [priorDep] : [],
        sourceOps: ops,
        assetOps: attachedAssets,
        status: 'pending',
        explanation:
          opts.instruction ??
          `Captured ${ops.length} source op(s)${attachedAssets.length ? ` and ${attachedAssets.length} asset(s)` : ''} on ${rel} from session ${sessionId}.`,
        citedHistoryIds: [],
        verificationFindings: [],
        createdAt: at,
        updatedAt: at,
      });
    }

    if (unattachedAssets.length > 0) {
      const revisionId = nextId(state, 'revision');
      revisions.push({
        revisionId,
        batchId,
        roundId,
        commentIds: [...commentIds],
        dependsOnRevisionIds: [],
        sourceOps: [],
        assetOps: unattachedAssets,
        status: 'pending',
        explanation: `Captured ${unattachedAssets.length} staged binary asset(s) from session ${sessionId}.`,
        citedHistoryIds: [],
        verificationFindings: [],
        createdAt: at,
        updatedAt: at,
      });
    }

    const batch: RevisionBatch = {
      batchId,
      name: opts.batchName ?? `Session ${session.name}`,
      roundId,
      origin: 'agent_staging_workspace',
      provenance: {
        author: actor.name,
        agentName: actor.kind === 'agent' ? actor.name : undefined,
        sessionId,
        instruction: opts.instruction ?? session.instruction,
        createdAt: at,
      },
      status: 'open',
      revisionIds: revisions.map((r) => r.revisionId),
    };

    const drafts: EventDraft[] = [
      { type: 'batch.created', at, payload: { batch } },
      ...revisions.map((revision) => ({
        type: 'revision.proposed',
        at,
        payload: { revision },
      })),
      {
        type: 'session.captured',
        at,
        payload: {
          sessionId,
          batchId,
          incremental: opts.incremental === true,
        },
      },
    ];

    capturedResult = {
      sessionId,
      batch,
      revisions,
      incremental: opts.incremental === true,
    };

    return drafts;
  });

  if (opts.incremental === true) {
    const rootPdfName = getRootPdfName(absRoot);
    const nextBaseline = buildBaselineFromDir(stagingDir, rootPdfName);
    fs.writeFileSync(basePath, JSON.stringify(nextBaseline), 'utf8');
  }

  return capturedResult;
}

/**
 * Discard a staging session, removing its staging directory while preserving canonical files
 * and any already-captured batches/staged assets.
 */
export function discardSession(root: string, actor: EventActor, sessionId: string): SessionRecord {
  const absRoot = path.resolve(root);
  transact(absRoot, actor, (state) => {
    const existing = state.sessions.get(sessionId);
    if (!existing) {
      throw new SessionError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    }
    return [
      {
        type: 'session.discarded',
        payload: { sessionId },
      },
    ];
  });

  fs.rmSync(sessionDirPath(absRoot, sessionId), { recursive: true, force: true });
  fs.rmSync(baselineFilePath(absRoot, sessionId), { force: true });

  return readCurrentState(absRoot).sessions.get(sessionId)!;
}
