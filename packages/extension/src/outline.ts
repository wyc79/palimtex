import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildTexGraph, discoverRootTex, partition } from '@palimtex/core';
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

/**
 * Build an ordered manuscript outline (`\input`/`\include`/`\subfile` tree + section headings)
 * for cross-file navigation from the per-file Document View. Falls back to `fallbackRootRelPath`
 * when a folder has multiple standalone roots or no initialized `palimtex/` metadata.
 */
export function buildManuscriptOutline(
  projectRoot: string,
  fallbackRootRelPath?: string,
): OutlineFile[] {
  const absRoot = path.resolve(projectRoot);
  let rootTex: string | undefined;
  try {
    rootTex = discoverRootTex(absRoot).rootTex;
  } catch {
    rootTex = fallbackRootRelPath;
  }

  const outline: OutlineFile[] = [];
  if (rootTex) {
    try {
      const graph = buildTexGraph(absRoot, rootTex);
      for (const file of graph.files) {
        const entry = extractOutlineEntry(absRoot, file.relPath);
        if (entry) outline.push(entry);
      }
    } catch {
      // Fall through to single-file fallback below.
    }
  }

  if (fallbackRootRelPath) {
    const normFallback = fallbackRootRelPath.split(path.sep).join('/');
    if (!outline.some((entry) => entry.relPath === normFallback)) {
      const entry = extractOutlineEntry(absRoot, fallbackRootRelPath);
      if (entry) outline.unshift(entry);
    }
  }

  return outline;
}
