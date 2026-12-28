/**
 * An edit too long to be compared word by word, as a section written anew is: where a few of its
 * words went, for the comments on them (KF D159). Words that both texts have once, alone or in a
 * short run, say what is the same where many near each other say so; between two of those around a
 * comment the texts are compared as any others are. Where too little near it was kept to tell,
 * nothing is guessed: its words are gone.
 */
import { heaviestRun, wordChanges } from './edit-history.js';

/** One stretch of the old text replaced by another. */
export interface Replaced {
  from: number;
  to: number;
  replacement: string;
}

/** What is left to be spent on that: the words that differ in each comparison, squared. */
export interface CompareWork {
  left: number;
}

/** A word of its own in a script written without spaces is one letter. */
const WORDS =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}])+/gu;

/** Words alone, and in runs of up to so many: each is as good a sign as it is long. */
const LONGEST_RUN = 3;
/**
 * So much of them within so many words, moved as far but for so many, makes a word sure. Tried on
 * invented prose: with less, a comment in a text that is all new is put somewhere by chance.
 */
const ENOUGH = 14;
const NEAR = 120;
const DRIFT = 12;
/** Two sure words are not further apart than this, and about as far in both texts. */
const LONGEST_BOX = 600;
const SLOPE = 0.25;
/** So many words that were kept, so near a place, say where it is. */
const SIGNS = 2;
const BESIDE = 40;
/** So many words may differ between two sure ones. */
const MOST_IN_BOX = 1200;

interface Word {
  at: number;
  end: number;
  /** The same for the same word in both texts. */
  id: number;
}
/** The ends of an edit are sure: around it nothing changed. */
const [START, END] = [0, 1];

/** A word both texts have, by its number in each. */
type Kept = [there: number, here: number, weight: number];

/** Two sure words, and what differs between them. */
interface Box {
  from: number;
  to: number;
  /** Where it begins and ends in the new text. */
  start: number;
  end: number;
  changes: Replaced[];
  /** Its words that were kept and are in it once. */
  kept: Kept[];
}

function wordsIn(text: string, ids: Map<string, number>): Word[] {
  const words = Array.from(text.matchAll(WORDS), ({ 0: word, index }) => {
    const id = ids.get(word) ?? ids.size + 2;
    ids.set(word, id);
    return { at: index, end: index + word.length, id };
  });
  const { length } = text;
  return [{ at: 0, end: 0, id: START }, ...words, { at: length, end: length, id: END }];
}

/** Where each of `ids` is that is there once. */
function placesOfOnce(ids: readonly number[]): Map<number, number> {
  const places = new Map<number, number>();
  ids.forEach((id, i) => places.set(id, places.has(id) ? -1 : i));
  return new Map([...places].filter(([, i]) => i >= 0));
}

/** The words that both have once, alone or in a run, in the order of both. */
function keptWords(there: readonly number[], here: readonly number[], size: number): Kept[] {
  const weights = new Map<number, number>();
  let runs = [there, here];
  for (let length = 1; length <= LONGEST_RUN; length++) {
    if (length > 1) {
      const ids = new Map<number, number>();
      const idOf = (key: number) => {
        const id = ids.get(key) ?? ids.size;
        ids.set(key, id);
        return id;
      };
      runs = [there, here].map((words, n) =>
        words.slice(length - 1).map((word, i) => idOf(runs[n]![i]! * size + word)),
      );
    }
    const [mine, theirs] = [placesOfOnce(runs[0]!), placesOfOnce(runs[1]!)];
    for (const [id, i] of mine) {
      const j = theirs.get(id);
      if (j === undefined) continue;
      for (let n = 0; n < length; n++) weights.set((i + n) * here.length + j + n, length);
    }
  }
  const isEnd = (i: number) => i === 0 || i === there.length - 1;
  const pairs = Array.from(weights, ([key, weight]): Kept => {
    const i = Math.floor(key / here.length);
    return [i, key % here.length, isEnd(i) ? ENOUGH : weight];
  });
  return heaviestRun(pairs.sort((a, b) => a[0] - b[0] || b[1] - a[1]));
}

const movedBy = ([there, here]: Kept): number => here - there;

/** Those that enough others near them say the same of. */
function sureWords(run: readonly Kept[]): Kept[] {
  return run.filter((word, k) => {
    let signs = word[2];
    for (const step of [-1, 1]) {
      for (let n = k + step; signs < ENOUGH; n += step) {
        const other = run[n];
        if (!other || Math.abs(other[0] - word[0]) > NEAR) break;
        if (Math.abs(movedBy(other) - movedBy(word)) <= DRIFT) signs += other[2];
      }
    }
    return signs >= ENOUGH;
  });
}

/** How many come before the first of `list` that is not `before`. */
function countWhile<T>(list: readonly T[], before: (item: T) => boolean): number {
  let [low, high] = [0, list.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (before(list[middle]!)) low = middle + 1;
    else high = middle;
  }
  return low;
}

export class LongEdit {
  private readonly there: Word[];
  private readonly here: Word[];
  private readonly kept: Kept[];
  private readonly sure: Kept[];
  private readonly boxes = new Map<number, Box | undefined>();

  constructor(
    private readonly before: string,
    private readonly after: string,
  ) {
    const ids = new Map<string, number>();
    this.there = wordsIn(before, ids);
    this.here = wordsIn(after, ids);
    const [there, here] = [this.there, this.here].map((words) => words.map(({ id }) => id));
    this.kept = keptWords(there!, here!, ids.size + 2);
    this.sure = sureWords(this.kept);
  }

  /**
   * The edit as its changes, exact around `from` and `to` of the old text and in one piece
   * elsewhere; undefined where nobody can tell where those went, or no work is left for it.
   */
  around(from: number, to: number, work: CompareWork): Replaced[] | undefined {
    const inside = [from, to].filter((at) => at > 0 && at < this.before.length);
    if (inside.length === 0) return [this.replaced(0, 0, this.before.length, this.after.length)];
    const own = inside.length === 2 && this.keptWhole(from, to);
    if (own) return own;
    const [first, last] = [inside[0]!, inside.at(-1)!];
    const [left, right] = [this.sureBefore(first), this.sureAfter(last)];
    // One box, or, of a long comment, one around each end of it.
    const [firstRight, lastLeft] = [this.sureAfter(first), this.sureBefore(last)];
    const isOne = this.length(left, right) <= LONGEST_BOX || firstRight >= lastLeft;
    const asked = isOne
      ? [[left, right]]
      : [
          [left, firstRight],
          [lastLeft, right],
        ];
    const boxes = asked.flatMap(([l, r]) => this.box(l!, r!, work) ?? []);
    if (boxes.length < asked.length) return undefined;
    if (!this.isTold(boxes[0]!, first) || !this.isTold(boxes.at(-1)!, last)) return undefined;
    const changes: Replaced[] = [];
    let [at, start] = [0, 0];
    for (const box of boxes) {
      changes.push(this.replaced(at, start, box.from, box.start), ...box.changes);
      [at, start] = [box.to, box.end];
    }
    return [...changes, this.replaced(at, start, this.before.length, this.after.length)];
  }

  /** A few words or more that are all still there, together and in order, say so themselves. */
  private keptWhole(from: number, to: number): Replaced[] | undefined {
    const first = countWhile(this.there, ({ at }) => at < from);
    const count = countWhile(this.there, ({ end }) => end <= to) - first;
    const at = countWhile(this.kept, ([i]) => i < first);
    const own = this.kept[at];
    const isWhole = count >= LONGEST_RUN && own?.[0] === first;
    if (!isWhole || this.kept[at + count - 1]?.[0] !== first + count - 1) return undefined;
    const start = this.here[own[1]]!.at - (this.there[first]!.at - from);
    const end = start + to - from;
    if (this.after.slice(start, end) !== this.before.slice(from, to)) return undefined;
    return [
      this.replaced(0, 0, from, start),
      this.replaced(to, end, this.before.length, this.after.length),
    ];
  }

  /** About where a place of the old text would be in the new one. */
  near(at: number): number {
    return this.here[this.sure[this.sureBefore(at)]![1]]!.end;
  }

  private replaced(from: number, start: number, to: number, end: number): Replaced {
    return { from, to, replacement: this.after.slice(start, end) };
  }

  /** The last sure word that begins at or before `at`; the start of the edit is one. */
  private sureBefore(at: number): number {
    return countWhile(this.sure, ([i]) => this.there[i]!.at <= at) - 1;
  }

  /** The first that ends at or after it, as the end of the edit does. */
  private sureAfter(at: number): number {
    return countWhile(this.sure, ([i]) => this.there[i]!.end < at);
  }

  private length(left: number, right: number): number {
    return this.sure[right]![0] - this.sure[left]![0];
  }

  /** What is between two sure words; undefined where that is too much, or too unlike in length. */
  private box(left: number, right: number, work: CompareWork): Box | undefined {
    const key = left * this.sure.length + right;
    if (!this.boxes.has(key)) this.boxes.set(key, this.compare(left, right, work));
    return this.boxes.get(key);
  }

  private compare(left: number, right: number, work: CompareWork): Box | undefined {
    const [l, r] = [this.sure[left]!, this.sure[right]!];
    const length = r[0] - l[0];
    if (length > LONGEST_BOX || Math.abs(r[1] - l[1] - length) > DRIFT + SLOPE * length) {
      return undefined;
    }
    const [from, to] = [this.there[l[0]]!.at, this.there[r[0]]!.end];
    const [start, end] = [this.here[l[1]]!.at, this.here[r[1]]!.end];
    const most = Math.min(MOST_IN_BOX, Math.floor(Math.sqrt(work.left)));
    const compared = wordChanges(this.before.slice(from, to), this.after.slice(start, end), most);
    work.left -= (compared?.differ ?? most) ** 2;
    if (!compared) return undefined;
    const changes = compared.changes.map(({ from: at, removed, inserted }) => ({
      from: from + at,
      to: from + at + removed.length,
      replacement: inserted,
    }));
    const box = { from, to, start, end, changes };
    return { ...box, kept: this.keptIn(box, l, r) };
  }

  /** The words of a box that were kept, each with its number in both texts, that are in it once. */
  private keptIn({ from, start, changes }: Omit<Box, 'kept'>, l: Kept, r: Kept): Kept[] {
    const idsIn = (words: Word[], first: number, last: number) =>
      placesOfOnce(words.slice(first, last + 1).map(({ id }) => id));
    const [mine, theirs] = [idsIn(this.there, l[0], r[0]), idsIn(this.here, l[1], r[1])];
    const kept: Kept[] = [];
    let [next, moved] = [0, start - from];
    for (const [id, n] of mine) {
      const { at, end } = this.there[l[0] + n]!;
      for (; next < changes.length && changes[next]!.to <= at; next++) {
        const { from: first, to: last, replacement } = changes[next]!;
        moved += replacement.length - (last - first);
      }
      const isKept = next === changes.length || changes[next]!.from >= end;
      const m = theirs.get(id);
      if (!isKept || m === undefined || this.here[l[1] + m]!.at !== at + moved) continue;
      kept.push([l[0] + n, l[1] + m, 1]);
    }
    // Sure ones are signs too, however often the box has them, and the ends of the edit enough.
    const ends = [l, r].filter(([i]) => !kept.some(([other]) => other === i));
    return [...kept, ...ends].sort((a, b) => a[0] - b[0]);
  }

  /** Whether enough of what is beside a place was kept, and has moved as far. */
  private isTold({ kept }: Box, at: number): boolean {
    const word = countWhile(this.there, ({ end }) => end < at);
    const beside = kept.filter(([i]) => Math.abs(i - word) <= BESIDE);
    const isEnd = ([i]: Kept) => i === 0 || i === this.there.length - 1;
    return beside.some((one) => {
      const same = beside.filter((other) => Math.abs(movedBy(other) - movedBy(one)) <= DRIFT / 2);
      return same.length + same.filter(isEnd).length >= SIGNS;
    });
  }
}
