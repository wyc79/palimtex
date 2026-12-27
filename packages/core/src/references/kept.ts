/**
 * What is kept on this computer about references' PDFs, in PalimTeX's own folder there and never
 * in the paper's (a co-author has other folders): the shared folders, what was read in each PDF,
 * each paper's answers, and which PDF a person said is a reference's.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withLockFile } from '../events/index.js';
import { readProjectConfig } from '../project/index.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { sha256 } from '../util/hash.js';
import { fileAboutFolder, machineDataDir, realFolder } from '../util/this-computer.js';
import type { ReferenceList } from './states.js';

/** Raised when what a person said or chose changes its form: it is asked for again. */
const SAID_VERSION = 1;
/** Raised when what is read of PDFs, or how references are matched, changes: it is read again. */
const READ_VERSION = 8;

const keptDir = (...parts: string[]) => path.join(machineDataDir(), 'references', ...parts);
const settingsFile = () => keptDir('settings.json');

const factsFile = (folder: string) =>
  fileAboutFolder(folder, path.join('references', 'pdfs'), '.json');
const answersFile = (projectRoot: string) =>
  fileAboutFolder(projectRoot, path.join('references', 'papers'), '.json');

/** By the project's number, so that an answer holds when the paper's folder is moved. */
function confirmedFile(projectRoot: string): string {
  let projectId: string | undefined;
  try {
    projectId = readProjectConfig(projectRoot)?.projectId;
  } catch {
    // Settings that cannot be read give no number.
  }
  const about = sha256(projectId ?? realFolder(projectRoot)).slice(0, 24);
  return keptDir('confirmed', `${about}.json`);
}

/** What a file here holds; undefined when there is none, or one of another form. */
function readKept<T>(file: string, version = SAID_VERSION): T | undefined {
  try {
    const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: number; kept?: T };
    return kept.version === version ? kept.kept : undefined;
  } catch {
    return undefined;
  }
}

function writeKept(file: string, kept: unknown, version = SAID_VERSION): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, `${JSON.stringify({ version, kept })}\n`);
}

/** The same for what is kept to save time: an agent's sandbox may not let anything be kept. */
function keepRead(file: string, kept: unknown): boolean {
  try {
    writeKept(file, kept, READ_VERSION);
    return true;
  } catch {
    return false;
  }
}

function locked<T>(fn: () => T): T {
  return withLockFile(keptDir('references.lock'), fn, {
    timeoutMs: 10_000,
    what: 'this computer’s list of references’ PDFs',
  });
}

// ---------------------------------------------------------------------------------------------
// The shared folders.

/** The folders used for every paper on this computer, in the order they are looked in. */
export function sharedReferenceFolders(): string[] {
  const folders = readKept<{ sharedFolders?: unknown }>(settingsFile())?.sharedFolders;
  return Array.isArray(folders)
    ? folders.filter((folder): folder is string => typeof folder === 'string')
    : [];
}

/** Sets them, as given but each once; what was read in one no longer used is forgotten. */
export function setSharedReferenceFolders(folders: readonly string[]): string[] {
  return locked(() => {
    const before = sharedReferenceFolders();
    const next = [
      ...new Set(folders.filter((f) => path.isAbsolute(f)).map((f) => path.resolve(f))),
    ];
    writeKept(settingsFile(), { sharedFolders: next });
    for (const folder of before) {
      if (!next.includes(folder)) fs.rmSync(factsFile(folder), { force: true });
    }
    return next;
  });
}

// ---------------------------------------------------------------------------------------------
// What was read in each PDF.

/** What matching needs of one PDF, read once for as long as its size and time stay the same. */
export interface PdfFacts {
  size: number;
  mtimeMs: number;
  /** Whether any page has text. */
  readable: boolean;
  pages: number;
  /** The numbers it gives as its own, `doi:…` and `arxiv:…`: in its description, or arXiv's stamp. */
  own: string[];
  /** Those on its first page, each as it may read (a line's end can cut one). */
  named: string[][];
  /** The start of its first page with text: each line's words, as compared. */
  start: string[];
  /** The years on that page. */
  years: string[];
  /** The year it says it was made in. */
  made?: string;
  /** All of that page's text, as a hash: copies of one paper have the same. */
  text: string;
  /** Why it could not be read. */
  problem?: 'damaged' | 'locked' | 'not-here';
}

export const keptFacts = (folder: string): Record<string, PdfFacts> =>
  readKept<Record<string, PdfFacts>>(factsFile(folder), READ_VERSION) ?? {};

/** False when nothing can be kept here. */
export const keepFacts = (folder: string, facts: Record<string, PdfFacts>): boolean =>
  keepRead(factsFile(folder), facts);

// ---------------------------------------------------------------------------------------------
// Each paper's answers.

/** A paper's answers, and what they were made from. */
export interface KeptAnswers {
  /** The `.bib` files' contents, and what the person had said of their references. */
  bib: string;
  /** What the places held. */
  places: string;
  /** Each reference's PDF as it was then (`PlacePdf.stamp`), by the reference's key. */
  stamps: Record<string, string>;
  list: ReferenceList;
}

export const keptAnswers = (projectRoot: string): KeptAnswers | undefined =>
  readKept<KeptAnswers>(answersFile(projectRoot), READ_VERSION);

export const keepAnswers = (projectRoot: string, answers: KeptAnswers): boolean =>
  keepRead(answersFile(projectRoot), answers);

/** What a PDF holds, by which it is known again. */
export interface PdfContent {
  size: number;
  sha256: string;
  /** Its first page's words and how many pages it has: the same in every copy, also with notes in it. */
  words?: string;
}

/** What a person said of a reference nobody was sure of. */
export interface Confirmed {
  /** This is its PDF: said of what it holds; `path` is where it was, in the paper's folder from there. */
  pdf?: PdfContent & { path: string };
  /** These are not: each by its {@link PdfContent.words}, or by its path when it has none. */
  not?: string[];
}

export const confirmedPdfs = (projectRoot: string): Record<string, Confirmed> =>
  readKept<Record<string, Confirmed>>(confirmedFile(projectRoot)) ?? {};

export function keepConfirmed(
  projectRoot: string,
  key: string,
  said: (earlier: Confirmed) => Confirmed,
): void {
  locked(() => {
    const all = confirmedPdfs(projectRoot);
    writeKept(confirmedFile(projectRoot), { ...all, [key]: said(all[key] ?? {}) });
  });
}
