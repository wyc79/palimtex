import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  FileNotReadYet,
  buildTexGraph,
  discoverRootTex,
  findRootTexForFile,
  partition,
} from '@palimtex/core';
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

type ReadText = (absFile: string) => string;
const readFromDisk: ReadText = (absFile) => fs.readFileSync(absFile, 'utf8');

function extractOutlineEntry(
  absRoot: string,
  relPath: string,
  readText: ReadText,
): OutlineFile | null {
  const absFile = path.join(absRoot, relPath);
  if (!fs.existsSync(absFile)) return null;
  const text = readText(absFile);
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

function extractGraphOutline(
  absRoot: string,
  rootRelPath: string,
  readText: ReadText,
): OutlineFile[] {
  const outline: OutlineFile[] = [];
  try {
    const graph = buildTexGraph(
      absRoot,
      rootRelPath,
      readText === readFromDisk ? undefined : readText,
    );
    for (const file of graph.files) {
      const entry = extractOutlineEntry(absRoot, file.relPath, readText);
      if (entry) outline.push(entry);
    }
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    return [];
  }
  return outline;
}

/**
 * Build an ordered manuscript outline (`\input`/`\include`/`\subfile`/`\import` tree + section headings)
 * for cross-file navigation from the per-file Document View: the tree of the document the
 * open file belongs to (core `findRootTexForFile`: configured main or supplement first), else
 * of the project's root, else of the file alone. `readText` reads the files (default:
 * synchronously; Document View passes the project's kept reader).
 */
export function buildManuscriptOutline(
  projectRoot: string,
  currentFileRelPath?: string,
  readText: ReadText = readFromDisk,
): OutlineFile[] {
  const absRoot = path.resolve(projectRoot);
  const normCurrent = currentFileRelPath
    ? path.posix.normalize(currentFileRelPath.split(path.sep).join('/'))
    : undefined;

  let outline: OutlineFile[] = [];
  if (normCurrent) {
    const relRoot = findRootTexForFile(
      absRoot,
      path.resolve(absRoot, normCurrent),
      readText === readFromDisk ? undefined : readText,
    )?.relPath;
    if (relRoot && !relRoot.startsWith('..') && !path.posix.isAbsolute(relRoot)) {
      outline = extractGraphOutline(absRoot, relRoot, readText);
    }
    if (outline.length === 0) {
      outline = extractGraphOutline(absRoot, normCurrent, readText);
    }
  } else {
    try {
      outline = extractGraphOutline(absRoot, discoverRootTex(absRoot).rootTex, readText);
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      outline = [];
    }
  }

  if (normCurrent && !outline.some((entry) => entry.relPath === normCurrent)) {
    const entry = extractOutlineEntry(absRoot, normCurrent, readText);
    if (entry) outline.unshift(entry);
  }

  return outline;
}
