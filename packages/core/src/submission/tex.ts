import * as fs from 'node:fs';
import * as path from 'node:path';
import { findIncludeGraphics } from '../latex/commands.js';
import {
  type BibliographyCommand,
  type TexInclude,
  findBibliographyCommands,
  findTexIncludes,
  resolveTexGraphPath,
} from '../project/index.js';
import { blankCommentsInText } from '../project/strip-comments.js';
import { BYTE_ORDER_MARK } from '../util/byte-order-mark.js';
import { isContained, toPosix } from '../util/paths.js';

/**
 * How a copy's files are held while it is put together: as UTF-8 text, or, for a paper that is not
 * all UTF-8, one character per byte (`latin1`), so that every byte comes out as it went in.
 */
export type CopyLetters = 'utf8' | 'latin1';

/** A file name as the paper writes it, from text held in `letters`. */
export function nameFrom(letters: CopyLetters, text: string): string {
  return letters === 'utf8' ? text : Buffer.from(text, 'latin1').toString('utf8');
}

/** Words of our own (a new file name) in `letters`, to put into such text. */
export function wordsIn(letters: CopyLetters, words: string): string {
  return letters === 'utf8' ? words : Buffer.from(words, 'utf8').toString('latin1');
}

export interface TexTreeOptions {
  /** Default: `utf8`. The files returned, and what the callbacks take and give, are held so too. */
  letters?: CopyLetters;
  /** Put every included file into the root file; otherwise each file stays where it is. */
  singleTex: boolean;
  /** An `\includegraphics` target, in document order: the new target, or undefined to keep it. */
  figure?: (target: string, file: string) => string | undefined;
  /** A bibliography command: what replaces it (its last line break dropped), or undefined to keep it. */
  bibliography?: (
    command: BibliographyCommand & { raw: string; file: string },
  ) => string | undefined;
}

export interface TexTree {
  /** The files to write, relative to the folder, the root file first. */
  files: Map<string, string>;
  /** Files put into the file that includes them, in document order. */
  inlined: string[];
  /** Included files that do not exist (their commands are kept). */
  missing: string[];
  notes: string[];
}

const ENDINPUT_RE = /\\endinput(?![A-Za-z@])/;
const DOCUMENT_BODY_RE = /\\begin\s*\{document\}([\s\S]*?)\\end\s*\{document\}/;

/**
 * What TeX reads of an included file: up to `\endinput` (the rest of its line still counts), and
 * of a `\subfile` with its own preamble only the document body.
 */
function readableBody(command: TexInclude['command'], text: string): string {
  let body = text;
  const end = ENDINPUT_RE.exec(blankCommentsInText(body));
  if (end) {
    const lineEnd = body.indexOf('\n', end.index);
    const rest = body.slice(end.index + end[0].length, lineEnd < 0 ? body.length : lineEnd);
    body = body.slice(0, end.index) + (rest.trim() ? rest : '');
  }
  if (command === 'subfile') {
    const document = DOCUMENT_BODY_RE.exec(blankCommentsInText(body));
    if (document) {
      const start = document.index + document[0].indexOf('}') + 1;
      body = body.slice(start, start + document[1]!.length);
    }
  }
  return body;
}

/**
 * The text that replaces an include command. The file's last line break is dropped: TeX ends the
 * file's last line with a space, not an empty line, so the line break after the command is enough.
 * `\include` starts and ends a page.
 */
function inlineForm(command: TexInclude['command'], body: string): string {
  const text = body.replace(/\r?\n$/, '');
  return command === 'include' ? `\\clearpage\n${text}\n\\clearpage` : text;
}

function applyEdits(
  text: string,
  edits: Array<{ from: number; to: number; text: string }>,
): string {
  let out = text;
  for (const edit of [...edits].sort((a, b) => b.from - a.from)) {
    out = out.slice(0, edit.from) + edit.text + out.slice(edit.to);
  }
  return out;
}

/**
 * A document's `.tex` files as a submission copy writes them, read from `dir`: with one `.tex`,
 * each `\input`, `\include`, `\subfile` and `\import` replaced by what TeX reads of the file
 * (found as the include graph finds it); otherwise each file kept at its path. Figures and
 * bibliography commands are offered to the caller in document order, so figures are numbered by
 * first use. Commented-out commands are never touched; a missing file or an include cycle keeps
 * its command.
 */
export function transformTexTree(dir: string, rootTex: string, opts: TexTreeOptions): TexTree {
  const absDir = path.resolve(dir);
  const rootRel = toPosix(path.normalize(rootTex));
  const rootDirRel = path.posix.dirname(rootRel);
  const tree: TexTree = { files: new Map(), inlined: [], missing: [], notes: [] };
  const stack: string[] = [];
  const letters = opts.letters ?? 'utf8';
  // A byte-order mark belongs at the start of a file: not in the middle of the one .tex.
  const mark = wordsIn(letters, BYTE_ORDER_MARK);
  const withoutFileMark = (text: string) =>
    text.startsWith(mark) ? text.slice(mark.length) : text;

  const read = (rel: string): string | undefined => {
    const abs = path.resolve(absDir, rel);
    if (!isContained(absDir, abs)) return undefined;
    try {
      return fs.statSync(abs).isFile() ? fs.readFileSync(abs, letters) : undefined;
    } catch {
      return undefined;
    }
  };

  const transform = (rel: string, text: string): string => {
    stack.push(rel);
    type Event =
      | { at: number; include: TexInclude }
      | { at: number; figure: ReturnType<typeof findIncludeGraphics>[number] }
      | { at: number; bib: BibliographyCommand };
    const events: Event[] = [
      ...findTexIncludes(text).map((include) => ({ at: include.from, include })),
      ...findIncludeGraphics(text).map((figure) => ({ at: figure.from, figure })),
      ...findBibliographyCommands(text).map((bib) => ({ at: bib.from, bib })),
    ].sort((a, b) => a.at - b.at);
    const edits: Array<{ from: number; to: number; text: string }> = [];
    for (const event of events) {
      if ('figure' in event) {
        const target = opts.figure?.(event.figure.path, rel);
        if (target !== undefined) {
          edits.push({ from: event.figure.pathFrom, to: event.figure.pathTo, text: target });
        }
        continue;
      }
      if ('bib' in event) {
        const replacement = opts.bibliography?.({
          ...event.bib,
          raw: text.slice(event.bib.from, event.bib.to),
          file: rel,
        });
        if (replacement !== undefined) {
          // Like a file put in place of the command (`\bibliography` reads the .bbl that way).
          const text = replacement.replace(/\r?\n$/, '');
          edits.push({ from: event.bib.from, to: event.bib.to, text });
        }
        continue;
      }
      const { include } = event;
      const child = resolveTexGraphPath(absDir, rootDirRel, rel, nameFrom(letters, include.target));
      if (stack.includes(child)) {
        const chain = [...stack.slice(stack.indexOf(child)), child].join(' → ');
        tree.notes.push(`${child} includes itself (${chain}); that command was kept.`);
        continue;
      }
      const childText = read(child);
      if (childText === undefined) {
        if (!tree.missing.includes(child)) tree.missing.push(child);
        continue;
      }
      if (opts.singleTex) {
        tree.inlined.push(child);
        const body = transform(child, readableBody(include.command, withoutFileMark(childText)));
        edits.push({ from: include.from, to: include.to, text: inlineForm(include.command, body) });
      } else {
        const body = transform(child, childText);
        if (!tree.files.has(child)) tree.files.set(child, body);
      }
    }
    stack.pop();
    return applyEdits(text, edits);
  };

  const rootText = read(rootRel);
  if (rootText === undefined) throw new Error(`Cannot read ${rootRel} in ${absDir}`);
  tree.files.set(rootRel, '');
  tree.files.set(rootRel, transform(rootRel, rootText));
  return tree;
}
