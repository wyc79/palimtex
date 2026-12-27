/** Whether a cited reference has a PDF to read, in the words a person sees. Browser-safe. */

/** Each entry of a `.bib` file is in one of these, on this computer. */
export const REFERENCE_STATES = {
  paper_folder: "In this paper's folder",
  shared_folder: 'In the shared folder',
  /** Not given yet: a library reached over MCP would be the third place. */
  reference_manager: 'In the reference manager',
  not_sure: 'Not sure',
  no_pdf: 'No PDF found',
  no_text: 'PDF without readable text',
} as const;

export type ReferenceState = keyof typeof REFERENCE_STATES;

/** What is said of a reference while its folders are still being read for the first time. */
export const STILL_LOOKING = 'Still looking';

/** One PDF as it is shown and named: in the paper's folder by its path there, else in full. */
export interface ReferencePdfName {
  path: string;
  /** Without its folders. */
  name: string;
}

/**
 * What of a PDF agrees with a reference's entry. All three make it sure when the entry gives no
 * DOI or arXiv number and no other PDF agrees as well.
 */
export interface ReferenceSigns {
  /** On lines of its own on the first page. */
  title: boolean;
  /** The first author's surname, on the first page or in the file's name. */
  author: boolean;
  /** On the first page, in the file's name, or in the PDF's own date. */
  year: boolean;
  /** Which agree and which do not, for the person who is asked. */
  inWords: string;
}

/** What else a reference's PDF is found by: ways in which the person names it themselves. */
export const FOUND_BY = {
  file: 'The .bib file names this PDF',
  number: 'The DOI or arXiv number agrees',
  key: 'The PDF is named after the citation key',
  person: 'You said it is this PDF',
} as const;

export type FoundBy = keyof typeof FOUND_BY;

/** Whether a person can say that a reference's PDF is not the paper: not where they name it so. */
export const canBeRefused = ({ signs, foundBy, onlyNamed }: ReferenceRow): boolean =>
  signs !== undefined || foundBy === 'person' || onlyNamed === true;

/** A PDF that may be a reference's, and what speaks for it. */
export interface PossibleReferencePdf extends ReferencePdfName {
  signs: ReferenceSigns;
}

/** One reference of the paper, and whether it has a PDF. */
export interface ReferenceRow {
  key: string;
  title: string;
  /** "Rivers & Holm", as far as the entry says. */
  authors: string;
  year: string;
  bibFile: string;
  /** Missing while the folders are still being read. */
  state?: ReferenceState;
  /** The state in the words a person sees. */
  inWords: string;
  /** Its PDF, also one without readable text. */
  pdf?: ReferencePdfName;
  /** What its PDF was found by: its title, first author and year, or else... */
  signs?: ReferenceSigns;
  /** ...one of these. */
  foundBy?: FoundBy;
  /**
   * By a number that one of the two only names: the PDF's first page, under the title, or the
   * entry in its `url` alone.
   */
  onlyNamed?: true;
  /** The PDFs the person said are not it, of those that would be shown otherwise. */
  refused?: ReferencePdfName[];
  /** Not sure: the PDFs it may be. */
  possible?: PossibleReferencePdf[];
  /** Why its PDF has no readable text, when it is not a scan. */
  problem?: string;
}

/** A folder PDFs were looked for in. */
export interface ReferenceFolder {
  kind: 'paper_folder' | 'shared_folder';
  path: string;
  pdfs: number;
  /** Why it was not looked in, or not all of it. */
  problem?: string;
}

export interface ReferenceList {
  references: ReferenceRow[];
  /** How many are in each state, by its words. */
  counts: Record<string, number>;
  folders: ReferenceFolder[];
  /** False while PDFs are left to read: asking again goes on from here. */
  finished: boolean;
  /** Not finished: how many PDFs were read of all. */
  read?: { pdfs: number; of: number };
  /** ISO 8601. */
  lookedAt: string;
}
