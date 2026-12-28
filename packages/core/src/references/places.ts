/**
 * Where references' PDFs come from. A place answers two things: which references have a PDF there,
 * and a PDF's text by page. Folders are the places there are; a reference manager's library can be
 * another behind the same interface. No place is ever written to.
 */
import type { BibEntry } from '../latex/commands.js';
import type { FoundBy, ReferenceFolder, ReferenceSigns, ReferenceState } from './states.js';

/** A PDF of a place. */
export interface PlacePdf {
  /** What the place knows it by; a folder's file in full. */
  id: string;
  /** Changes when another PDF, or another version, is put in its place. */
  stamp: string;
  /** The same in every copy of the paper; none when it has no words to go by. */
  words?: string;
  /** Whether any of it can be read as text, and why not when it is not a scan. */
  readable: boolean;
  problem?: string;
}

/** What a place has for one reference. */
export interface PlaceAnswer {
  /** Its PDF, found by a way that leaves no doubt. */
  sure?: PlacePdf & { foundBy: FoundBy; onlyNamed?: true };
  /** Those that agree in title, first author and year: one alone, in all places, is sure as well. */
  agreeing: Array<PlacePdf & { signs: ReferenceSigns }>;
  /** Those the DOI in the entry's `url` finds: one alone is sure when no other agrees. */
  byAddress: PlacePdf[];
  /** PDFs that may be it. */
  possible: Array<PlacePdf & { signs: ReferenceSigns }>;
}

export interface LookOptions {
  /** Read again what could not be read before. */
  again?: boolean;
  /** Asked between PDFs: when true, the look ends unfinished and what was read is kept. */
  timeIsUp?: () => boolean;
  /** What the person said is not an entry's paper, by the entry's key ({@link PlacePdf.words}). */
  refused?: (key: string) => readonly string[];
}

export interface PlaceLook {
  answers: ReadonlyMap<string, PlaceAnswer>;
  /** How many PDFs were read of all it has; fewer when the time was up. */
  read: number;
  of: number;
}

/** A line of a page; how far down it stands and how large its letters are, where the PDF says it. */
export interface PageLine {
  text: string;
  /** In points from the page's top. */
  at?: number;
  /** How far its middle is from the page's, in points: to the right, or less than 0. */
  fromMiddle?: number;
  size?: number;
}

/** A PDF's text by page. */
export interface ReferenceText {
  pageCount: number;
  page(number: number): Promise<string>;
  /** The same text by its lines. */
  lines(number: number): Promise<PageLine[]>;
  close(): Promise<void>;
}

export interface ReferencePlace {
  /** The state of a reference whose PDF is found here. */
  readonly state: Extract<ReferenceState, 'paper_folder' | 'shared_folder' | 'reference_manager'>;
  /** Changes whenever a look could give another answer. */
  stamp(): Promise<string>;
  look(entries: readonly BibEntry[], options: LookOptions): Promise<PlaceLook>;
  /** The {@link PlacePdf.stamp} of the PDF there now; undefined when it is no longer there. */
  stampOf(id: string): string | undefined;
  open(id: string): Promise<ReferenceText>;
  /** What the person is told of the place. */
  describe(): ReferenceFolder;
}
