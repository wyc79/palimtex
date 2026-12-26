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
import { machineDataDir } from '../util/this-computer.js';
import type { ReferenceList } from './states.js';

/** Raised when what is kept changes its form, so that older files are made again. */
const VERSION = 1;

const keptDir = (...parts: string[]) => path.join(machineDataDir(), 'references', ...parts);
const settingsFile = () => keptDir('settings.json');

/** A file's or folder's own path, whatever links lead to it. */
export function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

const numberOf = (text: string) => sha256(text).slice(0, 24);
const factsFile = (folder: string) => keptDir('pdfs', `${numberOf(realPath(folder))}.json`);
const answersFile = (projectRoot: string) =>
  keptDir('papers', `${numberOf(realPath(projectRoot))}.json`);

/** By the project's number, so that an answer holds when the paper's folder is moved. */
function confirmedFile(projectRoot: string): string {
  let projectId: string | undefined;
  try {
    projectId = readProjectConfig(projectRoot)?.projectId;
  } catch {
    // Settings that cannot be read give no number.
  }
  return keptDir('confirmed', `${numberOf(projectId ?? realPath(projectRoot))}.json`);
}

/** What a file here holds; undefined when there is none, or one of another form. */
function readKept<T>(file: string): T | undefined {
  try {
    const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: number; kept?: T };
    return kept.version === VERSION ? kept.kept : undefined;
  } catch {
    return undefined;
  }
}

function writeKept(file: string, kept: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, `${JSON.stringify({ version: VERSION, kept })}\n`);
}

/** The same where it is only to save time: an agent's sandbox may not let anything be kept. */
function tryWriteKept(file: string, kept: unknown): boolean {
  try {
    writeKept(file, kept);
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
  /** The numbers it gives as its own, `doi:…` and `arxiv:…`: in its description, or arXiv's stamp. */
  own: string[];
  /** Those on its first page, each as it may read (a line's end can cut one). */
  named: string[][];
  /** The start of its first page with text: each line's letters and digits. */
  start: string[];
  /** Why it could not be read. */
  problem?: 'damaged' | 'locked' | 'not-here' | 'no-reader';
}

export const keptFacts = (folder: string): Record<string, PdfFacts> =>
  readKept<Record<string, PdfFacts>>(factsFile(folder)) ?? {};

/** False when nothing can be kept here. */
export const keepFacts = (folder: string, facts: Record<string, PdfFacts>): boolean =>
  tryWriteKept(factsFile(folder), facts);

// ---------------------------------------------------------------------------------------------
// Each paper's answers.

/** A paper's answers, and what they were made from. */
export interface KeptAnswers {
  /** The `.bib` files' contents. */
  bib: string;
  /** What the places held, and what the person had confirmed. */
  places: string;
  list: ReferenceList;
}

export const keptAnswers = (projectRoot: string): KeptAnswers | undefined =>
  readKept<KeptAnswers>(answersFile(projectRoot));

export const keepAnswers = (projectRoot: string, answers: KeptAnswers): boolean =>
  tryWriteKept(answersFile(projectRoot), answers);

/** What a person said of a reference nobody was sure of. */
export interface Confirmed {
  /** This is its PDF: in the paper's folder by its path there, else in full. */
  pdf?: { path: string; size: number; sha256: string };
  /** These are not. */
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
