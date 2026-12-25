/**
 * The paper's own files while a command runs that the person allowed (KF D81): a copy of each is
 * kept, so that what the command did to them can be put back and offered as a suggestion instead.
 * All at once and not in steps: a window that closes has no time left for more.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { documentTexts, fromProjectRel, readCurrentState, readPaperText } from '@palimtex/core';
import { isPicture } from '../shared/open-with.js';
import { fileKind } from '../shared/project-files.js';
import type { PaperDto } from '../shared/protocol.js';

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
  /^\\(?:text\w*|emph|url|path|href|nolinkurl|verb|file\w*|code|label|ref|cite\w*)$/;
const NAMED_FILE_RE =
  /(\\[A-Za-z@]+)?\*?\s*(?:\[[^\]]*\]\s*)*\{\s*([^{}\s,\\]+\.[A-Za-z0-9]{1,8})\s*\}/g;

/**
 * What the paper's documents read of the project's files, whatever its ending: what they put in
 * (`\input{plot.tikz}`) and their own packages, what a command names in braces of its own
 * (`table {data.csv}`, `\verbatiminput{log.txt}`), and what their last builds recorded.
 */
export function readByPaper(root: string, files: readonly string[]): Set<string> {
  const there = new Set(files);
  const read = new Set<string>();
  const add = (file: string) => there.has(file) && read.add(file);
  try {
    for (const { rootTex, texts, styles } of documentTexts(root)) {
      const folder = path.posix.dirname(rootTex);
      for (const file of [...texts, ...styles]) {
        add(file);
        for (const [, command, name] of readPaperText(fromProjectRel(root, file)).matchAll(
          NAMED_FILE_RE,
        )) {
          if (command && SHOWS_ONLY.test(command)) continue;
          for (const from of [folder, path.posix.dirname(file)]) {
            add(path.posix.normalize(path.posix.join(from, name!)));
          }
        }
      }
    }
    const { pdfBuilds, pdfBuildStreams } = readCurrentState(root);
    for (const { latestBuildId } of pdfBuildStreams.values()) {
      const build = pdfBuilds.get(latestBuildId);
      for (const { logicalPath } of build?.sourceInputs ?? []) {
        add(path.posix.normalize(path.posix.join(build?.compileRootRelPath ?? '.', logicalPath)));
      }
    }
  } catch {
    // No document to look at, or none that can be read: what its files' endings say has to do.
  }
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
