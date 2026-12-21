/**
 * What a file of the opened folder is to the paper (KF D80). The folder can be a whole
 * repository, with scripts and any amount of data beside the paper: lists and searches take the
 * paper first, then the scripts, then the data.
 */
export type FileKind = 'paper' | 'script' | 'data';

const KINDS: readonly [FileKind, RegExp][] = [
  ['paper', /\.(tex|bib|sty|cls|bst|bbx|cbx|md|markdown)$/i],
  [
    'script',
    /\.(py|ipynb|r|rmd|qmd|jl|m|do|sas|sps|stan|sql|sh|bash|zsh|bat|ps1|[cm]?[jt]s|[jt]sx|c|cc|cpp|cxx|h|hpp|cu|java|kt|swift|rs|go|rb|pl|lua|f90|f|nf|smk|mk|cmake|gp|gnuplot|css)$/i,
  ],
  ['script', /(^|[\\/])(Makefile|Dockerfile|Snakefile|justfile)$/i],
  ['data', /\.(txt|text|csv|tsv|jsonl?|ya?ml|toml|ini|cfg|conf|rst|org|adoc|xml|html?|log|dat)$/i],
  // No ending at all: a README, a list somebody started (KF D83).
  ['data', /(^|[\\/])[^\\/.]+$/],
];

/** Undefined for what is no text to read: pictures, PDFs, archives. */
export function fileKind(file: string): FileKind | undefined {
  return KINDS.find(([, names]) => names.test(file))?.[0];
}

/** The paper's files, then scripts, then data, each by name; the rest left out. */
export function textFilesInOrder(files: readonly string[]): string[] {
  return (['paper', 'script', 'data'] as const).flatMap((kind) =>
    files.filter((file) => fileKind(file) === kind).sort((a, b) => a.localeCompare(b)),
  );
}
