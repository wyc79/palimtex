import * as fs from 'node:fs';
import * as path from 'node:path';
import { isUtf8Text, readPaperText } from '../util/paper-text.js';
import { toPosix } from '../util/paths.js';
import { FileNotReadYet, type TexGraph, buildTexGraph } from './index.js';
import { DOCUMENT_CLASS_RE, PACKAGE_RE, namesIn, preambleLoads } from './preamble.js';
import { listProjectRoots } from './roots.js';
import { blankDeadText, stripCommentsFromText } from './strip-comments.js';

const LOAD_CLASS_RE = /\\LoadClass(?:WithOptions)?\s*(?:\[[^\]]*\]\s*)?\{(?<names>[^}]*)\}/g;
const BIBLIOGRAPHY_STYLE_RE = /\\bibliographystyle\s*\{(?<names>[^}]*)\}/g;
/** What can change the encoding again, or name it another way: who knows what TeX then does. */
const ENCODING_CHANGED_RE =
  /\\inputencoding(?![A-Za-z])|\\PassOptionsToPackage\s*\{[^}]*\}\s*\{\s*inputen[cx]\s*\}|\\UseRawInputEncoding|\{\s*luainputenc\s*\}/;

/** The files a TeX text (comments left out) loads by name from its document's folder. */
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
      namesIn(match).map((name) => `${name}${extension}`),
    ),
  );
}

/** The line that names the encoding of a document's files, as TeX takes it. */
export interface InputEncoding {
  line: string;
  /** Where it is, project-relative. */
  file: string;
  utf8: boolean;
  /** Nothing else in the document changes the encoding, or names it another way. */
  certain: boolean;
}

/**
 * TeX's own rules: the first load of `inputenc` in the preamble counts, and of several options the
 * last. A line it does not run (a comment, verbatim text, `\iffalse`) is none.
 */
function inputEncodingOf(
  folder: string,
  rootTex: string,
  read: (absFile: string) => string | undefined,
  certain: boolean,
): InputEncoding | undefined {
  for (const { name, options, command, file } of preambleLoads(
    folder,
    rootTex,
    read,
    blankDeadText,
  )) {
    const encoding = options?.split(',').at(-1)?.trim();
    if (encoding && /^inputen[cx]$/.test(name)) {
      return { line: command, file, utf8: /^utf-?8x?$/i.test(encoding), certain };
    }
  }
  return undefined;
}

/** What one document reads as text, project-relative. */
export interface DocumentTexts {
  rootTex: string;
  /** What it puts in, whatever the file's ending (`\input{plot.tikz}`), and its bibliographies. */
  texts: string[];
  /** The project's own class, package and bibliography style files it loads. */
  styles: string[];
  inputenc?: InputEncoding;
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
  const read = (abs: string): string | undefined => {
    try {
      return fs.statSync(abs).isFile() ? readText(abs) : undefined;
    } catch (error) {
      if (error instanceof FileNotReadYet) throw error;
      return undefined;
    }
  };
  const graph = graphOf(absRoot, rootTex, readText, read);
  const files = graph.files.map((file) => file.relPath);
  const folder = path.posix.dirname(toPosix(rootTex));
  const styles = new Set<string>();
  let certain = true;
  const follow = (text: string | undefined) => {
    if (text === undefined) return;
    const uncommented = stripCommentsFromText(text);
    if (ENCODING_CHANGED_RE.test(uncommented)) certain = false;
    for (const name of stylesNamedIn(uncommented)) {
      const style = path.posix.normalize(path.posix.join(folder, name));
      if (style.startsWith('../') || styles.has(style)) continue;
      const own = read(path.join(absRoot, style));
      if (own === undefined) continue; // TeX Live's
      styles.add(style);
      follow(own);
    }
  };
  for (const file of files) follow(read(path.join(absRoot, file)));
  const root = path.posix.basename(toPosix(rootTex));
  const inputenc = inputEncodingOf(path.join(absRoot, folder), root, read, certain);
  return {
    rootTex,
    texts: [...files, ...graph.bibFiles],
    styles: [...styles],
    ...(inputenc
      ? { inputenc: { ...inputenc, file: path.posix.join(folder, inputenc.file) } }
      : {}),
  };
}

/** The document's include graph; a file that is there and cannot be read ends its own branch only. */
function graphOf(
  absRoot: string,
  rootTex: string,
  readText: (absFile: string) => string,
  read: (absFile: string) => string | undefined,
): TexGraph {
  try {
    return buildTexGraph(absRoot, rootTex, readText);
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    return buildTexGraph(absRoot, rootTex, (absFile) => read(absFile) ?? '');
  }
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
