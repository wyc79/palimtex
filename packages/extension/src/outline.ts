import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildTexGraph, discoverRootTex, findRootTexForFile, partition } from '@palimtex/core';
import type { OutlineFile, OutlineHeading } from '@palimtex/webview-doc';

function extractHeadingTitle(raw: string): string {
  const open = raw.indexOf('{');
  const close = raw.lastIndexOf('}');
  if (open !== -1 && close > open) {
    return raw
      .slice(open + 1, close)
      .replace(/\s+/g, ' ')
      .trim();
  }
  return raw.trim();
}

function extractOutlineEntry(absRoot: string, relPath: string): OutlineFile | null {
  const absFile = path.join(absRoot, relPath);
  if (!fs.existsSync(absFile)) return null;
  const text = fs.readFileSync(absFile, 'utf8');
  const blocks = partition(text);
  const headings: OutlineHeading[] = [];
  for (const block of blocks) {
    if (block.kind === 'heading') {
      headings.push({
        level: block.meta.level ?? 1,
        title: extractHeadingTitle(block.raw),
        from: block.from,
        to: block.to,
      });
    }
  }
  return {
    relPath: relPath.split(path.sep).join('/'),
    headings,
  };
}

function extractGraphOutline(absRoot: string, rootRelPath: string): OutlineFile[] {
  const outline: OutlineFile[] = [];
  try {
    const graph = buildTexGraph(absRoot, rootRelPath);
    for (const file of graph.files) {
      const entry = extractOutlineEntry(absRoot, file.relPath);
      if (entry) outline.push(entry);
    }
  } catch {
    return [];
  }
  return outline;
}

/**
 * Build an ordered manuscript outline (`\input`/`\include`/`\subfile`/`\import` tree + section headings)
 * for cross-file navigation from the per-file Document View. Resolves the enclosing root `.tex`
 * (including nested manuscript directories inside a workspace root) and falls back gracefully
 * when a folder has multiple standalone roots or no initialized `palimtex/` metadata.
 */
export function buildManuscriptOutline(
  projectRoot: string,
  currentFileRelPath?: string,
): OutlineFile[] {
  const absRoot = path.resolve(projectRoot);
  const normCurrent = currentFileRelPath
    ? path.posix.normalize(currentFileRelPath.split(path.sep).join('/'))
    : undefined;

  let outline: OutlineFile[] = [];
  try {
    const { rootTex } = discoverRootTex(absRoot);
    const candidate = extractGraphOutline(absRoot, rootTex);
    if (!normCurrent || candidate.some((entry) => entry.relPath === normCurrent)) {
      outline = candidate;
    }
  } catch {
    // Fall through to file-scoped root discovery below.
  }

  if (outline.length === 0 && normCurrent) {
    const absCurrent = path.resolve(absRoot, normCurrent);
    const resolved = findRootTexForFile(absRoot, absCurrent);
    if (resolved) {
      const relRoot = path.posix.normalize(
        path
          .relative(absRoot, path.join(resolved.compileRoot, resolved.rootTex))
          .split(path.sep)
          .join('/'),
      );
      if (relRoot && !relRoot.startsWith('..') && !path.posix.isAbsolute(relRoot)) {
        outline = extractGraphOutline(absRoot, relRoot);
      }
    }
    if (outline.length === 0) {
      outline = extractGraphOutline(absRoot, normCurrent);
    }
  }

  if (normCurrent && !outline.some((entry) => entry.relPath === normCurrent)) {
    const entry = extractOutlineEntry(absRoot, normCurrent);
    if (entry) outline.unshift(entry);
  }

  return outline;
}
