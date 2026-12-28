/**
 * The PDFs of the references a paper cites: where each one is, or that there is none, and what it
 * says, page by page. The answer for every `.bib` entry is kept on this computer and looked for
 * again when a `.bib` file or a folder changed, or when asked. Nothing is downloaded or looked up
 * online, and no PDF is written, moved or renamed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type EventActor, readState, transact, withHistoryHeld } from '../events/index.js';
import { EXIT_CODES, type ExitCode } from '../index.js';
import type { BibEntry } from '../latex/commands.js';
import { discoverProjectBibliography } from '../latex/index.js';
import { hasProjectConfig } from '../project/index.js';
import { BIB_PDFS_DIR } from '../project/layout.js';
import { listProjectRoots } from '../project/roots.js';
import {
  type CheckedQuote,
  checkedQuoteIn,
  quoteLine,
  typedQuoteIn,
} from '../revisions/checked-quote.js';
import { type Comment, type CreateCommentInput, createComment } from '../revisions/index.js';
import { historyNow } from '../revisions/shown-now.js';
import { listed } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { fromProjectRel, isContained, resolveInsideRoot, toPosix } from '../util/paths.js';
import { realFolder } from '../util/this-computer.js';
import { FolderPlace } from './folder-place.js';
import {
  type Confirmed,
  type KeptAnswers,
  confirmedPdfs,
  keepAnswers,
  keepConfirmed,
  keptAnswers,
  sharedReferenceFolders,
} from './kept.js';
import { PageBreaks } from './page-break.js';
import type { PlaceAnswer, PlaceLook, PlacePdf, ReferenceText } from './places.js';
import { findWords, passagesWith } from './quote.js';
import {
  FOUND_BY,
  REFERENCE_STATES,
  STILL_LOOKING,
  canBeRefused,
  type ReferenceList,
  type ReferencePdfName,
  type ReferenceRow,
  type ReferenceState,
} from './states.js';

export { setSharedReferenceFolders, sharedReferenceFolders } from './kept.js';

export type ReferencePdfErrorCode =
  | 'REFERENCE_NOT_FOUND'
  | 'NO_PDF'
  | 'PDF_NOT_CONFIRMED'
  | 'PDF_WITHOUT_TEXT'
  | 'STILL_LOOKING'
  | 'NOTHING_TO_CONFIRM'
  | 'PDF_CHANGED'
  | 'PAGE_NOT_FOUND'
  | 'QUOTE_NOT_FOUND';

export class ReferencePdfError extends Error {
  readonly exitCode: ExitCode = EXIT_CODES.VALIDATION;
  constructor(
    readonly code: ReferencePdfErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ReferencePdfError';
  }
}

export interface LookForReferencesOptions {
  /** Look again though nothing changed, also at PDFs that could not be read before. */
  again?: boolean;
  /**
   * Asked between PDFs: once true, the look ends unfinished and the next one goes on from there.
   * A shared folder can hold thousands of PDFs to read the first time.
   */
  timeIsUp?: TimeIsUp;
}

export type TimeIsUp = () => boolean;

/**
 * How long a command reads PDFs before it answers with how far it got: `ms` from now, and at least
 * `atLeast` from when it first asks, which is once the folders are listed: that can take long too.
 */
export function timeToRead(ms: number, atLeast: number, now = Date.now): TimeIsUp {
  const end = now() + ms;
  let endAtLeast: number | undefined;
  return () => {
    endAtLeast ??= now() + atLeast;
    return now() >= Math.max(end, endAtLeast);
  };
}

// ---------------------------------------------------------------------------------------------
// Looking.

/** The entries of the `.bib` files the paper's documents read, each key once, and what was said of them. */
function entriesOf(projectRoot: string): {
  entries: BibEntry[];
  confirmed: Record<string, Confirmed>;
  stamp: string;
} {
  let documents: string[] = [];
  try {
    documents = listProjectRoots(projectRoot).map((root) => root.path);
  } catch {
    // A folder without a document can still hold .bib files.
  }
  const found = (documents.length > 0 ? documents : [undefined]).map((document) =>
    discoverProjectBibliography(projectRoot, document),
  );
  const read = found.flatMap(({ entries }) => entries.filter((entry) => entry.registered));
  const all = read.length > 0 ? read : found.flatMap(({ entries }) => entries);
  const byKey = new Map<string, BibEntry>();
  for (const entry of all) if (!byKey.has(entry.key)) byKey.set(entry.key, entry);
  const entries = [...byKey.values()];
  const confirmed = confirmedPdfs(projectRoot);
  return { entries, confirmed, stamp: sha256(JSON.stringify([entries, confirmed])) };
}

/** The folders looked in, in order: the paper's own, then the shared ones. */
const placesOf = (projectRoot: string): FolderPlace[] => [
  ...bibPdfsFolders(projectRoot).map((folder) => new FolderPlace('paper_folder', folder)),
  ...sharedReferenceFolders().map((folder) => new FolderPlace('shared_folder', folder)),
];

/**
 * The paper's own folders of PDFs, as far as they are there: `bib_pdfs/`, then those of PalimTeX
 * folders further down that were merged into this one, which a merge leaves where they are.
 */
export function bibPdfsFolders(projectRoot: string): string[] {
  return ['', ...foldersMerged(projectRoot)].flatMap((folder) => {
    try {
      const inIt = path.posix.join(folder, BIB_PDFS_DIR);
      const own = resolveInsideRoot(projectRoot, inIt, (message) => new Error(message));
      return fs.existsSync(own) ? [own] : [];
    } catch {
      return []; // A link out of the paper's folder can come with somebody else's paper.
    }
  });
}

function foldersMerged(projectRoot: string): string[] {
  if (!hasProjectConfig(projectRoot)) return [];
  try {
    const folders = historyNow(projectRoot).events.flatMap(({ type, payload }) =>
      type === 'project.consolidated' && typeof payload.folder === 'string' ? [payload.folder] : [],
    );
    return [...new Set(folders)].sort();
  } catch {
    return []; // The history cannot be read just now.
  }
}

/** For git: the PDFs stay out of it, this file goes in, so that they do for co-authors too. */
const BIB_PDFS_GITIGNORE = `# PDFs of cited papers: publishers' files, not to be published by accident.
*
!.gitignore
`;

/** The paper's folder for its references' PDFs, made when it is not there. */
export function makeBibPdfsFolder(projectRoot: string): string {
  const folder = resolveInsideRoot(projectRoot, BIB_PDFS_DIR, (message) => new Error(message));
  if (!fs.existsSync(folder)) {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, '.gitignore'), BIB_PDFS_GITIGNORE);
  }
  return folder;
}

/**
 * Every reference of the paper with its state, as kept unless something changed. Reads PDFs, so
 * it is for a program of its own (the CLI), never for one a person is in front of.
 */
export async function lookForReferences(
  projectRoot: string,
  options: LookForReferencesOptions = {},
): Promise<ReferenceList> {
  return (await look(path.resolve(projectRoot), options)).list;
}

/** The list, and each reference's PDF as it was when it was looked at. */
async function look(
  root: string,
  options: LookForReferencesOptions,
): Promise<Pick<KeptAnswers, 'list' | 'stamps'>> {
  const { entries, confirmed, stamp } = entriesOf(root);
  const places = placesOf(root);
  const placesStamp = sha256(
    JSON.stringify(await Promise.all(places.map((place) => place.stamp()))),
  );
  const kept = keptAnswers(root);
  if (!options.again && kept?.bib === stamp && kept.places === placesStamp) return kept;

  const refused = (key: string) => confirmed[key]?.not ?? [];
  const looks: PlaceLook[] = [];
  for (const place of places) looks.push(await place.look(entries, { ...options, refused }));
  const read = looks.reduce((sum, one) => sum + one.read, 0);
  const of = looks.reduce((sum, one) => sum + one.of, 0);
  const finished = read === of;
  const stamps: Record<string, string> = {};
  const references = entries.map((entry) => {
    const answers = looks.map((one) => one.answers.get(entry.key)!);
    const said = confirmed[entry.key] ?? {};
    const [reference, pdf] = row(root, entry, places, answers, said, finished);
    if (pdf) stamps[entry.key] = pdf.stamp;
    return reference;
  });
  const counts: Record<string, number> = {};
  for (const { inWords } of references) counts[inWords] = (counts[inWords] ?? 0) + 1;
  const list: ReferenceList = {
    references,
    counts,
    folders: places.map((place) => {
      const folder = place.describe();
      return { ...folder, path: shownPath(root, folder.path) };
    }),
    finished,
    ...(finished ? {} : { read: { pdfs: read, of } }),
    lookedAt: new Date().toISOString(),
  };
  // An unfinished look leaves the last answer to be shown, but not to be taken for this one.
  if (finished) keepAnswers(root, { bib: stamp, places: placesStamp, stamps, list });
  else if (kept) keepAnswers(root, { ...kept, bib: '' });
  return { list, stamps };
}

/** The answer of the last look, without looking at any folder; undefined when there is none. */
export const referencesAsLastSeen = (projectRoot: string): ReferenceList | undefined =>
  keptAnswers(path.resolve(projectRoot))?.list;

/** A reference's PDF, how it was found, and in which place. */
interface Found {
  pdf: PlacePdf;
  how: Pick<ReferenceRow, 'signs' | 'foundBy' | 'onlyNamed'>;
  state: FolderPlace['state'];
}

/** A reference as listed, and its PDF when it has one. */
function row(
  root: string,
  { key, title, shortAuthor, year, bibFile }: BibEntry,
  places: readonly FolderPlace[],
  answers: readonly PlaceAnswer[],
  confirmed: Confirmed,
  finished: boolean,
): [reference: ReferenceRow, pdf?: PlacePdf] {
  const about = { key, title, authors: shortAuthor, year, bibFile };
  const contentOf = ({ id, words }: PlacePdf) => words ?? shownPath(root, id);
  const isRefused = (pdf: PlacePdf) => confirmed.not?.includes(contentOf(pdf)) === true;
  const inState = (
    state: ReferenceState,
    more: Partial<Found['how']> & Pick<ReferenceRow, 'possible' | 'problem'> = {},
    pdf?: PlacePdf,
  ): ReferenceRow => {
    const refused = new Map(
      answers
        .flatMap((answer) => [...answer.agreeing, ...answer.possible])
        .filter((one) => isRefused(one) && !(pdf && contentOf(one) === contentOf(pdf)))
        .map((one) => [contentOf(one), pdfName(root, one.id)]),
    );
    return {
      ...{ ...about, state, inWords: REFERENCE_STATES[state] },
      ...(pdf ? { pdf: pdfName(root, pdf.id) } : {}),
      ...more,
      ...(refused.size > 0 ? { refused: [...refused.values()] } : {}),
    };
  };
  const chosen = confirmed.pdf && confirmedPdf(root, places, confirmed.pdf);
  // A PDF the person names themselves is believed, whatever they said of it before.
  const named = answers.flatMap(({ sure }, index) => {
    if (!sure) return [];
    const { foundBy, onlyNamed, ...pdf } = sure;
    return [
      { pdf, how: { foundBy, ...(onlyNamed && { onlyNamed }) }, state: places[index]!.state },
    ];
  });
  const agreeing = answers
    .flatMap((answer, index) =>
      answer.agreeing.map((pdf) => ({
        pdf,
        how: { signs: pdf.signs },
        state: places[index]!.state,
      })),
    )
    .filter(({ pdf }, index, all) => {
      const isCopy = all.slice(0, index).some((one) => one.pdf.words === pdf.words);
      return !isCopy && !isRefused(pdf);
    });
  // One alone is known to be alone once every PDF was read.
  const guessed = finished && agreeing.length === 1 ? agreeing : [];
  // The DOI of the entry's `url` is asked last: it takes nothing from what was found before it.
  const addressed: Found[] = answers.flatMap(({ byAddress }, index) =>
    byAddress.map((pdf) => ({
      pdf,
      how: { foundBy: 'number', onlyNamed: true },
      state: places[index]!.state,
    })),
  );
  const addressedTo = addressed.filter(({ pdf }) => !isRefused(pdf));
  const papers = new Set(addressedTo.map(({ pdf }) => contentOf(pdf)));
  const isAlone = finished && named.length + agreeing.length === 0 && papers.size === 1;
  const sure: Found[] = chosen
    ? [chosen]
    : [...named, ...guessed, ...(isAlone ? addressedTo.slice(0, 1) : [])];
  const toRead = sure.find(({ pdf }) => pdf.readable);
  if (toRead) {
    const { pdf, state, how } = toRead;
    return [inState(state, how, pdf), pdf];
  }
  if (!finished) return [{ ...about, inWords: STILL_LOOKING }];
  if (sure[0]) {
    const { pdf, how } = sure[0];
    const { problem } = pdf;
    return [inState('no_text', { ...how, ...(problem ? { problem } : {}) }, pdf), pdf];
  }
  // Several that agree are asked about together, wherever they are. Else one place at a time, in
  // order: the next one's are asked about when the person says no.
  const asked = [agreeing.map(({ pdf }) => pdf), ...answers.map((answer) => answer.possible)]
    .map((pdfs) => pdfs.filter((pdf) => !isRefused(pdf)))
    .find((pdfs) => pdfs.length > 0);
  const possible = asked?.map(({ id, signs }) => ({ ...pdfName(root, id), signs }));
  return [possible ? inState('not_sure', { possible }) : inState('no_pdf')];
}

/** The PDF a person said it is, where it was or wherever it was moved to: not another in its place. */
function confirmedPdf(
  root: string,
  places: readonly FolderPlace[],
  { path: shown, ...content }: NonNullable<Confirmed['pdf']>,
): Found | undefined {
  for (const id of [fromShownPath(root, shown), undefined]) {
    for (const place of places) {
      const pdf = place.withContent(content, id);
      if (pdf) return { pdf, how: { foundBy: 'person' }, state: place.state };
    }
  }
  return undefined;
}

/** A path as shown and kept: in the paper's folder from there, else in full. */
function shownPath(root: string, absPath: string): string {
  for (const base of [root, realFolder(root)]) {
    if (isContained(base, absPath)) return toPosix(path.relative(base, absPath));
  }
  return absPath;
}

const fromShownPath = (root: string, shown: string): string =>
  path.isAbsolute(shown) ? shown : fromProjectRel(realFolder(root), shown);

const pdfName = (root: string, id: string): ReferencePdfName => ({
  path: shownPath(root, id),
  name: path.basename(id),
});

// ---------------------------------------------------------------------------------------------
// Confirming.

/**
 * A person's answer about a reference: of one that is not sure, the PDF that is its own (`pdf`,
 * needed when several are possible) or `none` of them; of one that has a PDF, that it is not the
 * paper (`none`); `takeBack`, that what they said is not the paper may be it after all. A No holds
 * against what is worked out from a page, not against a PDF they name themselves.
 */
export async function confirmReference(
  projectRoot: string,
  key: string,
  answer: { pdf?: string; none?: boolean; takeBack?: boolean },
): Promise<ReferenceRow> {
  const root = path.resolve(projectRoot);
  const { reference } = await answerFor(root, key);
  const { pdf: found, foundBy, inWords } = reference;
  if (answer.takeBack) {
    if (!reference.refused) {
      throw new ReferencePdfError(
        'NOTHING_TO_CONFIRM',
        `There is no PDF of ${key} you said no to, so there is nothing to take back.`,
      );
    }
    keepConfirmed(root, key, ({ pdf }) => (pdf ? { pdf } : {}));
    return (await answerFor(root, key)).reference;
  }
  const possible: ReferencePdfName[] =
    reference.possible ?? (answer.none && found && canBeRefused(reference) ? [found] : []);
  if (possible.length === 0) {
    throw new ReferencePdfError(
      'NOTHING_TO_CONFIRM',
      answer.none && found && foundBy
        ? `${found.name} stays the PDF of ${key}: ${uncapitalized(FOUND_BY[foundBy])}. If it is not the paper, change that, or put the right PDF in ${BIB_PDFS_DIR}/, named after the citation key.`
        : `There is nothing to confirm for ${key}: ${inWords}.`,
    );
  }
  const names = listed(possible.map((pdf) => pdf.path));
  if (answer.none) {
    // Of what they hold: a copy is not asked about again, another PDF in the same place is.
    const refused = possible.map(({ path: shown }) => {
      const id = fromShownPath(root, shown);
      return placeOf(root, id)?.wordsOf(id) ?? shown;
    });
    keepConfirmed(root, key, ({ pdf, not = [] }) => ({
      // An earlier Yes stays when it was about another PDF, which is not there now.
      ...(pdf && !found ? { pdf } : {}),
      not: [...new Set([...not, ...refused])],
    }));
  } else {
    const chosen =
      answer.pdf === undefined && possible.length === 1
        ? possible[0]
        : possible.find((pdf) => answer.pdf === pdf.path || answer.pdf === pdf.name);
    if (!chosen) {
      throw new ReferencePdfError(
        'NOTHING_TO_CONFIRM',
        answer.pdf === undefined
          ? `Several PDFs may be ${key}: ${names}. Say which one.`
          : `${answer.pdf} is not one of the PDFs that may be ${key}: ${names}.`,
      );
    }
    const id = fromShownPath(root, chosen.path);
    const place = placeOf(root, id);
    if (!place) throw pdfChanged(key);
    const content = place.contentOf(id);
    keepConfirmed(root, key, () => ({ pdf: { path: chosen.path, ...content } }));
  }
  return (await answerFor(root, key)).reference;
}

const uncapitalized = (text: string) => `${text[0]!.toLowerCase()}${text.slice(1)}`;

// ---------------------------------------------------------------------------------------------
// Reading.

/**
 * A reference's state, and its PDF as it was when that was found out. `isDecided`: something is
 * saved or refused by it, so that its PDF is still the only one that agrees is looked at as well.
 */
async function answerFor(
  root: string,
  key: string,
  { timeIsUp, isDecided = false }: { timeIsUp?: TimeIsUp | undefined; isDecided?: boolean } = {},
): Promise<{ reference: ReferenceRow; stamp?: string }> {
  const isIt = (reference: ReferenceRow) => reference.key === key;
  const kept = keptAnswers(root);
  // As kept while the .bib files are the same and so is its PDF: no folder is looked through.
  const known = kept?.bib === entriesOf(root).stamp ? kept.list.references.find(isIt) : undefined;
  // One that is sure only while it is alone: another may have come.
  const isWhileAlone = known?.signs !== undefined || known?.onlyNamed === true;
  if (known?.pdf && known.state !== 'no_text' && !(isDecided && isWhileAlone)) {
    const id = fromShownPath(root, known.pdf.path);
    const stamp = kept!.stamps[key];
    if (stamp && placeOf(root, id)?.stampOf(id) === stamp) return { reference: known, stamp };
  }
  const { list, stamps } = await look(root, { ...(timeIsUp ? { timeIsUp } : {}) });
  const found = list.references.find(isIt);
  if (!found) {
    throw new ReferencePdfError(
      'REFERENCE_NOT_FOUND',
      `There is no reference ${key} in the .bib files this paper reads.`,
    );
  }
  return { reference: found, ...(stamps[key] ? { stamp: stamps[key] } : {}) };
}

/** The folder a PDF is in, while both are there and the folder is still used. */
const placeOf = (root: string, id: string): FolderPlace | undefined =>
  placesOf(root).find((place) => place.stampOf(id) !== undefined);

const pdfChanged = (key: string) =>
  new ReferencePdfError(
    'PDF_CHANGED',
    `The PDF of ${key} is being changed right now. Try again in a moment.`,
  );

/** How often a PDF may be changed while it is opened, before that is said. */
const MOST_TRIES = 3;

/** Opens a reference's PDF; refused, with what to do instead, in every state without a text. */
async function withText<T>(
  projectRoot: string,
  key: string,
  how: { timeIsUp?: TimeIsUp | undefined; isDecided?: boolean },
  use: (text: ReferenceText, reference: ReferenceRow) => Promise<T>,
): Promise<T> {
  const root = path.resolve(projectRoot);
  for (let tries = 0; tries < MOST_TRIES; tries++) {
    const { reference, stamp } = await answerFor(root, key, how);
    const id = pdfToRead(root, reference);
    const place = placeOf(root, id);
    if (!place) continue;
    const text = await place.open(id);
    try {
      // Only the PDF the state was given for: another can be put in its place at any time.
      if (place.stampOf(id) === stamp) return await use(text, reference);
    } finally {
      await text.close();
    }
  }
  throw pdfChanged(key);
}

/** Where the PDF of a reference is, or why there is none to read. */
function pdfToRead(root: string, { key, state, pdf, possible, problem }: ReferenceRow): string {
  if (state === 'no_pdf') {
    throw new ReferencePdfError(
      'NO_PDF',
      `No PDF found for ${key}. Do not look for the file and do not judge the citation from memory: report it as "not checked, no PDF". The person can put the PDF in ${BIB_PDFS_DIR}/ in the paper's folder.`,
    );
  }
  if (state === 'not_sure') {
    throw new ReferencePdfError(
      'PDF_NOT_CONFIRMED',
      `Not sure which PDF is ${key}: it may be ${listed((possible ?? []).map((one) => one.path))}. The person confirms it once; until then report the citation as not checked.`,
    );
  }
  if (state === 'no_text') {
    throw new ReferencePdfError(
      'PDF_WITHOUT_TEXT',
      `${pdf!.name}, the PDF of ${key}, has no readable text${problem ? `. ${problem}` : ': it is a scan.'} Report the citation as not checked.`,
    );
  }
  if (!pdf) {
    throw new ReferencePdfError(
      'STILL_LOOKING',
      `The folders with PDFs are still being looked through. List the references again until it is finished, then ask for ${key}.`,
    );
  }
  return fromShownPath(root, pdf.path);
}

export interface ReferencePages {
  key: string;
  title: string;
  pdf: ReferencePdfName;
  /** Pages of the PDF; the numbers printed on them can be others. */
  pageCount: number;
  pages: Array<{ page: number; text: string }>;
}

/** Pages read at once: a paper's worth of words, not a book's. */
const MOST_PAGES = 10;
const FIRST_PAGES = 3;

/** A reference's text, by the pages of its PDF, counted from 1. */
export function readReferencePages(
  projectRoot: string,
  key: string,
  { from = 1, to = from + FIRST_PAGES - 1 }: { from?: number; to?: number } = {},
  timeIsUp?: TimeIsUp,
): Promise<ReferencePages> {
  return withText(projectRoot, key, { timeIsUp }, async (text, { title, pdf }) => {
    assertPage(text, key, from);
    const last = Math.min(Math.max(from, to), text.pageCount, from + MOST_PAGES - 1);
    const pages = [];
    for (let page = from; page <= last; page++) {
      pages.push({ page, text: (await text.page(page)).trim() });
    }
    return { key, title, pdf: pdf!, pageCount: text.pageCount, pages };
  });
}

function assertPage(text: ReferenceText, key: string, page: number): void {
  if (Number.isInteger(page) && page >= 1 && page <= text.pageCount) return;
  throw new ReferencePdfError(
    'PAGE_NOT_FOUND',
    `The PDF of ${key} has pages 1 to ${text.pageCount}, counted from its first page, whatever number is printed on them.`,
  );
}

export interface ReferenceMatches {
  key: string;
  title: string;
  pdf: ReferencePdfName;
  pageCount: number;
  /** Where the words are, with some of the text around them. */
  matches: Array<{ page: number; text: string }>;
  /** There are more than are given. */
  more: boolean;
}

const MOST_MATCHES = 30;

/** Every place some words are in a reference's PDF, in any case, also over a line's end. */
export function searchReference(
  projectRoot: string,
  key: string,
  words: string,
  timeIsUp?: TimeIsUp,
): Promise<ReferenceMatches> {
  return withText(projectRoot, key, { timeIsUp }, async (text, { title, pdf }) => {
    const matches: ReferenceMatches['matches'] = [];
    for (let page = 1; page <= text.pageCount && matches.length <= MOST_MATCHES; page++) {
      const found = passagesWith(await text.page(page), words);
      matches.push(...found.map((passage) => ({ page, text: passage })));
    }
    return {
      ...{ key, title, pdf: pdf!, pageCount: text.pageCount },
      matches: matches.slice(0, MOST_MATCHES),
      more: matches.length > MOST_MATCHES,
    };
  });
}

/** What a comment quotes of a reference: its own words, and the page of its PDF they are on. */
export interface CitedQuote {
  key: string;
  /** Of words that run on to the next page, either of the two. */
  page: number;
  words: string;
}

/** The page some words are on, or the two they run over from this page or the one before it. */
async function pagesOf(
  text: ReferenceText,
  words: string,
  page: number,
): Promise<number[] | undefined> {
  if (findWords(await text.page(page), words)) return [page];
  const breaks = new PageBreaks(text);
  for (const first of [page, page - 1]) {
    if (await breaks.have(words, first)) return [first, first + 1];
  }
  return undefined;
}

/** The quote as a comment gives it, once it was found ({@link foundQuote}). */
export const checkCitedQuote = async (
  projectRoot: string,
  quote: CitedQuote,
  timeIsUp?: TimeIsUp,
): Promise<string> => quoteLine(await foundQuote(projectRoot, quote, timeIsUp));

/**
 * The quote once its words were found on that page, or from there on to the next, which names both;
 * refused when they are not there. Line ends, words parted over them, joined letters and the kind
 * of quotation mark or dash may differ, no word may.
 */
function foundQuote(
  projectRoot: string,
  quote: CitedQuote,
  timeIsUp?: TimeIsUp,
): Promise<CheckedQuote> {
  const { key, page } = quote;
  const words = quote.words.replace(/\s+/g, ' ').trim();
  return withText(projectRoot, key, { timeIsUp, isDecided: true }, async (text) => {
    if (!words) {
      throw new ReferencePdfError('QUOTE_NOT_FOUND', `Give the words you quote from ${key}.`);
    }
    assertPage(text, key, page);
    const found = await pagesOf(text, words, page);
    if (found) return { reference: key, pages: found, words };
    const breaks = new PageBreaks(text);
    const elsewhere: number[] = [];
    for (let other = 1; other <= text.pageCount; other++) {
      if (other !== page && findWords(await text.page(other), words)) elsewhere.push(other);
    }
    if (elsewhere.length > 0) {
      throw notThere(
        `these words are on page ${listed(elsewhere.map(String))} of the PDF of ${key}, not on page ${page}. Give that page.`,
      );
    }
    for (let first = 1; first < text.pageCount; first++) {
      if (await breaks.have(words, first)) {
        throw notThere(
          `these words run from page ${first} of the PDF of ${key} on to page ${first + 1}, and are not on page ${page}. Give page ${first}.`,
        );
      }
    }
    let where = 'Of a passage that runs on to the next page, copy the part on one page.';
    const pages = Array.from({ length: text.pageCount }, (_none, index) => index + 1);
    for (const first of new Set([page, page - 1, ...pages])) {
      if (await breaks.areOn(words, first)) {
        where = `They begin on page ${first} and end on page ${first + 1}, and more than a page number stands between, such as a running head, a note, or words that were left out. Quote the part on page ${first} and the part on page ${first + 1} each on its own, with its page: one in each comment.`;
        break;
      }
    }
    throw notThere(
      `these words are not on page ${page} of the PDF of ${key}, nor on another page. Read the page and copy one passage of it word for word, whole words, nothing left out. ${where}`,
    );
  });
}

const notThere = (why: string) =>
  new ReferencePdfError('QUOTE_NOT_FOUND', `The comment was not saved: ${why}`);

/**
 * A comment that gives a cited paper's own words: they are checked first, and nothing is saved
 * when they are not on that page. The words, the reference and the page end the comment, and that
 * they were checked is recorded with it (`Comment.checkedQuote`), which nothing else can say.
 * `input` is asked for once they were checked, as the comment is written: reading a PDF takes a
 * while, and the person writes on, so a place in the text worked out before may be another by then.
 */
export async function createCommentQuoting(
  projectRoot: string,
  actor: EventActor,
  input: () => CreateCommentInput,
  quote: CitedQuote,
  timeIsUp?: TimeIsUp,
): Promise<Comment> {
  const checked = await foundQuote(projectRoot, quote, timeIsUp);
  return withHistoryHeld(projectRoot, actor, () => {
    const comment = input();
    const body = `${comment.body.trimEnd()}\n\n${quoteLine(checked)}`;
    return createComment(projectRoot, actor, { ...comment, body }, checked);
  });
}

/** Comments that end in a quote and have no record that it was checked. */
export const commentsWithTypedQuote = (
  comments: Iterable<Pick<Comment, 'commentId' | 'body' | 'checkedQuote'> & { status: string }>,
): Array<{ commentId: string; quote: CheckedQuote }> =>
  [...comments].flatMap(({ commentId, status, body, checkedQuote }) => {
    const quote = status === 'deleted' || checkedQuote ? undefined : typedQuoteIn(body);
    return quote ? [{ commentId, quote }] : [];
  });

export interface CheckEarlierQuotesOptions {
  timeIsUp?: TimeIsUp;
  /** A finished look just run for this paper, reused without re-walking folders. */
  looked?: ReferenceList;
}

/**
 * A comment saved before its check was recorded looks like one whose quote was typed, and only the
 * PDF tells them apart (KF D186): the words are looked for again, and it is recorded where they are
 * found. Any other stays the text it is, as does one whose PDF is not to be read here.
 */
export async function checkEarlierQuotes(
  projectRoot: string,
  timeIsUpOrOptions: TimeIsUp | CheckEarlierQuotesOptions = () => false,
): Promise<void> {
  const { timeIsUp = () => false, looked } =
    typeof timeIsUpOrOptions === 'function' ? { timeIsUp: timeIsUpOrOptions } : timeIsUpOrOptions;
  const root = path.resolve(projectRoot);
  if (!hasProjectConfig(root)) return;
  const candidates = commentsWithTypedQuote(readState(root).comments.values());
  if (candidates.length === 0 || timeIsUp()) return;

  const kept = looked?.finished ? keptAnswers(root) : undefined;
  const { list, stamps } =
    kept && looked && kept.list.lookedAt === looked.lookedAt
      ? kept
      : await look(root, { timeIsUp });

  const byKey = new Map(list.references.map((reference) => [reference.key, reference]));
  const byReference = new Map<string, Array<{ commentId: string; quote: CheckedQuote }>>();
  for (const candidate of candidates) {
    const reference = byKey.get(candidate.quote.reference);
    if (
      !reference?.pdf ||
      reference.state === 'no_pdf' ||
      reference.state === 'not_sure' ||
      reference.state === 'no_text'
    ) {
      continue;
    }
    const group = byReference.get(candidate.quote.reference);
    if (group) group.push(candidate);
    else byReference.set(candidate.quote.reference, [candidate]);
  }
  if (byReference.size === 0) return;

  const places = placesOf(root);
  const findPlace = (id: string) => places.find((place) => place.stampOf(id) !== undefined);
  const found = new Map<string, CheckedQuote>();
  for (const [reference, group] of byReference) {
    if (timeIsUp()) break;
    const row = byKey.get(reference)!;
    const id = fromShownPath(root, row.pdf!.path);
    const stamp = stamps[reference];
    const place = stamp ? findPlace(id) : undefined;
    if (!place || place.stampOf(id) !== stamp) continue;
    let text: ReferenceText | undefined;
    try {
      text = await place.open(id);
      if (place.stampOf(id) !== stamp) continue;
      for (const { commentId, quote } of group) {
        if (timeIsUp()) break;
        const { pages, words } = quote;
        const there =
          pages[0]! >= 1 && pages[0]! <= text.pageCount
            ? await pagesOf(text, words, pages[0]!)
            : undefined;
        if (there?.join() === pages.join()) found.set(commentId, quote);
      }
    } catch (error) {
      if (!(error instanceof ReferencePdfError)) throw error;
    } finally {
      await text?.close();
    }
  }
  if (found.size === 0) return;
  transact(root, { kind: 'system', name: 'palimtex' }, ({ comments }) =>
    [...found].flatMap(([commentId, quote]) => {
      const { body = '', checkedQuote } = comments.get(commentId) ?? {};
      return !checkedQuote && checkedQuoteIn(quote, body)
        ? [{ type: 'comment.quote_checked' as const, payload: { commentId, checkedQuote: quote } }]
        : [];
    }),
  );
}
