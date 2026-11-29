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

/**
 * Build an ordered manuscript outline (`\input`/`\include`/`\subfile` tree + section headings)
 * for cross-file navigation from the per-file Document View.
 */
export function buildManuscriptOutline(projectRoot: string): OutlineFile[] {
  const absRoot = path.resolve(projectRoot);
  const { rootTex } = discoverRootTex(absRoot);
  const graph = buildTexGraph(absRoot, rootTex);

  const outline: OutlineFile[] = [];
  for (const file of graph.files) {
    const absFile = path.join(absRoot, file.relPath);
    if (!fs.existsSync(absFile)) continue;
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
    outline.push({
      relPath: file.relPath,
      headings,
    });
  }

  return outline;
}
