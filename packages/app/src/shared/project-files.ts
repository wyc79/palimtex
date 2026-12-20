/**
 * What a file of the opened folder is to the paper (KF D80). The folder can be a whole
 * repository, with scripts and any amount of data beside the paper: lists and searches take the
 * paper first, then the scripts, then the data.
 */
export type FileKind = 'paper' | 'script' | 'data';

const KINDS: readonly [FileKind, RegExp][] = [
  ['paper', /\.(tex|bib|sty|cls|bst|bbx|cbx|md|markdown)$/i],
  ['script', /\.(py|ipynb|r|rmd|qmd|jl|m|do|sql|sh)$/i],
  ['data', /\.(txt|csv|tsv|json|ya?ml)$/i],
];

/** Undefined for what is no text to read: pictures, PDFs, archives. */
export function fileKind(file: string): FileKind | undefined {
  return KINDS.find(([, names]) => names.test(file))?.[0];
}

/** The paper's files, then scripts, then data, each by name; the rest left out. */
export function textFilesInOrder(files: readonly string[]): string[] {
  return KINDS.flatMap(([kind]) =>
    files.filter((file) => fileKind(file) === kind).sort((a, b) => a.localeCompare(b)),
  );
}
