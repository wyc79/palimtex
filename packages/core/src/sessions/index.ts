import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { diffLines } from 'diff';
import { type EventActor, type EventDraft, nextId, transact } from '../events/index.js';
import { EXIT_CODES, type ExitCode } from '../index.js';
import { discoverRootTex } from '../project/index.js';
import { graphicsTargetMatches } from '../latex/index.js';
import { isBackupLikeDir, listProjectRoots } from '../project/roots.js';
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
  /**
   * Where the editable copy lives: inside the project (`palimtex/staging/sessions/`) or the
   * system temp folder. Default: temp for cloud-synced projects, else the project.
   */
  staging?: 'project' | 'temp';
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
  /** Per-file explanation and comment links (project-relative path → note). */
  notes?: Record<string, { explanation?: string; commentIds?: string[] }>;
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

const CLOUD_PATH_RE =
  /\/Library\/CloudStorage\/|\/(Google ?Drive|GoogleDrive[^/]*|Dropbox[^/]*|OneDrive[^/]*|iCloud Drive|Box|Box Sync)\/|\/Mobile Documents\/com~apple~CloudDocs\//i;

/** Cloud-synced projects stage in the system temp folder so the copy is not uploaded. */
export function defaultStagingLocation(absRoot: string): 'project' | 'temp' {
  return CLOUD_PATH_RE.test(`${toPosix(path.resolve(absRoot))}/`) ? 'temp' : 'project';
}

/** The root documents' folders (whole project when a root sits at the top) and root PDFs. */
function sessionScope(absRoot: string): NonNullable<SessionRecord['scope']> {
  let roots: string[] = [];
  try {
    roots = listProjectRoots(absRoot).map((root) => root.path);
  } catch {
    roots = [];
  }
  const dirs = [...new Set(roots.map((root) => path.posix.dirname(root)))];
  const topDirs =
    dirs.length === 0 || dirs.includes('.')
      ? ['.']
      : dirs.filter((dir) => !dirs.some((other) => other !== dir && dir.startsWith(`${other}/`)));
  return {
    dirs: topDirs.sort(),
    rootPdfs: roots.map((root) => root.replace(/\.tex$/i, '.pdf')).sort(),
  };
}

/** The only temp folder a session of this project may stage in. */
function tempStagingDir(absRoot: string, sessionId: string): string {
  return path.join(os.tmpdir(), 'palimtex-sessions', sha256(absRoot).slice(0, 16), sessionId);
}

function sessionPaths(
  absRoot: string,
  sessionId: string,
  session?: Pick<SessionRecord, 'stagingAbsDir'>,
): { stagingDir: string; baselinePath: string } {
  if (session?.stagingAbsDir) {
    // The path comes from the event log: accept only this project's own temp folder, so a
    // copied project (or an edited log) can never read or delete another folder.
    const expected = tempStagingDir(absRoot, sessionId);
    if (path.resolve(session.stagingAbsDir) !== expected) {
      throw new SessionError(
        'SESSION_STAGING_UNTRUSTED',
        `Session ${sessionId} stages in ${session.stagingAbsDir}, which is not this project's staging folder (is this a copy of another project?). Nothing was changed.`,
      );
    }
    return { stagingDir: expected, baselinePath: `${expected}.baseline.json` };
  }
  return {
    stagingDir: sessionDirPath(absRoot, sessionId),
    baselinePath: baselineFilePath(absRoot, sessionId),
  };
}

function baselineFilePath(root: string, sessionId: string): string {
  return path.join(root, 'palimtex', 'staging', 'sessions', `${sessionId}.baseline.json`);
}

function sessionDirPath(root: string, sessionId: string): string {
  return path.join(root, 'palimtex', 'staging', 'sessions', sessionId);
}

function collectFiles(
  baseDir: string,
  rootPdfName: string | null,
  isRootTree: boolean,
  scope?: SessionRecord['scope'],
): string[] {
  const results: string[] = [];
  const rootPdfs = new Set(scope?.rootPdfs ?? []);

  function walk(absDir: string, relPrefix: string): void {
    if (!fs.existsSync(absDir)) return;
    const entries = fs
      .readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (relPrefix === '' && (isRootTree || scope) && SKIP_TOP_LEVEL.has(entry.name)) {
        continue;
      }
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        // Scoped sessions leave backups and archived copies out of the editable copy.
        if (scope && isBackupLikeDir(rel)) continue;
        walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        if (isIgnoredArtifact(rel, rootPdfName) || rootPdfs.has(rel)) continue;
        results.push(rel);
      }
    }
  }

  for (const dir of scope?.dirs ?? ['.']) {
    walk(dir === '.' ? baseDir : path.join(baseDir, dir), dir === '.' ? '' : dir);
  }
  return results;
}

function buildBaselineFromDir(
  baseDir: string,
  rootPdfName: string | null,
  scope?: SessionRecord['scope'],
): SessionBaseline {
  const relFiles = collectFiles(baseDir, rootPdfName, false, scope);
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
  // Copy only what the documents use (P9): their folders, without backups.
  const scope = sessionScope(absRoot);
  const filesToCopy = collectFiles(absRoot, rootPdfName, true, scope);
  const location = opts.staging ?? defaultStagingLocation(absRoot);

  let createdSession!: SessionRecord;
  let stagingDir!: string;
  let fileCount = 0;

  transact(root, actor, (state) => {
    const sessionId = nextId(state, 'session');
    const tempDir = location === 'temp' ? tempStagingDir(absRoot, sessionId) : undefined;
    const paths = sessionPaths(
      absRoot,
      sessionId,
      tempDir ? { stagingAbsDir: tempDir } : undefined,
    );
    stagingDir = paths.stagingDir;
    fs.rmSync(stagingDir, { recursive: true, force: true });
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
    fs.writeFileSync(paths.baselinePath, JSON.stringify(baseline), 'utf8');

    const at = new Date().toISOString();
    createdSession = {
      sessionId,
      name: opts.name ?? sessionId,
      instruction: opts.instruction,
      stagingRelDir: toPosix(path.relative(absRoot, stagingDir)),
      ...(tempDir ? { stagingAbsDir: tempDir } : {}),
      scope,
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

  const { stagingDir, baselinePath: basePath } = sessionPaths(absRoot, sessionId, session);
  if (!fs.existsSync(basePath)) {
    // A final capture removes the editable copy: nothing is left to compare.
    if (session.status !== 'active') {
      return {
        sessionId,
        status: session.status,
        modifiedText: [],
        addedText: [],
        deletedText: [],
        modifiedBinary: [],
        addedBinary: [],
        deletedBinary: [],
      };
    }
    throw new SessionError('SESSION_BASELINE_MISSING', `Baseline missing for session ${sessionId}`);
  }
  const baseline = JSON.parse(fs.readFileSync(basePath, 'utf8')) as SessionBaseline;
  const rootPdfName = getRootPdfName(absRoot);
  const currentRelFiles = collectFiles(stagingDir, rootPdfName, false, session.scope);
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

const INCLUDE_GRAPHICS_RE = /\\includegraphics\*?(?:\[[^\]]*\])?\{([^}]+)\}/g;

/**
 * Whether these ops include the asset: an `\includegraphics` target that names it with or
 * without folders and extension (`figures/x`, `x` via `\graphicspath`, `x.png`), or the
 * file name written out.
 */
function revisionMentionsAsset(ops: SourceOp[], assetRelPath: string): boolean {
  const fileName = path.posix.basename(assetRelPath);
  return ops.some((op) => {
    for (const match of op.replacement.matchAll(INCLUDE_GRAPHICS_RE)) {
      if (graphicsTargetMatches(match[1]!, assetRelPath)) return true;
    }
    return op.replacement.includes(assetRelPath) || op.replacement.includes(fileName);
  });
}

function quoteSnippet(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return `"${flat.length > 60 ? `${flat.slice(0, 57)}…` : flat}"`;
}

/** What one captured file's revision changes, so each card stands on its own (P11). */
function describeFileChange(relPath: string, ops: SourceOp[], assets: AssetOp[]): string {
  const parts = ops
    .slice(0, 2)
    .map((op) =>
      op.kind === 'insert'
        ? `added ${quoteSnippet(op.replacement)}`
        : op.kind === 'delete'
          ? `removed ${quoteSnippet(op.expectedOriginal)}`
          : `replaced ${quoteSnippet(op.expectedOriginal)} with ${quoteSnippet(op.replacement)}`,
    );
  const more = ops.length > 2 ? `, and ${ops.length - 2} more change(s)` : '';
  const files =
    assets.length > 0 ? `; includes ${assets.map((a) => a.targetRelPath).join(', ')}` : '';
  return `${relPath}: ${parts.join('; ')}${more}${files}.`;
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

  const sessionRecord = readCurrentState(absRoot).sessions.get(sessionId)!;
  const { stagingDir, baselinePath: basePath } = sessionPaths(absRoot, sessionId, sessionRecord);
  const baseline = JSON.parse(fs.readFileSync(basePath, 'utf8')) as SessionBaseline;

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

  // Every note must name a captured file.
  const capturedFiles = new Set([
    ...opsByFile.keys(),
    ...stagedAssetOps.map((a) => a.targetRelPath),
  ]);
  for (const notePath of Object.keys(opts.notes ?? {})) {
    if (!capturedFiles.has(notePath)) {
      throw new SessionError(
        'UNKNOWN_NOTE_FILE',
        `Note for ${notePath}, but this capture has no changes to it (captured: ${[...capturedFiles].join(', ')}).`,
      );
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
    const noteCommentIds = Object.values(opts.notes ?? {}).flatMap((note) => note.commentIds ?? []);
    for (const commentId of [...commentIds, ...noteCommentIds]) {
      if (!state.comments.has(commentId)) {
        throw new ReviewError('COMMENT_NOT_FOUND', `Referenced comment not found: ${commentId}`);
      }
    }
    const linksFor = (rel: string) => [
      ...new Set([...commentIds, ...(opts.notes?.[rel]?.commentIds ?? [])]),
    ];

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

    // A new figure no .tex change names is probably still needed by one (e.g. through a
    // macro): group it with this capture's .tex revisions so neither is accepted alone (P3).
    const looseNew = unattachedAssets.filter((aop) => aop.kind === 'import_new');
    const groupId = looseNew.length > 0 && opsByFile.size > 0 ? `GRP-${batchId}` : undefined;

    const revisions: Revision[] = [];
    for (const [rel, ops] of [...opsByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const revisionId = nextId(state, 'revision');
      const attachedAssets = assetsByFile.get(rel) ?? [];
      const priorDep = priorPendingByFile.get(rel);
      revisions.push({
        revisionId,
        batchId,
        roundId,
        ...(groupId ? { groupId } : {}),
        commentIds: linksFor(rel),
        dependsOnRevisionIds: priorDep ? [priorDep] : [],
        sourceOps: ops,
        assetOps: attachedAssets,
        status: 'pending',
        // The batch keeps the instruction; each card says what it changes (P11).
        explanation: opts.notes?.[rel]?.explanation ?? describeFileChange(rel, ops, attachedAssets),
        citedHistoryIds: [],
        verificationFindings: [],
        createdAt: at,
        updatedAt: at,
      });
    }

    if (unattachedAssets.length > 0) {
      const revisionId = nextId(state, 'revision');
      const names = unattachedAssets.map((aop) => aop.targetRelPath);
      const noted = names.map((name) => opts.notes?.[name]?.explanation).find(Boolean);
      revisions.push({
        revisionId,
        batchId,
        roundId,
        ...(groupId ? { groupId } : {}),
        commentIds: [...new Set(names.flatMap((name) => linksFor(name)))],
        dependsOnRevisionIds: [],
        sourceOps: [],
        assetOps: unattachedAssets,
        status: 'pending',
        explanation:
          noted ??
          (groupId
            ? `Figure file(s) ${names.join(', ')} from session ${sessionId}. No .tex change in this capture names them, so they are grouped with its .tex suggestions and accepted together.`
            : `Updated figure file(s) ${names.join(', ')} from session ${sessionId}; the .tex files that include them are unchanged.`),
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
    const nextBaseline = buildBaselineFromDir(stagingDir, rootPdfName, sessionRecord.scope);
    fs.writeFileSync(basePath, JSON.stringify(nextBaseline), 'utf8');
  } else {
    // A final capture is done with the editable copy; staged figures were already copied.
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.rmSync(basePath, { force: true });
  }

  return capturedResult;
}

/**
 * Discard a staging session, removing its staging directory while preserving canonical files
 * and any already-captured batches/staged assets.
 */
export function discardSession(root: string, actor: EventActor, sessionId: string): SessionRecord {
  const absRoot = path.resolve(root);
  // Check where the copy lives before recording anything (an untrusted location refuses).
  const known = readCurrentState(absRoot).sessions.get(sessionId);
  if (!known) throw new SessionError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
  const { stagingDir, baselinePath } = sessionPaths(absRoot, sessionId, known);
  transact(absRoot, actor, (state) => {
    if (!state.sessions.get(sessionId)) {
      throw new SessionError('SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    }
    return [
      {
        type: 'session.discarded',
        payload: { sessionId },
      },
    ];
  });

  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.rmSync(baselinePath, { force: true });

  return readCurrentState(absRoot).sessions.get(sessionId)!;
}
