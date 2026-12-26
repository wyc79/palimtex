/**
 * Suggestions that change only how a paper is set, not what it says (0.2 plan, A format change as
 * one card): the document class and its options, packages and theirs, class and style files, the
 * bibliography style, and citation commands rewritten to another form with the same keys. They are
 * tied together when an agent suggests them, so that none is accepted alone, and told in plain words
 * to the review list and the CLI alike.
 */
import * as path from 'node:path';
import type { ProjectedState } from '../events/index.js';
import { findBalanced, parseCitationCommand } from '../latex/commands.js';
import { pdfBuildStreamKey } from '../pdf/builds.js';
import { documentReadsFile } from '../pdf/documents.js';
import { listProjectRoots } from '../project/roots.js';
import { documentTexts } from '../project/encodings.js';
import { FileNotReadYet } from '../project/index.js';
import {
  LITERAL_RE,
  blankCommentsInText,
  blankDeadText,
  stripCommentsFromText,
} from '../project/strip-comments.js';
import { textChanges } from '../source/edit-history.js';
import { type SourceOp, applyOps, makeOp } from '../source/ops.js';
import { listed, plural } from '../util/format.js';
import { readFileInsideRoot } from '../util/paths.js';
import { computeProposalFingerprint } from './index.js';
import { isChangingRevision } from './status.js';
import type { Revision } from './types.js';

/** A file's text now, by project-relative path; undefined for one that is not there. */
export type TextOf = (relPath: string) => string | undefined;
/** The files a paper is written in, and its own class and style files. */
export type PaperFiles = () => Iterable<string>;

const STYLE_FILE = /\.(cls|sty|bst|bbx|cbx|clo|def)$/i;
const TEX_FILE = /\.(tex|ltx)$/i;

/**
 * Commands that set how the paper looks: with their arguments they say nothing in it. Not those that
 * change how a caption or a number reads (`\captionsetup`, `\sisetup`).
 */
const SETTING =
  /\\(documentclass|LoadClass|usepackage|RequirePackage|PassOptionsToPackage|bibliographystyle|bibliography|addbibresource|printbibliography|setcitestyle|bibpunct|ExecuteBibliographyOptions|geometry|hypersetup)(?![A-Za-z@])/g;
/** How many `{…}` each takes, when not one: what stands after them is the paper's. */
const TAKES: Readonly<Record<string, number>> = {
  PassOptionsToPackage: 2,
  bibpunct: 6,
  printbibliography: 0,
};
/** Those with one `[…]` after that too: a date, or all that `\printbibliography` takes. */
const TAKES_MORE = /^(documentclass|LoadClass|usepackage|RequirePackage|printbibliography)$/;
const CITATION =
  /\\(?:cite|citep|citet|citeauthor|citeyear|citealp|citealt|parencite|textcite|autocite|footcite)\*?(?![A-Za-z@])/g;

interface Command {
  name: string;
  from: number;
  to: number;
  options: string[];
  args: string[];
}

/** Every command `pattern` finds in LaTeX that runs, with the arguments it takes. */
function commandsIn(text: string, pattern: RegExp): Command[] {
  const live = blankDeadText(text);
  return [...live.matchAll(pattern)].map((match) => {
    const command: Command = {
      name: match[0].slice(1).replace(/\*$/, ''),
      from: match.index,
      to: match.index + match[0].length,
      options: [],
      args: [],
    };
    const takes = TAKES[command.name] ?? 1;
    let isLast = false;
    while (!isLast) {
      const at = command.to + /^\s*/.exec(live.slice(command.to))![0].length;
      const closing = { '[': ']', '{': '}' }[live[at] ?? ''];
      if (command.args.length === takes) {
        if (closing !== ']' || !TAKES_MORE.test(command.name)) break;
        isLast = true;
      }
      const end = closing ? findBalanced(live, at, live[at]!, closing) : -1;
      if (end < 0) break;
      (closing === ']' ? command.options : command.args).push(text.slice(at + 1, end).trim());
      command.to = end + 1;
    }
    return command;
  });
}

interface Citation {
  from: number;
  to: number;
  raw: string;
  /** What it refers to, whatever the form: its keys and notes, and whether only by name or year. */
  cites: string;
}

function citationsIn(text: string): Citation[] {
  return commandsIn(text, CITATION).flatMap(({ from, to }) => {
    const raw = text.slice(from, to);
    const parsed = parseCitationCommand(raw);
    if (!parsed) return [];
    const { command, keys, prenote = '', postnote = '' } = parsed;
    const part = /author$|year$/.exec(command)?.[0] ?? '';
    return [{ from, to, raw, cites: `${part}|${prenote}|${postnote}|${keys.join(',')}` }];
  });
}

/** Where a command that sets the paper was; a line with nothing else in it goes with it. */
const SET = '\uE000';
const NOTHING_ELSE = /^[ \t\uE000]*\uE000[ \t\uE000]*(?:\r?\n|$)/gm;
/** A space of a listing, which is seen in the paper as it is typed. */
const SEEN_SPACE = '\uE001';

/** What a stretch of LaTeX says, however it is set: without what sets it, citations by their keys. */
function saysOf(text: string): string {
  let said = '';
  let at = 0;
  const parts = [
    ...commandsIn(text, SETTING).map(({ name, from, to, options }) => {
      // A title of the reference list, or which sources are in it, is read in the paper.
      const says = name === 'printbibliography' && options.length > 0;
      return { from, to, by: says ? `${SET}[${options.join('][')}]` : SET };
    }),
    ...citationsIn(text).map(({ from, to, cites }) => ({ from, to, by: `\\cite{${cites}}` })),
  ].sort((a, b) => a.from - b.from);
  for (const { from, to, by } of parts) {
    if (from < at) continue;
    said += text.slice(at, from) + by;
    at = to;
  }
  said += text.slice(at);
  // Comments say nothing in the paper; a % in a listing is part of it.
  let live = '';
  let read = 0;
  for (const literal of said.matchAll(LITERAL_RE)) {
    live += stripCommentsFromText(said.slice(read, literal.index));
    live += literal[0].replace(/[ \t\n]/g, (space) =>
      space === '\n' ? `${SEEN_SPACE}\n` : SEEN_SPACE,
    );
    read = literal.index + literal[0].length;
  }
  live += stripCommentsFromText(said.slice(read));
  return live
    .replace(NOTHING_ELSE, '')
    .replaceAll(SET, '')
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
}

/** A suggestion's edits by the paragraphs of a file they are in: the text of each before and after. */
function paragraphsOf(text: string, ops: readonly SourceOp[]): Array<[string, string]> {
  const regions: Array<{ from: number; to: number; ops: SourceOp[] }> = [];
  for (const op of [...ops].sort((a, b) => a.from - b.from || a.to - b.to)) {
    const before = [...text.slice(0, op.from).matchAll(/\n[ \t]*\r?\n/g)].at(-1);
    const from = before ? before.index + before[0].length : 0;
    const after = /\n[ \t]*\r?\n/.exec(text.slice(op.to));
    const to = after ? op.to + after.index : text.length;
    const last = regions.at(-1);
    if (last && from <= last.to) {
      last.to = Math.max(last.to, to);
      last.ops.push(op);
    } else regions.push({ from, to, ops: [op] });
  }
  return regions.map(({ from, to, ops: inside }) => {
    let made = '';
    let at = from;
    for (const op of inside) {
      made += text.slice(at, op.from) + op.replacement;
      at = op.to;
    }
    return [text.slice(from, to), made + text.slice(at, to)];
  });
}

/** The commands a text gives a meaning, and that meaning. */
const DEFINITION =
  /\\(?:(newcommand|renewcommand|DeclareRobustCommand|[gex]?def)|providecommand)\*?\s*(?:\{\s*)?\\([A-Za-z]+)\s*\}?\s*(?:\[\d\]\s*)?\{/g;

interface Definition {
  name: string;
  /** The words it puts in the paper, without the commands that set them; none for other code. */
  words?: string;
  /** `\providecommand`: only where it has no meaning yet. */
  isFallback: boolean;
  from: number;
  to: number;
}

function definitionsIn(live: string): Definition[] {
  return [...live.matchAll(DEFINITION)].flatMap((match) => {
    const open = match.index + match[0].length - 1;
    const end = findBalanced(live, open, '{', '}');
    if (end < 0) return [];
    const body = live.slice(open + 1, end);
    const words = body
      .replace(/\\[A-Za-z]+\*?|[{}~]/g, ' ')
      .replace(/\\(.)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    const isWords = !/[#@]/.test(body) && /[\p{L}\d]/u.test(words);
    return [
      {
        name: match[2]!,
        ...(isWords ? { words } : {}),
        isFallback: !match[1],
        from: match.index,
        to: end + 1,
      },
    ];
  });
}

/**
 * Whether a new class or style file changes what the paper says: it gives other words to a command
 * the paper has words for and uses in its text (`\renewcommand{\participants}{42}`).
 */
function changesWords(added: string, textOf: TextOf, files: PaperFiles): boolean {
  const given = definitionsIn(blankCommentsInText(added)).filter((one) => !one.isFallback);
  if (given.length === 0) return false;
  let paper: string[];
  try {
    paper = [...new Set(files())];
  } catch (error) {
    if (error instanceof FileNotReadYet) throw error;
    return true; // The paper cannot be read: it may.
  }
  const texts = paper.flatMap((relPath) => {
    const live = blankCommentsInText(textOf(relPath) ?? '');
    return /\.bib$/i.test(relPath) ? [] : [{ relPath, live, defined: definitionsIn(live) }];
  });
  const isUsed = (name: string) =>
    texts.some(({ relPath, live, defined }) =>
      STYLE_FILE.test(relPath)
        ? false
        : [...live.matchAll(new RegExp(`\\\\${name}(?![A-Za-z@])`, 'g'))].some(
            ({ index }) => !defined.some(({ from, to }) => from <= index && index < to),
          ),
    );
  return given.some(({ name, words }) =>
    texts.some(({ defined }) =>
      defined.some(
        (now) =>
          now.name === name && now.words !== undefined && now.words !== words && isUsed(name),
      ),
    ),
  );
}

/** What edits do to a class or style file. */
function howStyled(relPath: string, ops: readonly SourceOp[], textOf: TextOf) {
  const text = textOf(relPath);
  if (text === undefined) return 'added';
  const isGone = ops.every((op) => !op.replacement && op.expectedOriginal === text);
  return isGone ? 'taken out' : 'changed';
}

/** What a suggestion changes of how the paper is set, file by file. */
interface Setting {
  /** The changed paragraphs before and after, of `.tex` files and of its styles that stay. */
  paragraphs: Array<[string, string]>;
  /** Class and style files, and what happens to each. */
  files: Array<{ relPath: string; how: ReturnType<typeof howStyled> }>;
}

/**
 * What a suggestion changes when that is only how the paper is set; undefined when it says more, or
 * may: a reader of the paper would see its words, and the format card only names what changes.
 */
function settingOf(
  revision: Pick<Revision, 'sourceOps' | 'assetOps'>,
  textOf: TextOf,
  files: PaperFiles,
): Setting | undefined {
  const setting: Setting = { paragraphs: [], files: [] };
  // A new picture alone goes with the class or style that draws it (a journal's logo).
  const { assetOps, sourceOps } = revision;
  if (sourceOps.length === 0 && assetOps.length > 0) {
    return assetOps.every((op) => op.kind === 'import_new') ? setting : undefined;
  }
  if (sourceOps.length === 0 || assetOps.length > 0) return undefined;
  for (const relPath of new Set(revision.sourceOps.map((op) => op.relPath))) {
    const ops = revision.sourceOps.filter((op) => op.relPath === relPath);
    const text = textOf(relPath);
    if (STYLE_FILE.test(relPath)) {
      const how = howStyled(relPath, ops, textOf);
      const put = ops.map((op) => op.replacement).join('');
      if (how === 'added' && changesWords(put, textOf, files)) return undefined;
      setting.files.push({ relPath, how });
      if (how !== 'changed') continue;
    } else if (!TEX_FILE.test(relPath)) return undefined;
    if (text === undefined) return undefined;
    // Placed on another text than this: it is judged once it is where it belongs.
    if (ops.some((op) => text.slice(op.from, op.to) !== op.expectedOriginal)) return undefined;
    const paragraphs = paragraphsOf(text, ops);
    for (const [before, after] of paragraphs) {
      if (saysOf(before) !== saysOf(after)) return undefined;
      // A class or package of the paper's own that it has not loaded so far.
      const folder = path.posix.dirname(relPath);
      const loaded = stylesIn(before);
      const others = stylesIn(after).filter((name) => !loaded.includes(name));
      const own = others.map((name) => textOf(path.posix.normalize(`${folder}/${name}`)));
      if (own.some((style) => style && changesWords(style, textOf, files))) return undefined;
    }
    setting.paragraphs.push(...paragraphs);
  }
  return setting;
}

/** The names a list command gives, and what each is loaded with. */
type Loaded = Map<string, string>;

interface Settings {
  classes: Loaded;
  packages: Loaded;
  bibliographyStyle?: string;
  bibliographies: Set<string>;
  /** Settings made by a command of their own, by its name. */
  others: Map<string, string>;
}

const optionsOf = (options: string): string =>
  options
    .split(',')
    .map((option) => option.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(', ');

function settingsIn(texts: readonly string[]): Settings {
  const found: Settings = {
    classes: new Map(),
    packages: new Map(),
    bibliographies: new Set(),
    others: new Map(),
  };
  for (const text of texts) {
    for (const { name, options, args } of commandsIn(text, SETTING)) {
      const names = (args[0] ?? '')
        .split(',')
        .map((one) => one.trim())
        .filter(Boolean);
      const given = optionsOf(options.join(','));
      if (name === 'documentclass' || name === 'LoadClass') {
        for (const one of names) found.classes.set(one, given);
      } else if (name === 'usepackage' || name === 'RequirePackage') {
        for (const one of names) {
          const both = [found.packages.get(one), given].filter(Boolean).join(', ');
          found.packages.set(one, both);
        }
      } else if (name === 'bibliographystyle') found.bibliographyStyle = names[0];
      else if (name === 'bibliography' || name === 'addbibresource') {
        for (const one of names) found.bibliographies.add(one.replace(/\.bib$/, ''));
      } else if (name !== 'printbibliography') {
        const all = [...options, ...args].map((one) => one.replace(/\s+/g, ' ')).join(' ');
        found.others.set(name, [found.others.get(name), all].filter(Boolean).join(' '));
      }
    }
  }
  return found;
}

/** The files of the classes and packages a text loads. */
function stylesIn(text: string): string[] {
  const { classes, packages } = settingsIn([text]);
  return [
    ...[...classes.keys()].map((name) => `${name}.cls`),
    ...[...packages.keys()].map((name) => `${name}.sty`),
  ];
}

const NUMBERED_STYLES =
  /^(plain|unsrt|abbrv|acm|ieeetr|IEEEtranS?|siam|splncs04|elsarticle-num|vancouver|naturemag|plainnat-num|unsrtnat)$/;
const AUTHOR_YEAR_STYLES =
  /^(plainnat|abbrvnat|apalike|apacite|agsm|dcu|chicago|elsarticle-harv|spbasic|aer|ecta|humannat|mla|apsr)$/;

/** How citations look in a paper set so, in words; undefined when nothing here says. */
function citationStyle({ packages, bibliographyStyle = '' }: Settings): string | undefined {
  const biblatex = packages.get('biblatex');
  if (biblatex !== undefined) {
    const style = /(?:^|, )(?:cite)?style=([\w-]+)/.exec(biblatex)?.[1] ?? 'numeric';
    if (/^(numeric|ieee|nature|science|phys|chem|vancouver)/.test(style)) return 'numbered';
    if (/^(authoryear|apa|authortitle|chicago-authordate|mla|bath|ext-authoryear)/.test(style)) {
      return 'author and year';
    }
    return style.startsWith('alphabetic') ? 'letters and year' : undefined;
  }
  const natbib = packages.get('natbib');
  if (natbib !== undefined) {
    if (/(^|, )super(,|$)/.test(natbib)) return 'raised numbers';
    if (/(^|, )numbers(,|$)/.test(natbib)) return 'numbered';
    return NUMBERED_STYLES.test(bibliographyStyle) && bibliographyStyle !== 'unsrtnat'
      ? 'numbered'
      : 'author and year';
  }
  if (AUTHOR_YEAR_STYLES.test(bibliographyStyle)) return 'author and year';
  return NUMBERED_STYLES.test(bibliographyStyle) ? 'numbered' : undefined;
}

/** This many citations rewritten are corrections, not another format. */
const FEW_CITATIONS = 5;

interface Told {
  /** What changed, by name, a line each. */
  what: string[];
  /** Whether it is another format, and not only a package more or a few citations. */
  isFormat: boolean;
  /** Whether something else than citations is set in another way. */
  isSetting: boolean;
}

/** What several suggestions change together of how the paper is set, in words. */
function tell({ paragraphs, files }: Setting, whole: { before: Settings; after: Settings }): Told {
  const before = settingsIn(paragraphs.map(([text]) => text));
  const after = settingsIn(paragraphs.map(([, text]) => text));
  const what: string[] = [];
  let isFormat = files.length > 0;
  const say = (line: string, isOther = true) => {
    what.push(line);
    isFormat ||= isOther;
  };
  const gone = (a: Loaded, b: Loaded) => [...a.keys()].filter((name) => !b.has(name));
  const [oldClass, newClass] = [
    gone(before.classes, after.classes),
    gone(after.classes, before.classes),
  ];
  if (oldClass.length > 0 && newClass.length > 0) {
    say(`Template: ${listed(oldClass)} to ${listed(newClass)}`);
  } else if (newClass.length > 0) say(`Template added: ${listed(newClass)}`);
  else if (oldClass.length > 0) say(`Template taken out: ${listed(oldClass)}`);
  const or = (options: string) => options || 'none';
  for (const [name, options] of before.classes) {
    const now = after.classes.get(name);
    if (now !== undefined && now !== options) {
      say(`Template options: ${or(options)} to ${or(now)}`);
    }
  }
  for (const how of ['added', 'changed', 'taken out'] as const) {
    const those = files.filter((file) => file.how === how).map((file) => file.relPath);
    if (those.length > 0)
      say(`${those.length === 1 ? 'Style file' : 'Style files'} ${how}: ${listed(those)}`);
  }
  const [oldStyle, newStyle] = [citationStyle(whole.before), citationStyle(whole.after)];
  if (oldStyle && newStyle && oldStyle !== newStyle) {
    say(`Citation style: ${oldStyle} to ${newStyle}`);
  }
  const [oldBst, newBst] = [before.bibliographyStyle, after.bibliographyStyle];
  if (oldBst !== newBst && (oldBst ?? newBst)) {
    say(
      oldBst && newBst
        ? `Bibliography style: ${oldBst} to ${newBst}`
        : `Bibliography style ${newBst ? `added: ${newBst}` : `taken out: ${oldBst}`}`,
    );
  }
  const out = gone(before.packages, after.packages);
  const added = gone(after.packages, before.packages);
  if (added.length > 0)
    say(`${added.length === 1 ? 'Package' : 'Packages'} added: ${listed(added)}`, false);
  if (out.length > 0) say(`${out.length === 1 ? 'Package' : 'Packages'} taken out: ${listed(out)}`);
  for (const [name, options] of before.packages) {
    const now = after.packages.get(name);
    if (now !== undefined && now !== options) {
      say(`Options of ${name}: ${or(options)} to ${or(now)}`);
    }
  }
  for (const name of new Set([...before.others.keys(), ...after.others.keys()])) {
    const [old, now] = [before.others.get(name) ?? '', after.others.get(name) ?? ''];
    if (old !== now) say(`Settings of \\${name}: ${or(old)} to ${or(now)}`);
  }
  let citations = 0;
  for (const [old, now] of paragraphs) {
    const made = citationsIn(now);
    citations += citationsIn(old).filter(({ raw }, i) => raw !== made[i]?.raw).length;
  }
  const isSetting = what.length > 0;
  if (citations > 0) {
    say(
      `${plural(citations, 'citation')} rewritten${isSetting ? ' to match' : ''}`,
      citations > FEW_CITATIONS,
    );
  }
  return { what, isFormat, isSetting };
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((one) => b.has(one));

/**
 * What suggestions that are decided together change, when that is only how the paper is set: in
 * words, one line for each thing, and whether it is another format rather than a package more or a
 * few citations. Undefined when one of them says something else.
 */
export function describeFormatChange(
  revisions: ReadonlyArray<Pick<Revision, 'sourceOps' | 'assetOps'>>,
  textOf: TextOf,
  paperFiles: PaperFiles = () => [],
): Told | undefined {
  const settings: Setting[] = [];
  for (const revision of revisions) {
    const setting = settingOf(revision, textOf, paperFiles);
    if (!setting) return undefined;
    settings.push(setting);
  }
  // How citations look is told by the whole of the files changed.
  const named = settings.flatMap((setting) => setting.files);
  const files = new Map<string, SourceOp[]>();
  for (const op of revisions.flatMap((revision) => revision.sourceOps)) {
    if (named.some(({ relPath, how }) => relPath === op.relPath && how !== 'changed')) continue;
    files.set(op.relPath, [...(files.get(op.relPath) ?? []), op]);
  }
  const before = [...files.keys()].map((relPath) => textOf(relPath) ?? '');
  let after: string[];
  try {
    after = [...files].map(([relPath, ops]) => applyOps(textOf(relPath) ?? '', ops));
  } catch {
    return undefined; // Two of them on the same words.
  }
  const whole = { before: settingsIn(before), after: settingsIn(after) };
  // Another reference list is more than how it is set.
  if (!sameSet(whole.before.bibliographies, whole.after.bibliographies)) return undefined;
  // Several of them in one paragraph are told together.
  const paragraphs = [...files].flatMap(([relPath, ops]) =>
    paragraphsOf(textOf(relPath) ?? '', ops),
  );
  const told = tell({ paragraphs, files: named }, whole);
  return told.what.length > 0 ? told : undefined;
}

/**
 * One file's edits taken apart: those that change only how the paper is set, and the rest. A line
 * with a citation rewritten and other words changed is both. Undefined when they cannot be.
 */
export function splitFormatOps(
  text: string,
  ops: readonly SourceOp[],
): { format: SourceOp[]; words: SourceOp[] } | undefined {
  const format: SourceOp[] = [];
  const words: SourceOp[] = [];
  for (const op of ops) {
    const [[before, after]] = paragraphsOf(text, [op]) as [[string, string]];
    if (saysOf(before) === saysOf(after)) {
      const isSetting =
        tell(
          { paragraphs: [[before, after]], files: [] },
          {
            before: settingsIn([]),
            after: settingsIn([]),
          },
        ).what.length > 0;
      const hasBibliography = /\\(bibliography|addbibresource|printbibliography)\b/.test(
        op.expectedOriginal + op.replacement,
      );
      (isSetting || hasBibliography ? format : words).push(...citationsApart(text, op));
      continue;
    }
    const apart = citationsFromWords(text, op);
    if (!apart) {
      words.push(op);
      continue;
    }
    format.push(...apart.format);
    words.push(...apart.words);
  }
  const inOrder = [...format, ...words].sort((a, b) => a.from - b.from || a.to - b.to);
  try {
    if (applyOps(text, inOrder) !== applyOps(text, [...ops])) return undefined;
  } catch {
    return undefined;
  }
  return { format, words };
}

/** A line in which only citations are rewritten, as an edit of each; another edit as it is. */
function citationsApart(text: string, op: SourceOp): SourceOp[] {
  const apart = citationsFromWords(text, op);
  return apart && apart.words.length === 0 && apart.format.length > 0 ? apart.format : [op];
}

/** The citations an edit rewrites, and the rest of it: undefined when they are in one place. */
function citationsFromWords(
  text: string,
  op: SourceOp,
): { format: SourceOp[]; words: SourceOp[] } | undefined {
  const old = citationsIn(op.expectedOriginal);
  const now = citationsIn(op.replacement);
  const at = (from: number, to: number, by: string) =>
    makeOp(
      text,
      op.relPath,
      op.from + from,
      op.from + to,
      by,
      from === to ? 'insert' : by ? 'replace' : 'delete',
    );
  const format: SourceOp[] = [];
  /** The old text with the citations as they are now, and how much longer each made it. */
  let between = '';
  let read = 0;
  let next = 0;
  const shifts: Array<{ from: number; to: number; by: number }> = [];
  for (const one of old) {
    const found = now.slice(next).findIndex((other) => other.cites === one.cites);
    if (found < 0) continue;
    next += found + 1;
    const made = now[next - 1]!.raw;
    between += op.expectedOriginal.slice(read, one.from);
    shifts.push({
      from: between.length,
      to: between.length + made.length,
      by: made.length - one.raw.length,
    });
    between += made;
    read = one.to;
    if (made !== one.raw) format.push(at(one.from, one.to, made));
  }
  if (format.length === 0) return undefined;
  between += op.expectedOriginal.slice(read);
  const words: SourceOp[] = [];
  for (const { from, removed, inserted } of textChanges(between, op.replacement)) {
    const to = from + removed.length;
    if (shifts.some((shift) => from < shift.to && shift.from < to)) return undefined;
    const back = shifts.filter((shift) => shift.to <= from).reduce((sum, { by }) => sum + by, 0);
    words.push(at(from - back, to - back, inserted));
  }
  return { format, words };
}

/**
 * A staged copy's changes, file by file, when they set the paper in another format, or go on with
 * one that waits (`begun`, its group): that, which is tied together under `groupId`, and what else
 * was changed in the same files. Undefined when they do not, or cannot be taken apart: each file is
 * one suggestion then.
 */
export function formatApart(
  batchId: string,
  changes: ReadonlyMap<string, readonly SourceOp[]>,
  textOf: TextOf,
  paperFiles: PaperFiles,
  begun?: string,
): { groupId: string; files: Map<string, { format: SourceOp[]; words: SourceOp[] }> } | undefined {
  const files = new Map<string, { format: SourceOp[]; words: SourceOp[] }>();
  for (const [relPath, ops] of changes) {
    const text = textOf(relPath);
    const isStyle = STYLE_FILE.test(relPath);
    if (isStyle && howStyled(relPath, ops, textOf) !== 'changed') {
      files.set(relPath, { format: [...ops], words: [] });
    } else if ((isStyle || TEX_FILE.test(relPath)) && text !== undefined) {
      const apart = splitFormatOps(text, ops);
      if (!apart) return undefined;
      files.set(relPath, apart);
    }
  }
  const revisions = [...files.values()]
    .filter(({ format }) => format.length > 0)
    .map(({ format }) => ({ sourceOps: format, assetOps: [] }));
  const told = revisions.length > 0 && describeFormatChange(revisions, textOf, paperFiles);
  if (!told || !(told.isFormat || begun)) return undefined;
  return { groupId: begun ?? `${GROUP}${batchId}`, files };
}

/** What the group of an agent's format change is called: core made it, so core knows it again. */
const GROUP = 'format-change-';

/** The group of a format change that one of these suggestions is a part of. */
export const formatGroupOf = (revisions: Iterable<Revision>): string | undefined =>
  [...revisions].find((revision) => revision.groupId?.startsWith(GROUP))?.groupId;

/** The files a project's documents are written in, and their own classes and styles. */
export const paperFilesOf =
  (root: string, readText?: (absFile: string) => string): PaperFiles =>
  () =>
    documentTexts(root, readText).flatMap(({ texts, styles }) => [...texts, ...styles]);

/**
 * Ties the suggestions of one proposal that only change how the paper is set, so none is accepted
 * alone: with those of the same agent's that wait already (`waiting`), when it goes on in another
 * call. One alone gets its group too, for those of the next call. A few citations rewritten are
 * tied to nothing until something else is set anew. What the agent tied to other changes itself
 * stays so.
 */
export function tieFormatChanges(
  batchId: string,
  revisions: Revision[],
  waiting: readonly Revision[],
  textOf: TextOf,
  paperFiles: PaperFiles,
): void {
  const byGroup = new Map<string, Revision[]>();
  for (const revision of revisions) {
    const key = revision.groupId ?? revision.revisionId;
    byGroup.set(key, [...(byGroup.get(key) ?? []), revision]);
  }
  const isOnlySetting = (revision: Revision) =>
    settingOf(revision, textOf, paperFiles) !== undefined;
  // One a person has typed in since is no format alone, and still a part of it.
  const group = formatGroupOf(waiting);
  const begun = waiting.filter((revision) => revision.groupId === group && isOnlySetting(revision));
  const told = (groups: readonly Revision[][]) =>
    describeFormatChange([...groups.flat(), ...(group ? begun : [])], textOf, paperFiles);
  const groups = [...byGroup.values()];
  // One change of the bibliography can be in two of them, and only together keep its list.
  let only = groups.filter((one) => one.every(isOnlySetting));
  if (!told(only)) only = groups.filter((one) => describeFormatChange(one, textOf, paperFiles));
  const mine = only.flat();
  const all = mine.length > 0 && told(only);
  if (!all) return;
  const isOne = all.isFormat || all.isSetting;
  if (isOne || only.length === 1) {
    const groupId = (isOne ? group : undefined) ?? `${GROUP}${batchId}`;
    for (const revision of mine) revision.groupId = groupId;
  }
}

/** A document's pages with the Original text and with the suggestions waiting, as far as known. */
export interface FormatChangePages {
  /** Its root `.tex`. */
  document: string;
  now?: number;
  /** In its Proposed PDF, when that shows the suggestions as they are now. */
  proposed?: number;
}

/** Suggestions that together change only how the paper is set, as the review list tells them. */
export interface FormatChange {
  revisionIds: string[];
  /** What changes, by name, a line for each: `Template: article to llncs`. */
  what: string[];
  /** Why, in the words they were suggested with. */
  explanation: string;
  /** How long each document it is about is, before and after: for a page limit. */
  pages: FormatChangePages[];
}

/** The suggestions waiting that are decided together, each set in the order they were made. */
function decidedTogether(revisions: readonly Revision[]): Revision[][] {
  const groupOf = new Map<string, Revision[]>();
  const byGroup = new Map<string, Revision[]>();
  for (const revision of revisions) {
    const joined = [
      ...(revision.groupId ? [byGroup.get(revision.groupId)] : []),
      ...revision.dependsOnRevisionIds.map((id) => groupOf.get(id)),
    ].filter((group) => group !== undefined);
    const group = [...new Set(joined.flat()), revision];
    for (const one of group) {
      groupOf.set(one.revisionId, group);
      if (one.groupId) byGroup.set(one.groupId, group);
    }
  }
  return [...new Set(groupOf.values())];
}

const pagesOf = (state: ProjectedState, document: string): FormatChangePages => {
  const latest = (type: 'canonical' | 'proposed') => {
    const stream = state.pdfBuildStreams.get(pdfBuildStreamKey(document, type));
    return stream?.latestBuildId ? state.pdfBuilds.get(stream.latestBuildId) : undefined;
  };
  const now = latest('canonical')?.pageCount;
  const build = latest('proposed');
  const isCurrent =
    build?.proposalFingerprint === computeProposalFingerprint(state.revisions.values());
  const proposed = isCurrent ? build?.pageCount : undefined;
  return { document, ...(now ? { now } : {}), ...(proposed ? { proposed } : {}) };
};

/**
 * The format changes waiting for a decision, each to be read as one: in the review list, and by an
 * agent in a terminal. `readText` reads a project file (default: from disk).
 */
export function listFormatChanges(
  root: string,
  state: ProjectedState,
  opts: { readText?: (absFile: string) => string } = {},
): FormatChange[] {
  const texts = new Map<string, string | undefined>();
  const textOf = (relPath: string) => {
    if (!texts.has(relPath)) {
      const read = readFileInsideRoot(root, relPath, opts.readText);
      texts.set(relPath, 'text' in read ? read.text : undefined);
    }
    return texts.get(relPath);
  };
  const waiting = [...state.revisions.values()].filter(isChangingRevision);
  const paperFiles = paperFilesOf(root, opts.readText);
  return decidedTogether(waiting).flatMap((group) => {
    const told = describeFormatChange(group, textOf, paperFiles);
    if (!told || !(told.isFormat || told.isSetting)) return [];
    const files = new Set(group.flatMap((revision) => revision.sourceOps.map((op) => op.relPath)));
    const documents = documentsReading(root, files, opts.readText);
    return [
      {
        revisionIds: group.map((revision) => revision.revisionId),
        what: told.what,
        explanation: [...new Set(group.map((revision) => revision.explanation).filter(Boolean))]
          .slice(0, 3)
          .join(' '),
        pages: documents.map((document) => pagesOf(state, document)),
      },
    ];
  });
}

/** The documents that read one of `files`; all of them for a class or style file. */
function documentsReading(
  root: string,
  files: ReadonlySet<string>,
  readText: ((absFile: string) => string) | undefined,
): string[] {
  const roots = listProjectRoots(root);
  const reading = roots.filter(({ path: document }) => {
    const reads = documentReadsFile(root, document, roots, readText);
    return [...files].some((file) => STYLE_FILE.test(file) || reads(file));
  });
  return reading.map(({ path: document }) => document);
}
