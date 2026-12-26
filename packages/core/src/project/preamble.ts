import * as path from 'node:path';
import { toPosix } from '../util/paths.js';
import { findTexIncludes, resolveTexGraphPath } from './index.js';

export const PACKAGE_RE =
  /\\(?:usepackage|RequirePackage)\s*(?:\[(?<options>[^\]]*)\]\s*)?\{(?<names>[^}]*)\}/g;
export const DOCUMENT_CLASS_RE = /\\documentclass\s*(?:\[[^\]]*\]\s*)?\{(?<names>[^}]*)\}/g;
const BEGIN_DOCUMENT_RE = /\\begin\s*\{document\}/;

/** The names a load command (`PACKAGE_RE`, `DOCUMENT_CLASS_RE`) gives. */
export const namesIn = (match: RegExpMatchArray): string[] =>
  match
    .groups!.names!.split(',')
    .map((name) => name.trim())
    .filter(Boolean);

/** One package a document loads: the command, and where it is. */
export interface PackageLoad {
  name: string;
  options?: string;
  command: string;
  /** Relative to the compile folder. */
  file: string;
  line: number;
}

/**
 * The packages the document loads before `\begin{document}`, in the order TeX reads them: the root
 * file's preamble, followed through `\input` (braced or not, `.tex` implied), `\include`,
 * `\subfile`, `\import` and `\subimport`, and into local `.sty` and `.cls` files of the compile
 * folder; each file once (cycles end there). `live` blanks what of a file does not count.
 */
export function preambleLoads(
  compileDir: string,
  rootTex: string,
  read: (absPath: string) => string | undefined,
  live: (text: string) => string,
): PackageLoad[] {
  const visited = new Set<string>();
  const loads: PackageLoad[] = [];
  /** Returns true once `\begin{document}` is reached. */
  const visit = (relFile: string, wholeFile: boolean): boolean => {
    const rel = toPosix(path.posix.normalize(relFile));
    if (visited.has(rel) || rel.startsWith('../')) return false;
    visited.add(rel);
    const raw = read(path.join(compileDir, ...rel.split('/')));
    if (raw === undefined) return false;
    const text = live(raw);
    const begin = wholeFile ? -1 : text.search(BEGIN_DOCUMENT_RE);
    const end = begin < 0 ? text.length : begin;
    const lineAt = (offset: number) => text.slice(0, offset).split('\n').length;
    const steps: Array<{ at: number; run: () => boolean }> = [];
    for (const match of text.slice(0, end).matchAll(PACKAGE_RE)) {
      const { options } = match.groups!;
      for (const name of namesIn(match)) {
        steps.push({
          at: match.index,
          run: () => {
            const load = { name, command: match[0], file: rel, line: lineAt(match.index) };
            loads.push(options === undefined ? load : { ...load, options });
            return visit(`${name}.sty`, true);
          },
        });
      }
    }
    for (const match of text.slice(0, end).matchAll(DOCUMENT_CLASS_RE)) {
      const cls = match.groups!.names!.trim();
      if (cls) steps.push({ at: match.index, run: () => visit(`${cls}.cls`, true) });
    }
    for (const include of findTexIncludes(raw)) {
      if (include.from >= end || text.slice(include.from, include.to).trim() === '') continue;
      steps.push({
        at: include.from,
        run: () => visit(resolveTexGraphPath(compileDir, '.', rel, include.target), wholeFile),
      });
    }
    steps.sort((a, b) => a.at - b.at);
    for (const step of steps) {
      if (step.run()) return true;
    }
    return begin >= 0;
  };
  visit(rootTex, false);
  return loads;
}
