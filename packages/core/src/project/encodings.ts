import * as fs from 'node:fs';
import * as path from 'node:path';
import { decodePaperText, readPaperText } from '../util/paper-text.js';
import { toPosix } from '../util/paths.js';
import { FileNotReadYet, buildTexGraph } from './index.js';
import { listProjectRoots } from './roots.js';
import { stripCommentsFromText } from './strip-comments.js';

export const PACKAGE_RE = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
export const DOCUMENT_CLASS_RE = /\\documentclass\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
const LOAD_CLASS_RE = /\\LoadClass(?:WithOptions)?\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
const BIBLIOGRAPHY_STYLE_RE = /\\bibliographystyle\s*\{([^}]*)\}/g;

/** The files a TeX text loads by name from its document's folder, if they are there. */
function stylesNamedIn(text: string): string[] {
  const uncommented = stripCommentsFromText(text);
  return (
    [
      [PACKAGE_RE, '.sty'],
      [DOCUMENT_CLASS_RE, '.cls'],
      [LOAD_CLASS_RE, '.cls'],
      [BIBLIOGRAPHY_STYLE_RE, '.bst'],
    ] as const
  ).flatMap(([command, extension]) =>
    [...uncommented.matchAll(command)].flatMap((match) =>
      match[1]!
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
        .map((name) => `${name}${extension}`),
    ),
  );
}

/** What one document reads as text, project-relative. */
export interface DocumentTexts {
  rootTex: string;
  /** What it puts in, whatever the file's ending (`\input{plot.tikz}`), and its bibliographies. */
  texts: string[];
  /** The project's own class, package and bibliography style files it loads. */
  styles: string[];
}

/**
 * The text files each document of the project reads. `readText` serves them without blocking
 * (default: from disk).
 */
export function documentTexts(
  projectRoot: string,
  readText: (absFile: string) => string = readPaperText,
): DocumentTexts[] {
  const absRoot = path.resolve(projectRoot);
  const read = (relPath: string): string | undefined => {
    const abs = path.join(absRoot, relPath);
    try {
      return fs.statSync(abs).isFile() ? readText(abs) : undefined;
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      return undefined;
    }
  };
  return listProjectRoots(absRoot).map(({ path: rootTex }) => {
    const graph = buildTexGraph(absRoot, rootTex, readText);
    const files = graph.files.map((file) => file.relPath);
    const folder = path.posix.dirname(toPosix(rootTex));
    const styles = new Set<string>();
    const follow = (text: string | undefined) => {
      for (const name of text === undefined ? [] : stylesNamedIn(text)) {
        const style = path.posix.normalize(path.posix.join(folder, name));
        if (style.startsWith('../') || styles.has(style)) continue;
        const own = read(style);
        if (own === undefined) continue; // TeX Live's
        styles.add(style);
        follow(own);
      }
    };
    for (const file of files) follow(read(file));
    return { rootTex, texts: [...files, ...graph.bibFiles], styles: [...styles] };
  });
}

/**
 * The files the project's documents read that are not UTF-8: PalimTeX reads them and refuses to
 * change them (`NotUtf8Error`). Project-relative, sorted; a file that cannot be read is left out.
 * With `styles` also the project's own classes and packages. `readers` serve the files without
 * blocking (default: from disk).
 */
export function listNotUtf8Files(
  projectRoot: string,
  readers: {
    isUtf8?: (absFile: string) => boolean;
    readText?: (absFile: string) => string;
    styles?: boolean;
  } = {},
): string[] {
  const absRoot = path.resolve(projectRoot);
  const isUtf8 = readers.isUtf8 ?? ((absFile) => decodePaperText(fs.readFileSync(absFile)).exact);
  const files = new Set(
    documentTexts(absRoot, readers.readText).flatMap(({ texts, styles }) =>
      readers.styles ? [...texts, ...styles] : texts,
    ),
  );
  return [...files].sort().filter((relPath) => {
    try {
      return !isUtf8(path.join(absRoot, relPath));
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      return false;
    }
  });
}
