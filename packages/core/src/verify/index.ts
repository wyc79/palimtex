import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { projectState, readEvents, verifyChain } from '../events/index.js';
import { ProjectError, buildTexGraph, discoverRootTex, stripComments } from '../project/index.js';
import {
  type Revision,
  detectOverlappingComments,
  detectRevisionConflicts,
  getDependencyGroup,
} from '../revisions/index.js';
import { tokenizeInline } from '../source/inline.js';
import { applyOps, validateOp } from '../source/ops.js';
import { partition } from '../source/partition.js';
import { checkUnsavedBuffers } from '../transactions/index.js';

export type VerificationSeverity = 'error' | 'warning' | 'info';

export interface VerificationFinding {
  severity: VerificationSeverity;
  code: string;
  relPath?: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface VerifyOptions {
  roundId?: string;
  batchId?: string;
  revisionIds?: string[];
  shadowCompile?: boolean;
}

export interface ShadowCompileResult {
  ran: boolean;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stderrTail?: string;
}

export interface VerifyReport {
  ok: boolean;
  findings: VerificationFinding[];
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    filesChecked: number;
    labelCount: number;
    citationCount: number;
    refCount: number;
    shadowCompile?: ShadowCompileResult;
  };
}

const IMAGE_EXTS = ['', '.png', '.pdf', '.jpg', '.jpeg', '.eps'];
const SKIP_COPY_TOP = new Set(['palimtex', '.git', 'node_modules']);

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function collectScopedRevisions(
  state: ReturnType<typeof projectState>,
  opts: VerifyOptions,
): Revision[] {
  const map = new Map<string, Revision>();
  if (opts.revisionIds && opts.revisionIds.length > 0) {
    for (const id of opts.revisionIds) {
      for (const rev of getDependencyGroup(state, id)) {
        if (rev.status === 'pending' && !map.has(rev.revisionId)) {
          map.set(rev.revisionId, rev);
        }
      }
    }
    return [...map.values()];
  }
  if (opts.batchId) {
    const batch = state.batches.get(opts.batchId);
    if (batch) {
      for (const revId of batch.revisionIds) {
        const rev = state.revisions.get(revId);
        if (rev && rev.status === 'pending') {
          map.set(rev.revisionId, rev);
        }
      }
    }
    return [...map.values()];
  }
  if (opts.roundId) {
    for (const rev of state.revisions.values()) {
      if (rev.roundId === opts.roundId && rev.status === 'pending') {
        map.set(rev.revisionId, rev);
      }
    }
    return [...map.values()];
  }
  return [];
}

function parseBibKeys(bibText: string): Set<string> {
  const keys = new Set<string>();
  const re = /@(?!comment\b|preamble\b|string\b)[a-zA-Z]+\s*\{\s*([^,\s}]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(bibText)) !== null) {
    if (m[1]) {
      keys.add(m[1].trim());
    }
  }
  return keys;
}

function extractBraceArgs(rawMacro: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < rawMacro.length) {
    if (rawMacro[i] === '\\') {
      i += 2;
      continue;
    }
    if (rawMacro[i] === '{') {
      let depth = 1;
      const start = i + 1;
      i += 1;
      while (i < rawMacro.length && depth > 0) {
        if (rawMacro[i] === '\\') {
          i += 2;
          continue;
        }
        if (rawMacro[i] === '{') depth += 1;
        else if (rawMacro[i] === '}') depth -= 1;
        i += 1;
      }
      if (depth === 0) {
        args.push(rawMacro.slice(start, i - 1));
      }
      continue;
    }
    i += 1;
  }
  return args;
}

interface ExtractedTexRefs {
  labels: string[];
  cites: string[];
  refs: string[];
  graphics: string[];
}

function scanInlineRecursive(text: string, out: ExtractedTexRefs, depth = 0): void {
  if (depth > 8 || text.length === 0) return;
  const tokens = tokenizeInline(text);
  for (const tok of tokens) {
    if (tok.kind === 'comment' || tok.kind === 'escape' || tok.kind === 'math') {
      continue;
    }
    if (tok.kind === 'label' && tok.meta?.target) {
      out.labels.push(tok.meta.target);
    } else if (tok.kind === 'cite' && tok.meta?.keys) {
      out.cites.push(...tok.meta.keys);
    } else if (tok.kind === 'ref' && tok.meta?.target) {
      out.refs.push(tok.meta.target);
    } else if (tok.kind === 'format') {
      if (tok.meta?.innerFrom !== undefined && tok.meta.innerTo !== undefined) {
        scanInlineRecursive(text.slice(tok.meta.innerFrom, tok.meta.innerTo), out, depth + 1);
      }
    } else if (tok.kind === 'macro') {
      if (tok.meta?.command === 'includegraphics') {
        const args = extractBraceArgs(tok.raw);
        if (args[0]) {
          out.graphics.push(args[0].trim());
        }
      } else {
        for (const inner of extractBraceArgs(tok.raw)) {
          scanInlineRecursive(inner, out, depth + 1);
        }
      }
    }
  }
}

function copyProjectTreeForShadow(srcRoot: string, dstRoot: string): void {
  const entries = fs.readdirSync(srcRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_COPY_TOP.has(entry.name)) continue;
    const src = path.join(srcRoot, entry.name);
    const dst = path.join(dstRoot, entry.name);
    if (entry.isDirectory()) {
      fs.cpSync(src, dst, { recursive: true });
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

function assetExists(
  root: string,
  target: string,
  graphicsPaths: string[],
  virtualAssets: Set<string>,
): boolean {
  const normalizedTarget = toPosix(path.posix.normalize(target.replace(/\\/g, '/')));
  const candidates = [
    normalizedTarget,
    ...graphicsPaths.map((gp) => path.posix.join(gp, normalizedTarget)),
  ];

  for (const base of candidates) {
    for (const ext of IMAGE_EXTS) {
      const candidate = base.endsWith(ext) || ext === '' ? base : `${base}${ext}`;
      if (virtualAssets.has(candidate)) {
        return true;
      }
      const abs = path.resolve(root, candidate);
      const rel = path.relative(path.resolve(root), abs);
      if (
        !rel.startsWith('..') &&
        !path.isAbsolute(rel) &&
        fs.existsSync(abs) &&
        fs.statSync(abs).isFile()
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Run deterministic checks across the manuscript (and optional pending revisions + shadow `latexmk` build).
 * Never mutates canonical files.
 */
export function verifyProject(root: string, opts: VerifyOptions = {}): VerifyReport {
  const absRoot = path.resolve(root);
  const findings: VerificationFinding[] = [];

  // 1. Event log & journal integrity
  const { events, truncatedTail } = readEvents(absRoot);
  if (truncatedTail) {
    findings.push({
      severity: 'warning',
      code: 'TRUNCATED_EVENT_TAIL',
      message: 'Event log has a truncated final line without trailing newline.',
    });
  }
  const chainCheck = verifyChain(events);
  if (!chainCheck.ok) {
    findings.push({
      severity: 'error',
      code: 'BAD_EVENT_CHAIN',
      message: `Event log hash chain broken at seq ${chainCheck.badSeq}.`,
    });
  }
  if (fs.existsSync(path.join(absRoot, 'palimtex', 'state', 'tx-journal.json'))) {
    findings.push({
      severity: 'error',
      code: 'UNRECOVERED_TX_JOURNAL',
      message: 'Incomplete tx-journal.json exists; run recovery before accepting further edits.',
    });
  }

  const state = projectState(events);

  // 2. Discover root + build .tex graph
  let rootTex: string;
  try {
    rootTex = discoverRootTex(absRoot).rootTex;
  } catch (err) {
    const msg = err instanceof ProjectError ? err.message : (err as Error).message;
    findings.push({ severity: 'error', code: 'PROJECT_ERROR', message: msg });
    return {
      ok: false,
      findings,
      summary: {
        errors: findings.filter((f) => f.severity === 'error').length,
        warnings: findings.filter((f) => f.severity === 'warning').length,
        infos: 0,
        filesChecked: 0,
        labelCount: 0,
        citationCount: 0,
        refCount: 0,
      },
    };
  }

  const graph = buildTexGraph(absRoot, rootTex);
  for (const missing of graph.missing) {
    findings.push({
      severity: 'error',
      code: 'MISSING_INPUT',
      relPath: missing,
      message: `Referenced TeX input file not found: ${missing}`,
    });
  }
  for (const cycle of graph.cycles) {
    findings.push({
      severity: 'error',
      code: 'INCLUDE_CYCLE',
      message: `Circular TeX include cycle detected: ${cycle.join(' -> ')}`,
    });
  }

  // 3. Build virtual manuscript map (applying scoped pending revisions in memory only)
  const scopedRevs = collectScopedRevisions(state, opts);
  const virtualText = new Map<string, string>();
  const virtualAssets = new Set<string>();
  const stagedAssetsToCopy: Array<{ stagedRelPath: string; targetRelPath: string }> = [];

  for (const file of graph.files) {
    const abs = path.join(absRoot, file.relPath);
    if (fs.existsSync(abs)) {
      virtualText.set(file.relPath, fs.readFileSync(abs, 'utf8'));
    }
  }
  for (const bib of graph.bibFiles) {
    const abs = path.join(absRoot, bib);
    if (fs.existsSync(abs)) {
      virtualText.set(bib, fs.readFileSync(abs, 'utf8'));
    }
  }

  const opsByFile = new Map<string, (typeof scopedRevs)[number]['sourceOps']>();
  for (const rev of scopedRevs) {
    for (const op of rev.sourceOps) {
      const list = opsByFile.get(op.relPath) ?? [];
      list.push(op);
      opsByFile.set(op.relPath, list);
      if (!virtualText.has(op.relPath)) {
        const abs = path.resolve(absRoot, op.relPath);
        virtualText.set(op.relPath, fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '');
      }
    }
    for (const aop of rev.assetOps) {
      virtualAssets.add(aop.targetRelPath);
      if ((aop.kind === 'import_new' || aop.kind === 'replace_asset') && aop.stagedRelPath) {
        stagedAssetsToCopy.push({
          stagedRelPath: aop.stagedRelPath,
          targetRelPath: aop.targetRelPath,
        });
      }
    }
  }

  for (const [relPath, allOps] of opsByFile.entries()) {
    const baseText = virtualText.get(relPath) ?? '';
    if (allOps.every((op) => validateOp(baseText, op).ok)) {
      try {
        virtualText.set(relPath, applyOps(baseText, allOps));
        continue;
      } catch {
        // Fallback to sequential application below.
      }
    }
    let current = baseText;
    let failed = false;
    for (const rev of scopedRevs) {
      const revOps = rev.sourceOps.filter((op) => op.relPath === relPath);
      if (revOps.length === 0) continue;
      try {
        current = applyOps(current, revOps);
      } catch (err) {
        findings.push({
          severity: 'error',
          code: 'VIRTUAL_PATCH_FAILED',
          relPath,
          message: `Pending revision ${rev.revisionId} cannot be applied cleanly: ${(err as Error).message}`,
        });
        failed = true;
        break;
      }
    }
    if (!failed) {
      virtualText.set(relPath, current);
    }
  }

  // 4. Parse .bib keys
  const bibKeys = new Set<string>();
  let hasAnyBib = false;
  for (const bib of graph.bibFiles) {
    const content = virtualText.get(bib);
    if (content === undefined) {
      findings.push({
        severity: 'error',
        code: 'MISSING_BIB_FILE',
        relPath: bib,
        message: `Declared bibliography file not found: ${bib}`,
      });
      continue;
    }
    hasAnyBib = true;
    for (const key of parseBibKeys(content)) {
      bibKeys.add(key);
    }
  }

  // 5. Partition + inline scan across every .tex file
  const definedLabels = new Map<string, string>();
  const allCites: Array<{ relPath: string; key: string }> = [];
  const allRefs: Array<{ relPath: string; target: string }> = [];

  const texFilesChecked = [...virtualText.keys()].filter((p) => p.endsWith('.tex'));
  for (const relPath of texFilesChecked) {
    const content = virtualText.get(relPath)!;
    const blocks = partition(content);
    const extracted: ExtractedTexRefs = { labels: [], cites: [], refs: [], graphics: [] };

    for (const block of blocks) {
      if (block.meta.malformed) {
        findings.push({
          severity: 'error',
          code: 'MALFORMED_BLOCK',
          relPath,
          message: `Malformed ${block.kind} block${block.meta.envName ? ` (${block.meta.envName})` : ''} at offsets ${block.from}..${block.to}.`,
          details: {
            kind: block.kind,
            from: block.from,
            to: block.to,
            envName: block.meta.envName,
          },
        });
      }
      if (
        block.kind === 'comment' ||
        block.kind === 'preamble' ||
        block.kind === 'postamble' ||
        block.kind === 'blank'
      ) {
        continue;
      }
      const uncommented = block.raw
        .split(/\r?\n/)
        .map((line) => stripComments(line))
        .join('\n');
      scanInlineRecursive(uncommented, extracted);
    }

    for (const lbl of extracted.labels) {
      if (definedLabels.has(lbl)) {
        findings.push({
          severity: 'warning',
          code: 'DUPLICATE_LABEL',
          relPath,
          message: `Duplicate label "${lbl}" (first defined in ${definedLabels.get(lbl)}).`,
        });
      } else {
        definedLabels.set(lbl, relPath);
      }
    }
    for (const key of extracted.cites) {
      allCites.push({ relPath, key });
    }
    for (const target of extracted.refs) {
      allRefs.push({ relPath, target });
    }
    for (const gfx of extracted.graphics) {
      if (!assetExists(absRoot, gfx, graph.graphicsPaths, virtualAssets)) {
        findings.push({
          severity: 'error',
          code: 'MISSING_ASSET',
          relPath,
          message: `Missing \\includegraphics target "${gfx}" referenced in ${relPath}.`,
        });
      }
    }
  }

  if (hasAnyBib || allCites.length > 0) {
    for (const cite of allCites) {
      if (!bibKeys.has(cite.key)) {
        findings.push({
          severity: 'error',
          code: 'MISSING_CITE_KEY',
          relPath: cite.relPath,
          message: `Undefined citation key "${cite.key}" in ${cite.relPath}.`,
        });
      }
    }
  }

  for (const ref of allRefs) {
    if (!definedLabels.has(ref.target)) {
      findings.push({
        severity: 'error',
        code: 'BROKEN_REF',
        relPath: ref.relPath,
        message: `Broken cross-reference \\ref{${ref.target}} in ${ref.relPath}.`,
      });
    }
  }

  // 6. Active conflicts & unsaved buffers (warnings)
  for (const conflict of detectOverlappingComments([...state.comments.values()])) {
    findings.push({
      severity: 'warning',
      code: 'OVERLAPPING_COMMENTS',
      relPath: conflict.relPath,
      message: conflict.message,
      details: { commentIds: conflict.commentIds },
    });
  }
  for (const conflict of detectRevisionConflicts([...state.revisions.values()])) {
    findings.push({
      severity: 'warning',
      code: 'CONFLICTING_REVISIONS',
      relPath: conflict.relPath,
      message: conflict.message,
      details: { revisionIds: conflict.revisionIds },
    });
  }
  const bufferCheck = checkUnsavedBuffers(absRoot, [...virtualText.keys()]);
  if (bufferCheck.blocked) {
    findings.push({
      severity: 'warning',
      code: 'UNSAVED_BUFFERS',
      message: `Unsaved editor buffers present: ${bufferCheck.dirtyPaths.join(', ')}`,
      details: { dirtyPaths: bufferCheck.dirtyPaths },
    });
  }

  // 7. Optional shadow compile
  let shadowCompile: ShadowCompileResult | undefined;
  if (opts.shadowCompile) {
    const shadowDir = path.join(absRoot, 'palimtex', 'build', `verify-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(shadowDir, { recursive: true });
    try {
      copyProjectTreeForShadow(absRoot, shadowDir);
      for (const [relPath, text] of virtualText.entries()) {
        const dst = path.join(shadowDir, relPath);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, text, 'utf8');
      }
      for (const item of stagedAssetsToCopy) {
        const src = path.join(absRoot, item.stagedRelPath);
        const dst = path.join(shadowDir, item.targetRelPath);
        if (fs.existsSync(src)) {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
      }
      const t0 = performance.now();
      const res = spawnSync(
        'latexmk',
        ['-pdf', '-synctex=1', '-interaction=nonstopmode', rootTex],
        { cwd: shadowDir, encoding: 'utf8' },
      );
      const durationMs = Math.round(performance.now() - t0);
      const exitCode = res.status ?? 1;
      const ok = exitCode === 0;
      const stderrTail = res.stderr ? res.stderr.slice(-500) : undefined;
      shadowCompile = { ran: true, ok, exitCode, durationMs, stderrTail };
      if (!ok) {
        findings.push({
          severity: 'error',
          code: 'SHADOW_COMPILE_FAILED',
          message: `Shadow latexmk compilation failed with exit code ${exitCode}.`,
          details: { exitCode, durationMs },
        });
      }
    } finally {
      fs.rmSync(shadowDir, { recursive: true, force: true });
    }
  }

  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  const infos = findings.filter((f) => f.severity === 'info').length;

  return {
    ok: errors === 0,
    findings,
    summary: {
      errors,
      warnings,
      infos,
      filesChecked: texFilesChecked.length,
      labelCount: definedLabels.size,
      citationCount: allCites.length,
      refCount: allRefs.length,
      ...(shadowCompile ? { shadowCompile } : {}),
    },
  };
}
