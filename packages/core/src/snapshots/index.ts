import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildTexGraph, discoverRootTex } from '../project/index.js';
import { canonicalJson } from '../util/canonical-json.js';
import { sha256 } from '../util/hash.js';

const SNAPSHOT_SCHEMA_VERSION = 1;
const NAVIGABLE_EXTENSIONS = new Set([
  '.tex',
  '.ltx',
  '.bib',
  '.sty',
  '.cls',
  '.bst',
  '.cfg',
  '.def',
  '.bbx',
  '.cbx',
  '.lbx',
]);
const LOCAL_SUPPORT_EXTENSIONS = new Set([
  '.sty',
  '.cls',
  '.bst',
  '.cfg',
  '.def',
  '.bbx',
  '.cbx',
  '.lbx',
]);
const SKIP_FALLBACK_DIRS = new Set([
  '.git',
  'node_modules',
  'palimtex',
  'rendered_pdfs',
  'rendered_main',
  'rendered_supplementary',
]);
const GRAPHIC_EXTENSIONS = ['', '.pdf', '.png', '.jpg', '.jpeg', '.eps', '.svg'];
const TRANSIENT_INPUT_SUFFIXES = [
  '.aux',
  '.log',
  '.fls',
  '.fdb_latexmk',
  '.synctex',
  '.synctex.gz',
  '.toc',
  '.out',
  '.bbl',
  '.blg',
  '.bcf',
  '.run.xml',
  '.nav',
  '.snm',
  '.vrb',
  '.lof',
  '.lot',
];

export interface SourceSnapshotFile {
  relPath: string;
  sha256: string;
  bytes: number;
  storedRelPath: string;
}

export interface ExternalSnapshotInput {
  logicalPath: string;
  sha256?: string;
  available: false;
}

export interface SourceSnapshotManifest {
  schemaVersion: number;
  snapshotId: string;
  rootTex: string;
  createdAt: string;
  files: SourceSnapshotFile[];
  externalInputs: ExternalSnapshotInput[];
  contentHash: string;
}

export interface BuildInputEntry {
  logicalPath: string;
  sha256: string;
  bytes: number;
  kind: 'navigable' | 'binary' | 'generated';
}

export interface BuildInputInventory {
  rootTex: string;
  recorderUsed: boolean;
  inputs: BuildInputEntry[];
  externalInputs: ExternalSnapshotInput[];
  sourceStateHash: string;
}

export interface GeneratedSourceInput {
  relPath: string;
  sourcePath?: string;
  content?: string;
}

export interface CaptureSourceSnapshotOptions {
  compileRoot?: string;
  rootTex?: string;
  recorderPath?: string;
  synctexInputPaths?: string[];
  generatedSources?: GeneratedSourceInput[];
}

export interface SourceSnapshotCapture {
  manifest: SourceSnapshotManifest;
  snapshotDir: string;
  deduplicated: boolean;
  inventory: BuildInputInventory;
}

export interface SourceSnapshotIdentity {
  snapshotId: string;
  inventory: BuildInputInventory;
}

interface BufferedInput extends BuildInputEntry {
  data: Buffer;
}

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

function normalizeRelativePath(value: string): string | null {
  const normalized = toPosix(path.normalize(value)).replace(/^\.\//, '');
  if (
    normalized.length === 0 ||
    path.isAbsolute(value) ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    return null;
  }
  return normalized;
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  );
}

function logicalPathForInput(compileRoot: string, absolutePath: string, rawPath: string): string {
  if (isContained(compileRoot, absolutePath)) {
    return toPosix(path.relative(compileRoot, absolutePath));
  }
  return toPosix(path.normalize(rawPath));
}

function readRecorderInputs(recorderPath: string): string[] {
  if (!fs.existsSync(recorderPath)) return [];
  return fs
    .readFileSync(recorderPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('INPUT '))
    .map((line) => line.slice(6).trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

function isTransientInput(inputPath: string): boolean {
  const lower = inputPath.toLowerCase();
  return TRANSIENT_INPUT_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function walkLocalSupportFiles(root: string, relativeDir = ''): string[] {
  const absoluteDir = path.join(root, relativeDir);
  const files: string[] = [];
  for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
    if (relativeDir === '' && entry.isDirectory() && SKIP_FALLBACK_DIRS.has(entry.name)) continue;
    const relativePath = path.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkLocalSupportFiles(root, relativePath));
    } else if (
      entry.isFile() &&
      LOCAL_SUPPORT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
    ) {
      files.push(relativePath);
    }
  }
  return files;
}

function discoverGraphicInputs(
  compileRoot: string,
  texPaths: string[],
  graphicsPaths: string[],
): string[] {
  const found = new Set<string>();
  const command = /\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/g;
  for (const texPath of texPaths) {
    const absoluteTex = path.join(compileRoot, texPath);
    if (!fs.existsSync(absoluteTex)) continue;
    const source = fs.readFileSync(absoluteTex, 'utf8');
    for (const match of source.matchAll(command)) {
      const target = match[1]?.trim();
      if (!target) continue;
      const bases = [path.dirname(absoluteTex), compileRoot];
      for (const graphicsPath of graphicsPaths) {
        bases.push(path.resolve(compileRoot, graphicsPath));
      }
      let matched = false;
      for (const base of bases) {
        for (const extension of GRAPHIC_EXTENSIONS) {
          const candidate = path.resolve(base, `${target}${extension}`);
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            found.add(candidate);
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    }
  }
  return [...found];
}

function fallbackInputs(compileRoot: string, rootTex: string): string[] {
  const graph = buildTexGraph(compileRoot, rootTex);
  const texPaths = graph.files.map((file) => file.relPath);
  const paths = new Set<string>([
    ...texPaths,
    ...graph.bibFiles,
    ...walkLocalSupportFiles(compileRoot),
    ...discoverGraphicInputs(compileRoot, texPaths, graph.graphicsPaths),
  ]);
  return [...paths];
}

function bufferFilesystemInput(
  compileRoot: string,
  realCompileRoot: string,
  rawPath: string,
): { input?: BufferedInput; external?: ExternalSnapshotInput } {
  const absolutePath = path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.resolve(compileRoot, rawPath);
  const logicalPath = logicalPathForInput(compileRoot, absolutePath, rawPath);
  if (!fs.existsSync(absolutePath)) {
    return { external: { logicalPath, available: false } };
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(absolutePath);
  } catch {
    return { external: { logicalPath, available: false } };
  }
  if (!isContained(realCompileRoot, realPath) || !fs.statSync(realPath).isFile()) {
    return { external: { logicalPath, available: false } };
  }

  const data = fs.readFileSync(realPath);
  const extension = path.extname(logicalPath).toLowerCase();
  return {
    input: {
      logicalPath,
      sha256: sha256(data),
      bytes: data.length,
      kind: NAVIGABLE_EXTENSIONS.has(extension) ? 'navigable' : 'binary',
      data,
    },
  };
}

function bufferGeneratedInput(input: GeneratedSourceInput, realCompileRoot: string): BufferedInput {
  const relPath = normalizeRelativePath(input.relPath);
  if (!relPath) {
    throw new Error(`Generated snapshot path must be relative and contained: ${input.relPath}`);
  }
  if (input.content === undefined && !input.sourcePath) {
    throw new Error(`Generated snapshot source requires content or sourcePath: ${input.relPath}`);
  }
  let data: Buffer;
  if (input.content !== undefined) {
    data = Buffer.from(input.content, 'utf8');
  } else {
    const sourcePath = fs.realpathSync(input.sourcePath!);
    if (!isContained(realCompileRoot, sourcePath) || !fs.statSync(sourcePath).isFile()) {
      throw new Error(
        `Generated snapshot source must be contained in the compile root: ${input.sourcePath}`,
      );
    }
    data = fs.readFileSync(sourcePath);
  }
  return {
    logicalPath: `_generated/${relPath}`,
    sha256: sha256(data),
    bytes: data.length,
    kind: 'generated',
    data,
  };
}

function contentPreimage(rootTex: string, files: SourceSnapshotFile[]): unknown {
  return {
    rootTex,
    files: files.map(({ relPath, sha256: digest, bytes }) => ({ relPath, sha256: digest, bytes })),
  };
}

function validateManifest(value: unknown, expectedId: string): SourceSnapshotManifest | null {
  if (!value || typeof value !== 'object') return null;
  const manifest = value as SourceSnapshotManifest;
  if (
    manifest.schemaVersion !== SNAPSHOT_SCHEMA_VERSION ||
    manifest.snapshotId !== expectedId ||
    !Array.isArray(manifest.files) ||
    !Array.isArray(manifest.externalInputs) ||
    typeof manifest.rootTex !== 'string' ||
    typeof manifest.contentHash !== 'string'
  ) {
    return null;
  }
  const files = [...manifest.files].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const contentHash = sha256(canonicalJson(contentPreimage(manifest.rootTex, files)));
  return contentHash === manifest.contentHash && expectedId === `SRC-${contentHash}`
    ? manifest
    : null;
}

export function getSourceSnapshot(root: string, snapshotId: string): SourceSnapshotManifest | null {
  if (!/^SRC-[a-f0-9]{64}$/.test(snapshotId)) return null;
  const manifestPath = path.join(root, 'palimtex', 'snapshots', snapshotId, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return validateManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), snapshotId);
  } catch {
    return null;
  }
}

export function readSnapshotSource(
  root: string,
  snapshotId: string,
  relPath: string,
): string | null {
  const normalized = normalizeRelativePath(relPath);
  if (!normalized) return null;
  const manifest = getSourceSnapshot(root, snapshotId);
  const entry = manifest?.files.find((file) => file.relPath === normalized);
  if (!entry || normalizeRelativePath(entry.storedRelPath) !== entry.storedRelPath) return null;

  const snapshotDir = path.resolve(root, 'palimtex', 'snapshots', snapshotId);
  const storedPath = path.resolve(snapshotDir, entry.storedRelPath);
  if (!isContained(snapshotDir, storedPath) || !fs.existsSync(storedPath)) return null;
  try {
    const realSnapshotDir = fs.realpathSync(snapshotDir);
    const realStoredPath = fs.realpathSync(storedPath);
    if (!isContained(realSnapshotDir, realStoredPath)) return null;
    const data = fs.readFileSync(realStoredPath);
    if (data.length !== entry.bytes || sha256(data) !== entry.sha256) return null;
    return data.toString('utf8');
  } catch {
    return null;
  }
}

interface PreparedSnapshotInputs {
  absProjectRoot: string;
  bufferedInputs: BufferedInput[];
  externalInputs: ExternalSnapshotInput[];
  snapshotRootTex: string;
  inventory: BuildInputInventory;
}

function prepareSnapshotInputs(
  projectRoot: string,
  options: CaptureSourceSnapshotOptions = {},
): PreparedSnapshotInputs {
  const absProjectRoot = path.resolve(projectRoot);
  const compileRoot = path.resolve(options.compileRoot ?? absProjectRoot);
  const realCompileRoot = fs.realpathSync(compileRoot);
  const requestedRootTex = options.rootTex ?? discoverRootTex(compileRoot).rootTex;
  const normalizedRootTex = normalizeRelativePath(requestedRootTex);
  if (!normalizedRootTex) {
    throw new Error(
      `Snapshot root must be relative and contained in the compile root: ${requestedRootTex}`,
    );
  }
  const rootPath = path.resolve(compileRoot, normalizedRootTex);
  if (
    !isContained(compileRoot, rootPath) ||
    (fs.existsSync(rootPath) && !isContained(realCompileRoot, fs.realpathSync(rootPath)))
  ) {
    throw new Error(`Snapshot root must be contained in the compile root: ${requestedRootTex}`);
  }
  const rootTex = toPosix(normalizedRootTex);
  const recorderPath = options.recorderPath
    ? path.resolve(compileRoot, options.recorderPath)
    : undefined;
  if (
    recorderPath &&
    (!isContained(compileRoot, recorderPath) ||
      (fs.existsSync(recorderPath) && !isContained(realCompileRoot, fs.realpathSync(recorderPath))))
  ) {
    throw new Error(`Recorder file must be contained in the compile root: ${options.recorderPath}`);
  }
  const recorderInputs = recorderPath ? readRecorderInputs(recorderPath) : [];
  const recorderUsed = recorderInputs.length > 0;
  const rawInputs = recorderUsed
    ? [...recorderInputs, ...(options.synctexInputPaths ?? []), rootTex]
    : [...fallbackInputs(compileRoot, rootTex), ...(options.synctexInputPaths ?? [])];

  const bufferedByLogicalPath = new Map<string, BufferedInput>();
  const externalByLogicalPath = new Map<string, ExternalSnapshotInput>();
  let snapshotRootTex = rootTex;
  for (const rawInput of rawInputs.filter((input) => !isTransientInput(input))) {
    const { input, external } = bufferFilesystemInput(compileRoot, realCompileRoot, rawInput);
    if (input) bufferedByLogicalPath.set(input.logicalPath, input);
    if (external) externalByLogicalPath.set(external.logicalPath, external);
  }
  for (const generated of options.generatedSources ?? []) {
    const originalRelPath = normalizeRelativePath(generated.relPath)!;
    const input = bufferGeneratedInput(generated, realCompileRoot);
    bufferedByLogicalPath.delete(originalRelPath);
    externalByLogicalPath.delete(originalRelPath);
    bufferedByLogicalPath.set(input.logicalPath, input);
    if (rootTex === originalRelPath) snapshotRootTex = input.logicalPath;
  }

  const bufferedInputs = [...bufferedByLogicalPath.values()].sort((a, b) =>
    a.logicalPath.localeCompare(b.logicalPath),
  );
  const externalInputs = [...externalByLogicalPath.values()].sort((a, b) =>
    a.logicalPath.localeCompare(b.logicalPath),
  );
  const inventoryEntries: BuildInputEntry[] = bufferedInputs.map((input) => ({
    logicalPath: input.logicalPath,
    sha256: input.sha256,
    bytes: input.bytes,
    kind: input.kind,
  }));
  const sourceStateHash = sha256(
    canonicalJson({
      rootTex: snapshotRootTex,
      inputs: inventoryEntries.map(({ logicalPath, sha256: digest, bytes }) => ({
        logicalPath,
        sha256: digest,
        bytes,
      })),
    }),
  );
  const inventory: BuildInputInventory = {
    rootTex: snapshotRootTex,
    recorderUsed,
    inputs: inventoryEntries,
    externalInputs,
    sourceStateHash,
  };
  return { absProjectRoot, bufferedInputs, externalInputs, snapshotRootTex, inventory };
}

/** Compute the current deterministic build-input inventory without writing a snapshot. */
export function computeBuildInputInventory(
  projectRoot: string,
  options: CaptureSourceSnapshotOptions = {},
): BuildInputInventory {
  return prepareSnapshotInputs(projectRoot, options).inventory;
}

function identityFromPrepared(prepared: PreparedSnapshotInputs): {
  snapshotId: string;
  files: SourceSnapshotFile[];
} {
  const files: SourceSnapshotFile[] = prepared.bufferedInputs
    .filter((input) => input.kind !== 'binary')
    .map((input) => ({
      relPath: input.logicalPath,
      sha256: input.sha256,
      bytes: input.bytes,
      storedRelPath: `source/${input.logicalPath}`,
    }));
  const contentHash = sha256(canonicalJson(contentPreimage(prepared.snapshotRootTex, files)));
  return { snapshotId: `SRC-${contentHash}`, files };
}

/** Compute deterministic snapshot and source-state identities without writing snapshot files. */
export function computeSourceSnapshotIdentity(
  projectRoot: string,
  options: CaptureSourceSnapshotOptions = {},
): SourceSnapshotIdentity {
  const prepared = prepareSnapshotInputs(projectRoot, options);
  return {
    snapshotId: identityFromPrepared(prepared).snapshotId,
    inventory: prepared.inventory,
  };
}

/** Recompute a build-input state hash from an exact publication-time logical input set. */
export function computeSourceStateHashForInputs(
  inputRoot: string,
  inventoryRootTex: string,
  recordedInputs: readonly BuildInputEntry[],
): string | null {
  const absInputRoot = path.resolve(inputRoot);
  const realInputRoot = fs.realpathSync(absInputRoot);
  const inputs: BuildInputEntry[] = [];
  for (const input of recordedInputs) {
    const normalized = normalizeRelativePath(input.logicalPath);
    if (!normalized) return null;
    const target = path.resolve(absInputRoot, normalized);
    if (!isContained(absInputRoot, target) || !fs.existsSync(target)) return null;
    const realTarget = fs.realpathSync(target);
    if (!isContained(realInputRoot, realTarget) || !fs.statSync(realTarget).isFile()) return null;
    const data = fs.readFileSync(realTarget);
    inputs.push({
      logicalPath: input.logicalPath,
      sha256: sha256(data),
      bytes: data.length,
      kind: input.kind,
    });
  }
  return sha256(
    canonicalJson({
      rootTex: inventoryRootTex,
      inputs: inputs.map(({ logicalPath, sha256: digest, bytes }) => ({
        logicalPath,
        sha256: digest,
        bytes,
      })),
    }),
  );
}

export function captureSourceSnapshot(
  projectRoot: string,
  options: CaptureSourceSnapshotOptions = {},
): SourceSnapshotCapture {
  const prepared = prepareSnapshotInputs(projectRoot, options);
  const { absProjectRoot, bufferedInputs, externalInputs, snapshotRootTex, inventory } = prepared;
  const { snapshotId, files } = identityFromPrepared(prepared);
  const contentHash = snapshotId.slice('SRC-'.length);
  const navigable = bufferedInputs.filter((input) => input.kind !== 'binary');
  const snapshotsRoot = path.join(absProjectRoot, 'palimtex', 'snapshots');
  const snapshotDir = path.join(snapshotsRoot, snapshotId);
  const existing = getSourceSnapshot(absProjectRoot, snapshotId);
  if (existing) {
    return { manifest: existing, snapshotDir, deduplicated: true, inventory };
  }
  if (fs.existsSync(snapshotDir)) {
    throw new Error(`Snapshot directory exists but its manifest is invalid: ${snapshotDir}`);
  }

  const manifest: SourceSnapshotManifest = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId,
    rootTex: snapshotRootTex,
    createdAt: new Date().toISOString(),
    files,
    externalInputs,
    contentHash,
  };
  fs.mkdirSync(snapshotsRoot, { recursive: true });
  const tempDir = path.join(
    snapshotsRoot,
    `.${snapshotId}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  fs.mkdirSync(tempDir);
  try {
    for (const [index, input] of navigable.entries()) {
      const storedPath = path.join(tempDir, files[index]!.storedRelPath);
      fs.mkdirSync(path.dirname(storedPath), { recursive: true });
      fs.writeFileSync(storedPath, input.data);
    }
    fs.writeFileSync(
      path.join(tempDir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );
    try {
      fs.renameSync(tempDir, snapshotDir);
    } catch (error) {
      const concurrent = getSourceSnapshot(absProjectRoot, snapshotId);
      if (!concurrent) throw error;
      fs.rmSync(tempDir, { recursive: true, force: true });
      return { manifest: concurrent, snapshotDir, deduplicated: true, inventory };
    }
  } catch (error) {
    if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
  return { manifest, snapshotDir, deduplicated: false, inventory };
}
