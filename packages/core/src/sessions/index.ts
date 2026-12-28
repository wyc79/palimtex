import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { diffLines } from 'diff';
import {
  type EventActor,
  type EventDraft,
  type ProjectedState,
  nextId,
  transact,
} from '../events/index.js';
import { EXIT_CODES, type ExitCode } from '../index.js';
import { PROJECT_SKIP_DIRS } from '../project/index.js';
import { BIB_PDFS_DIR } from '../project/layout.js';
import { findIncludeGraphics, graphicsTargetMatches } from '../latex/index.js';
import { isBackupLikeDir, listProjectRoots } from '../project/roots.js';
import { isCloudSyncedPath } from '../project/scratch.js';
import {
  type AssetOp,
  type Revision,
  type RevisionBatch,
  ReviewError,
  type SessionRecord,
  assertMayReplace,
  ownWaitingIn,
  readCurrentState,
  refuseAddedNoteMarkers,
  refuseSameWords,
  replacingDrafts,
} from '../revisions/index.js';
import {
  assertWholeFilesKept,
  assertWordsFit,
  isTakenWhole,
  notToBeConverted,
  paperTextTest,
  textChange,
} from '../revisions/letters.js';
import { formatApart, formatGroupOf } from '../revisions/format-changes.js';
import { changedMiddle, diffLinesInTime } from '../source/line-diff.js';
import { type SourceOp, applyOps, makeOp } from '../source/ops.js';
import { isTextInputFile } from '../snapshots/index.js';
import { stageAsset } from '../transactions/index.js';
import { withoutMark } from '../util/encoding.js';
import { sha256 } from '../util/hash.js';
import {
  renameWithWindowsRetrySync,
  temporaryName,
  writeFileAtomicSync,
} from '../util/atomic-file.js';
import {
  NotUtf8Error,
  SAVE_AS_UTF8,
  assertUtf8Files,
  decodePaperText,
  isUtf8Text,
  notUtf8Reason,
} from '../util/paper-text.js';
import { toPosix } from '../util/paths.js';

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
  /** Each text file as read, its byte-order mark included. */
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
  /** Suggestions of its own on the same words that this capture takes the place of (KF D131). */
  replaces?: string[];
}

export interface CaptureSessionResult {
  sessionId: string;
  batch: RevisionBatch;
  revisions: Revision[];
  incremental: boolean;
}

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
/** Every root document's PDF (project-relative): main and supplements alike. */
function rootPdfPaths(absRoot: string): string[] {
  try {
    return listProjectRoots(absRoot).map((root) => root.path.replace(/\.tex$/i, '.pdf'));
  } catch {
    return [];
  }
}

function isIgnoredArtifact(relPosix: string): boolean {
  const base = path.posix.basename(relPosix);
  if (SKIP_FILE_NAMES.has(base)) return true;
  if (base.endsWith('.synctex.gz') || base.endsWith('.run.xml')) return true;
  const ext = path.posix.extname(base).toLowerCase();
  return TEX_BUILD_EXTS.has(ext);
}

/**
 * Whether a file is taken whole, as bytes. The paper's own text files never are, in whatever form
 * they are saved (capture refuses a change to one that is not UTF-8); another file is when its
 * text would not give back its bytes, such as a table saved as Latin-1.
 */
function isBinaryContent(filePath: string, buf: Buffer): boolean {
  if (isTakenWhole(filePath)) return true;
  return !isTextInputFile(filePath) && !decodePaperText(buf).exact;
}

/** Whether a file's baseline text gives back the bytes the session started from. */
function baselineIsUtf8(baseline: SessionBaseline, rel: string): boolean {
  const text = baseline.textSnapshots[rel];
  return (
    text !== undefined && !text.includes('\0') && sha256(text) === baseline.manifest[rel]?.sha256
  );
}

/** Whether only the byte-order mark is different, as some editors drop it: no change to the text. */
function onlyMarkDiffers(baseline: SessionBaseline, rel: string, buf: Buffer): boolean {
  if (!baselineIsUtf8(baseline, rel)) return false;
  const { text, exact } = decodePaperText(buf);
  return exact && text === withoutMark(baseline.textSnapshots[rel]!);
}

/**
 * Refuse to capture what would damage letters: a change to a text file of the paper that is not
 * UTF-8, in the paper or as the session's copy is saved now, and any file taken whole that lost
 * letters on the way (`assertWholeFilesKept`). Nothing is captured.
 */
function assertCapturable(
  absRoot: string,
  stagingDir: string,
  baseline: SessionBaseline,
  diff: SessionStatusDiff,
): void {
  const isPaperText = paperTextTest(absRoot);
  const inCopy = (rel: string) => fs.readFileSync(path.join(stagingDir, rel));
  const nothing = 'Nothing was captured.';
  const notUtf8 = (files: readonly string[]) =>
    `${notUtf8Reason(files)} ${nothing} Put ${files.join(', ')} back as ${files.length === 1 ? 'it was' : 'they were'} in the session’s copy to capture the rest. ${SAVE_AS_UTF8}`;
  const newNotUtf8 = (files: readonly string[]) =>
    `The session’s copy of ${files.join(', ')} is not saved as UTF-8, so its accented letters cannot be read. ${nothing} ${notToBeConverted(files) ?? 'Please save it as UTF-8 and capture again.'}`;

  const asText = [
    ...diff.modifiedText,
    ...diff.addedText,
    ...diff.deletedText,
    ...diff.modifiedBinary.filter(isPaperText),
    ...diff.addedBinary.filter(isTextInputFile),
  ];
  const inPaper = asText.filter(
    (rel) => baseline.manifest[rel] !== undefined && !baselineIsUtf8(baseline, rel),
  );
  if (inPaper.length > 0) throw new NotUtf8Error(inPaper, notUtf8(inPaper));
  assertUtf8Files(absRoot, asText);
  const gone = new Set(diff.deletedText);
  const saved = asText.filter((rel) => !gone.has(rel) && !isUtf8Text(inCopy(rel)));
  if (saved.length > 0) throw new NotUtf8Error(saved, newNotUtf8(saved));

  const whole = [...diff.modifiedBinary, ...diff.addedBinary].map((file) => {
    const place = path.join(absRoot, file);
    const before = fs.existsSync(place) ? { before: fs.readFileSync(place) } : {};
    return { file, after: inCopy(file), ...before };
  });
  assertWholeFilesKept(whole, isPaperText, { nothing, notUtf8, newNotUtf8 });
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

/** Cloud-synced projects stage in the system temp folder so the copy is not uploaded. */
export function defaultStagingLocation(absRoot: string): 'project' | 'temp' {
  return isCloudSyncedPath(absRoot) ? 'temp' : 'project';
}

/** The root documents' folders (whole project when a root sits at the top) and root PDFs. */
function sessionScope(absRoot: string): NonNullable<SessionRecord['scope']> {
  const rootPdfs = rootPdfPaths(absRoot);
  const dirs = [...new Set(rootPdfs.map((pdf) => path.posix.dirname(pdf)))];
  const topDirs =
    dirs.length === 0 || dirs.includes('.')
      ? ['.']
      : dirs.filter((dir) => !dirs.some((other) => other !== dir && dir.startsWith(`${other}/`)));
  return {
    dirs: topDirs.sort(),
    rootPdfs: rootPdfs.sort(),
  };
}

/** The only temp folder a session of this project may stage in. */
export function tempStagingDir(absRoot: string, sessionId: string): string {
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

/**
 * The files a session copies and compares: inside the scope's folders, without PalimTeX's,
 * version-control, dependency and render-output folders, build artifacts or the documents'
 * own PDFs (`rootPdfs`: the scope's, else the project's current ones for older sessions).
 */
function collectFiles(
  baseDir: string,
  rootPdfPathsNow: readonly string[],
  scope?: SessionRecord['scope'],
): string[] {
  const results: string[] = [];
  const rootPdfs = new Set(scope?.rootPdfs ?? rootPdfPathsNow);

  function walk(absDir: string, relPrefix: string): void {
    if (!fs.existsSync(absDir)) return;
    const entries = fs
      .readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (PROJECT_SKIP_DIRS.has(entry.name)) continue;
        // Scoped sessions leave backups and archived copies out of the editable copy.
        if (scope && isBackupLikeDir(rel)) continue;
        walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        if (isIgnoredArtifact(rel) || rootPdfs.has(rel)) continue;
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
  rootPdfPathsNow: readonly string[],
  scope?: SessionRecord['scope'],
): SessionBaseline {
  const relFiles = collectFiles(baseDir, rootPdfPathsNow, scope);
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
  // Copy only what the documents use (P9): their folders, without backups.
  const scope = sessionScope(absRoot);
  const filesToCopy = collectFiles(absRoot, scope.rootPdfs, scope);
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
  const currentRelFiles = collectFiles(stagingDir, rootPdfPaths(absRoot), session.scope);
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
    } else if (prev.sha256 !== digest && !onlyMarkDiffers(baseline, rel, buf)) {
      if (binary || prev.binary) modifiedBinary.push(rel);
      else modifiedText.push(rel);
    }
  }

  for (const [rel, prev] of Object.entries(baseline.manifest)) {
    // Copied into a session by an earlier version, and not looked at now: not deleted.
    if (!currentSet.has(rel) && !rel.split('/').includes(BIB_PDFS_DIR)) {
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

/** A session's editable copy and what that is compared with, read from this computer. */
interface SessionCopy {
  stagingDir: string;
  baseline: SessionBaseline;
}

/**
 * None when it is not here: a synced project's sessions stage in the temp folder of the computer
 * they were started on, in one named after where the project was then.
 */
function sessionCopyHere(root: string, session: SessionRecord): SessionCopy | undefined {
  try {
    const { stagingDir, baselinePath } = sessionPaths(root, session.sessionId, session);
    if (!fs.existsSync(stagingDir)) return undefined;
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as SessionBaseline;
    return baseline.manifest && baseline.textSnapshots ? { stagingDir, baseline } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a session can be gone on with on this computer. */
export const hasSessionCopy = (root: string, session: SessionRecord): boolean =>
  sessionCopyHere(path.resolve(root), session) !== undefined;

/**
 * An inner project's session as the session `to` of the project around it: its editable copy and
 * what that is compared with, their files under `folder`. Put in place whole; one that is there
 * already is left, and one whose copy is not here ({@link hasSessionCopy}) has none there either.
 */
export function carrySession(
  from: { root: string; session: SessionRecord },
  to: { root: string; session: SessionRecord },
  folder: string,
): void {
  const source = sessionCopyHere(path.resolve(from.root), from.session);
  const target = sessionPaths(path.resolve(to.root), to.session.sessionId, to.session);
  // Written last, so with it the copy is whole.
  if (!source || fs.existsSync(target.baselinePath)) return;
  const inFolder = <T>(files: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(files).map(([rel, file]) => [`${folder}/${rel}`, file]));
  const temp = temporaryName(target.stagingDir);
  try {
    fs.cpSync(source.stagingDir, path.join(temp, ...folder.split('/')), { recursive: true });
    fs.rmSync(target.stagingDir, { recursive: true, force: true });
    renameWithWindowsRetrySync(temp, target.stagingDir);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  writeFileAtomicSync(
    target.baselinePath,
    JSON.stringify({
      manifest: inFolder(source.baseline.manifest),
      textSnapshots: inFolder(source.baseline.textSnapshots),
    } satisfies SessionBaseline),
  );
}

/** Whether a session of an inner project has, as `to`, the same files (or had no copy here). */
export function sessionCarried(
  from: { root: string; session: SessionRecord },
  to: { root: string; session: SessionRecord },
  folder: string,
): boolean {
  const source = sessionCopyHere(path.resolve(from.root), from.session);
  if (!source) return true;
  const target = sessionCopyHere(path.resolve(to.root), to.session);
  if (!target) return false;
  const files = (dir: string) => {
    const rels = collectFiles(dir, []);
    return JSON.stringify(rels.map((rel) => [rel, sha256(fs.readFileSync(path.join(dir, rel)))]));
  };
  return files(source.stagingDir) === files(path.join(target.stagingDir, ...folder.split('/')));
}

/** Remove a session's editable copy and what it is compared with; nothing is recorded. */
export function discardSessionCopy(root: string, session: SessionRecord): void {
  const { stagingDir, baselinePath } = sessionPaths(path.resolve(root), session.sessionId, session);
  fs.rmSync(baselinePath, { force: true });
  fs.rmSync(stagingDir, { recursive: true, force: true });
}

/**
 * A file's whole new text as edits to the lines that differ. `inTime`, where a person waits for it:
 * when more changed than can be compared at once, one edit from the first such line to the last.
 */
export function buildDiffSourceOps(
  oldText: string,
  newText: string,
  relPath: string,
  opts: { inTime?: boolean } = {},
): SourceOp[] {
  const chunks = opts.inTime ? diffLinesInTime(oldText, newText) : diffLines(oldText, newText);
  if (!chunks) {
    const { from, before, after } = changedMiddle(oldText, newText);
    const kind = before === '' ? 'insert' : after === '' ? 'delete' : 'replace';
    return [makeOp(oldText, relPath, from, from + before.length, after, kind)];
  }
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

/**
 * Whether these ops include the asset: an `\includegraphics` target that names it with or
 * without folders and extension (`figures/x`, `x` via `\graphicspath`, `x.png`), or the
 * file name written out.
 */
function revisionMentionsAsset(ops: SourceOp[], assetRelPath: string): boolean {
  const fileName = path.posix.basename(assetRelPath);
  return ops.some((op) => {
    for (const include of findIncludeGraphics(op.replacement)) {
      if (graphicsTargetMatches(include.path, assetRelPath)) return true;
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

  assertCapturable(absRoot, stagingDir, baseline, diff);

  const opsByFile = new Map<string, SourceOp[]>();
  // Places are those of the text without a byte-order mark; accepting keeps the file's.
  const textBefore = (rel: string) => withoutMark(baseline.textSnapshots[rel] ?? '');

  for (const rel of diff.modifiedText) {
    const oldText = textBefore(rel);
    const newText = decodePaperText(fs.readFileSync(path.join(stagingDir, rel))).text;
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
    const oldText = textBefore(rel);
    opsByFile.set(rel, [makeOp(oldText, rel, 0, oldText.length, '', 'delete')]);
  }

  /** A file as the session was started on it; undefined for a new one. */
  const textAt = (rel: string) =>
    baseline.textSnapshots[rel] === undefined ? undefined : textBefore(rel);

  assertWordsFit(absRoot, [...opsByFile.values()].flat().map(textChange), {
    nothing: 'Nothing was captured.',
  });

  // Notes for the author go on anchored comments, never into the manuscript.
  if (actor.kind === 'agent') refuseAddedNoteMarkers([...opsByFile.values()].flat());

  const replaces = [...new Set(opts.replaces ?? [])];
  /** Its own suggestions on the same words, but those it replaces and this session's earlier ones. */
  const refuseWaiting = (state: ProjectedState) => {
    assertMayReplace(absRoot, state, actor, replaces);
    const captured = state.sessions.get(sessionId)?.capturedBatchIds ?? [];
    const earlier = captured.flatMap((id) => state.batches.get(id)?.revisionIds ?? []);
    const changes = [...opsByFile.values()].map((sourceOps) => ({ sourceOps }));
    refuseSameWords(absRoot, state, actor, changes, [...replaces, ...earlier], textAt);
  };
  // Before figures are staged, and again below with the history held.
  refuseWaiting(readCurrentState(absRoot));

  const stagedAssetOps: AssetOp[] = [];
  for (const rel of diff.addedBinary) {
    stagedAssetOps.push(stageAsset(absRoot, path.join(stagingDir, rel), rel, 'import_new'));
  }
  for (const rel of diff.modifiedBinary) {
    const from = baseline.manifest[rel]?.sha256;
    stagedAssetOps.push(
      stageAsset(absRoot, path.join(stagingDir, rel), rel, 'replace_asset', from),
    );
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

    refuseWaiting(state);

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

    // A later step is written on the text after every earlier one of this session: it needs all of
    // those that wait on its file (a file's format and its words are two).
    const priorPendingByFile = new Map<string, Set<string>>();
    for (const prevBatchId of session.capturedBatchIds) {
      const prevBatch = state.batches.get(prevBatchId);
      if (!prevBatch) continue;
      for (const prevRevId of prevBatch.revisionIds) {
        const prevRev = state.revisions.get(prevRevId);
        if (!prevRev || prevRev.status !== 'pending') continue;
        for (const op of prevRev.sourceOps) {
          const prior = priorPendingByFile.get(op.relPath) ?? new Set();
          priorPendingByFile.set(op.relPath, prior.add(prevRev.revisionId));
        }
      }
    }

    const batchId = nextId(state, 'batch');
    const at = new Date().toISOString();
    const roundId = opts.roundId ?? state.activeRoundId;

    // A new figure no .tex change names is probably still needed by one (e.g. through a
    // macro): group it with this capture's .tex revisions so neither is accepted alone (P3).
    const looseNew = unattachedAssets.filter((aop) => aop.kind === 'import_new');
    // Another format of the paper is one change, apart from what is written in it: a picture its
    // class or style names goes with it.
    const apart = formatApart(
      batchId,
      opsByFile,
      textAt,
      () => Object.keys(baseline.textSnapshots),
      formatGroupOf(ownWaitingIn(absRoot, state, actor, roundId, replaces)),
    );
    const setting = [...(apart?.files.values() ?? [])];
    const isOfFormat =
      apart !== undefined &&
      (setting.every(({ words }) => words.length === 0) ||
        looseNew.some((aop) =>
          setting.some(({ format }) => revisionMentionsAsset(format, aop.targetRelPath)),
        ));
    const looseGroup = isOfFormat ? apart.groupId : `GRP-${batchId}`;
    const groupId = looseNew.length > 0 && opsByFile.size > 0 ? looseGroup : undefined;
    const wordsGroup = isOfFormat ? undefined : groupId;

    const revisions: Revision[] = [];
    const instruction = opts.instruction ?? session.instruction;
    for (const [rel, allOps] of [...opsByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const { format = [], words = allOps } = apart?.files.get(rel) ?? {};
      const attachedAssets = assetsByFile.get(rel) ?? [];
      const priorDeps = [...(priorPendingByFile.get(rel) ?? [])];
      for (const [ops, assetOps, inGroup, why] of [
        [format, [], apart?.groupId, instruction ?? 'Sets the paper in another format.'],
        [words, attachedAssets, wordsGroup, describeFileChange(rel, words, attachedAssets)],
      ] as const) {
        if (ops.length === 0) continue;
        revisions.push({
          revisionId: nextId(state, 'revision'),
          batchId,
          roundId,
          ...(inGroup ? { groupId: inGroup } : {}),
          commentIds: linksFor(rel),
          dependsOnRevisionIds: priorDeps,
          sourceOps: [...ops],
          assetOps: [...assetOps],
          status: 'pending',
          // The batch keeps the instruction; each card says what it changes (P11).
          explanation: opts.notes?.[rel]?.explanation ?? why,
          citedHistoryIds: [],
          verificationFindings: [],
          createdAt: at,
          updatedAt: at,
        });
      }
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

    const replacing = replacingDrafts(state, actor, replaces, revisions, at);
    const drafts: EventDraft[] = [
      ...replacing.before,
      { type: 'batch.created', at, payload: { batch } },
      ...revisions.map((revision) => ({
        type: 'revision.proposed',
        at,
        payload: { revision },
      })),
      ...replacing.after,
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
    const nextBaseline = buildBaselineFromDir(
      stagingDir,
      rootPdfPaths(absRoot),
      sessionRecord.scope,
    );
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
  sessionPaths(absRoot, sessionId, known);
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

  discardSessionCopy(absRoot, known);

  return readCurrentState(absRoot).sessions.get(sessionId)!;
}
