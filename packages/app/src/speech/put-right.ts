/**
 * Near-misses of the paper's words put right in what a speech model wrote (no DOM, tested). A
 * word is changed only when it is close in spelling or sound to one of them and is no ordinary
 * word; where two of them are as close, or in any other doubt, it stays as the model wrote it.
 * A person's name asks for more: one letter apart is another person (Zheng and Zhang, Hoffman and
 * Hoffmann), and a wrong name in a comment about whom to cite is worse than a slip left standing.
 * Chinese characters are left alone: a wrong one there is itself a word.
 */

export interface PutRightAsked {
  /** The person's own words first, then the paper's. */
  words: readonly string[];
  /** Those that are the paper's people: put right only letter for letter, as in Várga for Varga. */
  people?: Iterable<string>;
  /** Those the person listed, because models get them wrong. */
  own?: Iterable<string>;
  /** Words the paper writes itself: none of them is a slip. */
  written: Iterable<string>;
  /**
   * Whether it is an ordinary word; unsure is yes. A word that `looksLikeName` (a capital inside a
   * sentence, or the very letters of one of the paper's words) needs less doubt to be none.
   */
  isOrdinary(word: string, looksLikeName: boolean): boolean;
}

/** Letters and digits alone, small, without accents. */
const keyOf = (text: string): string =>
  text
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .toLowerCase();

/** How many letters to change, add, leave out or swap with their neighbour. */
function lettersApart(a: string, b: string): number {
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const same = a[i - 1] === b[j - 1];
      row[j] = Math.min(
        rows[i - 1]![j]! + 1,
        row[j - 1]! + 1,
        rows[i - 1]![j - 1]! + (same ? 0 : 1),
        i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]
          ? rows[i - 2]![j - 2]! + 1
          : Infinity,
      );
    }
    rows.push(row);
  }
  return rows[a.length]![b.length]!;
}

/** A word by its consonants as they are heard: Quillon, Kwillen and Quilon are one. */
function soundOf(key: string): string {
  const heard = key
    .replace(/^(?:kn|gn|pn|wr)/, (start) => start[1]!)
    .replace(/ph/g, 'f')
    .replace(/sch|sh|tsch|ch/g, 'x')
    .replace(/th/g, 't')
    .replace(/qu/g, 'kw')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/ck|c|q/g, 'k')
    .replace(/x$/g, 'ks')
    .replace(/z/g, 's')
    .replace(/gh/g, '');
  const start = /^[aeiouy]/.test(heard) ? 'a' : '';
  return start + heard.replace(/[aeiouyhw]/g, '').replace(/(.)\1+/g, '$1');
}

interface Wanted {
  written: string;
  key: string;
  sound: string;
  /** What is taken for a slip of it: what is near, only what no dictionary knows, or nothing. */
  slips: 'near' | 'unknown' | 'none';
}

/** Shorter names are too many and too much alike: Zhang, Zhong, Zheng, Zhuang. */
const SHORTEST_NAME = 6;

/** 1 for the same letters, less the further apart, 0 for no match. */
function closeness(key: string, wanted: Wanted): number {
  if (key === wanted.key) return 1;
  if (wanted.slips === 'none') return 0;
  const [short, long] = [key.length, wanted.key.length].sort((a, b) => a - b) as [number, number];
  // A slip in a short word, or in a number, makes another one.
  if (short < 5 || short / long < 0.6) return 0;
  const digits = (text: string) => text.replace(/\D/g, '');
  if (digits(key) !== digits(wanted.key)) return 0;
  const alike = 1 - lettersApart(key, wanted.key) / long;
  const isHeardSame = soundOf(key) === wanted.sound && wanted.sound.length > 2;
  if (wanted.slips === 'unknown')
    return short >= SHORTEST_NAME && isHeardSame && alike >= 0.6 ? alike : 0;
  return alike >= 0.8 || (isHeardSame && alike >= 0.6) ? alike : 0;
}

/** The one of `wanted` a word is closest to, unless two are as close. */
function closest(
  word: string,
  wanted: readonly Wanted[],
): { written: string; close: number } | undefined {
  const key = keyOf(word);
  let best = 0;
  let found: Wanted | undefined;
  let isTie = false;
  for (const one of wanted) {
    const close = closeness(key, one);
    if (close === 0 || close < best) continue;
    isTie = close === best && found !== undefined && found.key !== one.key;
    if (close > best) found = one;
    best = close;
  }
  return isTie || !found ? undefined : { written: found.written, close: best };
}

/** A capital inside a sentence: at its start every word has one. */
const isNameLike = (word: string, before: string): boolean =>
  /^\p{Lu}/u.test(word) && /[\p{L}\p{N},;:]["'“‘(]?\s+$/u.test(before);

const TOKEN = /[\p{Script=Latin}\p{M}\p{N}]+(?:-[\p{Script=Latin}\p{M}\p{N}]+)*/gu;

/** Each entry's words: a name of two words is put right word by word. */
function wantedOf({ words, people = [], own = [] }: Omit<PutRightAsked, 'written' | 'isOrdinary'>) {
  const partsOf = (all: Iterable<string>) => new Set([...all].flatMap((one) => one.split(/\s+/)));
  const [ofPeople, ofOwn] = [partsOf(people), partsOf(own)];
  return [...partsOf(words)].flatMap((written): Wanted[] => {
    const key = keyOf(written);
    if (key.length < 2) return [];
    const ofPerson = ofPeople.has(written) ? 'none' : 'near';
    const ofListed = NAME_BY_LOOK.test(written) ? 'unknown' : 'near';
    const slips = ofOwn.has(written) ? ofListed : ofPerson;
    return [{ written, key, sound: soundOf(key), slips }];
  });
}

/** Varga and Ji-woo, not t-SNE or ReLU: nobody says what a word of the person's own is. */
const NAME_BY_LOOK = /^\p{Lu}[\p{Ll}\p{M}]+(?:-\p{L}+)*$/u;

export function putWordsRight(text: string, asked: PutRightAsked): string {
  const wanted = wantedOf(asked);
  if (wanted.length === 0) return text;
  const written = new Set(asked.written);
  const exact = new Set(wanted.map((one) => one.written));
  const stays = (word: string, looksLikeName: boolean) =>
    exact.has(word) ||
    written.has(word) ||
    !/\p{L}{2}/u.test(word) ||
    asked.isOrdinary(word, looksLikeName);

  /**
   * What some words can stand for: a name only when no dictionary knows one of them, as the
   * system's knows the names of all languages. Its yes says little of a term: it takes many slips.
   */
  const open = (words: readonly string[]) =>
    words.some((word) => !asked.isOrdinary(word, false))
      ? wanted
      : wanted.filter(({ slips }) => slips === 'near');

  /** A single word put right, or nothing. */
  const right = (word: string, before: string): string | undefined => {
    const same = wanted.find(({ key }) => key === keyOf(word));
    const found = same?.written ?? closest(word, open([word]))?.written;
    const isExact = found !== undefined && keyOf(found) === keyOf(word);
    if (stays(word, isExact || isNameLike(word, before))) return undefined;
    if (found && keyOf(found) === keyOf(word)) return found;
    // More than one of them: Quillins are Quillons.
    if (/[^s]s$/i.test(word)) {
      const one = closest(word.slice(0, -1), open([word]))?.written;
      if (one && !/s$/i.test(one)) return `${one}s`;
    }
    if (found) return found;
    // A model can leave out the space after "the".
    const run = /^(the)(\p{L}{4,})$/iu.exec(word);
    const after = run && closest(run[2]!, open([run[2]!]))?.written;
    return after ? `${run[1]} ${after}` : undefined;
  };

  const tokens = [...text.matchAll(TOKEN)];
  const beforeOf = (index: number) => text.slice(Math.max(0, index - 8), index);

  /** One of the words heard as two or three. */
  const joinedAt = (i: number) => {
    for (const count of [3, 2]) {
      const parts = tokens.slice(i, i + count);
      const said = parts.map(([word]) => word).join(' ');
      const from = parts[0]!.index;
      if (parts.length < count || !text.startsWith(said, from)) continue;
      const to = from + said.length;
      // Letter for letter: "tide fold" is Tidefold. Not when that is an ordinary word itself:
      // "back up" is not Backup.
      // Nor two words that are each known and only together a name: "new man" is not Newman.
      const wantedHere = open(parts.map(([word]) => word));
      const same = wantedHere.find(({ key }) => key.length > 4 && key === keyOf(said));
      if (same && same.written !== said && !asked.isOrdinary(same.written, true))
        return { written: same.written, to, count };
      // A name nobody has heard, as two: "but Oy Elerin" is "but Oyelaran"; or with its number:
      // "on Haldin 3" is "on HALDEN-3".
      const [first, second] = parts.map(([word]) => word);
      const goesOn = /^\d+$/.test(second!) || (/^\p{Lu}/u.test(second!) && !stays(second!, true));
      const isName = isNameLike(first!, beforeOf(from)) && !stays(first!, true);
      if (count === 2 && isName && goesOn) {
        const found = closest(said, wantedHere);
        const alone = closest(second!, wantedHere)?.close ?? 0;
        if (found && found.close > alone) return { written: found.written, to, count };
      }
    }
    return undefined;
  };

  let out = '';
  let at = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const from = tokens[i]!.index;
    const joined = joinedAt(i);
    if (joined) {
      out += text.slice(at, from) + joined.written;
      at = joined.to;
      i += joined.count - 1;
      continue;
    }
    const word = tokens[i]![0];
    const put = right(word, beforeOf(from));
    if (put === undefined) continue;
    out += text.slice(at, from) + put;
    at = from + word.length;
  }
  return out + text.slice(at);
}

/** The words a paper writes that `putWordsRight` could take for a slip of one of `words`. */
export function closeWritten({ written, ...asked }: Omit<PutRightAsked, 'isOrdinary'>): string[] {
  const wanted = wantedOf(asked);
  const own = new Set(wanted.map((one) => one.written));
  return [...written].filter((word) => {
    if (own.has(word)) return false;
    const key = keyOf(word);
    return wanted.some((one) => closeness(key, one) > 0);
  });
}

/** So many of the list one after another, in its order, are the list and not speech. */
const LIST_RUN = 4;

/**
 * What a model wrote without the words it was given beforehand: a small one now and then writes
 * the list itself into the text.
 */
export function withoutList(text: string, words: readonly string[]): string {
  /** Where a run of the list that begins here with `words[first]` ends. */
  const endOfRun = (from: number, first: number): number | undefined => {
    let at = from;
    let count = 0;
    for (const word of words.slice(first)) {
      if (!text.startsWith(word, at)) break;
      count += 1;
      at += word.length;
      at += /^[\s,.;:、，。]*/u.exec(text.slice(at))![0].length;
    }
    return count >= LIST_RUN ? at : undefined;
  };
  for (let from = 0; from < text.length; from += 1) {
    for (let first = 0; first <= words.length - LIST_RUN; first += 1) {
      const to = endOfRun(from, first);
      if (to !== undefined)
        return withoutList(`${text.slice(0, from)}${text.slice(to)}`, words).trim();
    }
  }
  return text;
}
