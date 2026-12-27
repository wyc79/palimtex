/**
 * The words a paper has of its own, for whoever writes down what is said about it: what it
 * declares (acronyms and glossary entries, macros that stand for a name, keywords, its title) and
 * its people (authors, cited authors, who commented). Few, and nearest to a passage first.
 */
import { stripCommentsFromText } from '../project/strip-comments.js';
import { type BibEntry, findBalanced, peopleIn, skipWs, surname } from './commands.js';
import { documentTitle, latexToPlainText, wordMacros } from './outline.js';

export interface PaperWordsAsked {
  /** The document's files in reading order. */
  files: readonly { relPath: string; text: string }[];
  bibEntries: readonly Pick<BibEntry, 'key' | 'author'>[];
  /** Who wrote comments. */
  people?: readonly string[];
  /** The passage: a place in a file, or the file alone. */
  near?: { relPath: string; offset?: number };
  limit?: number;
}

/** As many as help: a longer list costs ordinary words (owner, 2026-12-25). */
const LIMIT = 30;
/** People say "Oyelaran and Varga", not the whole list of authors. */
const AUTHORS_SAID = 2;

/** A word as it is said and written: letters and digits, also with hyphens or apostrophes in it. */
const WORD = /[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu;
const wordsIn = (text: string): string[] => text.match(WORD) ?? [];

/** Every place of a command's argument, `{…}` after what `command` matches, without its braces. */
function* argumentsOf(text: string, command: RegExp): Generator<{ at: number; args: string[] }> {
  for (const match of text.matchAll(command)) {
    const args: string[] = [];
    let at = skipWs(text, match.index + match[0].length);
    while (text[at] === '{' || text[at] === '[') {
      const isOption = text[at] === '[';
      const close = isOption ? findBalanced(text, at, '[', ']') : findBalanced(text, at, '{', '}');
      if (close < 0) break;
      if (!isOption) args.push(text.slice(at + 1, close));
      at = skipWs(text, close + 1);
    }
    yield { at: match.index, args };
  }
}

/** One value of `short = X, long = {Y}`. */
function valueOf(fields: string, name: string): string {
  const match = new RegExp(`(?:^|,)\\s*${name}\\s*=\\s*`).exec(fields);
  if (!match) return '';
  const from = match.index + match[0].length;
  const close = findBalanced(fields, from, '{', '}');
  return close < 0 ? fields.slice(from).split(',')[0]!.trim() : fields.slice(from + 1, close);
}

const ACRONYMS = /\\(?:newacronym|newacro|acrodef|acro)\b/g;
const ENTRIES = /\\(?:newglossaryentry|longnewglossaryentry|DeclareAcronym)\b/g;
const KEYWORDS = /\\(?:keywords|IEEEkeywords|kwd)\b/g;
const KEYWORDS_AROUND = /\\begin\{(keywords?|IEEEkeywords)\}([\s\S]*?)\\end\{\1\}/g;
const USES =
  /\\(?:[Cc]ite[a-zA-Z]*|[a-z]*cite[a-z]*|[Gg]ls(?:pl)?|GLS|ac[slfp]?p?|Ac[slf]?p?)\*?(?=\s*[[{])/g;

/** What is declared, each with the names it is used by in the text (`\method`, `\gls{key}`). */
function declared(texts: readonly string[], macros: ReadonlyMap<string, string>) {
  const found: { written: string; usedAs: string }[] = [];
  for (const text of texts) {
    for (const { args } of argumentsOf(text, ACRONYMS)) {
      // \newacronym{label}{short}{long}; \acro{short}{long} and \acrodef name it themselves.
      const [label = '', second = ''] = args;
      found.push({ written: args.length > 2 ? second : label, usedAs: label });
    }
    for (const { args } of argumentsOf(text, ENTRIES)) {
      const [label = '', fields = ''] = args;
      const written = valueOf(fields, 'short') || valueOf(fields, 'name');
      found.push({ written, usedAs: label });
    }
  }
  for (const [name, body] of macros) found.push({ written: body, usedAs: `\\${name}` });
  return found;
}

/** A name or a term by its look: a capital inside, a digit, or never written small. */
function standsOut(word: string, small: ReadonlySet<string>): boolean {
  const letters = word.replace(/[^\p{L}]/gu, '');
  if (letters.length < 2) return false;
  if (/\p{N}/u.test(word) || /\p{L}.*\p{Lu}/u.test(word)) return true;
  return /^\p{Lu}/u.test(word) && !small.has(word.toLowerCase());
}

const ACCENT_MARKS: Record<string, string> = {
  '`': '\u0300',
  "'": '\u0301',
  '^': '\u0302',
  '~': '\u0303',
  '=': '\u0304',
  u: '\u0306',
  '.': '\u0307',
  '"': '\u0308',
  r: '\u030a',
  H: '\u030b',
  v: '\u030c',
  c: '\u0327',
  k: '\u0328',
};
const LETTERS: Record<string, string> = {
  ss: 'ß',
  ae: 'æ',
  AE: 'Æ',
  oe: 'œ',
  OE: 'Œ',
  aa: 'å',
  AA: 'Å',
  o: 'ø',
  O: 'Ø',
  l: 'ł',
  L: 'Ł',
  i: 'i',
  j: 'j',
};

/** A person's name as it is written outside LaTeX: `M\"{u}ller` is Müller. */
function plainName(name: string): string {
  return name
    .replace(/[{}]/g, '')
    .replace(/\\(ss|ae|AE|oe|OE|aa|AA|[oOlLij])(?![A-Za-z])\s*/g, (_all, one) => LETTERS[one]!)
    .replace(
      /\\([`'^~=."]|[uvHckr](?=[\s\\]|[a-zA-Z]))\s*\\?(\p{L})/gu,
      (_all, mark: string, letter: string) => `${letter}${ACCENT_MARKS[mark]}`,
    )
    .replace(/~/g, ' ')
    .normalize('NFC');
}

/** The names of a person that are said, without initials and what stands before a surname. */
const namesOf = (person: string): string[] =>
  wordsIn(plainName(person)).filter((name) => /^\p{Lu}/u.test(name) && name.length > 2);

function authorsOf(texts: readonly string[]): string[] {
  return texts.flatMap((text) =>
    [...argumentsOf(text, /\\author\*?(?=\s*[[{])/g)].flatMap(({ args }) =>
      (args[0] ?? '')
        .split(/\\and\b/i)
        // The lines after the first are where a person works.
        .flatMap((people) => people.split('\\\\')[0]!.split(/,|&|\sand\s/))
        .map((person) => latexToPlainText(plainName(person)))
        .filter((person) => !/[@\d]/.test(person) && person.split(/\s+/).length <= 4)
        .flatMap(namesOf),
    ),
  );
}

/**
 * The paper's own words, nearest to the passage first and at most `limit`. Cited authors fill at
 * most half of them while there are others.
 */
export function paperWords(asked: PaperWordsAsked): string[] {
  const { near, limit = LIMIT } = asked;
  const texts = asked.files.map(({ text }) => stripCommentsFromText(text));
  const macros = wordMacros(texts);

  // Where every word and every use of a command is, on one line through the whole document.
  const places = new Map<string, number[]>();
  const small = new Set<string>();
  const put = (key: string, at: number) => {
    const list = places.get(key);
    if (list) list.push(at);
    else places.set(key, [at]);
  };
  let start = 0;
  let passage: [from: number, to: number] | undefined;
  asked.files.forEach(({ relPath, text: whole }, index) => {
    const text = texts[index]!;
    if (relPath === near?.relPath) {
      const at = near.offset === undefined ? undefined : start + near.offset;
      passage = at === undefined ? [start, start + whole.length] : [at, at];
    }
    for (const { index: at, 0: word } of text.matchAll(WORD)) {
      put(word, start + at);
      if (/^\p{Ll}/u.test(word)) small.add(word);
    }
    for (const { index: at, 0: command } of text.matchAll(/\\[A-Za-z]+/g)) put(command, start + at);
    for (const { at, args } of argumentsOf(text, USES))
      for (const key of (args[0] ?? '').split(',')) put(`{${key.trim()}}`, start + at);
    start += whole.length + 1;
  });

  const distance = (key: string): number => {
    const list = places.get(key);
    if (!list) return Infinity;
    if (!passage) return list[0]!;
    const [from, to] = passage;
    return Math.min(...list.map((at) => (at < from ? from - at : at > to ? at - to : 0)));
  };

  const words = new Map<string, { away: number; isCited: boolean }>();
  const add = (word: string, away: number, isCited = false) => {
    const known = words.get(word);
    if (!known) words.set(word, { away: Math.min(away, distance(word)), isCited });
    else words.set(word, { away: Math.min(away, known.away), isCited: isCited && known.isCited });
  };

  for (const { written, usedAs } of declared(texts, macros)) {
    const inWords = wordsIn(latexToPlainText(written, macros));
    // A name of up to three words, not a phrase kept for its wording or its layout.
    if (/[$\\]/.test(latexToPlainText(written)) || inWords.length > 3) continue;
    const away = usedAs.startsWith('\\') ? distance(usedAs) : distance(`{${usedAs}}`);
    for (const word of inWords) if (standsOut(word, small)) add(word, away);
  }
  const keywords = texts.flatMap((text) => [
    ...[...argumentsOf(text, KEYWORDS)].map(({ args }) => args[0] ?? ''),
    ...[...text.matchAll(KEYWORDS_AROUND)].map((match) => match[2]!),
  ]);
  for (const written of [documentTitle(texts) ?? '', ...keywords]) {
    for (const word of wordsIn(latexToPlainText(written.replace(/\\(?:sep|and)\b/g, ','), macros)))
      if (standsOut(word, small)) add(word, Infinity);
  }
  for (const name of [...authorsOf(texts), ...(asked.people ?? []).flatMap(namesOf)])
    add(name, Infinity);
  for (const { key, author } of asked.bibEntries) {
    const away = distance(`{${key}}`);
    for (const person of peopleIn(author).slice(0, AUTHORS_SAID)) {
      const [name] = namesOf(surname(person)).slice(-1);
      if (name && person.toLowerCase() !== 'others') add(name, away, true);
    }
  }

  const nearest = [...words]
    .map(([word, { away, isCited }], order) => ({ word, away, isCited, order }))
    .sort((a, b) => (a.away === b.away ? a.order - b.order : a.away - b.away));
  const own = nearest.filter(({ isCited }) => !isCited);
  const cited = nearest.filter(({ isCited }) => isCited);
  const forCited = Math.max(Math.floor(limit / 2), limit - own.length);
  const taken = new Set([...cited.slice(0, forCited), ...own].slice(0, limit));
  return nearest.filter((one) => taken.has(one)).map(({ word }) => word);
}

/** Every word a paper writes, its cited authors' names too: none of them is a slip. */
export function writtenWords(asked: Pick<PaperWordsAsked, 'files' | 'bibEntries'>): Set<string> {
  return new Set([
    ...asked.files.flatMap(({ text }) => wordsIn(stripCommentsFromText(text))),
    ...asked.bibEntries.flatMap(({ author }) => peopleIn(author).flatMap(namesOf)),
  ]);
}
