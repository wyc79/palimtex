import * as fs from 'node:fs';
import * as path from 'node:path';
import { isUtf8Text, readPaperText } from '../util/paper-text.js';
import { toPosix } from '../util/paths.js';
import { FileNotReadYet, buildTexGraph } from './index.js';
import { listProjectRoots } from './roots.js';
import { stripCommentsFromText } from './strip-comments.js';

export const PACKAGE_RE = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
export const DOCUMENT_CLASS_RE = /\\documentclass\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
const LOAD_CLASS_RE = /\\LoadClass(?:WithOptions)?\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g;
const BIBLIOGRAPHY_STYLE_RE = /\\bibliographystyle\s*\{([^}]*)\}/g;

const INPUTENC_RE =
  /\\(?:usepackage|RequirePackage)\s*\[([^\]]*)\]\s*\{(?:[^}]*,)?\s*inputen[cx]\s*(?:,[^}]*)?\}/g;

/** The files a TeX text without comments loads by name from its document's folder, if they are there. */
function stylesNamedIn(uncommented: string): string[] {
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
  /** The line that names the encoding of its files, and where it is; one that says UTF-8 wins. */
  inputenc?: { line: string; file: string; utf8: boolean };
}

/** What a document reads, by the reader that served it and the project (see `documentTexts`). */
const TEXTS_BY_READER = new WeakMap<(absFile: string) => string, Map<string, DocumentTexts>>();

/**
 * The text files each document of the project reads. `readText` serves them without blocking
 * (default: from disk); as for {@link buildTexGraph}, what one gave is kept as long as it is.
 */
export function documentTexts(
  projectRoot: string,
  readText: (absFile: string) => string = readPaperText,
): DocumentTexts[] {
  const absRoot = path.resolve(projectRoot);
  const kept = TEXTS_BY_READER.get(readText) ?? new Map<string, DocumentTexts>();
  // The disk's files change: what was read from there is never kept.
  if (readText !== readPaperText) TEXTS_BY_READER.set(readText, kept);
  return listProjectRoots(absRoot).map(({ path: rootTex }) => {
    const key = `${absRoot}\0${rootTex}`;
    const document = kept.get(key) ?? readDocumentTexts(absRoot, rootTex, readText);
    kept.set(key, document);
    return document;
  });
}

function readDocumentTexts(
  absRoot: string,
  rootTex: string,
  readText: (absFile: string) => string,
): DocumentTexts {
  const read = (relPath: string): string | undefined => {
    const abs = path.join(absRoot, relPath);
    try {
      return fs.statSync(abs).isFile() ? readText(abs) : undefined;
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      return undefined;
    }
  };
  const graph = buildTexGraph(absRoot, rootTex, readText);
  const files = graph.files.map((file) => file.relPath);
  const folder = path.posix.dirname(toPosix(rootTex));
  const styles = new Set<string>();
  const encodings: Array<{ line: string; file: string; utf8: boolean }> = [];
  const follow = (file: string, text: string | undefined) => {
    if (text === undefined) return;
    const uncommented = stripCommentsFromText(text);
    for (const [line, options] of uncommented.matchAll(INPUTENC_RE)) {
      encodings.push({ line, file, utf8: /\butf-?8x?\b/i.test(options!) });
    }
    for (const name of stylesNamedIn(uncommented)) {
      const style = path.posix.normalize(path.posix.join(folder, name));
      if (style.startsWith('../') || styles.has(style)) continue;
      const own = read(style);
      if (own === undefined) continue; // TeX Live's
      styles.add(style);
      follow(style, own);
    }
  };
  for (const file of files) follow(file, read(file));
  const inputenc = encodings.find(({ utf8 }) => utf8) ?? encodings[0];
  return {
    rootTex,
    texts: [...files, ...graph.bibFiles],
    styles: [...styles],
    ...(inputenc ? { inputenc } : {}),
  };
}

const isUtf8OnDisk = (absFile: string) => isUtf8Text(fs.readFileSync(absFile));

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
  const isUtf8 = readers.isUtf8 ?? isUtf8OnDisk;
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

/** Why accented letters written as UTF-8 would come out wrong in a document's PDF. */
export type OtherEncoding = { line: string; file: string } | { notUtf8: string[] };

/**
 * Why new accented letters do not belong in `relPath`, a file that has none yet: a document that
 * reads it says its files are in another encoding, or does not say and another file of it is not
 * UTF-8. A file no document reads (a new one) is judged as part of every document. Undefined when
 * they do belong.
 */
export function otherEncodingOf(
  projectRoot: string,
  relPath: string,
  readers: { isUtf8?: (absFile: string) => boolean; readText?: (absFile: string) => string } = {},
): OtherEncoding | undefined {
  const absRoot = path.resolve(projectRoot);
  const isUtf8 = readers.isUtf8 ?? isUtf8OnDisk;
  const documents = documentTexts(absRoot, readers.readText);
  const why = ({ inputenc, texts }: DocumentTexts): OtherEncoding | undefined => {
    if (inputenc) return inputenc.utf8 ? undefined : inputenc;
    const notUtf8 = texts.filter((file) => {
      const abs = path.join(absRoot, file);
      return file !== relPath && fs.existsSync(abs) && !isUtf8(abs);
    });
    return notUtf8.length > 0 ? { notUtf8 } : undefined;
  };
  const reading = documents.filter(
    ({ texts, styles }) => texts.includes(relPath) || styles.includes(relPath),
  );
  const reasons = (reading.length > 0 ? reading : documents).map(why);
  const some = reasons.find((reason) => reason !== undefined);
  return reading.length > 0 || reasons.every((reason) => reason !== undefined) ? some : undefined;
}
