import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  FileNotReadYet,
  buildTexGraph,
  discoverRootTex,
  findTexIncludes,
} from '../project/index.js';
import { findRootTexForFile } from '../project/roots.js';
import { stripCommentsFromText } from '../project/strip-comments.js';
import { partition } from '../source/partition.js';
import { readPaperText } from '../util/paper-text.js';
import { findBalanced, skipWs } from './commands.js';

/** A section heading of a file, with its offsets in the file's text. */
export interface OutlineHeading {
  level: number;
  title: string;
  from: number;
  to: number;
}

/** One file of a manuscript's include tree, in reading order. */
export interface OutlineFile {
  relPath: string;
  headings: OutlineHeading[];
}

/** A heading command's title as written: its required argument, without `[short]` or a `\label`. */
function extractHeadingTitle(raw: string): string {
  const command = /\\[A-Za-z]+\*?\s*/.exec(raw);
  let open = command ? command.index + command[0].length : 0;
  if (raw[open] === '[') open = skipWs(raw, findBalanced(raw, open, '[', ']') + 1);
  const close = findBalanced(raw, open, '{', '}');
  return (close > open ? raw.slice(open + 1, close) : raw).replace(/\s+/g, ' ').trim();
}

/** The last argument of a command is its text; these commands' arguments are not read at all. */
const UNREAD_COMMAND = /\\(?:label|footnote|footnotemark|thanks|index|vspace|hspace)\*?\s*\{/;

/** A line break, `\LaTeX`, `\textasciicircum`, an escaped character, any other command, a brace, `$` or a tie. */
const PLAIN_TOKEN =
  /\\\\(?:\[[^\]]*\])?|\\((?:La)?TeX)\b(?:\{\})?|\\(textasciicircum)\b(?:\{\})?|\\([&%$#_{}])|\\[A-Za-z]+\*?(?:\[[^\]]*\])?\s*|[{}$~]/g;

/** A command without arguments defined as text: `\newcommand{\method}{PalimNet}`, `\def\x{…}`. */
const WORD_MACRO =
  /\\(?:(?:newcommand|renewcommand|providecommand|DeclareRobustCommand)\*?\s*(?:\{\s*\\([A-Za-z]+)\s*\}|\\([A-Za-z]+))|def\s*\\([A-Za-z]+))\s*(?=\{)/g;

/** The names a document defines for words (its method's, its data's), each with its LaTeX. */
export function wordMacros(texts: readonly string[]): Map<string, string> {
  const macros = new Map<string, string>();
  for (const text of texts.map(stripCommentsFromText)) {
    for (const match of text.matchAll(WORD_MACRO)) {
      const open = match.index + match[0].length;
      const close = findBalanced(text, open, '{', '}');
      const name = match[1] ?? match[2] ?? match[3]!;
      if (close > open) macros.set(name, text.slice(open + 1, close));
    }
  }
  return macros;
}

/** Word macros may use each other this deep; one defined by itself stops here. */
const MACRO_DEPTH = 5;

/**
 * Short LaTeX (a title, a heading, a caption) as the words a reader sees: commands give way to
 * their text (the document's own `macros` to what they stand for), notes and labels go, math
 * stays as typed. For lists and names, not for layout.
 */
export function latexToPlainText(latex: string, macros?: ReadonlyMap<string, string>): string {
  let text = stripCommentsFromText(latex);
  for (let depth = 0; macros?.size && depth < MACRO_DEPTH; depth += 1) {
    const expanded = text.replace(
      /\\([A-Za-z]+)(?:\{\})?/g,
      (token, name: string) => macros.get(name) ?? token,
    );
    if (expanded === text) break;
    text = expanded;
  }
  for (let match = UNREAD_COMMAND.exec(text); match; match = UNREAD_COMMAND.exec(text)) {
    const open = match.index + match[0].length - 1;
    const close = findBalanced(text, open, '{', '}');
    text = text.slice(0, match.index) + (close < 0 ? '' : text.slice(close + 1));
  }
  return text
    .replace(
      PLAIN_TOKEN,
      (
        token,
        name: string | undefined,
        circumflex: string | undefined,
        escaped: string | undefined,
      ) => {
        if (name) return name;
        if (circumflex) return '^';
        if (escaped) return escaped;
        return token === '~' || token.startsWith('\\\\') ? ' ' : '';
      },
    )
    .replace(/---/g, '—')
    .replace(/--/g, '–')
    .replace(/``|''/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A document's title (the first `\title` in its files' texts), as plain text, if it has one. */
export function documentTitle(texts: readonly string[]): string | undefined {
  for (const text of texts.map(stripCommentsFromText)) {
    const match = /\\title\s*(?=[[{])/.exec(text);
    if (!match) continue;
    let open = match.index + match[0].length;
    if (text[open] === '[') open = skipWs(text, findBalanced(text, open, '[', ']') + 1);
    const close = findBalanced(text, open, '{', '}');
    const title = latexToPlainText(text.slice(open + 1, Math.max(open, close)), wordMacros(texts));
    if (title) return title;
  }
  return undefined;
}

type ReadText = (absFile: string) => string;
const readFromDisk: ReadText = readPaperText;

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
 * for cross-file navigation (Document View's file list): the tree of
 * the document the given file belongs to (`findRootTexForFile`: configured main or supplement
 * first), else of the project's root, else of the file alone. `readText` reads the files
 * (default: synchronously; the views pass the project's kept reader).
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

/** One entry of a document's table of contents. */
export interface ContentsEntry {
  /** What comes before the first heading, a heading, or an included file of text without one. */
  kind: 'front' | 'heading' | 'file';
  /** The heading's words, the included file's name, or nothing for the front matter. */
  title: string;
  level: number;
  /** The place it opens. */
  relPath: string;
  from: number;
  to: number;
  /** Every stretch of text under it, in whichever file, up to the next entry. */
  covers: { relPath: string; from: number; to: number }[];
}

/** Nothing a reader sees: comments, labels, blank lines. */
function isBetweenOnly(text: string): boolean {
  return (
    stripCommentsFromText(text)
      .replace(/\\label\s*\{[^{}]*\}/g, '')
      .trim() === ''
  );
}

/**
 * A document's table of contents in reading order: its headings, with those of an included file
 * where the document includes it. An included file of text without a heading of its own is an
 * entry under its section; when the section is nothing but that file, the section opens it.
 * Other files (macros, tables, figures) have no entry; their text counts under the entry they
 * are in (`covers`), so anything anchored in them can still be counted in its section.
 */
export function documentContents(
  projectRoot: string,
  rootTex: string,
  readText: ReadText = readFromDisk,
): ContentsEntry[] {
  const absRoot = path.resolve(projectRoot);
  const graph = buildTexGraph(absRoot, rootTex, readText === readFromDisk ? undefined : readText);
  const files = new Map(
    graph.files.map(({ relPath, children }) => {
      const text = readText(path.join(absRoot, ...relPath.split('/')));
      const blocks = partition(text);
      const includes = findTexIncludes(text);
      // The graph lists the children of `\import`s after the others.
      const ordered = [
        ...includes.filter((include) => !include.command.endsWith('import')),
        ...includes.filter((include) => include.command.endsWith('import')),
      ];
      const childAt = new Map(ordered.map((include, index) => [include, children[index]]));
      return [
        relPath,
        {
          text,
          headings: blocks.filter((block) => block.kind === 'heading'),
          hasText: blocks.some((block) => block.kind === 'paragraph'),
          includes: includes.map((include) => ({
            from: include.from,
            child: childAt.get(include),
          })),
          bodyFrom: text.indexOf('\\begin{document}'),
        },
      ] as const;
    }),
  );
  const root = path.posix.normalize(rootTex.replace(/\\/g, '/'));
  const macros = wordMacros([...files.values()].map((file) => file.text));
  const entries: ContentsEntry[] = [];
  const add = (entry: Omit<ContentsEntry, 'covers'>) => {
    entries.push({ ...entry, covers: [] });
    return entries[entries.length - 1]!;
  };
  if (!files.has(root)) return entries;
  let current = add({ kind: 'front', title: '', level: 0, relPath: root, from: 0, to: 0 });
  let heading: ContentsEntry | undefined;
  const visited = new Set<string>();

  const walk = (relPath: string): void => {
    visited.add(relPath);
    const file = files.get(relPath)!;
    let at = 0;
    const cover = (to: number) => {
      if (to > at) current.covers.push({ relPath, from: at, to });
      at = to;
    };
    const places = [
      ...file.headings.map((block) => ({ from: block.from, block, child: undefined })),
      ...file.includes.map((include) => ({ ...include, block: undefined })),
    ].sort((a, b) => a.from - b.from);
    for (const { from, block, child } of places) {
      cover(from);
      if (block) {
        current = heading = add({
          kind: 'heading',
          title: latexToPlainText(extractHeadingTitle(block.raw), macros),
          level: block.meta.level ?? 1,
          relPath,
          from,
          to: block.to,
        });
        continue;
      }
      const included = child ? files.get(child) : undefined;
      if (!child || !included || visited.has(child)) continue;
      const inPreamble = from < file.bodyFrom;
      if (inPreamble || included.headings.length > 0 || !included.hasText) {
        walk(child);
        continue;
      }
      const section = current;
      if (
        section === heading &&
        section.relPath === relPath &&
        isBetweenOnly(file.text.slice(section.to, from))
      ) {
        Object.assign(section, { relPath: child, from: 0, to: 0 });
      } else {
        current = add({
          kind: 'file',
          title: path.posix.basename(child, '.tex'),
          level: (heading?.level ?? 0) + 1,
          relPath: child,
          from: 0,
          to: 0,
        });
      }
      walk(child);
      current = section;
    }
    cover(file.text.length);
  };
  walk(root);
  return entries;
}

/**
 * Places in a document's files (where a comment or a suggestion is) by the contents entry they
 * fall in, each entry's in reading order. Places in files the document does not read are in none.
 */
export function groupByContents<Place extends { relPath: string; at: number }>(
  entries: readonly ContentsEntry[],
  places: readonly Place[],
): Place[][] {
  const stretches = entries.flatMap((entry, index) =>
    entry.covers.map((cover, order) => ({ ...cover, index, order })),
  );
  stretches.sort((a, b) => b.from - a.from);
  const found = entries.map((): Array<{ place: Place; order: number }> => []);
  for (const place of places) {
    const stretch = stretches.find((s) => s.relPath === place.relPath && s.from <= place.at);
    if (stretch) found[stretch.index]!.push({ place, order: stretch.order });
  }
  return found.map((inEntry) =>
    inEntry.sort((a, b) => a.order - b.order || a.place.at - b.place.at).map(({ place }) => place),
  );
}
