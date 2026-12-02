import { scanBibtexBlocks } from '../latex/commands.js';

/** The keys a BibTeX build cites, from its `.aux` files (`\citation{…}`; `*` is `\nocite{*}`). */
export function citedKeysFromAux(auxTexts: readonly string[]): string[] {
  const keys: string[] = [];
  for (const text of auxTexts) {
    for (const match of text.matchAll(/\\citation\{([^}]*)\}/g)) {
      for (const key of match[1]!.split(',').map((item) => item.trim())) {
        if (key && !keys.includes(key)) keys.push(key);
      }
    }
  }
  return keys;
}

/** The keys a biblatex build cites, from its `.bcf` control file. */
export function citedKeysFromBcf(bcf: string): string[] {
  const keys: string[] = [];
  for (const match of bcf.matchAll(/<bcf:citekey\b[^>]*>([^<]+)<\/bcf:citekey>/g)) {
    const key = match[1]!.trim();
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

const CROSSREF_RE = /\b(?:crossref|xdata)\s*=\s*[{"]\s*([^}"]+?)\s*[}"]/gi;

/**
 * One `.bib` text holding only the entries `keys` cite (`*`: every entry), as written, in the
 * order of the files given; with every `@string` and `@preamble` (entries may use them) and the
 * entries cited ones name through `crossref` or `xdata`. Keys match as BibTeX matches them,
 * ignoring case; cited keys in no file are listed as missing.
 */
export function citedBibliography(
  bibs: ReadonlyArray<{ file: string; text: string }>,
  keys: readonly string[],
): { text: string; entries: number; missing: string[] } {
  const blocks = bibs.flatMap(({ text }) =>
    scanBibtexBlocks(text).map((block) => ({ ...block, raw: text.slice(block.from, block.to) })),
  );
  const byKey = new Map<string, (typeof blocks)[number]>();
  for (const block of blocks) {
    if (block.key && !byKey.has(block.key.toLowerCase())) byKey.set(block.key.toLowerCase(), block);
  }
  const everything = keys.includes('*');
  const wanted = new Set<string>();
  const missing: string[] = [];
  const queue = everything ? [...byKey.keys()] : keys.map((key) => key.toLowerCase());
  for (let i = 0; i < queue.length; i++) {
    const key = queue[i]!;
    if (wanted.has(key)) continue;
    const block = byKey.get(key);
    if (!block) {
      const asCited = keys.find((cited) => cited.toLowerCase() === key) ?? key;
      if (!missing.includes(asCited)) missing.push(asCited);
      continue;
    }
    wanted.add(key);
    for (const match of block.inner.matchAll(CROSSREF_RE)) {
      for (const parent of match[1]!.split(',')) queue.push(parent.trim().toLowerCase());
    }
  }
  const kept = blocks.filter((block) =>
    block.key
      ? wanted.has(block.key.toLowerCase()) && byKey.get(block.key.toLowerCase()) === block
      : block.entryType === 'string' || block.entryType === 'preamble',
  );
  return {
    text: kept.map((block) => `${block.raw}\n`).join('\n'),
    entries: kept.filter((block) => block.key).length,
    missing,
  };
}
