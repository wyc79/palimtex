import { blankCommentsInText } from '../project/strip-comments.js';
import { arxivNumberOf, doiOfAddress } from './identifiers.js';

export interface BibEntry {
  key: string;
  entryType: string;
  title: string;
  author: string;
  shortAuthor: string;
  year: string;
  venue: string;
  doi?: string;
  /** The DOI its `url` leads to, when it has no `doi` field. */
  urlDoi?: string;
  /** Its arXiv number, without a version. */
  arxiv?: string;
  /** Its `file` field as written: where a reference manager says the PDF is. */
  file?: string;
  bibFile: string;
  registered: boolean;
  hasDuplicateKey: boolean;
  duplicateFiles: string[];
}

export interface LabelEntry {
  key: string;
  kind: 'section' | 'figure' | 'table' | 'equation' | 'other';
  title: string;
  relPath: string;
  offset: number;
}

export interface LatexPackageInfo {
  packages: string[];
  citationPackage: 'standard' | 'natbib' | 'biblatex';
  citationStyle: 'numeric' | 'author-year';
}

export interface LatexProjectIndex {
  bibEntries: BibEntry[];
  registeredBibFiles: string[];
  unregisteredBibFiles: string[];
  duplicateKeys: Record<string, string[]>;
  labels: LabelEntry[];
  packages: LatexPackageInfo;
}

export interface ParsedCitationCommand {
  command: string;
  starred: boolean;
  prenote?: string;
  postnote?: string;
  keys: string[];
  raw: string;
}

export interface ParsedReferenceCommand {
  command: string;
  target: string;
  raw: string;
}

const CITE_COMMAND_NAMES = new Set([
  'cite',
  'citep',
  'citet',
  'citeauthor',
  'parencite',
  'textcite',
  'autocite',
  'citeyear',
  'citealp',
  'citealt',
  'footcite',
]);

const TEXTUAL_CITE_COMMANDS = new Set(['citet', 'textcite', 'citeauthor']);
const REF_COMMAND_NAMES = new Set(['ref', 'eqref', 'cref', 'Cref', 'autoref', 'pageref']);

/**
 * The index of the delimiter that closes the one at `openIdx` (`{`/`}`, `[`/`]`, `(`/`)`),
 * skipping backslash-escaped characters; -1 when `openIdx` is not `openCh` or never closes.
 * The one balanced-delimiter scanner for LaTeX and BibTeX text.
 */
export function findBalanced(
  text: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): number {
  if (text[openIdx] !== openCh) return -1;
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

export interface IncludeGraphics {
  /** Offsets of the whole command in the text. */
  from: number;
  to: number;
  /** `\includegraphics*` (the clipping variant). */
  starred: boolean;
  /** The optional argument without brackets (e.g. `width=0.5\linewidth`). */
  options?: string;
  /** The image target, trimmed. */
  path: string;
  /** Offsets of the trimmed target. */
  pathFrom: number;
  pathTo: number;
}

const INCLUDE_GRAPHICS_RE = /\\includegraphics(\*?)\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/g;
const GRAPHICS_PATH_RE = /\\graphicspath\s*\{((?:\s*\{[^}]*\}\s*)+)\}/g;

/**
 * Every uncommented `\includegraphics[*][options]{path}` in `text`, with offsets into `text`.
 * The one `\includegraphics` parser: commented-out commands never count.
 */
export function findIncludeGraphics(text: string): IncludeGraphics[] {
  const found: IncludeGraphics[] = [];
  for (const match of blankCommentsInText(text).matchAll(INCLUDE_GRAPHICS_RE)) {
    const rawPath = match[3]!;
    const pathText = rawPath.trim();
    if (!pathText) continue;
    const to = match.index + match[0].length;
    const pathFrom = to - 1 - rawPath.length + (rawPath.length - rawPath.trimStart().length);
    found.push({
      from: match.index,
      to,
      starred: match[1] === '*',
      ...(match[2] !== undefined ? { options: match[2] } : {}),
      path: pathText,
      pathFrom,
      pathTo: pathFrom + pathText.length,
    });
  }
  return found;
}

/** The folders of every uncommented `\graphicspath{{a/}{b/}}` in `text`, trimmed, as written. */
export function parseGraphicsPaths(text: string): string[] {
  const dirs: string[] = [];
  for (const match of blankCommentsInText(text).matchAll(GRAPHICS_PATH_RE)) {
    for (const dir of match[1]!.matchAll(/\{([^}]*)\}/g)) {
      const trimmed = dir[1]!.trim();
      if (trimmed) dirs.push(trimmed);
    }
  }
  return dirs;
}

/** The index of the first non-whitespace character at or after `pos`. */
export function skipWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && /\s/.test(text[i]!)) {
    i += 1;
  }
  return i;
}

function cleanBibFieldValue(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (
    (collapsed.startsWith('{') && collapsed.endsWith('}')) ||
    (collapsed.startsWith('"') && collapsed.endsWith('"'))
  ) {
    return collapsed.slice(1, -1).replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
  }
  return collapsed.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
}

/** The people an `author` field names, each as written. */
export const peopleIn = (authorField: string): string[] =>
  authorField
    .split(/\s+and\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);

/** A person's surname, as written in an `author` field. */
export function surname(person: string): string {
  const commaIdx = person.indexOf(',');
  if (commaIdx !== -1) {
    return person.slice(0, commaIdx).trim();
  }
  const tokens = person.split(/\s+/).filter(Boolean);
  return tokens[tokens.length - 1] ?? person;
}

/** The first author's surname, as an `author` field has it; '' when it names nobody. */
export function firstSurname(authorField: string): string {
  const [first] = peopleIn(authorField);
  return first ? surname(first) : '';
}

function formatShortAuthorName(authorField: string): string {
  const parts = peopleIn(authorField);
  if (parts.length === 0) return '';

  if (parts.length === 1) {
    return surname(parts[0]!);
  }
  if (parts.length === 2) {
    if (parts[1]!.toLowerCase() === 'others') {
      return `${surname(parts[0]!)} et al.`;
    }
    return `${surname(parts[0]!)} & ${surname(parts[1]!)}`;
  }
  return `${surname(parts[0]!)} et al.`;
}

function readBibAtom(body: string, start: number): { value: string; next: number } {
  let i = skipWs(body, start);
  const parts: string[] = [];

  while (i < body.length) {
    const ch = body[i]!;
    if (ch === '{') {
      const end = findBalanced(body, i, '{', '}');
      if (end === -1) {
        parts.push(body.slice(i + 1));
        i = body.length;
        break;
      }
      parts.push(body.slice(i + 1, end));
      i = skipWs(body, end + 1);
    } else if (ch === '"') {
      let end = i + 1;
      let braceDepth = 0;
      while (end < body.length) {
        const c = body[end]!;
        if (c === '\\') {
          end += 2;
          continue;
        }
        if (c === '{') braceDepth += 1;
        else if (c === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (c === '"' && braceDepth === 0) break;
        end += 1;
      }
      parts.push(body.slice(i + 1, end));
      i = skipWs(body, Math.min(body.length, end + 1));
    } else {
      let end = i;
      while (end < body.length && body[end] !== ',' && body[end] !== '#') {
        end += 1;
      }
      parts.push(body.slice(i, end).trim());
      i = skipWs(body, end);
    }

    if (body[i] === '#') {
      i = skipWs(body, i + 1);
      continue;
    }
    break;
  }

  return {
    value: cleanBibFieldValue(parts.join(' ')),
    next: i,
  };
}

function parseBibFields(body: string): Record<string, string> {
  const fields: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    i = skipWs(body, i);
    if (i >= body.length) break;
    if (body[i] === ',') {
      i += 1;
      continue;
    }
    const nameMatch = /^([A-Za-z0-9_:-]+)\s*=/.exec(body.slice(i));
    if (!nameMatch) {
      const nextComma = body.indexOf(',', i);
      if (nextComma === -1) break;
      i = nextComma + 1;
      continue;
    }
    const fieldName = nameMatch[1]!.toLowerCase();
    i += nameMatch[0].length;
    const { value, next } = readBibAtom(body, i);
    fields[fieldName] = value;
    i = next;
  }
  return fields;
}

/** One `@type{…}` block of a `.bib` text, as written. */
export interface BibtexBlock {
  /** Lower case: an entry type, or `string`, `preamble`, `comment`. */
  entryType: string;
  /** Offsets of the block from `@` to its closing delimiter. */
  from: number;
  to: number;
  /** The text between the delimiters. */
  inner: string;
  /** An entry's key (blocks other than `@string`, `@preamble` and `@comment`). */
  key?: string;
}

/** Every balanced `@type{…}` or `@type(…)` block of a `.bib` text, in order: the one `.bib` scanner. */
export function scanBibtexBlocks(bibText: string): BibtexBlock[] {
  const blocks: BibtexBlock[] = [];
  let i = 0;
  while (i < bibText.length) {
    const atIdx = bibText.indexOf('@', i);
    if (atIdx === -1) break;
    const typeMatch = /^@([A-Za-z]+)\s*([{(])/.exec(bibText.slice(atIdx));
    if (!typeMatch) {
      i = atIdx + 1;
      continue;
    }
    const entryType = typeMatch[1]!.toLowerCase();
    const openCh = typeMatch[2]!;
    const closeCh = openCh === '{' ? '}' : ')';
    const openIdx = atIdx + typeMatch[0].length - 1;
    const closeIdx = findBalanced(bibText, openIdx, openCh, closeCh);
    if (closeIdx === -1) {
      // An unbalanced entry: skip it and keep reading at the next `@`.
      i = atIdx + 1;
      continue;
    }
    i = closeIdx + 1;
    const inner = bibText.slice(openIdx + 1, closeIdx);
    const block: BibtexBlock = { entryType, from: atIdx, to: closeIdx + 1, inner };
    if (entryType !== 'comment' && entryType !== 'preamble' && entryType !== 'string') {
      const commaIdx = inner.indexOf(',');
      const key = (commaIdx === -1 ? inner : inner.slice(0, commaIdx)).trim();
      if (key) block.key = key;
    }
    blocks.push(block);
  }
  return blocks;
}

/**
 * Parse BibTeX entries from raw `.bib` text while preserving metadata and balanced braces.
 */
export function parseBibtexEntries(
  bibText: string,
  bibRelPath: string,
  registered = true,
): BibEntry[] {
  const entries: BibEntry[] = [];
  for (const { entryType, inner, key } of scanBibtexBlocks(bibText)) {
    // `@misc{key}` (no fields) is an entry too.
    if (!key) continue;
    const commaIdx = inner.indexOf(',');

    const fields: Record<string, string> =
      commaIdx === -1 ? {} : parseBibFields(inner.slice(commaIdx + 1));
    const author = fields.author ?? fields.editor ?? '';
    const venue =
      fields.booktitle ?? fields.journal ?? fields.organization ?? fields.publisher ?? '';
    const title = fields.title ?? '';
    // biblatex has a date (`2031-05-12`) in its place.
    const year = fields.year ?? /\d{4}/.exec(fields.date ?? '')?.[0] ?? '';
    const doi = fields.doi || undefined;
    const urlDoi = doi ? undefined : doiOfAddress(fields.url);
    const arxiv = arxivNumberOf(fields);

    entries.push({
      key,
      entryType,
      title: title || key,
      author,
      shortAuthor: formatShortAuthorName(author),
      year,
      venue,
      ...(doi ? { doi } : {}),
      ...(urlDoi ? { urlDoi } : {}),
      ...(arxiv ? { arxiv } : {}),
      ...(fields.file ? { file: fields.file } : {}),
      bibFile: bibRelPath,
      registered,
      hasDuplicateKey: false,
      duplicateFiles: [],
    });
  }
  return entries;
}

/**
 * Parse a supported LaTeX citation command (`\cite`, `\citep`, `\citet`, `\parencite`, ...).
 * Returns `null` for unsupported multi-group or malformed invocations so raw fallback is preserved.
 */
export function parseCitationCommand(raw: string): ParsedCitationCommand | null {
  const trimmed = raw.trim();
  const head = /^\\([A-Za-z]+)(\*)?/.exec(trimmed);
  if (!head?.[1] || !CITE_COMMAND_NAMES.has(head[1])) {
    return null;
  }
  const command = head[1];
  const starred = head[2] === '*';
  let cursor = skipWs(trimmed, head[0].length);
  const optArgs: string[] = [];

  while (trimmed[cursor] === '[') {
    const closeOpt = findBalanced(trimmed, cursor, '[', ']');
    if (closeOpt === -1) return null;
    optArgs.push(trimmed.slice(cursor + 1, closeOpt).trim());
    cursor = skipWs(trimmed, closeOpt + 1);
  }
  if (optArgs.length > 2 || trimmed[cursor] !== '{') {
    return null;
  }

  const closeBrace = findBalanced(trimmed, cursor, '{', '}');
  if (closeBrace === -1 || skipWs(trimmed, closeBrace + 1) !== trimmed.length) {
    return null;
  }

  const keys = trimmed
    .slice(cursor + 1, closeBrace)
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);

  const prenote = optArgs.length === 2 ? optArgs[0] : undefined;
  const postnote =
    optArgs.length === 2 ? optArgs[1] : optArgs.length === 1 ? optArgs[0] : undefined;

  return {
    command,
    starred,
    ...(prenote ? { prenote } : {}),
    ...(postnote ? { postnote } : {}),
    keys,
    raw: trimmed,
  };
}

/**
 * Serialize a citation specification into native LaTeX (`\citep[see][p. 12]{a,b}`).
 */
export function formatCitationCommand(spec: {
  command: string;
  starred?: boolean;
  prenote?: string;
  postnote?: string;
  keys: readonly string[];
}): string {
  const cmd = CITE_COMMAND_NAMES.has(spec.command) ? spec.command : 'cite';
  const star = spec.starred ? '*' : '';
  const pre = spec.prenote?.trim() ?? '';
  const post = spec.postnote?.trim() ?? '';
  let optsPart = '';
  if (pre && post) {
    optsPart = `[${pre}][${post}]`;
  } else if (pre) {
    optsPart = `[${pre}][]`;
  } else if (post) {
    optsPart = `[${post}]`;
  }
  const keysStr = spec.keys
    .map((k) => k.trim())
    .filter(Boolean)
    .join(', ');
  return `\\${cmd}${star}${optsPart}{${keysStr}}`;
}

/**
 * Parse a supported LaTeX cross-reference command (`\ref`, `\eqref`, `\cref`, `\autoref`, ...).
 */
export function parseReferenceCommand(raw: string): ParsedReferenceCommand | null {
  const trimmed = raw.trim();
  const head = /^\\([A-Za-z]+)\s*\{/.exec(trimmed);
  if (!head?.[1] || !REF_COMMAND_NAMES.has(head[1])) {
    return null;
  }
  const openIdx = head[0].length - 1;
  const closeIdx = findBalanced(trimmed, openIdx, '{', '}');
  if (closeIdx === -1 || skipWs(trimmed, closeIdx + 1) !== trimmed.length) {
    return null;
  }
  const target = trimmed.slice(openIdx + 1, closeIdx).trim();
  if (!target) return null;
  return {
    command: head[1],
    target,
    raw: trimmed,
  };
}

/**
 * Serialize a cross-reference command into native LaTeX (`\eqref{eq:loss}`).
 */
export function formatReferenceCommand(spec: { command: string; target: string }): string {
  const cmd = REF_COMMAND_NAMES.has(spec.command) ? spec.command : 'ref';
  return `\\${cmd}{${spec.target.trim()}}`;
}

/**
 * Render an inline citation chip label matching the manuscript's detected citation style.
 * Never hardcodes author-year formatting when the project uses a numeric citation style.
 */
export function formatCitationDisplay(
  keys: readonly string[],
  raw: string,
  index?: LatexProjectIndex,
): string {
  if (keys.length === 0) return raw;
  if (index?.packages.citationStyle !== 'author-year') {
    return `[${keys.join(', ')}]`;
  }

  const parsed = parseCitationCommand(raw);
  const cmd = parsed?.command ?? 'cite';
  const entryMap = new Map<string, BibEntry>();
  for (const e of index.bibEntries) {
    if (!entryMap.has(e.key)) entryMap.set(e.key, e);
  }

  const formattedItems: string[] = [];
  for (const k of keys) {
    const entry = entryMap.get(k);
    if (!entry || !entry.shortAuthor) {
      return `[${keys.join(', ')}]`;
    }
    const yr = entry.year || 'n.d.';
    if (cmd === 'citeauthor') {
      formattedItems.push(entry.shortAuthor);
    } else if (cmd === 'citeyear') {
      formattedItems.push(yr);
    } else if (TEXTUAL_CITE_COMMANDS.has(cmd)) {
      formattedItems.push(`${entry.shortAuthor} (${yr})`);
    } else {
      formattedItems.push(`${entry.shortAuthor}, ${yr}`);
    }
  }

  if (cmd === 'citeauthor' || cmd === 'citeyear' || TEXTUAL_CITE_COMMANDS.has(cmd)) {
    return formattedItems.join('; ');
  }
  const suffix = parsed?.postnote ? `, ${parsed.postnote}` : '';
  const prefix = parsed?.prenote ? `${parsed.prenote} ` : '';
  return `(${prefix}${formattedItems.join('; ')}${suffix})`;
}

/**
 * Local token-based search over discovered BibTeX entries (`key`, `title`, `author`, `year`,
 * `venue`, `doi`, and originating `.bib` path).
 */
export function searchBibEntries(
  entries: readonly BibEntry[],
  query: string,
  opts: { bibFile?: string; includeUnregistered?: boolean } = {},
): BibEntry[] {
  const includeUnreg = opts.includeUnregistered ?? false;
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);

  const scored: Array<{ entry: BibEntry; score: number }> = [];
  for (const entry of entries) {
    if (!includeUnreg && !entry.registered) continue;
    if (opts.bibFile && opts.bibFile !== 'all' && entry.bibFile !== opts.bibFile) continue;

    const corpus = [
      entry.key,
      entry.title,
      entry.author,
      entry.shortAuthor,
      entry.year,
      entry.venue,
      entry.doi ?? '',
      entry.bibFile,
    ]
      .join(' ')
      .toLowerCase();

    if (!terms.every((t) => corpus.includes(t))) continue;

    let score = entry.registered ? 10 : 0;
    const keyLower = entry.key.toLowerCase();
    const titleLower = entry.title.toLowerCase();
    const joined = terms.join(' ');
    if (joined && keyLower === joined) score += 100;
    else if (joined && keyLower.startsWith(joined)) score += 40;
    else if (joined && titleLower.includes(joined)) score += 20;
    scored.push({ entry, score });
  }

  scored.sort((a, b) => b.score - a.score || a.entry.key.localeCompare(b.entry.key));
  return scored.map((s) => s.entry);
}

/**
 * Local search over discovered `\label{...}` targets (`key`, `kind`, `title`, `relPath`).
 */
export function searchLabelEntries(labels: readonly LabelEntry[], query: string): LabelEntry[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);

  const scored: Array<{ entry: LabelEntry; score: number }> = [];
  for (const entry of labels) {
    const corpus = `${entry.key} ${entry.kind} ${entry.title} ${entry.relPath}`.toLowerCase();
    if (!terms.every((t) => corpus.includes(t))) continue;

    const joined = terms.join(' ');
    const keyLower = entry.key.toLowerCase();
    let score = 0;
    if (joined && keyLower === joined) score += 100;
    else if (joined && keyLower.startsWith(joined)) score += 40;
    else if (joined && entry.title.toLowerCase().includes(joined)) score += 20;
    scored.push({ entry, score });
  }

  scored.sort((a, b) => b.score - a.score || a.entry.key.localeCompare(b.entry.key));
  return scored.map((s) => s.entry);
}
