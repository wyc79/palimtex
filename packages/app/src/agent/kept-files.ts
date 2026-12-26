/**
 * The paper's own files while a command runs that the person allowed (KF D81): a copy of each is
 * kept, so that what the command did to them can be put back and offered as a suggestion instead.
 * All at once and not in steps: a window that closes has no time left for more.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  documentTexts,
  fromProjectRel,
  readCurrentState,
  readPaperText,
  stripCommentsFromText,
} from '@palimtex/core';
import { isPicture } from '../shared/open-with.js';
import { fileKind } from '../shared/project-files.js';
import type { PaperDto } from '../shared/protocol.js';
import { ToolProblem } from './tool-parts.js';

const { COPYFILE_FICLONE } = fs.constants;

export const isFigure = (file: string) => isPicture(file) || /\.(pdf|eps)$/i.test(file);

const nameOf = (file: string): string =>
  path.posix.basename(file, path.posix.extname(file)).toLowerCase();

const shownPictures = (paper: PaperDto): Set<string> =>
  new Set(paper.documents.flatMap(({ figures }) => figures.flatMap(({ image }) => image ?? [])));

/**
 * Of the project's files, the paper's: its LaTeX, bibliographies and notes wherever they are, the
 * pictures it shows, and those beside them, and what else it reads, whatever its ending (`read`).
 * Not its documents' own PDFs, which are made anew; nor another format of a picture it shows, which
 * the next step may make that picture from (KF D103).
 */
export function paperFiles(
  paper: PaperDto,
  files: readonly string[],
  read: ReadonlySet<string> = new Set(),
): string[] {
  const shown = shownPictures(paper);
  const folders = new Set([...shown].map((file) => path.posix.dirname(file)));
  folders.delete('.');
  const names = new Set([...shown].map(nameOf));
  const own = new Set(paper.documents.map((document) => document.path.replace(/\.tex$/i, '.pdf')));
  return files.filter(
    (file) =>
      fileKind(file) === 'paper' ||
      shown.has(file) ||
      (read.has(file) && !own.has(file)) ||
      (isFigure(file) &&
        folders.has(path.posix.dirname(file)) &&
        !own.has(file) &&
        !names.has(nameOf(file))),
  );
}

/** Commands that only show a name: `\texttt{table.csv}` does not read the table. */
const SHOWS_ONLY =
  /\\(?:text\w*|emph|url|path|href|nolinkurl|verb|file\w*|code|label|ref|cite\w*)\*?\s*(?:\[[^\]]*\]\s*)*$/;
/** How far before its braces a command is looked for. */
const COMMAND_CHARS = 200;
const IN_BRACES_RE = /\{([^{}]{1,300})\}/g;

/** `\newcommand{\data}{plots}` and the like: a macro without arguments that is plain letters. */
const PLAIN_MACRO_RE =
  /\\(?:(?:(?:re)?newcommand|providecommand|DeclareRobustCommand)\*?\s{0,9}\{?|[gex]?def)\s{0,9}\\([A-Za-z@]+)\s{0,9}\}?\s{0,9}(?:\[0\]\s{0,9})?\{([^{}\\%#~$&]{1,200})\}/g;
/** Of a macro defined again and again, as many of its texts are tried: the first ones. */
const MOST_TEXTS = 4;

/** The texts with each such macro put in: as they are, and once more for each text one has. */
function withMacros(texts: readonly string[]): string[] {
  const macros = new Map<string, Set<string>>();
  let most = 0;
  for (const text of texts) {
    for (const [, name, plain] of stripCommentsFromText(text).matchAll(PLAIN_MACRO_RE)) {
      const known = macros.get(name!) ?? new Set<string>();
      if (known.size < MOST_TEXTS) macros.set(name!, known.add(plain!.trim()));
      most = Math.max(most, known.size);
    }
  }
  const put = (text: string, nth: number): string => {
    const plain = (whole: string, name: string) => {
      const all = [...(macros.get(name) ?? [])];
      return all.length === 0 ? whole : all[Math.min(nth, all.length - 1)]!;
    };
    // `{\data}/table.csv` and `\data{}/table.csv` too, but the braces of `{\table}` are its command's.
    return text
      .replace(/\{\\([A-Za-z@]+)\}(?=[\w./-])/g, plain)
      .replace(/\\([A-Za-z@]+)(?:\{\}|[ \t]?)/g, plain);
  };
  return [
    ...texts,
    ...Array.from({ length: most }, (_, nth) => texts.map((text) => put(text, nth))).flat(),
  ];
}

/** The files a text names in braces of their own, but where a command only shows the name. */
function namedIn(text: string, isThere: (name: string) => boolean): string[] {
  return [...text.matchAll(IN_BRACES_RE)].flatMap((match) =>
    match[1]!
      .split(',')
      .map((name) => name.trim().replace(/^"(.*)"$/, '$1'))
      .filter(
        (name) =>
          /\.[A-Za-z0-9]{1,8}$/.test(name) &&
          isThere(name) &&
          !SHOWS_ONLY.test(text.slice(Math.max(0, match.index - COMMAND_CHARS), match.index)),
      ),
  );
}

/** What `look` finds, or nothing when it fails: what cannot be read does not end the search. */
function orNone<T>(look: () => T[]): T[] {
  try {
    return look();
  } catch {
    return [];
  }
}

/**
 * What the paper's documents read of the project's files, whatever its ending: what they put in
 * (`\input{plot.tikz}`) and their own packages, what a command names in braces of its own
 * (`table {data.csv}`, `\verbatiminput{log.txt}`, `table {\data/table.csv}` where a macro is plain
 * letters), and what their last builds recorded.
 */
export function readByPaper(root: string, files: readonly string[]): Set<string> {
  const there = new Set(files);
  const read = new Set<string>();
  for (const { rootTex, texts, styles } of orNone(() => documentTexts(root))) {
    const folder = path.posix.dirname(rootTex);
    const own = [...texts, ...styles];
    for (const file of own) if (there.has(file)) read.add(file);
    // One it names may not be there, as a bibliography of TeX Live's, or cannot be read.
    const found = own.flatMap((file) =>
      orNone(() => [{ file, text: readPaperText(fromProjectRel(root, file)) }]),
    );
    const all = withMacros(found.map(({ text }) => text));
    for (const [index, text] of all.entries()) {
      const beside = path.posix.dirname(found[index % found.length]!.file);
      const places = (name: string) =>
        [folder, beside]
          .map((from) => path.posix.normalize(path.posix.join(from, name)))
          .filter((file) => there.has(file));
      for (const name of namedIn(text, (it) => places(it).length > 0)) {
        for (const file of places(name)) read.add(file);
      }
    }
  }
  const inputs = orNone(() => {
    const { pdfBuilds, pdfBuildStreams } = readCurrentState(root);
    return [...pdfBuildStreams.values()].flatMap(({ latestBuildId }) => {
      const build = pdfBuilds.get(latestBuildId);
      return (build?.sourceInputs ?? []).map(({ logicalPath }) =>
        path.posix.normalize(path.posix.join(build?.compileRootRelPath ?? '.', logicalPath)),
      );
    });
  });
  for (const file of inputs) if (there.has(file)) read.add(file);
  return read;
}

/** The paper's pictures that still are the old ones though a file of the same name was written. */
export function oldPictures(
  paper: PaperDto,
  written: readonly string[],
  isWritten: (file: string) => boolean,
): string[] {
  const names = new Set(written.map(nameOf));
  return [...shownPictures(paper)].filter((file) => names.has(nameOf(file)) && !isWritten(file));
}

/**
 * Which files were written since: those changed, deleted or put in another's place. Not those a
 * synced folder only marked as sent, which changes their ctime (KF D112).
 */
export function writtenSince(root: string, files: readonly string[]): (file: string) => boolean {
  const asOf = (file: string) => {
    const stat = fs.lstatSync(fromProjectRel(root, file), { throwIfNoEntry: false, bigint: true });
    return stat && `${stat.ino} ${stat.size} ${stat.mtimeNs}`;
  };
  const before = new Map(files.map((file) => [file, asOf(file)]));
  return (file) => asOf(file) !== before.get(file);
}

/** A file of the paper that was not as before. */
export interface ChangedFile {
  file: string;
  before: string;
  /** What was made of it, until `dispose`; undefined when it was deleted. */
  now?: string;
}

interface Kept {
  file: string;
  copy: string;
  stat: fs.Stats;
}

/** Refuse a run while a file of the paper cannot be read: there would be no copy to put back. */
export function assertCanBePutBack(root: string, files: readonly string[]): void {
  const closed = files.filter((file) => {
    const place = fromProjectRel(root, file);
    if (!fs.lstatSync(place, { throwIfNoEntry: false })?.isFile()) return false;
    try {
      fs.accessSync(place, fs.constants.R_OK);
      return false;
    } catch {
      return true;
    }
  });
  if (closed.length === 0) return;
  const [are, them] = closed.length === 1 ? ['is a file', 'it'] : ['are files', 'them'];
  throw new ToolProblem(
    `${closed.join(', ')} ${are} of the paper and cannot be read, so what a command does to ${them} could not be put back. Nothing was run. Make ${them} readable, then run it again.`,
  );
}

export class KeptFiles {
  private readonly folder = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kept-'));
  private readonly kept: Kept[] = [];

  constructor(
    private readonly root: string,
    files: readonly string[],
  ) {
    try {
      for (const file of files) {
        const place = fromProjectRel(root, file);
        const stat = fs.lstatSync(place, { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        const copy = path.join(this.folder, `${this.kept.length}${path.extname(file)}`);
        fs.copyFileSync(place, copy, COPYFILE_FICLONE);
        this.kept.push({ file, copy, stat });
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /** Those there is a copy of: all that were there. */
  get files(): string[] {
    return this.kept.map(({ file }) => file);
  }

  /** Put back every file that changed, but those the person changed themselves meanwhile. */
  putBack(theirs: ReadonlySet<string>): ChangedFile[] {
    const changed: ChangedFile[] = [];
    for (const { file, copy, stat } of this.kept) {
      const place = fromProjectRel(this.root, file);
      const found = fs.lstatSync(place, { throwIfNoEntry: false });
      if (theirs.has(file) || found?.ctimeMs === stat.ctimeMs) continue;
      let now: string | undefined;
      if (found?.isFile()) {
        if (fs.readFileSync(place).equals(fs.readFileSync(copy))) continue;
        now = path.join(this.folder, `now-${path.basename(copy)}`);
        fs.copyFileSync(place, now, COPYFILE_FICLONE);
      }
      // Whole or not at all: the file may be open here or in another app.
      const beside = `${place}.palimtex-${process.pid}`;
      fs.mkdirSync(path.dirname(place), { recursive: true });
      fs.copyFileSync(copy, beside, COPYFILE_FICLONE);
      fs.utimesSync(beside, stat.atimeMs / 1000, stat.mtimeMs / 1000);
      fs.renameSync(beside, place);
      changed.push({ file, before: copy, ...(now ? { now } : {}) });
    }
    return changed;
  }

  dispose(): void {
    fs.rmSync(this.folder, { recursive: true, force: true });
  }
}

/** The same picture drawn again: programs write the time into a PDF, EPS or SVG. */
export function isSamePicture(before: string, now: string): boolean {
  if (!/\.(pdf|eps|svg)$/i.test(before)) return false;
  const [one, other] = [before, now].map((file) =>
    fs
      .readFileSync(file, 'latin1')
      .replace(/\/(CreationDate|ModDate)\s*\([^)]*\)|\/ID\s*\[[^\]]*\]|^%%CreationDate:.*$/gm, '')
      .replace(/<dc:date>[^<]*<\/dc:date>/g, ''),
  );
  return one === other;
}
